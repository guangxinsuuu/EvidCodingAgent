#!/usr/bin/env python3
"""重建已结算的商业组件观察，供审查读取。此入口没有派发分支。"""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess

from commercial_fixture import validate_result
from commercial_handoff import ROOT, load_commercial_handoff
from commercial_run import CONDITIONS, SIDES, checked_sources, compare, same_value
from phase_evidence import EvidenceError, canonical, digest, read_private, require
from tools.registry.reference_resolver import MaterialError

HASH = re.compile(r"[a-f0-9]{64}")
EXPERIMENT = re.compile(r"[a-z0-9_-]{3,64}")


def read_result(approval: dict, repository: Path, experiment: Path, expected_result_sha256: str) -> dict:
    """受信账本交接 → 原四组输入/输出 → 独立比较 → 最小审查材料。

    操作员独立登记的结果文件摘要锚定原 subject 与四份观察。每次读回复核当前 Git
    对象、计划和输出，时序未知的试验不会在读取时触发派发。只保留已选业务值。
    """
    require(EXPERIMENT.fullmatch(experiment.name) and HASH.fullmatch(expected_result_sha256),
            "COMMERCIAL_RESULT_IDENTITY_REQUIRED")
    raw = read_private(experiment / "result.private.json", limit=65_536)
    require(sha256(raw).hexdigest() == expected_result_sha256, "COMMERCIAL_RESULT_ORIGINAL_MISMATCH")
    original = json.loads(raw)
    subject = json.loads(read_private(experiment / "subject.private.json", limit=65_536))
    subject_digest = digest(subject)
    binding, evidence = approval["binding"], original["evidence"]
    require(subject_digest == original["subject_sha256"] and digest(evidence) == original["evidence_sha256"] and
            digest(binding) == approval["binding_digest"] == subject["approved_binding_digest"] and
            subject["schema_version"] == 1 and subject["run_id"] == binding["run_id"] and
            subject["experiment_id"] == experiment.name and re.fullmatch(r"sha256:[a-f0-9]{64}", subject["image"]) and
            HASH.fullmatch(subject["runner_source_sha256"]), "COMMERCIAL_RESULT_BINDING_MISMATCH")
    _, sources = checked_sources(binding, repository)
    plan = binding["plan"]
    inputs = {condition: digest(plan[condition + "_context"]) for condition in CONDITIONS}
    require(sources == subject["sources"] and inputs == subject["inputs"] and
            inputs == {condition: plan[condition + "_context_sha256"] for condition in CONDITIONS},
            "COMMERCIAL_RESULT_SUBJECT_MISMATCH")

    outputs: dict = {side: {} for side in SIDES}
    values, names, owners = [], set(), set()
    assertion, = plan["assertions"]
    selected_field = assertion["field"].removeprefix("decision.")
    for side in SIDES:
        for condition in CONDITIONS:
            key = side + "-" + condition
            record = json.loads(read_private(experiment / (key + "-dispatch.private.json"), limit=16_384))
            name, owner = record["container"], record["owner"]
            require(re.fullmatch(r"egap-commercial-[a-f0-9]{20}", name) and name not in names and
                    re.fullmatch(r"[a-f0-9]{32}", owner) and record["subject_sha256"] == subject_digest and
                    record["input_sha256"] == inputs[condition], "COMMERCIAL_RESULT_DISPATCH_MISMATCH")
            names.add(name)
            owners.add(owner)
            receipt = json.loads(read_private(experiment / (key + "-observation.private.json"), limit=262_144))
            output = validate_result(receipt["observed_output"])["decision"]
            require(digest(output) == receipt["observation_sha256"] == evidence["observation_sha256"][side][condition],
                    "COMMERCIAL_RESULT_OBSERVATION_MISMATCH")
            outputs[side][condition] = output
            values.append({"side": side, "condition": condition, "commit": sources[side]["commit"],
                           "input_sha256": inputs[condition], "original_output_sha256": receipt["observation_sha256"],
                           "observed_value": output[selected_field]})
    assessment = compare(plan, outputs, binding["normative_assertion"], binding.get("control_comparisons"))
    require(len(owners) == 1 and evidence["assessment"] == assessment and evidence["scope"] == "ISOLATED_REGISTERED_COMPONENT" and
            evidence["status"] == "COMMERCIAL_COMPONENT_OBSERVED" and all(evidence[key] is False for key in
                ("native_business_executed", "current_candidate_coverage_updated", "final_eligible", "release_authorized")),
            "COMMERCIAL_RESULT_CONCLUSION_MISMATCH")
    projection = {"schema_version": 1, "status": "CURRENT_COMPONENT_RESULT_RECONSTRUCTED", "experiment_id": experiment.name,
            "parent_run_id": binding["run_id"], "parent_bundle_digest": binding["bundle_digest"],
            "baseline_sha": binding["baseline_sha"], "candidate_sha": binding["candidate_sha"],
            "accepted_draft_digest": binding["draft_digest"], "accepted_binding_sha256": approval["binding_digest"],
            "subject_sha256": subject_digest, "evidence_sha256": original["evidence_sha256"],
            "original_result_sha256": expected_result_sha256, "scope": evidence["scope"],
            "assertion": assertion, "rule_binding": binding["normative_assertion"], "observations": values, "assessment": assessment,
            "forecast": {"primary_baseline": plan["change_relation"]["expected_baseline"][assertion["observation_ref"]],
                         "primary_candidate": plan["change_relation"]["expected_candidate"][assertion["observation_ref"]],
                         "control_comparisons": binding.get("control_comparisons")},
            "native_business_executed": False, "current_candidate_coverage": [], "final_eligible": False, "release_authorized": False}
    controls = binding.get("control_forecasts")
    if controls is not None:
        require(isinstance(controls, dict) and set(controls) == set(SIDES), "COMMERCIAL_RESULT_CONTROL_FORECAST_MISMATCH")
        # 已结算原件的摘要不变。独立回读逐边比较原预测与实际对照，防止只看关系掩盖两侧同时猜错。
        projection["forecast"]["control_values"] = controls
        projection["assessment"] = {**assessment, "control_values_matched": {
            side: same_value(outputs[side]["control"][selected_field], controls[side]) for side in SIDES
        }}
    # MCP 的单次 READ 窗口上界为 16 KiB，给传输与原件字段留出空间。
    require(len(canonical(projection)) <= 12_288, "COMMERCIAL_RESULT_PROJECTION_LIMIT")
    return projection


