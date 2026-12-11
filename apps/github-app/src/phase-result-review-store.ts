import { randomUUID } from "node:crypto";
import type { ReviewTask } from "@egap/contracts";
import { digest, type RuntimeConfig } from "@egap/verify-runtime";
import { requireUnresolvedSaasModelCall, RuntimeError, type SaasAdmissionRecoveryReason } from "@egap/verify-runtime/review-inputs";
import type { PoolClient } from "pg";
import { GitHubAppError } from "./errors.js";
import type { GitHubInbox } from "./inbox.js";

export interface GitHubPhaseResultRegistration {
  run_id: string;
  parent_run_id: string;
  permit_id: string;
  scope_sha256: string;
  profile_sha256: string;
  snapshot_sha256: string;
  parent_bundle_digest: string;
  native_evidence_digest: string;
  task: ReviewTask;
  recovery?: { previous_run_id: string; model_call_id: string; reason: SaasAdmissionRecoveryReason };
}
interface ClaimedResult {
  registration: GitHubPhaseResultRegistration;
  lease_id: string;
}
const leaseSeconds = 60;

/** 原规划 Run 仍是 PR 当前指针。结果子 Run 有自己的登记、预算和租约。 */
export class GitHubPhaseResultReviewStore {
  constructor(private readonly inbox: GitHubInbox) {}

  async migrate(): Promise<void> {
    await this.inbox.transaction(async client => {
      await client.query("SELECT pg_advisory_xact_lock(671894245)");
      const { rows: [migration] } = await client.query<{ ready: boolean }>(
        "SELECT to_regclass('egap_github_app.phase_result_review_permit_slot') IS NOT NULL AS ready");
      if (migration?.ready) return;
      await client.query(`
        CREATE TABLE IF NOT EXISTS egap_github_app.phase_result_reviews (
          run_id uuid PRIMARY KEY,
          parent_run_id uuid NOT NULL REFERENCES egap_github_app.review_runs(run_id),
          permit_id uuid NOT NULL,
          binding jsonb NOT NULL,
          lease_id uuid,
          lease_until timestamptz,
          superseded_at timestamptz,
          runtime_admitted boolean NOT NULL DEFAULT false
        );
        ALTER TABLE egap_github_app.phase_result_reviews
          ADD COLUMN IF NOT EXISTS is_recovery boolean NOT NULL DEFAULT false,
          DROP CONSTRAINT IF EXISTS phase_result_reviews_parent_run_id_permit_id_key;
        CREATE UNIQUE INDEX phase_result_review_permit_slot
          ON egap_github_app.phase_result_reviews(parent_run_id, permit_id, is_recovery);
      `);
    });
  }

  /** Runtime 与 PR 刷新共用锁顺序，先权限代次、再当前指针、最后规划行。 */
  private async currentParent(client: PoolClient, registration: GitHubPhaseResultRegistration): Promise<boolean> {
    const source = registration.task.source;
    if (source.kind !== "GITHUB_PULL_REQUEST") return false;
    const repository = [source.installation_id, source.repository_id];
    const access = await client.query(`
      SELECT 1 FROM egap_github_app.repository_access
      WHERE installation_id=$1 AND repository_id=$2 AND NOT blocked FOR SHARE
    `, repository);
    if (access.rowCount !== 1) return false;
    const key = `${source.installation_id}:${source.repository_id}:${source.pull_request}`;
    const head = await client.query(`
      SELECT 1 FROM egap_github_app.review_heads
      WHERE pr_key=$1 AND scope_sha256=$2 AND current_run_id=$3 FOR SHARE
    `, [key, registration.scope_sha256, registration.parent_run_id]);
    if (head.rowCount !== 1) return false;
    const parent = await client.query(`
      SELECT 1 FROM egap_github_app.review_runs r JOIN verify_runtime.runs v ON v.id=r.run_id
      WHERE r.run_id=$1 AND r.pr_key=$2 AND r.scope_sha256=$3 AND r.profile_sha256=$4 AND r.snapshot_sha256=$5
        AND r.work_state='COMPLETED' AND r.runtime_admitted AND r.superseded_at IS NULL
        AND v.state->>'status'='PLANNED' AND v.state->>'stop_reason'='SCOPED_PLAN_ACCEPTED'
        AND v.state->>'project_scope_sha256'=$3 AND v.state->'review_task'=r.inputs->'task'
        AND v.bundle_digest=$6 AND v.state->'review_task'->'source'=$7::jsonb
      FOR SHARE OF r
    `, [registration.parent_run_id, key, registration.scope_sha256, registration.profile_sha256,
      registration.snapshot_sha256, registration.parent_bundle_digest, source]);
    return parent.rowCount === 1;
  }

