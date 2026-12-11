import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { ReviewTask } from "@egap/contracts";
import { GitHubAppError } from "./errors.js";
import type { AdvisoryCheck, GitHubPullRequestSnapshot } from "./github.js";
import type { ClaimedDelivery, GitHubInbox } from "./inbox.js";
import type { FrozenReviewInputs } from "./review-assembly.js";
import type { InstallationAccessRemoval } from "./webhook.js";

/** profile 还绑定比较策略、安装资产、任务要求。相同 head 可因这些配置变化产生新审查。 */
export interface ReviewScope {
  readonly scope_sha256: string;
  readonly profile_sha256: string;
  readonly target_refs: readonly string[];
  /** 受信项目设置，仅开放 Draft 的咨询规划和 Check。 */
  readonly allow_draft_advisory?: true;
}

export interface RegisteredPullRequestReview {
  readonly run_id: string;
  readonly pr_key: string;
  readonly revision: number;
  readonly scope_sha256: string;
  readonly profile_sha256: string;
  readonly snapshot: GitHubPullRequestSnapshot;
}

export interface ClaimedReview extends RegisteredPullRequestReview {
  readonly lease_id: string;
  readonly inputs: FrozenReviewInputs | null;
}

type ReviewExclusion = "PR_CLOSED" | "PR_DRAFT" | "PR_FORK_UNSUPPORTED" | "PR_TARGET_NOT_REGISTERED";

export type RefreshResult = {
  readonly code: "REVIEW_REGISTERED" | "REVIEW_ALREADY_CURRENT" | "OLDER_REFRESH" | "LEASE_LOST" |
    "INSTALLATION_ACCESS_CHANGED" | ReviewExclusion;
  readonly run_id: string | null;
};

const sha256 = /^[0-9a-f]{64}$/;
const workLeaseMs = 60_000;
const maxReviewAttempts = 5;
const reviewColumns = "run_id::text,pr_key,revision,scope_sha256,profile_sha256,snapshot";
interface InstallationAccessObservation {generation:string;blocked:boolean}

function reviewExclusion(snapshot: GitHubPullRequestSnapshot, scope: ReviewScope): ReviewExclusion | null {
  if (snapshot.state === "closed") return "PR_CLOSED";
  if (snapshot.draft && scope.allow_draft_advisory !== true) return "PR_DRAFT";
  if (snapshot.source_repository_id !== snapshot.repository_id) return "PR_FORK_UNSUPPORTED";
  if (!scope.target_refs.includes(snapshot.target_ref)) return "PR_TARGET_NOT_REGISTERED";
  return null;
}

/**
 * 收件租约 → 查询真实 PR → applyPullRequest → 原子结算投递、更新 PR 指针和登记任务。
 * receipt 跟踪传输，review_runs 跟踪审查身份。历史修订保留原绑定和撤销时间。
 */
export class GitHubReviewStore {
  constructor(private readonly inbox: GitHubInbox) {}

