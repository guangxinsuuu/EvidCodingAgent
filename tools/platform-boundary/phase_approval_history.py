"""已结算的 QA 计划仍能按原适配器摘要重验。此表不参与执行许可签发。"""
from phase_evidence import digest, require


# 只登记经书面 QA 和真实原件验证过的完整适配器组合。
_ADAPTER_HISTORY = {
    # 受理已接受计划的构建可读原始 STOP 草案。映射只用于重建旧许可引用。
    "4e56b78176fcfdfba6f0ef63f3c58d37e8c4fefb707391121a13b0cd5456e5bb": (
        "944c62dc6541cbcfaa31e6b4d78807c734f1779119502b1d6536c481c2491616",
    ),
    "1e270890e2aa5ca57a088b07e141466d2a76b408a21d01b076d4f8d42aa877f5": (
        "4e56b78176fcfdfba6f0ef63f3c58d37e8c4fefb707391121a13b0cd5456e5bb",
        "944c62dc6541cbcfaa31e6b4d78807c734f1779119502b1d6536c481c2491616",
    ),
}


def verify_phase_approval_binding(expected, handoff, *, historical):
    """新操作要求当前适配器。历史读取允许重建同一原决定的旧摘要。"""
    if handoff["binding_digest"] == expected:
        return handoff
    require(historical, "QA_PHASE_EXECUTION_BASIS_CHANGED")
    approval = handoff.get("approval", {})
    draft = approval.get("binding", {}).get("draft", {})
    # 旧适配器只接收 STOP 的留存草案。不能用该版本身份解释新的接受回执。
    require(approval.get("handoff_scope") == "HISTORICAL_OWNED_RESULTS_ONLY" and
            draft.get("stop_operation_id") and not draft.get("accepted_operation_id"),
            "QA_PHASE_EXECUTION_BASIS_CHANGED")
    for adapter in _ADAPTER_HISTORY.get(handoff.get("adapter_digest"), ()):
        if digest({"authority": approval.get("binding_digest"), "adapter": adapter}) == expected:
            return {**handoff, "adapter_digest": adapter, "binding_digest": expected}
    require(False, "QA_PHASE_EXECUTION_BASIS_CHANGED")
