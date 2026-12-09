#!/usr/bin/env python3
"""已接受的容量计划 → 准入许可 → 同一组 HTTP/Redis 实验与独立验收。"""
from pathlib import Path
import json
import re

from lease_lab_assets import ROOT, digest, read_private, require, within_assets
from queue_capacity_trial import QA, QueueCapacityTrial, main
from registered_lease_trial import SIDES, files_digest
from review_handoff import load_handoff

CAPABILITY = "protocols/verify-agent/capabilities/ml-queue-capacity-plan.v1.json"
ACCEPTANCE = "protocols/verify-agent/assertions/ml-queue-capacity.v1.json"
INSTALLATION = "config/ml-inference-capacity-business-pack.v1.json"
FIELDS = {"schema_version", "trial_config_file", "runtime_dsn_file", "registered_project_file", "plan_binding_digest"}


class RegisteredCapacityTrial(QueueCapacityTrial):
    """复用已验收的 Runner。新增准入只接受准确项目的已结算计划与独立规则。"""

    def __init__(self, path, *, check_images=True):
        self.registered_path = within_assets(path)
        self.registered_bytes = read_private(self.registered_path, limit=16384)
        cfg = json.loads(self.registered_bytes)
        require(isinstance(cfg, dict) and set(cfg) == FIELDS and cfg["schema_version"] == 1 and
                all(Path(cfg[key]).is_absolute() for key in ("trial_config_file", "runtime_dsn_file", "registered_project_file")) and
                re.fullmatch(r"[a-f0-9]{64}", cfg["plan_binding_digest"]), "ML_CAPACITY_REGISTERED_CONFIG_INVALID")
        self.registered = cfg
        self.project = json.loads(read_private(within_assets(cfg["registered_project_file"]), limit=32768))
        self.contract = json.loads((ROOT / CAPABILITY).read_bytes())
        self.assertion = json.loads((ROOT / ACCEPTANCE).read_bytes())
        installed = json.loads((ROOT / INSTALLATION).read_bytes())["binding"]
        require(self.project["product_id"] == "ml-inference" and self.project["business_pack"] == installed and
                installed["acceptance"]["publisher_ref"] == QA, "ML_CAPACITY_REGISTERED_PACK_MISMATCH")
        super().__init__(cfg["trial_config_file"], check_images=check_images)
        self.current()
        # 旧校准仍有自己的许可。登记计划增加独立的配置摘要，不能互相替换执行范围。
        base = self.binding
        self.binding = {**base, "plan_binding_digest": cfg["plan_binding_digest"],
                        "execution_config_digest": digest({"trial": base["execution_config_digest"], "registration": cfg}),
                        "executor_digest": digest({"trial": base["executor_digest"], "registered": files_digest((
                            str(Path(__file__).relative_to(ROOT)), "tools/platform-boundary/review_handoff.py", CAPABILITY))}),
                        "qa_binding_digest": digest({"trial": base["qa_binding_digest"], "policy": files_digest((ACCEPTANCE,))})}

    def current(self):
        """父 Runner 在每次新派发前调用。读取原计划与当前项目范围，模型回执无法取代准入。"""
        super().current()
        cfg = self.registered
        require(read_private(self.registered_path, limit=16384) == self.registered_bytes and
                json.loads(read_private(within_assets(cfg["registered_project_file"]), limit=32768)) == self.project,
                "ML_CAPACITY_REGISTERED_CONFIG_CHANGED")
        handoff = load_handoff(Path(cfg["runtime_dsn_file"]), self.binding["run_id"], self.bases["baseline"]["commit"],
                               self.bases["candidate"]["commit"], registered_local_project=self.project)
        accepted = handoff["binding"]
        plan = accepted["plan"]
        require(handoff["scope"] == "REGISTERED_LOCAL_LEDGER_HANDOFF" and handoff["execution_authorized"] is False and
                handoff["binding_digest"] == cfg["plan_binding_digest"] == digest(accepted) and
                accepted["registered_task"]["business_pack"] == self.project["business_pack"] and
                all(accepted["product_binding"][side]["tree"] == self.bases[side]["tree"] for side in SIDES),
                "ML_CAPACITY_REGISTERED_PLAN_IDENTITY_CHANGED")
        contract, assertion = self.contract, self.assertion
        require(accepted["contract_digest"] == plan["contract_digest"] == digest(contract) and
                plan["requirement_ref"] == assertion["requirement_ref"] and plan["stages"] == contract["stages"] and
                plan["fixture_digest"] == digest(contract["fixture"]) and plan["estimated_cost"] == contract["cost"] and
                plan["main_case"] == assertion["main_case"] and plan["control_case"] == assertion["control_case"] and
                plan["observation_field"] == assertion["observation_field"] and plan["expected_value"] == assertion["expected_value"] and
                plan["normative_assertion"]["policy_digest"] == digest(assertion) and plan["dispatch_qualified"] is False,
                "ML_CAPACITY_REGISTERED_CONTRACT_CHANGED")


if __name__ == "__main__":
    try:
        main(RegisteredCapacityTrial)
    except Exception as error:
        print(json.dumps({"status": "ML_CAPACITY_REGISTERED_UNAVAILABLE",
                          "code": getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2) from None
