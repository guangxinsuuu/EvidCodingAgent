"""把撤销/预算屏障接在既有 PhaseExecution 的真实副作用前，不修改旧执行协议。

GuardedPhaseExecution.step → 原 ExperimentLedger → callback 内许可派发屏障 →
原受控端口 → 原账本 COMMITTED → 许可完成。两个账本不假装一个分布式事务；
崩溃留下的差异只能通过查询原子操作来对账，不能重新派发业务来“修复”账本。
"""
from __future__ import annotations

import hashlib
from pathlib import Path
import re

from execution_permits import ExecutionPermits, PermitError, require
from phase_evidence import digest
from phase_runtime import PhaseExecution
from pristine_submit import observe_snapshot
from experiment_ledger import NotSentError


def executor_digest():
    """许可绑定当前受信适配器及其原执行器；代码漂移不能接管在途动作。"""
    root = Path(__file__).resolve().parents[2]
    groups = {
        "tools/platform-boundary": ("guarded_phase.py", "execution_permits.py", "phase_review.py", "phase_verification.py", "phase_result_handoff.py",
            "review_handoff.py", "phase_qa.py", "phase_runtime.py", "phase_experiment.py", "phase_observe.py", "phase_plan.py",
            "phase_evidence.py", "bind_platform.py", "prepare_commercial.py", "pristine_submit.py"),
        "tools/multi-system": ("experiment_ledger.py", "release_seed.py", "business_source.py", "seed.py", "late_usage_observer.py", "release_oracle.py"),
        "tools/product-boundary": ("product.py", "deployment.py", "observe_native.py", "observe_product.py", "model_attachment.py",
            "commercial_attachment.py", "platform_attachment.py"),
        "tools/source-platform": ("client.py", "host.py"),
        "tools/registry": ("product_repository.py", "reference_resolver.py"),
        "protocols/verify-agent/capabilities": ("phase-usage-fixtures.v1.json", "phase-fresh-submit.v1.json"),
    }
    # 不只绑定最外层 wrapper：实际派发、凭据装配、账本和来源客户端也属于受信代码。
    return digest({folder + "/" + name: hashlib.sha256((root / folder / name).read_bytes()).hexdigest()
                   for folder, names in groups.items() for name in names})


def step_pool(key, kind, effect):
    """只接受真实固定阶段的 key/kind/effect 三元组，不给 Agent 任意命令接口。"""
    match = re.fullmatch(r"(late_usage|post_claim_usage)\.(.+)", key or "")
    require(match is not None, "GUARDED_PHASE_STEP_UNKNOWN")
    stage = match.group(2)
    if stage in {"submit", "retry", "reevaluate"} and (kind, effect) == ("PRODUCT_REQUEST", "WRITE"):
        return "product_requests"
    sources = {"dispatch": "SEND_USAGE", "receive": "RECEIVE_USAGE", "reconcile": "RECONCILE_USAGE", "seal": "SEAL_COVERAGE"}
    if stage in sources and (kind, effect) == (sources[stage], "WRITE"):
        return "source_steps"
    if effect == "READ" and ((stage == "initial" and kind == "OBSERVE_INITIAL") or
        (stage == "observe.old" and kind == "READ_OLD_SNAPSHOT") or
        (re.fullmatch(r"observe\.(j1|j2)\.[1-3]", stage) and kind == "OBSERVE_JOB") or
        (re.fullmatch(r"aggregate\.([1-9]|[1-8][0-9]|90)", stage) and kind == "OBSERVE_AGGREGATE")):
        return "observations"
    raise PermitError("GUARDED_PHASE_STEP_NOT_REGISTERED")


