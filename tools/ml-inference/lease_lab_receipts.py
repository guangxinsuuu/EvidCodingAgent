"""受信阶段回调 → 共享许可账本 → 原始回执。"""
from __future__ import annotations

import json

from lease_lab_assets import digest, private_create, read_private, require

STAGES = {
    "ml.prepare": ("source_steps", "LOCAL_RESOURCE_PREPARE"),
    "ml.submit.original": ("product_requests", "POST"),
    "ml.abandon": ("source_steps", "LOCAL_WORKER_CLAIM_AND_EXIT"),
    "ml.witness": ("observations", "GET"),
    "ml.worker.start": ("source_steps", "LOCAL_WORKER_START"),
    "ml.submit.control": ("product_requests", "POST"),
    "ml.observe.pair": ("observations", "GET"),
}


def read_step(folder, action, *, verify_settlement=True):
    """从原件重建绑定。附加标记或另一侧同名文件都无法替代该动作。"""
    raw = read_private(folder / (action["operation_key"] + ".private.json"), limit=24576)
    value = json.loads(raw)
    require(value == {
        "permit_id": str(action["permit_id"]), "action_id": str(action["id"]),
        "experiment_id": action["experiment_id"], "operation_key": action["operation_key"],
        "descriptor_digest": action["descriptor_digest"], "result": value.get("result"),
    } and isinstance(value.get("result"), dict), "ML_PHASE_RECEIPT_IDENTITY_MISMATCH")
    if verify_settlement:
        require(action["status"] == "COMPLETED" and action["receipt"] == {"source_digest": digest(value)},
                "ML_PHASE_RECEIPT_NOT_SETTLED")
    return value


class LeaseLabDispatch:
    """共享许可保护每次业务副作用。UNKNOWN 只允许读取已写原件对账。"""

    def __init__(self, store, permit_id, scope, folder, fresh_plan, basis_digest):
        self.store, self.permit_id, self.scope = store, permit_id, scope
        self.folder, self.fresh_plan, self.basis_digest = folder, fresh_plan, basis_digest

    def _reconcile(self, action):
        value = read_step(self.folder, action, verify_settlement=False)
        receipt = {"source_digest": digest(value)}
        key = "ml.reconcile." + action["operation_key"]
        observed = self.store.action(self.permit_id, self.scope, key)
        if observed is None:
            observed = self.store.reserve(self.permit_id, self.scope, key, pool="reconciliation",
                                          reconcile_target=action["id"], descriptor={"method": "GET", **receipt})
        require(observed["target_id"] == action["id"] and observed["descriptor"] == {"method": "GET", **receipt},
                "ML_PHASE_RECONCILIATION_BINDING_CHANGED")
        if observed["status"] == "RESERVED":
            self.store.begin_dispatch(self.permit_id, observed["id"])
        # GET 只核对已保存的原件，即使上一进程在这里退出也不触发产品操作。
        self.store.record_outcome(self.permit_id, observed["id"], status="COMPLETED", receipt=receipt)
        self.store.record_outcome(self.permit_id, action["id"], status="COMPLETED", receipt=receipt)
        return value["result"]

    def step(self, key, parameters, callback):
        pool, method = STAGES[key]
        descriptor = {"method": method, "basis_digest": self.basis_digest, "input_digest": digest(parameters)}
        action = self.store.action(self.permit_id, self.scope, key)
        if action is not None:
            require(action["descriptor"] == descriptor and action["descriptor_digest"] == digest(descriptor),
                    "ML_PHASE_REPLAY_BINDING_CHANGED")
            if action["status"] == "COMPLETED":
                return read_step(self.folder, action)["result"]
            if action["status"] in {"DISPATCHED", "UNKNOWN"}:
                require((self.folder / (key + ".private.json")).is_file(), "ML_PHASE_NEEDS_ORIGINAL_RECONCILIATION")
                return self._reconcile(action)
        action = self.store.reserve(self.permit_id, self.scope, key, descriptor=descriptor, pool=pool)
        self.fresh_plan()
        self.store.begin_dispatch(self.permit_id, action["id"])
        try:
            result = callback()
            require(isinstance(result, dict), "ML_PHASE_CALLBACK_RESULT_INVALID")
            value = {"permit_id": str(self.permit_id), "action_id": str(action["id"]), "experiment_id": self.scope,
                     "operation_key": key, "descriptor_digest": action["descriptor_digest"], "result": result}
            private_create(self.folder / (key + ".private.json"), value)
        except BaseException:
            self.store.record_outcome(self.permit_id, action["id"], status="UNKNOWN",
                                      receipt={"reason": "ML_PHASE_ORIGINAL_RESULT_UNCONFIRMED"})
            raise
        self.store.record_outcome(self.permit_id, action["id"], status="COMPLETED", receipt={"source_digest": digest(value)})
        return result
