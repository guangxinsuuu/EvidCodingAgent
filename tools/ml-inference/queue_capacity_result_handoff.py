#!/usr/bin/env python3
"""受信 MCP 读取入口。使用现有许可、原生容量对照和独立 QA，重建配对证据。"""
from pathlib import Path
from uuid import UUID
import argparse
import json
import sys

from lease_lab_assets import ARTIFACTS, ROOT, digest, read_private, require, within_assets
from lease_lab_receipts import STAGES, read_step
from lease_result_handoff import completed_qa, read_completed_operations
from phase_result_handoff import compare_observations
from queue_capacity_oracle import OBSERVATIONS, assess_capacity
from queue_capacity_trial import ACTOR, CONFIG as TRIAL_FIELDS, PROBE, QA
from registered_queue_capacity_trial import ACCEPTANCE, CAPABILITY, FIELDS as REGISTERED_FIELDS, INSTALLATION, SIDES, files_digest
from review_handoff import load_handoff

RESULT_PROFILE = "ml-queue-capacity-v1"
FAILED_CHECK = "bounded_queue_admission"
CONFIG = {"schema_version", "registered_trial_config_file", "permit_reader_dsn_file"}


def check_authority(registered, trial, permit):
    """重新绑定同一计划、已安装业务包、派发器及 QA 字节，拒绝移用直接校准的许可。"""
    project = json.loads(read_private(within_assets(registered["registered_project_file"]), limit=32768))
    installed = json.loads((ROOT / INSTALLATION).read_bytes())["binding"]
    require(project["business_pack"] == installed and installed["acceptance"]["publisher_ref"] == QA,
            "ML_CAPACITY_RESULT_PACK_CHANGED")
    accepted = load_handoff(Path(registered["runtime_dsn_file"]), trial["run_id"], trial["baseline_sha"], trial["candidate_sha"],
                            registered_local_project=project)
    review, binding = accepted["binding"], permit["binding"]
    plan = review["plan"]
    assertion = json.loads((ROOT / ACCEPTANCE).read_bytes())
    base_executor = files_digest(("tools/ml-inference/queue_capacity_trial.py",str(PROBE.relative_to(ROOT)),
        "tools/ml-inference/lease_lab_probe.py","tools/ml-inference/lease_lab_assets.py","tools/ml-inference/lease_lab_environment.py",
        "tools/ml-inference/lease_lab_receipts.py","tools/platform-boundary/execution_permits.py"))
    executor = digest({"trial":base_executor,"registered":files_digest(("tools/ml-inference/registered_queue_capacity_trial.py",
        "tools/platform-boundary/review_handoff.py",CAPABILITY))})
    qa = digest({"trial":files_digest(("tools/ml-inference/queue_capacity_trial.py","tools/ml-inference/queue_capacity_oracle.py",
        "tools/ml-inference/lease_lab_qa.py")),"policy":files_digest((ACCEPTANCE,))})
    require(accepted["scope"] == "REGISTERED_LOCAL_LEDGER_HANDOFF" and accepted["execution_authorized"] is False and
            permit["actor_ref"] == ACTOR and permit["binding_digest"] == digest(binding) and
            accepted["binding_digest"] == registered["plan_binding_digest"] == binding["plan_binding_digest"] == digest(review) and
            trial["run_id"] == binding["run_id"] == review["run_id"] and binding["executor_digest"] == executor and
            binding["qa_profile"] == "ml-lease-v1" and binding["qa_binding_digest"] == qa and
            binding["execution_config_digest"] == digest({"trial":digest(trial),"registration":registered}) and
            plan["normative_assertion"]["policy_digest"] == digest(assertion) and
            all(plan[key] == assertion[key] for key in ("requirement_ref","main_case","control_case","observation_field")),
            "ML_CAPACITY_RESULT_AUTHORITY_MISMATCH")
    return review