def main() -> None:
    """读取 CLI 与 Runner 使用同一实时账本。路径和预期结果摘要来自操作员，模型只能读重建材料。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ledger-dsn-file", type=Path, required=True)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--expected-baseline", required=True)
    parser.add_argument("--expected-candidate", required=True)
    parser.add_argument("--expected-bundle-digest", required=True)
    parser.add_argument("--repository", type=Path, required=True)
    parser.add_argument("--experiment", required=True)
    parser.add_argument("--expected-result-sha256", required=True)
    args = parser.parse_args()
    folder = ROOT / "artifacts/commercial-component-experiments"
    require(EXPERIMENT.fullmatch(args.experiment) and HASH.fullmatch(args.expected_result_sha256) and
            args.repository.is_absolute() and args.repository.resolve() == args.repository and folder.resolve() == folder,
            "COMMERCIAL_RESULT_INSTALLATION_INVALID")
    approval = load_commercial_handoff(args.ledger_dsn_file, args.run_id, args.expected_baseline,
                                       args.expected_candidate, args.expected_bundle_digest)
    print(json.dumps(read_result(approval, args.repository, folder / args.experiment, args.expected_result_sha256),
                     ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except (EvidenceError, MaterialError, KeyError, ValueError, TypeError, OSError, subprocess.SubprocessError) as error:
        print(json.dumps({"status": "COMMERCIAL_RESULT_UNAVAILABLE", "error_code": getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2) from None
