import { randomUUID } from "node:crypto";
import pg, { type PoolClient } from "pg";
import { GitHubAppError } from "./errors.js";
import type { PullRequestDelivery, WebhookInbox } from "./webhook.js";

export interface ClaimedDelivery extends PullRequestDelivery {
  readonly lease_id: string;
  readonly attempts: number;
}

const selectIdentity = "delivery_id::text, body_sha256, installation_id, repository_id, pull_request::text, action";
const maxAttempts = 4;

/** GitHub 接收器与异步处理共享收件表。网络调用和模型推理在事务之外。 */
export class GitHubInbox implements WebhookInbox {
  readonly pool: pg.Pool;

  constructor(databaseUrl: string) {
    this.pool = new pg.Pool({ connectionString: databaseUrl, max: 5, connectionTimeoutMillis: 3000 });
  }

  async close(): Promise<void> { await this.pool.end(); }

  private async transaction<T>(apply: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await apply(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async migrate(): Promise<void> {
    await this.transaction(async client => {
      await client.query("SELECT pg_advisory_xact_lock(671894237)");
      await client.query(`
        CREATE SCHEMA IF NOT EXISTS egap_github_app;
        CREATE TABLE IF NOT EXISTS egap_github_app.deliveries (
          delivery_id uuid PRIMARY KEY,
          body_sha256 text NOT NULL,
          installation_id text NOT NULL,
          repository_id text NOT NULL,
          pull_request bigint NOT NULL CHECK (pull_request > 0),
          action text NOT NULL,
          state text NOT NULL DEFAULT 'QUEUED' CHECK (state IN ('QUEUED','LEASED','DONE','BLOCKED')),
          attempts integer NOT NULL DEFAULT 0,
          lease_id uuid,
          lease_until timestamptz,
          received_at timestamptz NOT NULL DEFAULT now(),
          completed_at timestamptz
        );
        CREATE INDEX IF NOT EXISTS github_queued_deliveries
          ON egap_github_app.deliveries (received_at, delivery_id)
          WHERE state IN ('QUEUED','LEASED');
      `);
    });
  }

  /** 用投递身份去重。相同 ID 的原字节、对象和动作必须匹配，冲突不覆盖原件。 */
  async recordDelivery(delivery: PullRequestDelivery): Promise<"RECORDED" | "DUPLICATE"> {
    const { delivery_id, body_sha256, installation_id, repository_id, pull_request, action } = delivery;
    return this.transaction(async client => {
      const insert = await client.query(`
        INSERT INTO egap_github_app.deliveries(delivery_id,body_sha256,installation_id,repository_id,pull_request,action)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (delivery_id) DO NOTHING
      `, [delivery_id, body_sha256, installation_id, repository_id, pull_request, action]);
      if (insert.rowCount === 1) return "RECORDED";
      const existing = (await client.query(`
        SELECT ${selectIdentity} FROM egap_github_app.deliveries WHERE delivery_id=$1
      `, [delivery_id])).rows[0];
      if (!existing || existing.body_sha256 !== body_sha256 || existing.installation_id !== installation_id ||
          existing.repository_id !== repository_id || existing.pull_request !== String(pull_request) || existing.action !== action)
        throw new GitHubAppError("GITHUB_DELIVERY_ID_CONFLICT", 409);
      return "DUPLICATE";
    });
  }

  /**
   * 领取读取 PR 的工作。届满可重新查询当前 PR，后续副作用使用独立执行身份。
   * lease_id 每次领先一代，旧 Worker 不能交回同一投递。所有领取均留在原记录。
   */
  async claim(leaseMs = 30_000): Promise<ClaimedDelivery | null> {
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 120_000)
      throw new GitHubAppError("INVALID_DELIVERY_LEASE");
    const lease = randomUUID();
    return this.transaction(async client => {
      await client.query(`
        UPDATE egap_github_app.deliveries SET state='BLOCKED', completed_at=now(), lease_id=NULL, lease_until=NULL
        WHERE state='LEASED' AND lease_until<=now() AND attempts >= $1
      `, [maxAttempts]);
      const row = (await client.query<Omit<ClaimedDelivery, "pull_request"> & { pull_request: string }>(`
        WITH next_delivery AS (
          SELECT delivery_id FROM egap_github_app.deliveries
          WHERE (state='QUEUED' OR state='LEASED' AND lease_until<=now()) AND attempts < $3
          ORDER BY received_at, delivery_id FOR UPDATE SKIP LOCKED LIMIT 1
        )
        UPDATE egap_github_app.deliveries SET state='LEASED', lease_id=$1, attempts=attempts+1,
          lease_until=now()+($2::integer * interval '1 millisecond')
        WHERE delivery_id=(SELECT delivery_id FROM next_delivery)
        RETURNING ${selectIdentity}, lease_id::text, attempts
      `, [lease, leaseMs, maxAttempts])).rows[0];
      return row ? { ...row, pull_request: Number(row.pull_request) } : null;
    });
  }

  /** 只结算仍有效的原租约。领取过期后旧回复不会改变当前 Worker 的处理结论。 */
  async settle(delivery: ClaimedDelivery, state: "DONE" | "BLOCKED"): Promise<boolean> {
    const result = await this.pool.query(`
      UPDATE egap_github_app.deliveries SET state=$3, completed_at=now(), lease_id=NULL, lease_until=NULL
      WHERE delivery_id=$1 AND lease_id=$2 AND state='LEASED' AND lease_until>now()
    `, [delivery.delivery_id, delivery.lease_id, state]);
    return result.rowCount === 1;
  }
}