  /** App 先从原件生成绑定，再在事务内检查父修订。重领必须逐字复用原 Task。 */
  async claim(registration: GitHubPhaseResultRegistration): Promise<ClaimedResult> {
    const binding = structuredClone(registration), lease = randomUUID();
    await this.inbox.transaction(async client => {
      if (!await this.currentParent(client, binding)) throw new GitHubAppError("GITHUB_RESULT_PARENT_NOT_CURRENT", 409);
      if (binding.recovery) {
        // 同一许可只有一次补评。前驱必须是本 App 登记的原 Run，且已无活动领取者。
        const { previous_run_id, model_call_id, reason } = binding.recovery;
        const previous = await client.query(`
          SELECT 1 FROM egap_github_app.phase_result_reviews
          WHERE run_id=$1 AND parent_run_id=$2 AND permit_id=$3 AND NOT is_recovery
            AND runtime_admitted AND superseded_at IS NULL AND (lease_id IS NULL OR lease_until<=clock_timestamp())
            AND binding - 'run_id' - 'task' = $4::jsonb - 'run_id' - 'task' - 'recovery'
            AND binding->'task'->'source' = $4::jsonb->'task'->'source' FOR SHARE
        `, [previous_run_id, binding.parent_run_id, binding.permit_id, binding]);
        if (previous.rowCount !== 1) throw new GitHubAppError("GITHUB_RESULT_RECOVERY_PREDECESSOR_UNAVAILABLE", 409);
        try { await requireUnresolvedSaasModelCall(client, previous_run_id, model_call_id, reason); }
        catch (error) {
          if (error instanceof RuntimeError && error.code === "PHASE_WORKER_ADMISSION_RECOVERY_CALL_UNAVAILABLE")
            throw new GitHubAppError("GITHUB_RESULT_RECOVERY_CALL_UNAVAILABLE", 409);
          throw error;
        }
      }
      const row = await client.query(`
        INSERT INTO egap_github_app.phase_result_reviews AS r(run_id,parent_run_id,permit_id,binding,lease_id,lease_until,is_recovery)
        VALUES($1,$2,$3,$4,$5,clock_timestamp()+$6::int*interval '1 second',$7)
        ON CONFLICT (parent_run_id,permit_id,is_recovery) DO UPDATE SET lease_id=EXCLUDED.lease_id,lease_until=EXCLUDED.lease_until
        WHERE r.run_id=EXCLUDED.run_id AND r.binding=EXCLUDED.binding AND r.superseded_at IS NULL AND
          (r.lease_id IS NULL OR r.lease_until<=clock_timestamp())
        RETURNING run_id
      `, [binding.run_id, binding.parent_run_id, binding.permit_id, binding, lease, leaseSeconds, Boolean(binding.recovery)]);
      if (row.rowCount !== 1) throw new GitHubAppError("GITHUB_RESULT_REVIEW_LEASE_UNAVAILABLE", 409);
    });
    return { registration: binding, lease_id: lease };
  }

  async renew(claim: ClaimedResult): Promise<boolean> {
    return this.inbox.transaction(async client => {
      if (!await this.currentParent(client, claim.registration)) return false;
      const row = await client.query(`
        UPDATE egap_github_app.phase_result_reviews SET lease_until=clock_timestamp()+$3::int*interval '1 second'
        WHERE run_id=$1 AND lease_id=$2 AND superseded_at IS NULL AND lease_until>clock_timestamp()
      `, [claim.registration.run_id, claim.lease_id, leaseSeconds]);
      return row.rowCount === 1;
    });
  }

  async release(claim: ClaimedResult): Promise<void> {
    await this.inbox.pool.query(`
      UPDATE egap_github_app.phase_result_reviews SET lease_id=NULL,lease_until=NULL
      WHERE run_id=$1 AND lease_id=$2
    `, [claim.registration.run_id, claim.lease_id]);
  }

  /** App 直接看到 PR 换版时立即封停子 Run，避免等待投递期间切回旧提交就复用租约。 */
  async supersede(claim: ClaimedResult): Promise<void> {
    await this.inbox.pool.query(`
      UPDATE egap_github_app.phase_result_reviews SET superseded_at=clock_timestamp()
      WHERE run_id=$1 AND lease_id=$2 AND superseded_at IS NULL
    `, [claim.registration.run_id, claim.lease_id]);
  }

  /** 同一子 Run 的准入、模型派发和 READ 复用这份 fence，旧领取者不能继续消费预算。 */
  fence(claim: ClaimedResult): NonNullable<RuntimeConfig["registeredRunFence"]> {
    const registration = structuredClone(claim.registration), lease = claim.lease_id;
    const scopeMatches = (id: string, scope: string) => id === registration.run_id && scope === registration.scope_sha256;
    return {
      admit: async (client, id, scope, task, leaseId) => {
        if (!scopeMatches(id, scope) || leaseId !== lease || digest(task) !== digest(registration.task) ||
            !await this.currentParent(client, registration)) return false;
        const updated = await client.query(`
          UPDATE egap_github_app.phase_result_reviews SET runtime_admitted=true
          WHERE run_id=$1 AND lease_id=$2 AND binding=$3::jsonb AND superseded_at IS NULL AND lease_until>clock_timestamp()
        `, [id, lease, registration]);
        return updated.rowCount === 1;
      },
      mayDispatch: async (client, id, scope) => {
        if (!scopeMatches(id, scope) || !await this.currentParent(client, registration)) return false;
        const row = await client.query(`
          SELECT 1 FROM egap_github_app.phase_result_reviews WHERE run_id=$1 AND runtime_admitted
            AND binding=$2::jsonb AND superseded_at IS NULL FOR UPDATE
        `, [id, registration]);
        return row.rowCount === 1;
      },
      leaseCurrent: async (client, id, scope, leaseId) => {
        if (!scopeMatches(id, scope) || leaseId !== lease || !await this.currentParent(client, registration)) return false;
        const row = await client.query(`
          SELECT 1 FROM egap_github_app.phase_result_reviews WHERE run_id=$1 AND lease_id=$2 AND runtime_admitted
            AND binding=$3::jsonb AND superseded_at IS NULL AND lease_until>clock_timestamp() FOR UPDATE
        `, [id, lease, registration]);
        return row.rowCount === 1;
      },
    };
  }
}