  async migrate(): Promise<void> {
    await this.inbox.transaction(async client => {
      await client.query("SELECT pg_advisory_xact_lock(671894237)");
      await client.query(`
        CREATE TABLE IF NOT EXISTS egap_github_app.repository_access (
          installation_id text NOT NULL,repository_id text NOT NULL,
          generation bigint NOT NULL DEFAULT 0,blocked boolean NOT NULL DEFAULT false,
          removal_delivery_id uuid,PRIMARY KEY(installation_id,repository_id)
        );
        CREATE TABLE IF NOT EXISTS egap_github_app.installation_removals (
          delivery_id uuid PRIMARY KEY,installation_id text NOT NULL,body_sha256 text NOT NULL,
          action text NOT NULL,affected_repositories text[] NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        CREATE TABLE IF NOT EXISTS egap_github_app.review_heads (
          pr_key text PRIMARY KEY,
          scope_sha256 text NOT NULL,
          observed_order bigint NOT NULL DEFAULT 0,
          last_revision integer NOT NULL DEFAULT 0,
          current_run_id uuid,
          snapshot jsonb,
          observed_delivery_id uuid,
          observed_at timestamptz
        );
        ALTER TABLE egap_github_app.review_heads ADD COLUMN IF NOT EXISTS observed_delivery_id uuid;
        CREATE TABLE IF NOT EXISTS egap_github_app.review_runs (
          run_id uuid PRIMARY KEY,
          pr_key text NOT NULL REFERENCES egap_github_app.review_heads(pr_key),
          revision integer NOT NULL CHECK (revision > 0),
          scope_sha256 text NOT NULL,
          profile_sha256 text NOT NULL,
          snapshot_sha256 text NOT NULL,
          snapshot jsonb NOT NULL,
          source_delivery_id uuid NOT NULL REFERENCES egap_github_app.deliveries(delivery_id),
          created_at timestamptz NOT NULL DEFAULT now(),
          superseded_at timestamptz,
          UNIQUE (pr_key, revision)
        );
        ALTER TABLE egap_github_app.review_runs ADD COLUMN IF NOT EXISTS inputs jsonb;
        ALTER TABLE egap_github_app.review_runs ADD COLUMN IF NOT EXISTS lease_id uuid;
        ALTER TABLE egap_github_app.review_runs ADD COLUMN IF NOT EXISTS lease_until timestamptz;
        ALTER TABLE egap_github_app.review_runs ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;
        ALTER TABLE egap_github_app.review_runs ADD COLUMN IF NOT EXISTS ready_at timestamptz NOT NULL DEFAULT now();
        ALTER TABLE egap_github_app.review_runs ADD COLUMN IF NOT EXISTS work_state text NOT NULL DEFAULT 'QUEUED'
          CHECK (work_state IN ('QUEUED','LEASED','COMPLETED','BLOCKED'));
        ALTER TABLE egap_github_app.review_runs ADD COLUMN IF NOT EXISTS result_code text;
        ALTER TABLE egap_github_app.review_runs ADD COLUMN IF NOT EXISTS runtime_admitted boolean NOT NULL DEFAULT false;
        ALTER TABLE egap_github_app.review_runs ADD COLUMN IF NOT EXISTS cancellation_settled_at timestamptz;
        CREATE INDEX IF NOT EXISTS github_review_work ON egap_github_app.review_runs(ready_at,created_at)
          WHERE superseded_at IS NULL AND work_state IN ('QUEUED','LEASED');
        CREATE TABLE IF NOT EXISTS egap_github_app.advisory_outbox (
          run_id uuid PRIMARY KEY REFERENCES egap_github_app.review_runs(run_id),
          external_id text NOT NULL UNIQUE,
          request jsonb NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          ready_at timestamptz NOT NULL DEFAULT now(),
          state text NOT NULL DEFAULT 'QUEUED'
            CHECK (state IN ('QUEUED','DISPATCHED','UNKNOWN','CONFIRMED','WITHDRAWN','BLOCKED')),
          attempts integer NOT NULL DEFAULT 0,
          lease_id uuid,
          lease_until timestamptz,
          dispatched_at timestamptz,
          check_id text,
          result_code text
        );
        CREATE INDEX IF NOT EXISTS github_advisory_work ON egap_github_app.advisory_outbox(ready_at,created_at)
          WHERE state IN ('QUEUED','DISPATCHED','UNKNOWN');
        CREATE TABLE IF NOT EXISTS egap_github_app.r6_evidence_checks (
          operation_sha256 text PRIMARY KEY, approval_sha256 text NOT NULL UNIQUE, intent jsonb NOT NULL,
          state text NOT NULL DEFAULT 'DISPATCHED' CHECK (state IN ('DISPATCHED','UNKNOWN','CONFIRMED')),
          dispatched_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          check_id text, confirmed_at timestamptz,
          CHECK ((state='CONFIRMED')=(check_id IS NOT NULL AND confirmed_at IS NOT NULL))
        );
      `);
    });
  }

