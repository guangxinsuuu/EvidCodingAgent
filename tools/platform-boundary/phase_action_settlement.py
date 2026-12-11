"""从原业务账本补登记许可回执。无法证明已完成时，原 UNKNOWN 保持。"""
from hashlib import sha256
import json
from pathlib import Path

from guarded_phase import step_pool
from phase_evidence import MAX_EVIDENCE_BYTES, digest, read_private, read_snapshot, require
from phase_result_reader import PhasePermitReader
from phase_review import SIDES, experiment_locks


class CompletionReader(PhasePermitReader):
    """许可回读经父类核对角色权限。同一个连接身份读取实验，避免二次加载凭据。"""

    def experiment_snapshot(self, experiment_id):
        return read_snapshot(self._dsn, experiment_id)


def completed_original(ledger, expected, action, directory):
    """验证原请求、候选和结果原件。此入口只处理原执行已结算的双账本崩溃窗口。"""
    experiment = ledger["experiment"]
    identity_fields = ("candidate_sha256", "configuration_sha256", "inputs_sha256")
    basis = experiment["configuration"]
    require(experiment["experiment_id"] == directory.name == expected["experiment_id"] == basis["experiment_id"] and
            basis["candidate"] == experiment["candidate"] and basis["candidate"]["sut_commit"] == expected["candidate_sha"] and
            experiment["configuration_sha256"] == expected["deployment_binding_digest"] and
            all(digest(experiment[key]) == experiment[key + "_sha256"] for key in ("candidate", "configuration", "inputs")),
            "PHASE_SETTLEMENT_EXPERIMENT_CHANGED")
    op = next((row for row in ledger["operations"] if row["operation_key"] == action["operation_key"]), None)
    if op is None or op["status"] != "COMPLETED":
        return None
    descriptor = action["descriptor"]
    require(op["experiment_id"] == directory.name and op["operation_id"] == digest([directory.name, action["operation_key"]]) and
            all(op[key] == experiment[key] for key in identity_fields) and
            (op["kind"], op["effect"]) == (descriptor["kind"], descriptor["effect"]) and
            op["request_sha256"] == descriptor["request_digest"] == digest(op["request"]) and
            isinstance(op["result"], dict) and op["evidence_refs"], "PHASE_SETTLEMENT_OPERATION_CHANGED")
    envelope_fields = (*identity_fields, "experiment_id", "operation_key", "operation_id", "request_sha256")
    witnessed = False
    evidence_bytes = 0
    for ref in op["evidence_refs"]:
        file = Path(ref["path"])
        require(file.parent == directory / "execution-evidence", "PHASE_SETTLEMENT_EVIDENCE_SCOPE_MISMATCH")
        raw = read_private(file)
        evidence_bytes += len(raw)
        require(evidence_bytes <= MAX_EVIDENCE_BYTES and len(raw) == ref["bytes"] and
                sha256(raw).hexdigest() == ref["sha256"], "PHASE_SETTLEMENT_EVIDENCE_CHANGED")
        envelope = json.loads(raw)
        require(envelope["label"] == ref["label"] and all(envelope[key] == op[key] for key in envelope_fields),
                "PHASE_SETTLEMENT_EVIDENCE_OWNER_MISMATCH")
        witnessed |= envelope["label"] == "result" and envelope["payload"] == op["result"]
    require(witnessed, "PHASE_SETTLEMENT_ORIGINAL_RESULT_REQUIRED")
    # 与 GuardedPhaseExecution.step 的完成回执逐字一致，后续正常续跑仍可幂等回放。
    return {"phase_operation_id": op["operation_id"], "result_digest": digest(op["result"]),
            "evidence_refs": op["evidence_refs"]}


def settle_action(controller, permit_id, action_id, *, reader_dsn_file=None):
    """已登记安装 → 原许可 → 精确动作 → 原业务回执 → 同一许可动作完成。

    双方均有派发屏障。只写原许可的结算事件，撤销与 UNKNOWN 历史继续保留。
    GitHub 入口用单独的只读身份核对原许可和实验账本。既有本机入口可继续用原连接。
    不能读取原结果时仍由操作员调查，整个入口不连接候选或执行 QA。
    """
    with experiment_locks(controller.phase):
        snapshot = controller.store.snapshot(permit_id)
        permit = snapshot["permit"]
        binding = permit["binding"]
        require(permit["id"] == permit_id and permit["actor_ref"] == controller.phase["actor_ref"] and
                binding["execution_config_digest"] == controller.config_digest and binding["run_id"] == controller.phase["run_id"] and
                binding.get("qa_profile", "saas-phase-v1") == "saas-phase-v1" and
                permit["binding_digest"] == digest(binding), "PHASE_SETTLEMENT_PERMIT_SCOPE_CHANGED")
        controller.verified_plan(binding, historical=True)
        action = next((row for row in snapshot["actions"] if row["id"] == action_id), None)
        require(action and action["permit_id"] == permit_id and action["purpose"] == "EXECUTE" and
                action["target_id"] is None and action["units"] == 1 and action["status"] in {"DISPATCHED", "UNKNOWN", "COMPLETED"},
                "PHASE_SETTLEMENT_ACTION_SCOPE_CHANGED")
        side = next((name for name in SIDES if binding[name]["experiment_id"] == action["experiment_id"]), None)
        require(side is not None and binding[side]["candidate_sha"] == controller.phase[side + "_sha"], "PHASE_SETTLEMENT_SIDE_CHANGED")
        expected = binding[side]
        descriptor = action["descriptor"]
        require(action["descriptor_digest"] == digest(descriptor) and descriptor["basis_digest"] == expected["deployment_binding_digest"] and
                action["pool"] == step_pool(action["operation_key"], descriptor["kind"], descriptor["effect"]),
                "PHASE_SETTLEMENT_DESCRIPTOR_CHANGED")
        directory = Path(controller.phase[side]["directory"])
        writer_file = Path(controller.phase["experiment_dsn_file"])
        if reader_dsn_file is not None:
            require(reader_dsn_file.is_absolute() and reader_dsn_file != writer_file, "PHASE_SETTLEMENT_DISTINCT_READER_REQUIRED")
            reader = CompletionReader(reader_dsn_file)
            observed = reader.snapshot(permit_id)
            require(observed["permit"] == permit and action in observed["actions"], "PHASE_SETTLEMENT_READER_SCOPE_CHANGED")
            original = reader.experiment_snapshot(expected["experiment_id"])
        else:
            dsn = read_private(writer_file, limit=16384).decode().strip()
            original = read_snapshot(dsn, expected["experiment_id"])
        receipt = completed_original(original, expected, action, directory)
        status = "ORIGINAL_RESULT_UNCONFIRMED"
        if receipt:
            # 原令牌与规则资料可能在读取本地原件期间失效。落原回执之前再次核验绑定。
            controller.verified_plan(binding, historical=True)
            controller.store.record_outcome(permit_id, action_id, status="COMPLETED", receipt=receipt)
            status = "ORIGINAL_PHASE_ACTION_SETTLED"
        return {"status": status, "run_id": controller.phase["run_id"], "permit_id": str(permit_id), "action_id": str(action_id),
                "side": side, "operation": action["operation_key"], "permit_state": permit["status"],
                "business_reexecuted": False, "qa_executed": False, "final_eligible": False, "release_authorized": False}