def side_originals(snapshot, side, trial):
    """用许可中冻结的部署摘要和前后动作哈希核查原件。无需 Docker 或执行库迁移。"""
    permit = snapshot["permit"]
    deployment = permit["binding"][side]
    run_scope = "mc-" + UUID(trial["run_id"]).hex
    scope = run_scope + "-" + side[0]
    require(deployment["experiment_id"] == scope and deployment["candidate_sha"] == trial[side+"_sha"],
            "ML_CAPACITY_RESULT_DEPLOYMENT_CHANGED")
    rows = [row for row in snapshot["actions"] if row["experiment_id"] == scope and row["operation_key"] in OBSERVATIONS]
    require(len(rows) == len(OBSERVATIONS) and {row["operation_key"] for row in rows} == set(OBSERVATIONS),
            "ML_CAPACITY_ORIGINALS_INCOMPLETE")
    folder = within_assets(ARTIFACTS / "queue-capacity-runs" / run_scope / side / "receipts")
    operations, records, previous = {row["operation_key"]:row for row in rows}, {}, {}
    for key in OBSERVATIONS:
        row = operations[key]
        pool, method = STAGES[key]
        descriptor = row["descriptor"]
        require(row["permit_id"] == permit["id"] and row["purpose"] == "EXECUTE" and row["pool"] == pool and
                descriptor["method"] == method and descriptor["basis_digest"] == deployment["deployment_binding_digest"] and
                descriptor["input_digest"] == digest(previous) and row["descriptor_digest"] == digest(descriptor),
                "ML_CAPACITY_ORIGINAL_SCOPE_MISMATCH")
        records[key] = read_step(folder, row)
        previous = records[key]["result"]
    return {"facts":assess_capacity(records),
            "references":{key:{"action_id":row["action_id"],"source_digest":digest(row)} for key,row in records.items()}}


