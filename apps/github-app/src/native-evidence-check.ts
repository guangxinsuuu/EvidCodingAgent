import { digest } from "@egap/verify-runtime";
import { saasR6RecheckVerdict } from "@egap/verify-runtime/review-inputs";
import { GitHubAppError } from "./errors.js";
import { r6EvidenceCheckName, type AdvisoryCheck, type GitHubClient, type GitHubDeliveryProof,
  type GitHubPullRequestSnapshot } from "./github.js";
import type { GitHubInbox } from "./inbox.js";
import type { previewNativeR6Evidence } from "./native-evidence-preview.js";
import { snapshotDigest } from "./review-store.js";

type MatchedEvidence = Awaited<ReturnType<typeof previewNativeR6Evidence>>;
type CheckPort = Pick<GitHubClient, "readPullRequest" | "createAdvisoryCheck" | "findAdvisoryCheck" | "updateR6EvidenceCheck">;
interface CheckTarget {
  readonly app_id: string;
  readonly installation_id: string;
  readonly repository_id: string;
  readonly pull_request: number;
  readonly scope_sha256: string;
}
interface CheckIntent {
  readonly target: CheckTarget;
  readonly profile_sha256: string;
  readonly snapshot_sha256: string;
  readonly access_generation: string;
  readonly delivery_id: string;
  readonly evidence_digest: string;
  readonly post_replay_evidence_digest?: string;
  readonly supplement_of?: { readonly approval_sha256: string; readonly check_id: string };
  readonly check_name: typeof r6EvidenceCheckName;
  readonly conclusion: "action_required";
  readonly request: AdvisoryCheck;
}
interface CheckRow {
  readonly operation_sha256: string;
  readonly approval_sha256: string;
  readonly intent: CheckIntent;
  readonly state: "DISPATCHED" | "UNKNOWN" | "CONFIRMED";
  readonly check_id: string | null;
}
type CurrentObservation = { generation: string; blocked: boolean; snapshot: GitHubPullRequestSnapshot | null; delivery_id: string | null };
const readRow = "operation_sha256,approval_sha256,intent,state,check_id";
const supplementOperation = (original: string) => digest(["github-r6-evidence-check-supplement.v1", original]);
const releaseLine = "Release authorization: none.";

/** 只接受安装配置提供的 HTTPS origin，Check 的具体路由由服务端根据已核对的标识生成。 */
export function evidenceWorkbenchOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new GitHubAppError("GITHUB_NATIVE_R6_WORKBENCH_ORIGIN_INVALID", 400); }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
    throw new GitHubAppError("GITHUB_NATIVE_R6_WORKBENCH_ORIGIN_INVALID", 400);
  return url.origin;
}

/**
 * 原生 QA 核对 → 操作员确认摘要 → PostgreSQL 先记录唯一派发 → GitHub Check → 按同一身份对账。
 * Webhook 处理只记录当前版本，Draft 可供操作员验收；既有规划 Check 仍由其独立队列管理。
 */
export class GitHubNativeR6Checks {
  readonly #repository: [string, string];
  readonly #prKey: string;
  readonly #workbenchOrigin?: string;

  constructor(private readonly inbox: GitHubInbox, private readonly github: CheckPort, private readonly target: CheckTarget,
    workbenchOrigin?: string) {
    this.#repository = [target.installation_id, target.repository_id];
    this.#prKey = [...this.#repository, target.pull_request].join(":");
    if (workbenchOrigin !== undefined) this.#workbenchOrigin = evidenceWorkbenchOrigin(workbenchOrigin);
  }

