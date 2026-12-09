#!/usr/bin/env python3
"""本机容量校准：固定 B/C → 配对许可 → 实际满队列 → 独立 HTTP/Redis 复核。"""
from __future__ import annotations

import argparse
import fcntl
import json
from pathlib import Path
import re
from uuid import UUID

from lease_lab_assets import ARTIFACTS, GIT_SHA, REDIS_BASE, ROOT, approved_dependency_lock, digest, docker, git_bytes
from lease_lab_assets import IMAGE_ID, image_receipt, private_create, read_private, require, sha256, upstream_lock, within_assets
from lease_lab_environment import LeaseLabEnvironment, materialize_bytes, source_bytes
from lease_lab_qa import record_qa
from lease_lab_receipts import STAGES, LeaseLabDispatch, read_step
from lease_result_handoff import completed_qa, read_completed_operations
from registered_lease_trial import SIDES, files_digest
from execution_permits import ExecutionPermits

ACTOR = "lab:ml-capacity-operator"
QA = "lab:ml-capacity-qa"
PROBE = Path(__file__).with_name("queue_capacity_probe.py")
PATH = "src/inference_service/gateway/app.py"
CONFIG = {"schema_version", "run_id", "baseline_sha", "candidate_sha", "git_repository",
          "runtime_image_receipt", "permit_dsn_file"}
LIMITS = {"product_requests": 4, "source_steps": 2, "observations": 4, "reconciliation": 4, "qa_checks": 2}
SUBNETS = {"baseline": "10.246.73.0/27", "candidate": "10.246.73.32/27"}
OBSERVATIONS = ("ml.prepare", "ml.submit.original", "ml.witness", "ml.submit.control", "ml.observe.pair")
JOB = re.compile(r"[a-f0-9]{32}")


class CapacityEnvironment(LeaseLabEnvironment):
    """沿用隔离网、受信映像与清理，只有 Gateway 和 Redis 参与。"""

    def _run(self, role, image, command, *, mounts=(), environment=(), memory="256m"):
        if role == "probe":
            mounts = (*mounts, *self._mount(PROBE, "/trusted/capacity.py"))
        return super()._run(role, image, command, mounts=mounts, environment=environment, memory=memory)

    def _product_mounts(self):
        return self._mount(self.inputs / "src", "/product/src")

    def _product_env(self):
        return ("--env", "PYTHONPATH=/product/src", "--env", "REDIS_URL=redis://redis:6379/0",
                "--env", "MAX_QUEUE_DEPTH=1")

    def assert_current(self, binding):
        super().assert_current(binding)
        gateway, = json.loads(docker("container", "inspect", binding["gateway"]))
        require([entry for entry in gateway["Config"]["Env"] if entry.startswith("MAX_QUEUE_DEPTH=")] ==
                ["MAX_QUEUE_DEPTH=1"], "ML_CAPACITY_ENVIRONMENT_CHANGED")

    def sample(self, binding, operation, *args):
        self.assert_current(binding)
        return json.loads(docker("exec", self.name("probe"), "python", "/trusted/capacity.py", operation, *args))


def assess_capacity(raw):
    """满队列的 503 必须能回到真实前提。通用 503 或缺失观察没有容量结论。"""
    fresh, accepted, filled, attempted, final = (raw[key]["result"] for key in OBSERVATIONS)
    first_id = accepted.get("job_id")
    require(fresh["initial"] == {"gateway": "READY", "redis": "READY", "queue_entries": 0} and
            accepted["http_status"] == 202 and accepted["status"] == "queued" and
            isinstance(first_id, str) and JOB.fullmatch(first_id), "ML_CAPACITY_FIRST_REQUEST_UNPROVEN")
    original = {"http_status": 200, "job_id": first_id, "status": "queued", "labels": []}
    original_key = "inference:job:" + first_id
    require(filled["original"] == final["original"] == original and
            len(filled["entries"]) == 1 and filled["entries"][0]["job_id"] == first_id and
            filled["job_keys"] == [original_key] and filled["entries"][0] in final["entries"],
            "ML_CAPACITY_LIMIT_PRECONDITION_UNPROVEN")
    status = attempted["http_status"]
    created = attempted.get("job_id")
    if status == 503:
        require(attempted.get("detail") == "queue is full, retry shortly",
                "ML_CAPACITY_REJECTION_CAUSE_UNPROVEN")
        preserved = (created is None and attempted["claims_job_identity"] is False and
                     final["entries"] == filled["entries"] and final["job_keys"] == filled["job_keys"])
    else:
        require(status == 202 and attempted["status"] == "queued" and isinstance(created,str) and JOB.fullmatch(created) and
                created != first_id and any(row["job_id"] == created for row in final["entries"]) and
                "inference:job:" + created in final["job_keys"], "ML_CAPACITY_SECOND_REQUEST_UNPROVEN")
        preserved = False
    return {"first_http_status": 202, "full_http_status": status, "entries_before": 1,
            "entries_after": len(final["entries"]), "jobs_after": len(final["job_keys"]),
            "capacity_preserved": preserved, "original_job_id": first_id, "extra_job_id": created}


