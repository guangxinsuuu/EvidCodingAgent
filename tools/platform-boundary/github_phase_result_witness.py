"""用 GitHub 许可对应的实际阶段原件重建 R6 受理见证。"""
from hashlib import sha256
import json
from pathlib import Path

from phase_evidence import ROOT, load_live, read_private, require
from phase_review import SIDES
from saas_reevaluation_admission import observe_admission, scope_admission_failure


def admission_witness(original, phase):
    """原生 QA 已校验 → 比对 Checker 原输入与实时账本 → 调用原有 R6 确定性规则。"""
    evidence = original["evidence"]
    if evidence["comparison"].get("actual") != {
        "baseline": {"main": True, "control": True}, "candidate": {"main": False, "control": True}
    }:
        return None
    sides = {}
    for side in SIDES:
        result = evidence["sides"][side]
        qa = evidence["qa_follow_up"][side]
        receipt = result["qa_receipt"]
        request, _, snapshot = load_live(Path(phase[side]["directory"]), Path(phase["experiment_dsn_file"]),
                                         result["candidate_sha"], first_submit_policy=evidence["plan"].get("first_submit_policy_digest"))
        # 从原 Checker 回执定位只读输入。候选、源统计和顺序必须与原验证器看到的原件一致。
        qa_input = read_private(ROOT / "artifacts/phase-review-executions" / receipt["attempt_id"] / "input.private.json")
        require(sha256(qa_input).hexdigest() == receipt["input_sha256"] and json.loads(qa_input) == request,
                "GITHUB_PHASE_RESULT_WITNESS_INPUT_CHANGED")
        sides[side] = {"candidate_sha": result["candidate_sha"], "independent_qa": qa["original_ref"],
                       "cases": [observe_admission(case, snapshot["operations"], qa, result["candidate_sha"])
                                 for case in request["cases"]]}
    return scope_admission_failure(original, sides)