  async installationAccess(installationId:string,repositoryId:string):Promise<InstallationAccessObservation> {
    const result=await this.inbox.pool.query<InstallationAccessObservation>(
      "SELECT generation::text,blocked FROM egap_github_app.repository_access WHERE installation_id=$1 AND repository_id=$2",
      [installationId,repositoryId]);
    return result.rows[0]??{generation:"0",blocked:false};
  }

  /**
   * 同一事务记入 GitHub 验签撤销事实、递增仓库权限代次，并保护已存在的 Run。
   * PR 入库先锁相同仓库再锁 PR。已在途的模型/Check 保留原账本并按原操作对账。
   */
  async recordInstallationRemoval(delivery:InstallationAccessRemoval,registeredRepositories:readonly string[]):Promise<"RECORDED"|"DUPLICATE"> {
    const repositories=[...new Set(registeredRepositories)].sort();
    return this.inbox.transaction(async client=>{
      const inserted=await client.query(`INSERT INTO egap_github_app.installation_removals
        (delivery_id,installation_id,body_sha256,action,affected_repositories) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [delivery.delivery_id,delivery.installation_id,delivery.body_sha256,delivery.action,repositories]);
      if(!inserted.rowCount) {
        const prior=(await client.query<{body_sha256:string;installation_id:string;action:string}>(`
          SELECT body_sha256,installation_id,action FROM egap_github_app.installation_removals WHERE delivery_id=$1`,[delivery.delivery_id])).rows[0];
        if(!prior||prior.body_sha256!==delivery.body_sha256||prior.installation_id!==delivery.installation_id||prior.action!==delivery.action)
          throw new GitHubAppError("GITHUB_DELIVERY_ID_CONFLICT",409);
        return "DUPLICATE";
      }
      // 多仓库事件按稳定顺序取权限行锁，减少同一安装并发撤销的死锁。
      for(const repository of repositories) {
        const args=[delivery.installation_id,repository,delivery.delivery_id];
        await client.query(`INSERT INTO egap_github_app.repository_access AS access
          (installation_id,repository_id,generation,blocked,removal_delivery_id) VALUES($1,$2,1,true,$3)
          ON CONFLICT(installation_id,repository_id) DO UPDATE
          SET generation=access.generation+1,blocked=true,removal_delivery_id=EXCLUDED.removal_delivery_id`,args);
        await client.query(`UPDATE egap_github_app.review_heads SET current_run_id=NULL
          WHERE snapshot->>'installation_id'=$1 AND snapshot->>'repository_id'=$2 AND current_run_id IS NOT NULL`,args.slice(0,2));
        await client.query(`UPDATE egap_github_app.review_runs SET superseded_at=clock_timestamp()
          WHERE snapshot->>'installation_id'=$1 AND snapshot->>'repository_id'=$2 AND superseded_at IS NULL`,args.slice(0,2));
      }
      return "RECORDED";
    });
  }

  /**
   * 单 PR 指针的锁跨所有投递生效。领取顺序来自数据库，旧 Worker 即使最后收到 GET
   * 响应也不能用它覆盖已结算的更新观察。快照与触发它的投递同事务登记，供 Check 回流验收。
   */
  async applyPullRequest(delivery: ClaimedDelivery, snapshot: GitHubPullRequestSnapshot,
    scope: ReviewScope,access:{generation:string;restorationVerified:boolean}={generation:"0",restorationVerified:false}): Promise<RefreshResult> {
    if (delivery.installation_id !== snapshot.installation_id || delivery.repository_id !== snapshot.repository_id ||
        delivery.pull_request !== snapshot.pull_request || !sha256.test(scope.scope_sha256) || !sha256.test(scope.profile_sha256)) {
      throw new GitHubAppError("GITHUB_REVIEW_SCOPE_MISMATCH", 409);
    }
    const key = `${snapshot.installation_id}:${snapshot.repository_id}:${snapshot.pull_request}`;
    const exclusion = reviewExclusion(snapshot, scope);
    // 只哈希受信 GET 投影。PR 正文、Webhook 时间和请求头均不会改变版本身份。
    const snapshotSha = snapshotDigest(snapshot);
    return this.inbox.transaction(async client => {
      const repository=[snapshot.installation_id,snapshot.repository_id];
      await client.query(`INSERT INTO egap_github_app.repository_access(installation_id,repository_id)
        VALUES($1,$2) ON CONFLICT DO NOTHING`,repository);
      const authorization=(await client.query<InstallationAccessObservation>(`
        SELECT generation::text,blocked FROM egap_github_app.repository_access
        WHERE installation_id=$1 AND repository_id=$2 FOR UPDATE`,repository)).rows[0]!;
      const leased = await client.query(`
        SELECT 1 FROM egap_github_app.deliveries WHERE delivery_id=$1 AND lease_id=$2 AND lease_order=$3
          AND installation_id=$4 AND repository_id=$5 AND pull_request=$6 AND state='LEASED'
          AND lease_until>clock_timestamp() FOR UPDATE
      `, [delivery.delivery_id, delivery.lease_id, delivery.lease_order, snapshot.installation_id, snapshot.repository_id,
        snapshot.pull_request]);
      if (leased.rowCount !== 1) return { code: "LEASE_LOST", run_id: null };
      if(authorization.generation!==access.generation||authorization.blocked&&!access.restorationVerified)
        return this.completeDelivery(client,delivery,"INSTALLATION_ACCESS_CHANGED",null);
      if(authorization.blocked)await client.query(`UPDATE egap_github_app.repository_access SET blocked=false
        WHERE installation_id=$1 AND repository_id=$2`,repository);
      await client.query(`
        INSERT INTO egap_github_app.review_heads(pr_key,scope_sha256) VALUES($1,$2) ON CONFLICT DO NOTHING
      `, [key, scope.scope_sha256]);
      const head = (await client.query<{
        scope_sha256: string; observed_order: string; last_revision: number; current_run_id: string | null;
      }>(`
        SELECT scope_sha256,observed_order::text,last_revision,current_run_id::text
        FROM egap_github_app.review_heads WHERE pr_key=$1 FOR UPDATE
      `, [key])).rows[0]!;
      if (head.scope_sha256 !== scope.scope_sha256) throw new GitHubAppError("GITHUB_PROJECT_SCOPE_CHANGED", 409);
      if (BigInt(head.observed_order) >= BigInt(delivery.lease_order)) {
        return this.completeDelivery(client, delivery, "OLDER_REFRESH", null);
      }

      const current = head.current_run_id ? (await client.query<{
        profile_sha256: string; snapshot_sha256: string; version_moved: boolean;
      }>(`
        SELECT r.profile_sha256,r.snapshot_sha256,
          (r.result_code IS NOT DISTINCT FROM 'GITHUB_PR_SNAPSHOT_MOVED'
            OR q.result_code IS NOT DISTINCT FROM 'GITHUB_PR_SNAPSHOT_MOVED') AS version_moved
        FROM egap_github_app.review_runs r LEFT JOIN egap_github_app.advisory_outbox q ON q.run_id=r.run_id
        WHERE r.run_id=$1 AND r.superseded_at IS NULL
      `, [head.current_run_id])).rows[0] : undefined;
      if (head.current_run_id && !current) throw new GitHubAppError("GITHUB_CURRENT_REVIEW_MISSING", 409);
      // Worker 已从 GitHub 读到版本移走时，旧结论已经停止使用。若随后切回原 SHA，
      // 新投递仍需分配审查修订，不能复用旧的 WITHDRAWN Check 或已停止的 Run。
      const same = !exclusion && current?.profile_sha256 === scope.profile_sha256 &&
        current.snapshot_sha256 === snapshotSha && !current.version_moved;
      let currentId = head.current_run_id;
      let revision = head.last_revision;
      if (!same) {
        if (currentId) await client.query(`
          UPDATE egap_github_app.review_runs SET superseded_at=now() WHERE run_id=$1 AND superseded_at IS NULL
        `, [currentId]);
        currentId = null;
        if (!exclusion) {
          currentId = randomUUID();
          revision += 1;
          await client.query(`
            INSERT INTO egap_github_app.review_runs(run_id,pr_key,revision,scope_sha256,profile_sha256,
              snapshot_sha256,snapshot,source_delivery_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
          `, [currentId, key, revision, scope.scope_sha256, scope.profile_sha256, snapshotSha, snapshot, delivery.delivery_id]);
        }
      }
      await client.query(`
        UPDATE egap_github_app.review_heads SET observed_order=$2,last_revision=$3,current_run_id=$4,snapshot=$5,
          observed_delivery_id=$6,observed_at=now()
        WHERE pr_key=$1
      `, [key, delivery.lease_order, revision, currentId, snapshot, delivery.delivery_id]);
      return this.completeDelivery(client, delivery, exclusion ?? (same ? "REVIEW_ALREADY_CURRENT" : "REVIEW_REGISTERED"), currentId);
    });
  }

  private async completeDelivery(client: PoolClient, delivery: ClaimedDelivery, code: RefreshResult["code"],
    runId: string | null): Promise<RefreshResult> {
    // 此事务已锁住原投递。若等 PR 锁期间租约已经到期，回滚指针和新审查，交给下一个领取者。
    const complete = await client.query(`
      UPDATE egap_github_app.deliveries SET state='DONE',result_code=$3,review_id=$4,
        completed_at=now(),lease_id=NULL,lease_until=NULL
      WHERE delivery_id=$1 AND lease_id=$2 AND state='LEASED' AND lease_until>clock_timestamp()
    `, [delivery.delivery_id, delivery.lease_id, code, runId]);
    if (complete.rowCount !== 1) throw new GitHubAppError("GITHUB_DELIVERY_LEASE_LOST", 409);
    return { code, run_id: runId };
  }

  async currentReview(prKey: string, scopeSha: string): Promise<RegisteredPullRequestReview | null> {
    const result = await this.inbox.pool.query<RegisteredPullRequestReview>(`
      SELECT r.run_id::text,r.pr_key,r.revision,r.scope_sha256,r.profile_sha256,r.snapshot
      FROM egap_github_app.review_heads h JOIN egap_github_app.review_runs r ON r.run_id=h.current_run_id
      WHERE h.pr_key=$1 AND h.scope_sha256=$2 AND r.scope_sha256=h.scope_sha256 AND r.superseded_at IS NULL
    `, [prKey, scopeSha]);
    return result.rows[0] ?? null;
  }

  /** 同一审查的重启继续使用 run_id 和已装配输入。新修订的任务不会领取旧修订的资源。 */
  async claimReview(profiles: readonly string[]): Promise<ClaimedReview | null> {
    return this.inbox.transaction(async client => {
      await client.query(`
        UPDATE egap_github_app.review_runs SET work_state='BLOCKED', result_code='REVIEW_RETRY_LIMIT',
          lease_id=NULL, lease_until=NULL
        WHERE superseded_at IS NULL AND profile_sha256=ANY($1::text[]) AND attempts >= $2
          AND (work_state='QUEUED' OR work_state='LEASED' AND lease_until<=clock_timestamp())
      `, [profiles, maxReviewAttempts]);
      const result = await client.query<ClaimedReview>(`
        WITH next_review AS (
          SELECT run_id FROM egap_github_app.review_runs
          WHERE superseded_at IS NULL AND profile_sha256=ANY($1::text[]) AND attempts<$2 AND ready_at<=now()
            AND (work_state='QUEUED' OR work_state='LEASED' AND lease_until<=clock_timestamp())
          ORDER BY ready_at,created_at,run_id FOR UPDATE SKIP LOCKED LIMIT 1
        )
        UPDATE egap_github_app.review_runs SET work_state='LEASED',lease_id=$3,attempts=attempts+1,
          lease_until=now()+($4::int*interval '1 millisecond')
        WHERE run_id=(SELECT run_id FROM next_review)
        RETURNING ${reviewColumns}, lease_id::text, inputs
      `, [profiles, maxReviewAttempts, randomUUID(), workLeaseMs]);
      return result.rows[0] ?? null;
    });
  }

  async renewReview(review: ClaimedReview): Promise<boolean> {
    const result = await this.inbox.pool.query(`
      UPDATE egap_github_app.review_runs SET lease_until=clock_timestamp()+($3::int*interval '1 millisecond')
      WHERE run_id=$1 AND lease_id=$2 AND work_state='LEASED' AND superseded_at IS NULL AND lease_until>clock_timestamp()
    `, [review.run_id, review.lease_id, workLeaseMs]);
    return result.rowCount === 1;
  }

  async predecessor(review: ClaimedReview): Promise<string | null> {
    const previous = await this.inbox.pool.query<{ run_id: string }>(`
      SELECT run_id::text FROM egap_github_app.review_runs WHERE pr_key=$1 AND scope_sha256=$2 AND revision<$3 AND runtime_admitted
      ORDER BY revision DESC LIMIT 1
    `, [review.pr_key, review.scope_sha256, review.revision]);
    return previous.rows[0]?.run_id ?? null;
  }

  /** 只能保存一次。重启复用实际字节的逻辑内容，而不是用升级后的装配器覆盖原材料。 */
  async freezeInputs(review: ClaimedReview, inputs: FrozenReviewInputs): Promise<boolean> {
    const result = await this.inbox.pool.query(`
      UPDATE egap_github_app.review_runs SET inputs=$3
      WHERE run_id=$1 AND lease_id=$2 AND work_state='LEASED' AND superseded_at IS NULL AND lease_until>clock_timestamp()
        AND (inputs IS NULL OR inputs=$3::jsonb)
    `, [review.run_id, review.lease_id, inputs]);
    return result.rowCount === 1;
  }

  /** 与 Runtime.acceptRun 共用事务。旧修订如果先被取代，就不能在取消之后补建 Run。 */
  async admitRuntime(client: PoolClient, runId: string, scopeSha: string, task: ReviewTask, leaseId: string): Promise<boolean> {
    const result = await client.query(`
      UPDATE egap_github_app.review_runs SET runtime_admitted=true
      WHERE run_id=$1 AND scope_sha256=$2 AND inputs->'task'=$3::jsonb AND work_state='LEASED' AND lease_id=$4
        AND superseded_at IS NULL AND lease_until>clock_timestamp()
    `, [runId, scopeSha, task,leaseId]);
    return result.rowCount === 1;
  }

  /** 与 Runtime 的派发登记共用当前审查行锁。已经发出的调用仍由原 Runtime 对账。 */
  async runtimeMayDispatch(client: PoolClient, runId: string, scopeSha: string): Promise<boolean> {
    const result = await client.query(`
      SELECT 1 FROM egap_github_app.review_runs WHERE run_id=$1 AND scope_sha256=$2
        AND runtime_admitted AND superseded_at IS NULL AND work_state IN ('LEASED','QUEUED') FOR UPDATE
    `, [runId, scopeSha]);
    return result.rowCount === 1;
  }

  /** 读凭据与派发事务共同核对领取者。仅租约丢失可由新 Worker 接管，PR 取代另走撤销。 */
  async runtimeLeaseCurrent(client:PoolClient,runId:string,scopeSha:string,leaseId:string):Promise<boolean> {
    const result=await client.query(`
      SELECT 1 FROM egap_github_app.review_runs WHERE run_id=$1 AND scope_sha256=$2 AND lease_id=$3
        AND runtime_admitted AND superseded_at IS NULL AND work_state='LEASED' AND lease_until>clock_timestamp() FOR UPDATE
    `,[runId,scopeSha,leaseId]);
    return result.rowCount===1;
  }

  async settleReview(review: ClaimedReview, state: "BLOCKED" | "QUEUED", resultCode: string): Promise<boolean> {
    const result = await this.inbox.pool.query(`
      UPDATE egap_github_app.review_runs SET work_state=$3,result_code=$4,lease_id=NULL,lease_until=NULL,
        ready_at=now()+interval '15 seconds'
      WHERE run_id=$1 AND lease_id=$2 AND work_state='LEASED' AND superseded_at IS NULL AND lease_until>clock_timestamp()
    `, [review.run_id, review.lease_id, state, resultCode]);
    return result.rowCount === 1;
  }

  /** 准确 Runtime 终态 → 同事务冻结外部 Check，重启不会重渲染旧审查的发布正文。 */
  async completeReview(review: ClaimedReview, status: string, check: AdvisoryCheck): Promise<boolean> {
    if (check.candidate_sha !== review.snapshot.candidate_sha) throw new GitHubAppError("GITHUB_CHECK_CANDIDATE_MISMATCH", 409);
    return this.inbox.transaction(async client => {
      const settled = await client.query(`
        UPDATE egap_github_app.review_runs SET work_state='COMPLETED',result_code=$3,lease_id=NULL,lease_until=NULL
        WHERE run_id=$1 AND lease_id=$2 AND work_state='LEASED' AND runtime_admitted
          AND superseded_at IS NULL AND lease_until>clock_timestamp()
      `, [review.run_id, review.lease_id, status]);
      if (settled.rowCount !== 1) return false;
      await client.query(`
        INSERT INTO egap_github_app.advisory_outbox(run_id,external_id,request) VALUES($1,$2,$3)
      `, [review.run_id, check.external_id, check]);
      return true;
    });
  }

  /** 取消是幂等操作。多个清理 Worker 可查询同一原 Run，确认 Runtime 终态后才结算。 */
  async nextCancellation(scopes: readonly string[]): Promise<RegisteredPullRequestReview | null> {
    const result = await this.inbox.pool.query<RegisteredPullRequestReview>(`
      SELECT ${reviewColumns} FROM egap_github_app.review_runs
      WHERE runtime_admitted AND (superseded_at IS NOT NULL OR work_state='BLOCKED')
        AND cancellation_settled_at IS NULL AND scope_sha256=ANY($1::text[]) ORDER BY created_at,run_id LIMIT 1
    `, [scopes]);
    return result.rows[0] ?? null;
  }

  async settleCancellation(review: RegisteredPullRequestReview): Promise<void> {
    await this.inbox.pool.query(`
      UPDATE egap_github_app.review_runs SET cancellation_settled_at=now()
      WHERE run_id=$1 AND scope_sha256=$2 AND runtime_admitted AND cancellation_settled_at IS NULL
        AND (superseded_at IS NOT NULL OR work_state='BLOCKED')
    `, [review.run_id, review.scope_sha256]);
  }
}

/** JSONB 读取会重排键。固定字段顺序，供入库和后续回读使用同一快照身份。 */
export function snapshotDigest(snapshot: GitHubPullRequestSnapshot): string {
  const identity = [snapshot.installation_id, snapshot.repository_id, snapshot.pull_request,
    snapshot.state, snapshot.draft, snapshot.candidate_sha, snapshot.target_sha, snapshot.target_ref,
    snapshot.source_repository_id];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}