  /** 只读已验签收件建立的 PR 指针。Digest 绑定完整对外摘要及当时的版本、权限代次和安装修订。 */
  async prepare(evidence: MatchedEvidence) {
    // 本地修复可以匹配同一提交用于预览。新 Check 要求修复的原审批已绑定此 PR；
    // 这项校验在任何派发登记前完成，已登记操作仍按原批准摘要查询。
    if (evidence.repair_origin !== "GITHUB_PULL_REQUEST_REPAIR")
      throw new GitHubAppError("GITHUB_NATIVE_R6_PR_REPAIR_REQUIRED", 409);
    const source = evidence.source;
    if (evidence.scope_sha256 !== this.target.scope_sha256 || source.installation_id !== this.target.installation_id ||
        source.repository_id !== this.target.repository_id || source.pull_request !== this.target.pull_request)
      throw new GitHubAppError("GITHUB_NATIVE_R6_CHECK_SCOPE_MISMATCH", 409);
    const observed = await this.observe();
    if (!observed || observed.blocked || !observed.delivery_id || !observed.snapshot ||
        snapshotDigest(observed.snapshot) !== evidence.snapshot_sha256)
      throw new GitHubAppError("GITHUB_NATIVE_R6_CURRENT_DELIVERY_REQUIRED", 409);

    const { baseline, candidate } = evidence.comparison;
    const replay = evidence.post_reevaluation_replay;
    if (this.#workbenchOrigin && !evidence.repair_review_ref)
      throw new GitHubAppError("GITHUB_NATIVE_R6_WORKBENCH_REVIEW_UNBOUND", 409);
    // 两条义务来自同一审批和候选。链接固定各自的摘要，页面按摘要核对读回内容。
    const details = this.#workbenchOrigin ? `${this.#workbenchOrigin}/#/repairs/${evidence.repair_review_ref}` +
      `/recheck/${candidate.commit}/${evidence.evidence_digest}` : undefined;
    // 原操作由受理证据确定。较晚的重放证据只允许补写已确认的 Check，使用独立的派发记录。
    const operationSha = digest(["github-r6-evidence-check.v1", this.target, candidate.commit, evidence.evidence_digest]);
    const title = evidence.scoped_verdict === saasR6RecheckVerdict.preserved ?
      "Reevaluation admission preserved" : "Reevaluation admission needs review";
    // 只投影核验后的标识和固定文案。QA 原件、日志、账号和模型输出留在实验账本。
    const lines = [
      `Independent local QA evidence for PR #${source.pull_request} and \`${evidence.obligation_ref}\`.`,
      `Scoped observation: \`${evidence.scoped_verdict}\`. Human review is required.`,
      `Baseline \`${baseline.commit}\` · Candidate \`${candidate.commit}\` · Target \`${source.target_commit}\`.`,
      `Rule SHA-256 \`${evidence.rule_sha256}\` · Evidence SHA-256 \`${evidence.evidence_digest}\`.`,
    ];
    const initial: CheckIntent = { target: this.target, profile_sha256: evidence.profile_sha256,
      snapshot_sha256: evidence.snapshot_sha256, access_generation: observed.generation, delivery_id: observed.delivery_id,
      evidence_digest: evidence.evidence_digest,
      check_name: r6EvidenceCheckName, conclusion: "action_required",
      request: { kind: "R6_EVIDENCE", external_id: `egap-r6-evidence:${operationSha}`, candidate_sha: candidate.commit,
        title: `R6 evidence for PR #${source.pull_request} · ${title}`, summary: [...lines, releaseLine].join("\n\n"),
        ...(details ? { details_url: details } : {}) } };
    const preview = (operation: string, intent: CheckIntent) => ({
      status: "GITHUB_R6_CHECK_PREVIEWED", approval_sha256: digest(intent), operation_sha256: operation, intent,
      check_published: false, final_eligible: false, release_authorized: false } as const);
    if (!replay) return preview(operationSha, initial);

    const supplemented: CheckIntent = { ...initial, post_replay_evidence_digest: replay.evidence_sha256,
      request: { ...initial.request, summary: [...lines,
        `Post-reevaluation replay for \`${replay.obligation_ref}\`: \`${replay.status}\`.`,
        `Observed replay job: ${replay.cases.map(row => `\`${row.case}=${row.returned_job}\``).join(" · ")}.`,
        `Replay evidence SHA-256 \`${replay.evidence_sha256}\`.`, releaseLine].join("\n\n"),
        ...(details ? { details_url: `${details}/post-replay/${replay.evidence_sha256}` } : {}) } };
    const original = await this.readOperation(operationSha);
    if (!original || original.intent.post_replay_evidence_digest) return preview(operationSha, supplemented);

