import { randomUUID } from "node:crypto";
import type { AdvisoryCheck, GitHubPullRequestSnapshot } from "./github.js";
import type { GitHubInbox } from "./inbox.js";

const maxAttempts = 8;

export interface ClaimedPublication {
  readonly run_id: string;
  readonly lease_id: string;
  readonly request: AdvisoryCheck;
  readonly state: "QUEUED" | "DISPATCHED" | "UNKNOWN";
  readonly profile_sha256: string;
  readonly scope_sha256: string;
  readonly snapshot: GitHubPullRequestSnapshot;
}

/** Check 写操作独立于 Graph，最多登记一次派发。回执不明后只读取原检查。 */
export class GitHubPublicationStore {
  constructor(private readonly inbox: GitHubInbox) {}

  async claim(profiles: readonly string[], scopes: readonly string[]): Promise<ClaimedPublication | null> {
    return this.inbox.transaction(async client => {
      // 只撤下从未派发的旧报告。已发送/可能已发送的请求继续在原身份对账。
      await client.query(`
        UPDATE egap_github_app.advisory_outbox q SET state='WITHDRAWN',result_code='REVIEW_SUPERSEDED',lease_id=NULL,lease_until=NULL
        FROM egap_github_app.review_runs r WHERE r.run_id=q.run_id AND r.superseded_at IS NOT NULL
          AND r.scope_sha256=ANY($1::text[]) AND q.state='QUEUED'
      `, [scopes]);
      await client.query(`
        UPDATE egap_github_app.advisory_outbox q
        SET state=CASE WHEN q.dispatched_at IS NULL THEN 'BLOCKED' ELSE 'UNKNOWN' END,
          result_code='CHECK_RECONCILIATION_LIMIT',lease_id=NULL,lease_until=NULL
        FROM egap_github_app.review_runs r WHERE r.run_id=q.run_id AND r.scope_sha256=ANY($1::text[])
          AND q.state IN ('QUEUED','DISPATCHED','UNKNOWN') AND q.attempts >= $2
          AND q.result_code IS DISTINCT FROM 'CHECK_RECONCILIATION_LIMIT'
          AND (q.lease_until IS NULL OR q.lease_until<=clock_timestamp())
      `, [scopes, maxAttempts]);
      const row = (await client.query<ClaimedPublication>(`
        WITH next_publication AS (
          SELECT q.run_id FROM egap_github_app.advisory_outbox q JOIN egap_github_app.review_runs r ON r.run_id=q.run_id
          WHERE q.attempts<$4 AND q.ready_at<=now() AND (q.lease_until IS NULL OR q.lease_until<=clock_timestamp())
            AND ((q.state='QUEUED' AND r.superseded_at IS NULL AND r.profile_sha256=ANY($1::text[]))
              OR (q.state IN ('DISPATCHED','UNKNOWN') AND r.scope_sha256=ANY($2::text[])))
          ORDER BY q.ready_at,q.created_at,q.run_id FOR UPDATE OF q SKIP LOCKED LIMIT 1
        )
        UPDATE egap_github_app.advisory_outbox q SET lease_id=$3,lease_until=clock_timestamp()+interval '90 seconds',attempts=q.attempts+1
        FROM egap_github_app.review_runs r WHERE q.run_id=(SELECT run_id FROM next_publication) AND r.run_id=q.run_id
        RETURNING q.run_id::text,q.lease_id::text,q.request,q.state,r.profile_sha256,r.scope_sha256,r.snapshot
      `, [profiles, scopes, randomUUID(), maxAttempts])).rows[0];
      return row ?? null;
    });
  }

  /** 先登记派发再调用 GitHub。与 PR 换版竞争时共用同一审查行锁。 */
  async beginDispatch(publication: ClaimedPublication): Promise<boolean> {
    return this.inbox.transaction(async client => {
      const current = await client.query(`
        SELECT 1 FROM egap_github_app.review_runs
        WHERE run_id=$1 AND scope_sha256=$2 AND profile_sha256=$3 AND superseded_at IS NULL FOR UPDATE
      `, [publication.run_id, publication.scope_sha256, publication.profile_sha256]);
      if (current.rowCount !== 1) return false;
      const begun = await client.query(`
        UPDATE egap_github_app.advisory_outbox SET state='DISPATCHED',dispatched_at=clock_timestamp()
        WHERE run_id=$1 AND lease_id=$2 AND state='QUEUED' AND lease_until>clock_timestamp()
      `, [publication.run_id, publication.lease_id]);
      return begun.rowCount === 1;
    });
  }

  /** 到期的 Worker 不能覆盖新 Worker 的查询结果；UNKNOWN 不会回到可写入状态。 */
  async settle(publication: ClaimedPublication, state: "UNKNOWN" | "CONFIRMED" | "WITHDRAWN" | "BLOCKED",
    resultCode: string, checkId?: string): Promise<boolean> {
    const result = await this.inbox.pool.query(`
      UPDATE egap_github_app.advisory_outbox SET state=$3,check_id=$4,result_code=$5,lease_id=NULL,lease_until=NULL,
        ready_at=now()+interval '15 seconds'
      WHERE run_id=$1 AND lease_id=$2 AND lease_until>clock_timestamp()
        AND (($3 IN ('UNKNOWN','CONFIRMED') AND state IN ('DISPATCHED','UNKNOWN'))
          OR ($3 IN ('WITHDRAWN','BLOCKED') AND state='QUEUED'))
    `, [publication.run_id, publication.lease_id, state, checkId ?? null, resultCode]);
    return result.rowCount === 1;
  }
}
