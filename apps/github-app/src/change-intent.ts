import { parseReviewRequest, type ReviewRequest } from "@egap/contracts";
import { digest } from "@egap/verify-runtime";
import { GitHubAppError } from "./errors.js";
import type { GitHubPullRequestSnapshot } from "./github.js";

interface InstallationScope {
  readonly installation_id: string;
  readonly repository_id: string;
  readonly allowed_target_refs: readonly string[];
}

type RequestContent = Pick<ReviewRequest, "requester_ref" | "goal" | "non_goals" | "requirements" | "known_gaps">;
export type ChangeIntentStatus = "REGISTERED" | "MISSING_FOR_SNAPSHOT";

interface RegisteredIntent {
  readonly baseline: string;
  readonly request: RequestContent;
}

const commit = /^[a-f0-9]{40}$/;
const intentRef = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
const missingGap = "gap:github-change-intent";

function exact(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function invalid(): never {
  throw new GitHubAppError("GITHUB_CHANGE_INTENT_CATALOG_INVALID");
}

function selector(pr: number, ref: string, target: string, candidate: string): string {
  return JSON.stringify([pr, ref, target, candidate]);
}

/**
 * 安装配置 → 固定的 PR 意图目录。目录可表达本次变更目的，并从项目已经登记的
 * NEW 要求中选适用项。PRESERVE 要求、规则内容、执行权和接受权仍来自已有控制面。
 * 同一个 PR 快照只能命中一条记录，避免依靠文件顺序隐式决定当前要求。
 */
export class GitHubChangeIntents {
  readonly catalogDigest: string;
  readonly #entries = new Map<string, RegisteredIntent>();
  readonly #missing: RequestContent;

  constructor(raw: unknown, private readonly scope: InstallationScope, template: ReviewRequest) {
    if (!exact(raw, ["schema_version", "installation_id", "repository_id", "entries"]) ||
        raw.schema_version !== 1 || raw.installation_id !== scope.installation_id ||
        raw.repository_id !== scope.repository_id || !Array.isArray(raw.entries) || raw.entries.length > 64 ||
        template.known_gaps.some(gap => gap.id === missingGap)) invalid();

    const requestContent = (newRefs: readonly string[], requester_ref: string, goal: string,
      non_goals: readonly string[]): RequestContent => {
      const requirements = template.requirements.filter(row => row.kind === "PRESERVE" || newRefs.includes(row.id));
      const active = new Set(requirements.map(row => row.id));
      const known_gaps = template.known_gaps.flatMap(gap => {
        const refs = gap.requirement_refs.filter(ref => active.has(ref));
        return refs.length || !gap.requirement_refs.length ? [{ ...gap, requirement_refs: refs }] : [];
      });
      return { requester_ref, goal, non_goals, requirements, known_gaps };
    };
    const validatedContent = (content: RequestContent): RequestContent => {
      try {
        const { requester_ref, goal, non_goals, requirements, known_gaps } = parseReviewRequest({ ...template, ...content });
        return Object.freeze({ requester_ref, goal, non_goals, requirements, known_gaps });
      } catch { invalid(); }
    };
    const missing = requestContent([], template.requester_ref,
      "Review the source changes and retained requirements. The registered change objective for this PR snapshot is missing.", []);
    this.#missing = validatedContent({ ...missing, known_gaps: [...missing.known_gaps,
      { id: missingGap, requirement_refs: [], description: "A project owner needs to register the intended business changes for this exact comparison." }] });

    const knownNew = new Set(template.requirements.flatMap(row => row.kind === "NEW" ? [row.id] : []));
    const bindings: [string, string][] = [];
    for (const row of raw.entries as unknown[]) {
      if (!exact(row, ["intent_ref", "revision", "pull_request", "target_ref", "target_sha", "candidate_sha", "baseline_sha",
        "goal", "non_goals", "new_requirement_refs"]) ||
        typeof row.intent_ref !== "string" || !intentRef.test(row.intent_ref) ||
        typeof row.revision !== "number" || !Number.isSafeInteger(row.revision) || row.revision < 1 ||
        typeof row.pull_request !== "number" || !Number.isSafeInteger(row.pull_request) || row.pull_request < 1 ||
        typeof row.target_ref !== "string" || !scope.allowed_target_refs.includes(row.target_ref) ||
        typeof row.target_sha !== "string" || !commit.test(row.target_sha) ||
        typeof row.candidate_sha !== "string" || !commit.test(row.candidate_sha) ||
        typeof row.baseline_sha !== "string" || !commit.test(row.baseline_sha) ||
        typeof row.goal !== "string" || !row.goal.trim() || row.goal.trim() !== row.goal ||
        !Array.isArray(row.non_goals) || !row.non_goals.every(value => typeof value === "string") ||
        !Array.isArray(row.new_requirement_refs) ||
        !row.new_requirement_refs.every(value => typeof value === "string" && knownNew.has(value)) ||
        new Set(row.new_requirement_refs).size !== row.new_requirement_refs.length) invalid();
      const key = selector(row.pull_request, row.target_ref, row.target_sha, row.candidate_sha);
      if (this.#entries.has(key)) invalid();
      const binding = digest({ installation_id: scope.installation_id, repository_id: scope.repository_id, intent: row });
      const content = requestContent(row.new_requirement_refs, `github-installation:${scope.installation_id}:intent:${binding}`,
        row.goal, row.non_goals);
      this.#entries.set(key, { baseline: row.baseline_sha, request: validatedContent(content) });
      bindings.push([key, binding]);
    }
    this.catalogDigest = digest({ schema_version: 1, entries: bindings.sort() });
  }

  /** GitHub 版本和 Git 比较基线均由受信读取确定。找不到对应意图时保留缺项，阻止扩大审查范围。 */
  resolve(snapshot: GitHubPullRequestSnapshot, baseline: string): { readonly status: ChangeIntentStatus; readonly request: RequestContent } {
    if (snapshot.installation_id !== this.scope.installation_id || snapshot.repository_id !== this.scope.repository_id)
      throw new GitHubAppError("GITHUB_CHANGE_INTENT_SCOPE_MISMATCH", 409);
    const entry = this.#entries.get(selector(snapshot.pull_request, snapshot.target_ref, snapshot.target_sha, snapshot.candidate_sha));
    if (!entry) return { status: "MISSING_FOR_SNAPSHOT", request: this.#missing };
    if (entry.baseline !== baseline) throw new GitHubAppError("GITHUB_CHANGE_INTENT_BASELINE_MISMATCH", 409);
    return { status: "REGISTERED", request: entry.request };
  }
}