class QueueCapacityTrial:
    """仅接收本机已冻结的校准配置。动作前核对文件、许可与实际环境身份。"""

    def __init__(self, path, *, check_images=True):
        self.path = within_assets(path)
        self.source = read_private(self.path, limit=16384)
        cfg = json.loads(self.source)
        require(isinstance(cfg,dict) and set(cfg) == CONFIG and cfg["schema_version"] == 1 and
                str(UUID(cfg["run_id"])) == cfg["run_id"], "ML_CAPACITY_CONFIG_INVALID")
        self.scope = "mc-" + UUID(cfg["run_id"]).hex
        self.folder = ARTIFACTS / "queue-capacity-runs" / self.scope
        baseline, candidate = (cfg[side+"_sha"] for side in SIDES)
        repo = within_assets(cfg["git_repository"])
        require(baseline != candidate and all(GIT_SHA.fullmatch(value) for value in (baseline,candidate)) and
                git_bytes(repo,"config","--get","remote.origin.url").decode().strip().removesuffix(".git") ==
                upstream_lock()["upstream_repository"] and
                git_bytes(repo,"merge-base",baseline,candidate).decode().strip() == baseline and
                git_bytes(repo,"diff","--name-only",baseline,candidate).decode().splitlines() == [PATH],
                "ML_CAPACITY_REGISTERED_CHANGE_REQUIRED")
        runtime_path = within_assets(cfg["runtime_image_receipt"])
        build = json.loads(read_private(runtime_path,limit=16384))
        lock = approved_dependency_lock(repo,baseline)
        runtime, redis = build["runtime"], build["redis"]
        require(build["status"] == "REGISTERED_ML_RUNTIME_IMAGE" and
                all(IMAGE_ID.fullmatch(image["image_id"]) and image["platform"] == "linux/arm64" for image in (runtime,redis)) and
                runtime["ml_dependency_lock_sha256"] == sha256(lock).hexdigest() and
                runtime["ml_requirements_sha256"] == sha256((runtime_path.parent/"requirements.txt").read_bytes()).hexdigest() and
                build["dockerfile_sha256"] == sha256((runtime_path.parent/"Dockerfile").read_bytes()).hexdigest(),
                "ML_CAPACITY_RUNTIME_BASIS_CHANGED")
        if check_images:
            require(runtime == image_receipt(runtime["image_id"]) and redis == image_receipt(REDIS_BASE),
                    "ML_CAPACITY_RUNTIME_IMAGES_CHANGED")
        self.sources = {side: source_bytes(repo,cfg[side+"_sha"]) for side in SIDES}
        self.bases = {side: {"commit":cfg[side+"_sha"],"experiment_id":self.scope+"-"+side[0],
                             "tree":git_bytes(repo,"rev-parse",cfg[side+"_sha"]+"^{tree}").decode().strip(),
                             "source_digest":digest({name:sha256(raw).hexdigest() for name,raw in self.sources[side].items()}),
                             "runtime_image":build["runtime"]["image_id"],"redis_image":build["redis"]["image_id"],
                             "capacity":1,"subnet":SUBNETS[side]} for side in SIDES}
        require(self.bases["baseline"]["tree"] == upstream_lock()["upstream_tree"], "ML_CAPACITY_BASELINE_CHANGED")
        own = str(Path(__file__).relative_to(ROOT))
        self.binding = {"run_id":cfg["run_id"],"plan_binding_digest":digest({"kind":"LOCAL_ML_QUEUE_CAPACITY_CALIBRATION_V1",
                         "scope":ACTOR,"qa":QA,"bases":self.bases,"stages":OBSERVATIONS}),
                        "qa_profile":"ml-lease-v1","qa_binding_digest":files_digest((own,"tools/ml-inference/lease_lab_qa.py")),
                        "executor_digest":files_digest((own,str(PROBE.relative_to(ROOT)),"tools/ml-inference/lease_lab_probe.py",
                          "tools/ml-inference/lease_lab_assets.py","tools/ml-inference/lease_lab_environment.py",
                          "tools/ml-inference/lease_lab_receipts.py","tools/platform-boundary/execution_permits.py")),
                        "execution_config_digest":digest(cfg),
                        # 复用历史许可的正数上限形状。容量路径不启动 Worker，也不触发推理。
                        **{side:{"experiment_id":basis["experiment_id"],"candidate_sha":basis["commit"],
                                 "deployment_binding_digest":digest(basis),"model_call_cap":1}
                           for side,basis in self.bases.items()}}
        self.dsn = within_assets(cfg["permit_dsn_file"])
        self.store = ExecutionPermits(read_private(self.dsn,limit=16384).decode().strip())

    def current(self):
        require(read_private(self.path,limit=16384) == self.source,"ML_CAPACITY_CONFIG_CHANGED")

    def admit(self):
        self.current()
        permit = self.store.admit(self.binding,actor_ref=ACTOR,limits=LIMITS,ttl_seconds=300)
        return {"status":permit["status"],"permit_id":str(permit["id"]),"run_id":self.binding["run_id"]}

    def permit(self, permit_id):
        row = self.store.find_binding(self.binding)
        require(row and row["id"] == permit_id and row["binding"] == self.binding and row["actor_ref"] == ACTOR,
                "ML_CAPACITY_PERMIT_SCOPE_MISMATCH")
        return row

    def run(self, permit_id, side):
        """两次固定 POST；同一调用结果不明时只读原回执，不重新发送。"""
        self.permit(permit_id)
        basis = self.bases[side]
        folder = self.folder / side
        raw = folder / "receipts"
        raw.mkdir(mode=0o700, parents=True, exist_ok=True)
        require(raw.resolve() == raw, "ML_CAPACITY_OUTPUT_PATH_CHANGED")
        with (folder / ".side.lock").open("a") as lock:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            env = CapacityEnvironment(basis["experiment_id"],permit_id,basis,folder/"inputs")
            dispatch = LeaseLabDispatch(self.store,permit_id,env.scope,raw,self.current,digest(basis))
            terminal = self.store.action(permit_id,env.scope,"ml.observe.pair")
            if terminal and terminal["status"] == "COMPLETED":
                read_step(raw,terminal)
                return {"status":"ALREADY_OBSERVED","side":side,"cleanup":env.cleanup()}
            materialize_bytes(env.inputs,self.sources[side])
            try:
                prepared = dispatch.step("ml.prepare",{},env.prepare)

                def first_submit():
                    env.assert_current(prepared)
                    return env.probe("submit")

                first = dispatch.step("ml.submit.original",prepared,first_submit)
                full = dispatch.step("ml.witness",first,lambda:env.sample(prepared,"observe-capacity",first["job_id"]))
                require(len(full["entries"]) == 1 and full["entries"][0]["job_id"] == first["job_id"] and
                        full["job_keys"] == ["inference:job:"+first["job_id"]],"ML_CAPACITY_LIMIT_NOT_REACHED")
                attempted = dispatch.step("ml.submit.control",full,lambda:env.sample(prepared,"submit-at-capacity"))
                dispatch.step("ml.observe.pair",attempted,lambda:env.sample(prepared,"observe-capacity",first["job_id"]))
            finally:
                cleanup = env.cleanup()
                receipt = folder/"cleanup.private.json"
                if not receipt.exists():
                    private_create(receipt,cleanup)
        return {"status":"OBSERVED","side":side,"cleanup":cleanup}

    def evidence(self, side, snapshot):
        """读取原操作与完整回执，保持 B/C 各自的版本与资源身份。"""
        scope = self.bases[side]["experiment_id"]
        rows = [row for row in snapshot["actions"] if row["experiment_id"] == scope and row["operation_key"] in OBSERVATIONS]
        require(len(rows) == len(OBSERVATIONS) and {row["operation_key"] for row in rows} == set(OBSERVATIONS),
                "ML_CAPACITY_ORIGINALS_INCOMPLETE")
        originals = {}
        operation_rows = {}
        for row in rows:
            key = row["operation_key"]
            pool, method = STAGES[key]
            require(row["purpose"] == "EXECUTE" and row["pool"] == pool and row["descriptor"]["method"] == method and
                    row["descriptor"]["basis_digest"] == digest(self.bases[side]) and
                    row["descriptor_digest"] == digest(row["descriptor"]),"ML_CAPACITY_ORIGINAL_SCOPE_MISMATCH")
            originals[key] = read_step(self.folder/side/"receipts",row)
            operation_rows[key] = row
        previous = {}
        for key in OBSERVATIONS:
            require(operation_rows[key]["descriptor"]["input_digest"] == digest(previous),
                    "ML_CAPACITY_OPERATION_CHAIN_CHANGED")
            previous = originals[key]["result"]
        return {"facts":assess_capacity(originals),
                "references":{key:{"action_id":row["action_id"],"source_digest":digest(row)} for key,row in originals.items()}}

    def result(self, permit_id, actor, *, write):
        """QA 与本机派发分离。审计原账本，可回读已撤销许可上的历史事实。"""
        require(actor == QA,"ML_CAPACITY_QA_ACTOR_REQUIRED")
        permit = self.permit(permit_id)
        original = read_completed_operations(self.dsn,permit_id)
        evidence = {side:self.evidence(side,original) for side in SIDES}
        facts = {side:row["facts"] for side,row in evidence.items()}
        found = [row[key] for row in facts.values() for key in ("original_job_id","extra_job_id") if row[key] is not None]
        require(len(found) == len(set(found)),"ML_CAPACITY_JOBS_REUSED_ACROSS_VERSIONS")
        if write:
            for side,row in evidence.items():
                record_qa(self.store,permit,self.bases[side]["experiment_id"],actor,row)
            original = read_completed_operations(self.dsn,permit_id)
        qa = {side:completed_qa(original,self.bases[side]["experiment_id"],actor,row)[0] for side,row in evidence.items()}
        actual = {side:row["capacity_preserved"] for side,row in facts.items()}
        verdict = ("SCOPED_QUEUE_CAPACITY_REGRESSION" if actual == {"baseline":True,"candidate":False} else
                   "SCOPED_QUEUE_CAPACITY_PRESERVED" if all(actual.values()) else "QUEUE_CAPACITY_BASELINE_NOT_QUALIFIED")
        return {"status":verdict,"run_id":self.binding["run_id"],"permit_id":str(permit_id),"requirement_ref":"ML.QUEUE_CAPACITY",
                "actual":actual,"qa":qa,"observations":{side:{k:v for k,v in row.items() if not k.endswith("_job_id")}
                                                       for side,row in facts.items()},"observation_digest":digest(evidence),
                "current_candidate_coverage":[],"final_eligible":False,"release_authorized":False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action",choices=("admit","run","verify","audit","revoke"))
    parser.add_argument("--config",type=Path,required=True)
    parser.add_argument("--permit-id",type=UUID)
    parser.add_argument("--side",choices=SIDES)
    parser.add_argument("--qa-actor")
    args = parser.parse_args()
    require((args.permit_id is None) == (args.action == "admit") and
            (args.side is not None) == (args.action == "run") and
            (args.qa_actor is not None) == (args.action in ("verify","audit")),"ML_CAPACITY_COMMAND_INVALID")
    trial = QueueCapacityTrial(args.config,check_images=args.action in ("admit","run"))
    if args.action == "admit":
        output = trial.admit()
    elif args.action == "run":
        output = trial.run(args.permit_id,args.side)
    elif args.action == "revoke":
        trial.permit(args.permit_id)
        trial.store.revoke(args.permit_id,actor_ref=ACTOR)
        output = {"status":"REVOKED","permit_id":str(args.permit_id)}
    else:
        output = trial.result(args.permit_id,args.qa_actor,write=args.action=="verify")
    print(json.dumps(output,allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"status":"ML_CAPACITY_EXPERIMENT_UNAVAILABLE","code":getattr(error,"code",type(error).__name__)}))
        raise SystemExit(2) from None
