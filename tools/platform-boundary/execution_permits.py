"""本地实验许可账本：预留 → 派发屏障 → 回执；撤销不能抹掉在途事实。

受信执行适配器使用本模块，Agent 不持数据库凭据，也不能直接签发许可。
admit 的 binding 必须由调用者经过当前计划、来源 ACL、B/C 实物预检构造。
本模块负责并发、额度与撤销，不把任意 JSON 或操作员身份当作企业批准。
"""
from __future__ import annotations

import re
from uuid import UUID, uuid4

import psycopg
from psycopg import sql
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from phase_evidence import digest

POOLS = {"product_requests", "source_steps", "observations", "reconciliation", "qa_checks"}
QA_READINESS = {"saas-phase-v1": ("late_usage.observe.old", "post_claim_usage.observe.old"),
                "ml-lease-v1": ("ml.observe.pair",)}


class PermitError(RuntimeError):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def require(condition, code):
    if not condition:
        raise PermitError(code)


class ExecutionPermits:
    """仅作用于固定实验对象；任何在途/未知调用都不返还预算或产生重发资格。

    同一许可行锁串行结算，网络操作在事务外进行。begin_dispatch 是许可的
    线性化点：此前撤销阻止派发，此后属于在途操作，必须保留回执或显式对账。
    这不是数据库与网络的原子事务，也不承诺远端 exactly-once。
    """
    def __init__(self, dsn, *, schema="phase_review_permits"):
        require(re.fullmatch(r"phase_review_permits(?:_test_[a-f0-9]{12})?", schema or ""), "PERMIT_SCHEMA_INVALID")
        self.dsn, self.schema = dsn, schema
        with self.connect() as conn:
            conn.execute("SELECT pg_advisory_xact_lock(671894239)")
            conn.execute(self.q("CREATE SCHEMA IF NOT EXISTS {s}"))
            conn.execute(self.q("""CREATE TABLE IF NOT EXISTS {s}.permits (
              id uuid PRIMARY KEY, binding jsonb NOT NULL, binding_digest text NOT NULL UNIQUE,
              actor_ref text NOT NULL, status text NOT NULL, limits jsonb NOT NULL, used jsonb NOT NULL,
              expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
              CREATE TABLE IF NOT EXISTS {s}.scopes (
              experiment_id text PRIMARY KEY, permit_id uuid NOT NULL REFERENCES {s}.permits(id));
              CREATE TABLE IF NOT EXISTS {s}.actions (
              id uuid PRIMARY KEY, permit_id uuid NOT NULL REFERENCES {s}.permits(id),
              experiment_id text NOT NULL, operation_key text NOT NULL, descriptor jsonb NOT NULL,
              descriptor_digest text NOT NULL, pool text NOT NULL, units integer NOT NULL,
              purpose text NOT NULL, target_id uuid, status text NOT NULL, receipt jsonb, unknown_receipt jsonb,
              UNIQUE(permit_id,experiment_id,operation_key));
              ALTER TABLE {s}.actions ADD COLUMN IF NOT EXISTS unknown_receipt jsonb;
              CREATE TABLE IF NOT EXISTS {s}.events (
              seq bigserial PRIMARY KEY, permit_id uuid NOT NULL REFERENCES {s}.permits(id),
              action_id uuid, kind text NOT NULL, detail jsonb NOT NULL,
              created_at timestamptz NOT NULL DEFAULT now());"""))

    def connect(self):
        return psycopg.connect(self.dsn, row_factory=dict_row, connect_timeout=5,
                               application_name="egap_phase_execution_permit")

    def q(self, query):
        return sql.SQL(query).format(s=sql.Identifier(self.schema))

    def event(self, conn, permit_id, kind, detail, action_id=None):
        conn.execute(self.q("INSERT INTO {s}.events(permit_id,action_id,kind,detail) VALUES(%s,%s,%s,%s)"),
                     (permit_id, action_id, kind, Jsonb(detail)))

    def admit(self, binding, *, actor_ref, limits, ttl_seconds):
        """受信准入完成后一次登记；准确实验对象不能被另一个许可重复占用。

        幂等重放不会延长有效期、提高预算或复活已撤销的许可。binding 内不接受
        URL/命令；具体外部端口和凭据由执行适配器根据已登记部署加载。
        """
        require(re.fullmatch(r"lab:[A-Za-z0-9_.-]{1,64}", actor_ref or ""), "PERMIT_LOCAL_ACTOR_REQUIRED")
        require(type(ttl_seconds) is int and 1 <= ttl_seconds <= 14400, "PERMIT_TTL_INVALID")
        require(set(limits) == POOLS and all(type(v) is int and 0 <= v <= 1000 for v in limits.values())
                and limits["reconciliation"] > 0 and limits["qa_checks"] >= 2, "PERMIT_LIMITS_INVALID")
        keys = {"run_id", "plan_binding_digest", "baseline", "candidate", "qa_binding_digest", "executor_digest", "execution_config_digest"}
        require(set(binding) in (keys, keys | {"qa_profile"}), "PERMIT_BINDING_INVALID")
        qa_profile = binding.get("qa_profile", "saas-phase-v1")
        require(isinstance(qa_profile, str) and qa_profile in QA_READINESS, "PERMIT_QA_PROFILE_INVALID")
        try:
            UUID(binding["run_id"])
        except (ValueError, TypeError, AttributeError):
            raise PermitError("PERMIT_RUN_ID_INVALID") from None
        require(all(re.fullmatch(r"[a-f0-9]{64}", binding[k] or "") for k in ("plan_binding_digest", "qa_binding_digest", "executor_digest", "execution_config_digest")), "PERMIT_DIGEST_INVALID")
        for side in ("baseline", "candidate"):
            value = binding[side]
            require(set(value) == {"experiment_id", "candidate_sha", "deployment_binding_digest", "model_call_cap"} and
                    re.fullmatch(r"[a-z0-9_-]{3,40}", value["experiment_id"] or "") and
                    re.fullmatch(r"[a-f0-9]{40}", value["candidate_sha"] or "") and
                    re.fullmatch(r"[a-f0-9]{64}", value["deployment_binding_digest"] or "") and
                    type(value["model_call_cap"]) is int and 1 <= value["model_call_cap"] <= 12, "PERMIT_SIDE_INVALID")
        experiments = [binding[side]["experiment_id"] for side in ("baseline", "candidate")]
        require(len(set(experiments)) == 2, "PERMIT_FRESH_SEPARATE_EXPERIMENTS_REQUIRED")
        fingerprint = digest(binding)
        with self.connect() as conn:
            # 准入量小；固定锁同时保护不同 binding 争用同一实验对象的唯一性。
            conn.execute("SELECT pg_advisory_xact_lock(671894241)")
            existing = conn.execute(self.q("SELECT * FROM {s}.permits WHERE binding_digest=%s"), (fingerprint,)).fetchone()
            if existing:
                require(existing["binding"] == binding and existing["limits"] == limits and existing["actor_ref"] == actor_ref,
                        "PERMIT_ADMISSION_IDENTITY_CONFLICT")
                return existing
            occupied = conn.execute(self.q("SELECT experiment_id FROM {s}.scopes WHERE experiment_id=ANY(%s)"), (experiments,)).fetchall()
            require(not occupied, "PERMIT_EXPERIMENT_ALREADY_ASSIGNED")
            permit_id = uuid4()
            row = conn.execute(self.q("INSERT INTO {s}.permits(id,binding,binding_digest,actor_ref,status,limits,used,expires_at) "
                "VALUES(%s,%s,%s,%s,'ACTIVE',%s,%s,now()+%s*interval '1 second') RETURNING *"),
                (permit_id, Jsonb(binding), fingerprint, actor_ref, Jsonb(limits), Jsonb(dict.fromkeys(POOLS, 0)), ttl_seconds)).fetchone()
            for experiment in experiments:
                conn.execute(self.q("INSERT INTO {s}.scopes(experiment_id,permit_id) VALUES(%s,%s)"), (experiment, permit_id))
            self.event(conn, permit_id, "ADMITTED", {"binding_digest": fingerprint, "actor_ref": actor_ref})
            return row

    def locked(self, conn, permit_id):
        row = conn.execute(self.q("SELECT *,clock_timestamp() >= expires_at AS expired FROM {s}.permits WHERE id=%s FOR UPDATE"), (permit_id,)).fetchone()
        require(row is not None, "PERMIT_NOT_FOUND")
        return row

    def reserve(self, permit_id, experiment_id, operation_key, *, descriptor, pool, units=1, reconcile_target=None):
        """持久预留先于派发。停止后的对账只可引用本许可已经在途/未知的原动作。

        reconciliation 池不借给普通操作；其回调只读由受信适配器强制，本账本
        不会根据模型自称 READ 就授予任意工具。预留后的取消也保留占用，防止循环刷额度。
        """
        require(isinstance(descriptor, dict) and 0 < len(descriptor) <= 20 and len(str(descriptor)) <= 16384, "PERMIT_DESCRIPTOR_INVALID")
        require(re.fullmatch(r"[A-Za-z0-9_.:-]{1,160}", operation_key or "") and pool in POOLS and
                type(units) is int and 1 <= units <= 1000, "PERMIT_RESERVATION_INVALID")
        purpose = "RECONCILE" if reconcile_target is not None else "VERIFY" if pool == "qa_checks" else "EXECUTE"
        require((pool == "reconciliation") == (purpose == "RECONCILE"), "PERMIT_POOL_NOT_BORROWABLE")
        require(purpose != "RECONCILE" or descriptor.get("method") in {"GET", "HEAD", "SELECT"},
                "PERMIT_RECONCILIATION_MUST_BE_READ_ONLY")
        require(purpose != "VERIFY" or (operation_key == "verify.qa" and units == 1 and
                descriptor.get("kind") == "INDEPENDENT_PHASE_QA" and descriptor.get("method") == "READ_ONLY_CHECKER" and
                re.fullmatch(r"[a-f0-9]{64}", descriptor.get("input_digest", "")) and
                re.fullmatch(r"[a-f0-9]{32}", descriptor.get("attempt_id", ""))), "PERMIT_QA_DESCRIPTOR_INVALID")
        if reconcile_target is not None:
            try:
                reconcile_target = UUID(str(reconcile_target))
            except (ValueError, TypeError, AttributeError):
                raise PermitError("PERMIT_RECONCILIATION_TARGET_INVALID") from None
        with self.connect() as conn:
            permit = self.locked(conn, permit_id)
            require(experiment_id in {permit["binding"][side]["experiment_id"] for side in ("baseline", "candidate")}, "PERMIT_EXPERIMENT_MISMATCH")
            if purpose == "EXECUTE":
                require(permit["status"] == "ACTIVE" and not permit["expired"], "PERMIT_NOT_ACTIVE")
            elif purpose == "RECONCILE":
                target = conn.execute(self.q("SELECT * FROM {s}.actions WHERE id=%s AND permit_id=%s"), (reconcile_target, permit_id)).fetchone()
                require(target is not None and target["purpose"] == "EXECUTE" and target["experiment_id"] == experiment_id and
                        target["status"] in {"DISPATCHED", "UNKNOWN"}, "PERMIT_RECONCILIATION_TARGET_INVALID")
            else:
                # 只检查已经完成阶段的原件，不产生新的业务副作用；即使探索额度耗尽、
                # 许可过期/撤销，单独预留的两次 QA 仍可有界结算，不能借给普通动作。
                require(descriptor.get("qa_binding_digest") == permit["binding"]["qa_binding_digest"], "PERMIT_QA_IDENTITY_CHANGED")
                keys = QA_READINESS[permit["binding"].get("qa_profile", "saas-phase-v1")]
                ready = conn.execute(self.q("SELECT operation_key FROM {s}.actions WHERE permit_id=%s AND experiment_id=%s "
                    "AND purpose='EXECUTE' AND status='COMPLETED' AND pool='observations' AND operation_key=ANY(%s)"),
                    (permit_id, experiment_id, list(keys))).fetchall()
                require(len(ready) == len(keys), "PERMIT_QA_PHASES_INCOMPLETE")
            existing = conn.execute(self.q("SELECT * FROM {s}.actions WHERE permit_id=%s AND experiment_id=%s AND operation_key=%s"),
                                    (permit_id, experiment_id, operation_key)).fetchone()
            if existing:
                require(existing["descriptor_digest"] == digest(descriptor) and existing["descriptor"] == descriptor and
                        existing["pool"] == pool and existing["units"] == units and existing["target_id"] == reconcile_target,
                        "PERMIT_ACTION_IDENTITY_CONFLICT")
                return existing
            used = dict(permit["used"])
            require(used[pool] + units <= permit["limits"][pool], "PERMIT_BUDGET_EXHAUSTED")
            used[pool] += units
            action = conn.execute(self.q("INSERT INTO {s}.actions(id,permit_id,experiment_id,operation_key,descriptor,descriptor_digest,pool,units,purpose,target_id,status) "
                "VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,'RESERVED') RETURNING *"),
                (uuid4(), permit_id, experiment_id, operation_key, Jsonb(descriptor), digest(descriptor), pool, units, purpose, reconcile_target)).fetchone()
            conn.execute(self.q("UPDATE {s}.permits SET used=%s WHERE id=%s"), (Jsonb(used), permit_id))
            self.event(conn, permit_id, "RESERVED", {"pool": pool, "units": units, "purpose": purpose}, action["id"])
            return action

    def begin_dispatch(self, permit_id, action_id):
        """外部动作前的最后许可屏障；相同动作不能再次进入 DISPATCHED。

        无权派发时先提交 CANCELLED 再抛稳定错误，避免异常回滚把已取消动作复活。
        阶段适配器必须紧接此返回执行一次受控操作，异常保留 UNKNOWN 并查询原操作。
        """
        denied = False
        with self.connect() as conn:
            permit = self.locked(conn, permit_id)
            action = conn.execute(self.q("SELECT * FROM {s}.actions WHERE id=%s AND permit_id=%s FOR UPDATE"), (action_id, permit_id)).fetchone()
            require(action is not None, "PERMIT_ACTION_NOT_FOUND")
            require(action["status"] == "RESERVED", "PERMIT_ACTION_NOT_DISPATCHABLE")
            denied = action["purpose"] == "EXECUTE" and (permit["status"] != "ACTIVE" or permit["expired"])
            status = "CANCELLED" if denied else "DISPATCHED"
            conn.execute(self.q("UPDATE {s}.actions SET status=%s WHERE id=%s"), (status, action_id))
            self.event(conn, permit_id, status, {"purpose": action["purpose"]}, action_id)
        require(not denied, "PERMIT_REVOKED_BEFORE_DISPATCH")

    def record_outcome(self, permit_id, action_id, *, status, receipt):
        """允许撤销后的迟到回执；不能降级完成结果或给未知动作换身份重发。"""
        require(status in {"COMPLETED", "UNKNOWN"} and isinstance(receipt, dict) and len(str(receipt)) <= 32768, "PERMIT_OUTCOME_INVALID")
        with self.connect() as conn:
            self.locked(conn, permit_id)
            action = conn.execute(self.q("SELECT * FROM {s}.actions WHERE id=%s AND permit_id=%s FOR UPDATE"), (action_id, permit_id)).fetchone()
            require(action is not None, "PERMIT_ACTION_NOT_FOUND")
            if action["status"] == "COMPLETED":
                require(status == "COMPLETED" and action["receipt"] == receipt, "PERMIT_RECEIPT_CONFLICT")
                return action
            require(action["status"] in {"DISPATCHED", "UNKNOWN"}, "PERMIT_ACTION_NOT_IN_FLIGHT")
            row = conn.execute(self.q("UPDATE {s}.actions SET status=%s,receipt=%s,unknown_receipt="
                "CASE WHEN %s='UNKNOWN' THEN COALESCE(unknown_receipt,%s) ELSE unknown_receipt END WHERE id=%s RETURNING *"),
                (status, Jsonb(receipt), status, Jsonb(receipt), action_id)).fetchone()
            self.event(conn, permit_id, status, {"receipt_digest": digest(receipt), "receipt": receipt}, action_id)
            return row

    def revoke(self, permit_id, *, actor_ref):
        """撤销尚未派发的动作；在途/UNKNOWN 原样保留，对账池仍然有界可用。"""
        require(re.fullmatch(r"lab:[A-Za-z0-9_.-]{1,64}", actor_ref or ""), "PERMIT_LOCAL_ACTOR_REQUIRED")
        with self.connect() as conn:
            permit = self.locked(conn, permit_id)
            if permit["status"] == "REVOKED":
                return
            conn.execute(self.q("UPDATE {s}.permits SET status='REVOKED' WHERE id=%s"), (permit_id,))
            cancelled = conn.execute(self.q("UPDATE {s}.actions SET status='CANCELLED' WHERE permit_id=%s AND status='RESERVED' AND purpose='EXECUTE' RETURNING id"), (permit_id,)).fetchall()
            self.event(conn, permit_id, "REVOKED", {"actor_ref": actor_ref, "cancelled_actions": [str(row["id"]) for row in cancelled]})

    def snapshot(self, permit_id):
        """只读投影不造成恢复派发；保留消耗、在途身份和全部审计事件。"""
        with self.connect() as conn:
            conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            permit = conn.execute(self.q("SELECT * FROM {s}.permits WHERE id=%s"), (permit_id,)).fetchone()
            require(permit is not None, "PERMIT_NOT_FOUND")
            actions = conn.execute(self.q("SELECT * FROM {s}.actions WHERE permit_id=%s ORDER BY operation_key"), (permit_id,)).fetchall()
            events = conn.execute(self.q("SELECT * FROM {s}.events WHERE permit_id=%s ORDER BY seq"), (permit_id,)).fetchall()
            return {"permit": permit, "actions": actions, "events": events}

    def find_binding(self, binding):
        """只读查找准确准入身份；供恢复入口区分首次准入与已有许可，绝不续租。"""
        with self.connect() as conn:
            conn.execute("SET TRANSACTION READ ONLY")
            return conn.execute(self.q("SELECT * FROM {s}.permits WHERE binding_digest=%s"), (digest(binding),)).fetchone()

    def action(self, permit_id, experiment_id, operation_key):
        """仅查原许可动作；不存在即返回 None，查询不隐式预留或恢复。"""
        with self.connect() as conn:
            conn.execute("SET TRANSACTION READ ONLY")
            return conn.execute(self.q("SELECT * FROM {s}.actions WHERE permit_id=%s AND experiment_id=%s AND operation_key=%s"),
                                (permit_id, experiment_id, operation_key)).fetchone()