    // 相同快照可能重投。允许用最新签名投递绑定补写，但原权威、正文、候选和访问代次均须相同。
    if (digest({ ...initial, delivery_id: original.intent.delivery_id }) !== original.approval_sha256)
      throw new GitHubAppError("GITHUB_NATIVE_R6_CHECK_SUPPLEMENT_SCOPE_MISMATCH", 409);
    if (original.state !== "CONFIRMED" || !original.check_id)
      throw new GitHubAppError("GITHUB_NATIVE_R6_INITIAL_CHECK_UNSETTLED", 409);
    return preview(supplementOperation(operationSha), { ...supplemented,
      supplement_of: { approval_sha256: original.approval_sha256, check_id: original.check_id } });
  }

  /** 重新匹配证据后提交。仓库撤权与 PR 刷新使用同样的锁顺序，已派发的记录只允许查询。 */
  async publish(evidence: MatchedEvidence, approval: string) {
    const preview = await this.prepare(evidence);
    const { intent, operation_sha256: operation } = preview;
    if (preview.approval_sha256 !== approval) throw new GitHubAppError("GITHUB_NATIVE_R6_CHECK_APPROVAL_MISMATCH", 409);
    if (snapshotDigest(await this.github.readPullRequest(this.target.pull_request)) !== intent.snapshot_sha256)
      throw new GitHubAppError("GITHUB_PR_SNAPSHOT_MOVED", 409);
    if (intent.supplement_of) await this.assertSupplementTarget(intent.supplement_of, operation, approval);
    const previous = await this.inbox.transaction(async client => {
      const access = (await client.query<{ generation: string; blocked: boolean }>(`
        SELECT generation::text,blocked FROM egap_github_app.repository_access
        WHERE installation_id=$1 AND repository_id=$2 FOR UPDATE
      `, this.#repository)).rows[0];
      if (!access || access.blocked || access.generation !== intent.access_generation)
        throw new GitHubAppError("GITHUB_INSTALLATION_ACCESS_NOT_VERIFIED", 409);
      const head = (await client.query<{ snapshot: GitHubPullRequestSnapshot | null; delivery_id: string | null }>(`
        SELECT snapshot,observed_delivery_id::text AS delivery_id FROM egap_github_app.review_heads
        WHERE pr_key=$1 AND scope_sha256=$2 FOR UPDATE
      `, [this.#prKey, this.target.scope_sha256])).rows[0];
      if (!head?.snapshot || snapshotDigest(head.snapshot) !== intent.snapshot_sha256)
        throw new GitHubAppError("GITHUB_PR_SNAPSHOT_MOVED", 409);
      if (head.delivery_id !== intent.delivery_id) throw new GitHubAppError("GITHUB_NATIVE_R6_CURRENT_DELIVERY_CHANGED", 409);
      const inserted = await client.query(`
        INSERT INTO egap_github_app.r6_evidence_checks(operation_sha256,approval_sha256,intent)
        VALUES($1,$2,$3) ON CONFLICT(operation_sha256) DO NOTHING
      `, [operation, approval, intent]);
      if (inserted.rowCount === 1) return null;
      const registered = (await client.query<{ approval_sha256: string }>(`
        SELECT approval_sha256 FROM egap_github_app.r6_evidence_checks WHERE operation_sha256=$1
      `, [operation])).rows[0];
      if (registered?.approval_sha256 !== approval)
        throw new GitHubAppError("GITHUB_NATIVE_R6_CHECK_SLOT_ALREADY_DISPATCHED", 409);
      return this.read(approval, client);
    });
    if (previous) {
      const successor = await this.readSupplement(previous);
      return successor ? this.priorVersion(previous, successor) : this.view(previous, "NOT_REQUESTED");
    }

    // 锁释放后才访问网络。进程退出或响应不明时，派发凭据仍在数据库，后来者只能读原 Check。
    let checkId: string;
    try {
      checkId = intent.supplement_of ? await this.github.updateR6EvidenceCheck(intent.supplement_of.check_id, intent.request) :
        await this.github.createAdvisoryCheck(intent.request);
    }
    catch { return this.view(await this.settle(approval, null), "NOT_REQUESTED"); }
    return this.view(await this.settle(approval, checkId), "WRITE_RECEIPT_VERIFIED");
  }

  /** 读取已冻结的 Check 身份。原 PR 移走以后仍可对账，回执仍归属于原提交。 */
  async reconcile(approval: string) {
    const row = await this.read(approval);
    const successor = await this.readSupplement(row);
    if (successor) return this.priorVersion(row, successor);
    let checkId: string | null;
    try { checkId = await this.github.findAdvisoryCheck(row.intent.request); }
    catch { return this.view(await this.settle(approval, null), "UNAVAILABLE"); }
    if (!checkId) return this.view(await this.settle(approval, null), "NOT_OBSERVED");
    if (row.intent.supplement_of && row.intent.supplement_of.check_id !== checkId)
      return this.view(await this.settle(approval, null), "UNAVAILABLE");
    return this.view(await this.settle(approval, checkId), "READBACK_VERIFIED");
  }

  /**
   * 只读验收从 GitHub 原投递出发。原签名在验签收件中可查，批准绑定本机用该投递观察到的 PR。
   * Check 与后续审阅仍使用冻结提交。报告当前性时另读一次 GitHub 和本机权限/版本指针。
   */
  async auditLive(approval: string, proof: GitHubDeliveryProof) {
    const row = await this.read(approval);
    const { intent } = row;
    if (intent.delivery_id !== proof.delivery_id || this.target.installation_id !== proof.installation_id ||
        this.target.repository_id !== proof.repository_id || this.target.pull_request !== proof.pull_request)
      throw new GitHubAppError("GITHUB_NATIVE_R6_DELIVERY_PROOF_MISMATCH", 409);
    const verified = await this.inbox.pool.query(`
      SELECT 1 FROM egap_github_app.deliveries d JOIN egap_github_app.delivery_signatures s ON s.delivery_id=d.delivery_id
      WHERE d.delivery_id=$1 AND s.signature_sha256=$2 AND d.installation_id=$3 AND d.repository_id=$4
        AND d.pull_request=$5 AND d.action=$6 AND d.state='DONE'
        AND d.result_code IN ('PR_DRAFT','REVIEW_REGISTERED','REVIEW_ALREADY_CURRENT')
    `, [proof.delivery_id, proof.signature_sha256, proof.installation_id, proof.repository_id, proof.pull_request, proof.action]);
    if (verified.rowCount !== 1) throw new GitHubAppError("GITHUB_NATIVE_R6_SIGNED_DELIVERY_NOT_FOUND", 409);
    const receipt = { delivery_id: proof.delivery_id, remote_delivery_id: proof.remote_id, signed_delivery_verified: true } as const;
    const successor = await this.readSupplement(row);
    if (successor) return { ...this.priorVersion(row, successor), ...receipt, current_candidate: null };
    if (row.state !== "CONFIRMED") return { ...this.view(row, "NOT_REQUESTED"), ...receipt, current_candidate: null };
    if (await this.github.findAdvisoryCheck(intent.request) !== row.check_id)
      throw new GitHubAppError("GITHUB_NATIVE_R6_CHECK_READBACK_MISMATCH", 409);
    const live = await this.github.readPullRequest(this.target.pull_request);
    const observed = await this.observe();
    const current = !!observed?.snapshot && !!observed.delivery_id && !observed.blocked && observed.generation === intent.access_generation &&
      snapshotDigest(observed.snapshot) === intent.snapshot_sha256 && snapshotDigest(live) === intent.snapshot_sha256;
    return { ...this.view(row, "READBACK_VERIFIED"), ...receipt, current_candidate: current,
      status: current ? "GITHUB_LIVE_R6_EVIDENCE_VERIFIED" : "GITHUB_R6_CHECK_VERIFIED_FOR_HISTORICAL_SNAPSHOT" } as const;
  }

  private async observe(): Promise<CurrentObservation | undefined> {
    return (await this.inbox.pool.query<CurrentObservation>(`
      SELECT a.generation::text,a.blocked,h.snapshot,d.delivery_id::text FROM egap_github_app.repository_access a
      LEFT JOIN egap_github_app.review_heads h ON h.pr_key=$3 AND h.scope_sha256=$4
      LEFT JOIN egap_github_app.deliveries d ON d.delivery_id=h.observed_delivery_id AND d.state='DONE'
        AND d.installation_id=a.installation_id AND d.repository_id=a.repository_id AND d.pull_request=$5
        AND d.result_code IN ('PR_DRAFT','REVIEW_REGISTERED','REVIEW_ALREADY_CURRENT')
        AND EXISTS(SELECT 1 FROM egap_github_app.delivery_signatures s WHERE s.delivery_id=d.delivery_id)
      WHERE a.installation_id=$1 AND a.repository_id=$2
    `, [...this.#repository, this.#prKey, this.target.scope_sha256, this.target.pull_request])).rows[0];
  }

  private async read(approval: string, connection: Pick<GitHubInbox["pool"], "query"> = this.inbox.pool): Promise<CheckRow> {
    const row = (await connection.query<CheckRow>(`
      SELECT ${readRow} FROM egap_github_app.r6_evidence_checks
      WHERE approval_sha256=$1 AND intent->'target'=$2::jsonb
    `, [approval, this.target])).rows[0];
    if (!row || digest(row.intent) !== approval) throw new GitHubAppError("GITHUB_NATIVE_R6_CHECK_APPROVAL_NOT_REGISTERED", 409);
    return row;
  }

  /** 原派发记录与补写分别存放在同一账本中，内容和批准摘要单独复核。 */
  private async readOperation(operation: string): Promise<CheckRow | undefined> {
    const row = (await this.inbox.pool.query<CheckRow>(`
      SELECT ${readRow} FROM egap_github_app.r6_evidence_checks
      WHERE operation_sha256=$1 AND intent->'target'=$2::jsonb
    `, [operation, this.target])).rows[0];
    if (row && digest(row.intent) !== row.approval_sha256)
      throw new GitHubAppError("GITHUB_NATIVE_R6_CHECK_INTENT_CHANGED", 409);
    return row;
  }

  private async readSupplement(row: CheckRow): Promise<CheckRow | undefined> {
    if (row.intent.post_replay_evidence_digest) return;
    const next = await this.readOperation(supplementOperation(row.operation_sha256));
    if (next && (next.intent.supplement_of?.approval_sha256 !== row.approval_sha256 ||
        next.intent.supplement_of?.check_id !== row.check_id))
      throw new GitHubAppError("GITHUB_NATIVE_R6_CHECK_SUPPLEMENT_SCOPE_MISMATCH", 409);
    return next;
  }

  /** 先确认远端仍是原回执。若另一工作者已登记同一补写，走原操作对账。 */
  private async assertSupplementTarget(base: NonNullable<CheckIntent["supplement_of"]>, operation: string, approval: string) {
    const existing = await this.readOperation(operation);
    if (existing) {
      if (existing.approval_sha256 !== approval)
        throw new GitHubAppError("GITHUB_NATIVE_R6_CHECK_SLOT_ALREADY_DISPATCHED", 409);
      return;
    }
    const original = await this.read(base.approval_sha256);
    const current = await this.github.findAdvisoryCheck(original.intent.request).catch(() => null);
    if (current === base.check_id) return;
    if ((await this.readOperation(operation))?.approval_sha256 !== approval)
      throw new GitHubAppError("GITHUB_NATIVE_R6_CHECK_UPDATE_TARGET_UNVERIFIED", 409);
  }

  private priorVersion(original: CheckRow, successor: CheckRow) {
    return { ...this.view(original, "NOT_REQUESTED"),
      status: successor.state === "CONFIRMED" ? "GITHUB_R6_CHECK_SUPERSEDED_BY_SUPPLEMENT" : "GITHUB_R6_CHECK_SUPPLEMENT_PENDING",
      supplement_approval_sha256: successor.approval_sha256, supplement_dispatch_state: successor.state } as const;
  }

  private async settle(approval: string, checkId: string | null) {
    if (checkId === null) {
      await this.inbox.pool.query(`UPDATE egap_github_app.r6_evidence_checks SET state='UNKNOWN'
        WHERE approval_sha256=$1 AND state='DISPATCHED'`, [approval]);
      return this.read(approval);
    }
    // 对账和 POST 的回执可同时到达。重复确认同一个 ID，异 ID 保留原确认并报告冲突。
    const row = (await this.inbox.pool.query<CheckRow>(`
      UPDATE egap_github_app.r6_evidence_checks SET state='CONFIRMED',check_id=$2,confirmed_at=COALESCE(confirmed_at,clock_timestamp())
      WHERE approval_sha256=$1 AND (check_id IS NULL OR check_id=$2)
        AND (NOT (intent ? 'supplement_of') OR intent->'supplement_of'->>'check_id'=$2) RETURNING ${readRow}
    `, [approval, checkId])).rows[0];
    if (!row) throw new GitHubAppError("GITHUB_NATIVE_R6_CHECK_RECEIPT_CONFLICT", 409);
    return row;
  }

  private view(row: CheckRow, remote: "NOT_REQUESTED" | "WRITE_RECEIPT_VERIFIED" | "READBACK_VERIFIED" | "NOT_OBSERVED" | "UNAVAILABLE") {
    return { status: row.state === "CONFIRMED" ? "GITHUB_R6_CHECK_CONFIRMED" : "GITHUB_R6_CHECK_RECEIPT_PENDING",
      dispatch_state: row.state, approval_sha256: row.approval_sha256, external_id: row.intent.request.external_id,
      check_id: row.check_id, check_name: row.intent.check_name, candidate_sha: row.intent.request.candidate_sha,
      evidence_digest: row.intent.evidence_digest,
      ...(row.intent.post_replay_evidence_digest ? { post_replay_evidence_digest: row.intent.post_replay_evidence_digest } : {}),
      ...(row.intent.supplement_of ? { original_approval_sha256: row.intent.supplement_of.approval_sha256 } : {}),
      remote_observation: remote, check_published: row.state === "CONFIRMED",
      final_eligible: false, release_authorized: false } as const;
  }
}