class GuardedPhaseExecution(PhaseExecution):
    """由受信控制器注入 fresh_authority；每个动作重读计划/来源，不缓存批准。

    fresh_authority 返回经实时 PG 与来源 ACL 重新核验的 plan binding_digest。
    模型提案不能提供这个回调、连接串、许可或端口；它们不属于工具参数。
    phase_review.py 完成新 B/C 资源预检并注入回调；不能单靠导入或模型 JSON 执行。
    """
    def __init__(self, args, *, permits: ExecutionPermits, permit_id, side, fresh_authority):
        require(side in {"baseline", "candidate"}, "GUARDED_PHASE_SIDE_INVALID")
        self.permits, self.permit_id, self.side, self.fresh_authority = permits, permit_id, side, fresh_authority
        permit = permits.snapshot(permit_id)["permit"]
        self.permit_binding = permit["binding"]
        require(self.permit_binding["executor_digest"] == executor_digest(), "GUARDED_PHASE_EXECUTOR_CHANGED")
        require(fresh_authority() == self.permit_binding["plan_binding_digest"], "GUARDED_PHASE_PLAN_CHANGED")
        require(args.directory.name == self.permit_binding[side]["experiment_id"], "GUARDED_PHASE_EXPERIMENT_MISMATCH")
        super().__init__(args)
        self.check_basis()

    def check_basis(self):
        """计划身份、部署身份与额度上限分别核验；旧工具/配置不能复用许可。"""
        expected = self.permit_binding[self.side]
        require(self.permit_binding["executor_digest"] == executor_digest(), "GUARDED_PHASE_EXECUTOR_CHANGED")
        require(expected["experiment_id"] == self.experiment and expected["candidate_sha"] == self.basis["candidate"]["sut_commit"] and
                expected["deployment_binding_digest"] == digest(self.basis) and
                expected["model_call_cap"] == self.basis["model"]["max_calls"], "GUARDED_PHASE_BASIS_CHANGED")
        require(self.fresh_authority() == self.permit_binding["plan_binding_digest"], "GUARDED_PHASE_PLAN_CHANGED")

    def observe_first_submit(self, key, body):
        """只对首次提交查本次 seed 的实际工单。"""
        label = key.split(".", 1)[0]
        case = next(row for row in self.seed["bindings"]["cases"] if row["label"] == label)
        require(body.get("path") == "/integrations/disputes" and isinstance(body.get("body"), dict) and
                all(body["body"].get(field) == case[field] for field in ("tenant_id", "conversation_id", "invoice_id")),
                "GUARDED_PHASE_FIRST_SUBMIT_SCOPE_MISMATCH")
        return observe_snapshot(self.observer, case)

    def step(self, key, kind, effect, body, callback):
        """复用原操作幂等键；许可检查位于原 callback 内，未派发即可确定拒绝。

        原账本完成后的 replay 不再次消费许可。若进程在原账本 COMMITTED 后、许可
        完成前退出，下次只读原记录便可补齐许可回执。UNKNOWN 不调用业务 callback。
        """
        pool = step_pool(key, kind, effect)
        self.check_basis()
        action = self.permits.action(self.permit_id, self.experiment, key)

        def authorized(dispatch):
            nonlocal action
            try:
                self.check_basis()
                if key.endswith(".submit"):
                    # 原账本只在真实派发 callback 内查空态。完成直接回放，
                    # UNKNOWN 转对账。观察失败时此处仍可确定产品请求未发送。
                    try:
                        observation = self.observe_first_submit(key, body)
                    except Exception:
                        raise NotSentError("GUARDED_PHASE_FIRST_SUBMIT_UNOBSERVED") from None
                    dispatch.record_evidence("first_submit_prerequisite", observation)
                    require(observation["snapshot_present"] is False, "GUARDED_PHASE_FIRST_SUBMIT_SNAPSHOT_EXISTS")
                action = self.permits.reserve(self.permit_id, self.experiment, key,
                    descriptor={"kind": kind, "effect": effect, "request_digest": digest(body), "basis_digest": digest(self.basis)}, pool=pool)
                self.permits.begin_dispatch(self.permit_id, action["id"])
            except PermitError as error:
                # 尚未调用业务端口，原子账本可登记确定未发送；已在途重复派发则仍
                # 必须由原账本 UNKNOWN 阻断，不能通过新许可/新 operation_key 绕开。
                raise NotSentError(error.code) from None
            return callback(dispatch)

        try:
            result = super().step(key, kind, effect, body, authorized)
        except BaseException:
            if action is not None:
                current = self.permits.action(self.permit_id, self.experiment, key)
                if current and current["status"] in {"DISPATCHED", "UNKNOWN"}:
                    self.permits.record_outcome(self.permit_id, current["id"], status="UNKNOWN",
                        receipt={"experiment_id": self.experiment, "operation_key": key, "source": "PHASE_LEDGER_RECONCILIATION_REQUIRED"})
            raise
        action = self.permits.action(self.permit_id, self.experiment, key)
        require(action is not None, "GUARDED_PHASE_ORPHAN_LEDGER_OPERATION")
        original = self.ledger.get_operation(self.experiment, key)
        require(original and original["status"] == "COMPLETED" and original["result"] == result and
                all(self.ledger.verify_evidence(ref) for ref in original["evidence_refs"]), "GUARDED_PHASE_RECEIPT_UNCONFIRMED")
        self.permits.record_outcome(self.permit_id, action["id"], status="COMPLETED", receipt={
            "phase_operation_id": original["operation_id"], "result_digest": digest(result), "evidence_refs": original["evidence_refs"]})
        return result