def result_handoff(config_file, permit_id, *, expected_reader=None):
    """当前 Runtime 计划 → 原许可和动作 → 已完成 QA → 四份结果材料所需的原件。

    全程通过只读连接重验。执行后的许可即使已撤回，也能核对既有事实。
    汇总稿和模型预测都无法替代原 PostgreSQL、HTTP、Redis 回执。
    评估器传入已取许可计数的连接文件，用同一份配置同时校验身份和选择连接。
    """
    config = json.loads(read_private(within_assets(config_file), limit=16384))
    require(isinstance(config, dict) and set(config) == CONFIG and config["schema_version"] == 1 and
            all(isinstance(config[key],str) and Path(config[key]).is_absolute()
                for key in ("registered_trial_config_file","permit_reader_dsn_file")),
            "ML_CAPACITY_RESULT_CONFIG_INVALID")
    reader = within_assets(config["permit_reader_dsn_file"])
    if expected_reader is not None:
        require(reader == within_assets(expected_reader), "ML_CAPACITY_RESULT_READER_CHANGED")
    registered = json.loads(read_private(within_assets(config["registered_trial_config_file"]), limit=16384))
    require(isinstance(registered,dict) and set(registered) == REGISTERED_FIELDS and registered["schema_version"] == 1,
            "ML_CAPACITY_RESULT_REGISTERED_CONFIG_INVALID")
    trial = json.loads(read_private(within_assets(registered["trial_config_file"]), limit=16384))
    require(isinstance(trial,dict) and set(trial) == TRIAL_FIELDS and trial["schema_version"] == 1 and
            reader != within_assets(trial["permit_dsn_file"]), "ML_CAPACITY_RESULT_TRIAL_CONFIG_INVALID")
    snapshot = read_completed_operations(reader, permit_id)
    permit = snapshot["permit"]
    require(permit["id"] == permit_id, "ML_CAPACITY_RESULT_PERMIT_CHANGED")
    accepted = check_authority(registered, trial, permit)
    plan, binding = accepted["plan"], permit["binding"]
    evidence = {side:side_originals(snapshot,side,trial) for side in SIDES}
    jobs = [row["facts"][key] for row in evidence.values() for key in ("original_job_id","extra_job_id")
            if row["facts"][key] is not None]
    require(len(jobs) == len(set(jobs)), "ML_CAPACITY_JOBS_REUSED_ACROSS_VERSIONS")
    original_observations = {side:row["facts"]["capacity_preserved"] for side,row in evidence.items()}
    qualified = original_observations["baseline"]
    verdict = ("SCOPED_QUEUE_CAPACITY_PRESERVED" if original_observations["candidate"] else
               "SCOPED_QUEUE_CAPACITY_REGRESSION") if qualified else "QUEUE_CAPACITY_BASELINE_NOT_QUALIFIED"
    results, follow_ups = {}, {}
    for side in SIDES:
        receipt, follow = completed_qa(snapshot, binding[side]["experiment_id"], QA, evidence[side])
        satisfied = original_observations[side] if qualified else None
        failed = satisfied is False
        gaps = [] if qualified else [{"check":FAILED_CHECK,"reason":"BASELINE_AT_CAPACITY_NOT_QUALIFIED"}]
        results[side] = {
            "schema_version":1,"status":"INDEPENDENT_PHASE_RESULT","side":side,"run_id":binding["run_id"],
            "permit_id":str(permit_id),"candidate_sha":binding[side]["candidate_sha"],
            "plan_binding_digest":binding["plan_binding_digest"],"qa_binding_digest":binding["qa_binding_digest"],
            "qa_receipt":receipt,"scoped_result":"INCOMPLETE" if not qualified else
            ("FAIL" if failed else "PASS_SCOPED_DETERMINISTIC_CHECKS"),"gaps":gaps,
            "semantic_quality_status":"NOT_FULLY_EVALUATED","business_reexecuted":False,
            "agent_coverage_updated":False,"final_eligible":False,"release_authorized":False,
            "plan_observations":{
                "status":"OBSERVED" if qualified else "INCOMPLETE","observation_field":plan["observation_field"],
                "actual":{"main":satisfied,"control":True},
                "assertion":{"authority":"VERSION_BOUND_RULE_ASSERTION","obligation_ref":plan["obligation_ref"],
                             "expected":plan["expected_value"],"satisfied":satisfied,"complete_requirement_coverage":False},
            },
        }
        follow_ups[side] = {**follow,"original_ref":"qa:"+receipt["attempt_id"],"output_sha256":receipt["output_sha256"],
            "findings":[],"incomplete_cases":gaps,"failed_checks":[{
                "name":FAILED_CHECK,"stage":"transition","status":"FAIL","label":plan["main_case"]}] if failed else []}
    comparison = compare_observations(plan, results)
    comparison.update(independent_verdict=verdict, observed_capacity_behavior=original_observations)
    body = {
        "schema_version":1,"kind":"PAIRED_PHASE_OBSERVATIONS","result_profile":RESULT_PROFILE,"run_id":binding["run_id"],
        "parent_bundle_digest":accepted["bundle_digest"],"permit_id":str(permit_id),
        "permit_binding_digest":permit["binding_digest"],"plan_binding_digest":binding["plan_binding_digest"],
        "qa_binding_digest":binding["qa_binding_digest"],"baseline_sha":binding["baseline"]["candidate_sha"],
        "candidate_sha":binding["candidate"]["candidate_sha"],"plan":plan,"sides":results,
        "comparison":comparison,"qa_follow_up":follow_ups,"authority":"LOCAL_TRUSTED_CONTROLLER_ORIGINAL_COMPLETIONS",
        "business_reexecuted":False,"agent_coverage_updated":False,"final_eligible":False,"release_authorized":False,
    }
    return {"status":"PHASE_RESULT_HANDOFF_READY","evidence":body,"evidence_digest":digest(body),
            "execution_permission_current_status":permit["status"],"source_access":"REAUTHORIZED_FOR_THIS_READ_ONLY",
            "original_qa_receipts_revalidated":True,"fresh_business_execution":False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--permit-id", required=True, type=UUID)
    options = parser.parse_args()
    print(json.dumps(result_handoff(options.config, options.permit_id), ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"status":"ML_CAPACITY_RESULT_UNAVAILABLE","code":getattr(error,"code",type(error).__name__)}))
        sys.exit(2)
