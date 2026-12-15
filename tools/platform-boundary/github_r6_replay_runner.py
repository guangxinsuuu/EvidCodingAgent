"""版本化客服修复复验入口。已有许可保留 V1 身份，新安装可在正常执行时自动结算长观察。"""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
from pathlib import Path
from uuid import UUID

from github_r6_replay_observation_settlement import observation_receipt
from github_r6_replay_recheck import GitHubReplayRepairRecheck
from github_r6_replay_recovery import reconciled_receipt
from phase_action_settlement import CompletionReader
from phase_evidence import digest, read_private, require
from phase_review import SIDES


class IndexedReceiptStore:
    """执行、撤销和预算仍由原许可库处理。只拦截原生 runner 已提交但超长的完成回执。"""

    def __init__(self, store, verify_long):
        self._store = store
        self._verify_long = verify_long
        self.snapshot, self.action, self.find_binding = store.snapshot, store.action, store.find_binding
        self.admit, self.reserve, self.begin_dispatch, self.revoke = store.admit, store.reserve, store.begin_dispatch, store.revoke

    def record_outcome(self, permit_id, action_id, *, status, receipt):
        if status == "COMPLETED" and isinstance(receipt, dict) and len(str(receipt)) > 32768:
            receipt = self._verify_long(permit_id, action_id, receipt)
        return self._store.record_outcome(permit_id, action_id, status=status, receipt=receipt)


def verify_long_receipt(controller, reader_file, permit_id, action_id, supplied):
    """原派发已持有阶段锁。用单独只读角色重算摘要后才结算；重启后同一动作得到同一份索引。"""
    reader = CompletionReader(reader_file)
    permit = controller.scoped_permit(permit_id)
    snapshot = reader.snapshot(permit_id)
    plan = controller.current_plan()["binding_digest"]
    require(permit == snapshot["permit"] and plan == permit["binding"]["plan_binding_digest"],
            "REPLAY_INDEX_PLAN_CHANGED")
    action = next((row for row in snapshot["actions"] if row["id"] == action_id), None)
    require(action is not None and action["status"] in {"DISPATCHED","UNKNOWN","COMPLETED"},
            "REPLAY_INDEX_ACTION_NOT_DISPATCHED")
    # 先核对回执结构，避免忽略未获准的额外字段，也避免任意长写回执混入观察索引。
    require(set(supplied) == {"phase_operation_id","result_digest","evidence_refs"} and isinstance(supplied["evidence_refs"],list),
            "REPLAY_INDEX_ORIGINAL_INVALID")
    claimed = observation_receipt(action,supplied)
    dsn = read_private(reader_file, limit=16384).decode().strip()
    original = reconciled_receipt(controller,reader,dsn,permit,action,{})
    require(original == claimed and controller.current_plan()["binding_digest"] == plan, "REPLAY_INDEX_ORIGINAL_MISMATCH")
    return original


class IndexedReplayRepairRecheck(GitHubReplayRepairRecheck):
    """新许可把回执协议、父安装和观察身份一起封存，沿用每个修复对象只有一份实验额度的不变量。"""

    def __init__(self, filename, settings, *, check_resources, permit_reader):
        self.index_file = filename
        self.index_settings = settings
        require(set(settings) == {"schema_version","recheck_config_file","permit_reader_dsn_file"} and
                settings["schema_version"] == 2 and all(isinstance(settings[key],str) and Path(settings[key]).is_absolute()
                for key in ("recheck_config_file","permit_reader_dsn_file")), "REPLAY_INDEX_INSTALLATION_INVALID")
        self.reader_file = Path(settings["permit_reader_dsn_file"])
        require(permit_reader is None or permit_reader == self.reader_file,"REPLAY_INDEX_READER_CHANGED")
        super().__init__(Path(settings["recheck_config_file"]),check_resources=check_resources,permit_reader=permit_reader)
        require(self.reader_file != Path(self.phase["experiment_dsn_file"]), "REPLAY_INDEX_DISTINCT_READER_REQUIRED")
        self.binding_digest = digest({"protocol":"SEALED_REPAIR_INDEXED_OBSERVATIONS_V2",
                                      "underlying_binding":self.binding_digest,"installation":settings})
        if permit_reader is None:
            self.store = IndexedReceiptStore(self.store, lambda permit,action,receipt:
                                            verify_long_receipt(self,self.reader_file,permit,action,receipt))

    @staticmethod
    def installed_code():
        modules = ("github_r6_replay_runner.py","github_r6_replay_recovery.py","github_r6_replay_observation_settlement.py",
                   "phase_action_settlement.py","saas_r6_replay_settlement.py","phase_result_reader.py")
        return digest({"base":GitHubReplayRepairRecheck.installed_code(),
                       **{name:sha256(Path(__file__).with_name(name).read_bytes()).hexdigest() for name in modules}})

    def current_plan(self):
        require(self.index_settings == json.loads(read_private(self.index_file,limit=16384)), "REPLAY_INDEX_INSTALLATION_CHANGED")
        return super().current_plan()


def open_installation(filename, *, check_resources=False, permit_reader=None):
    settings = json.loads(read_private(filename, limit=16384))
    require(isinstance(settings,dict), "REPLAY_INDEX_INSTALLATION_INVALID")
    if settings.get("schema_version") == 2:
        return IndexedReplayRepairRecheck(filename,settings,check_resources=check_resources,permit_reader=permit_reader)
    return GitHubReplayRepairRecheck(filename,check_resources=check_resources,permit_reader=permit_reader)


def main():
    """本机受信 CLI → 版本匹配的许可 → 原业务执行器。cases 永远通过独立观察身份读取。"""
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("action",choices=("admit","run","revoke","status","results","cases"))
    p.add_argument("--config",type=Path,required=True)
    p.add_argument("--permit-id",type=UUID)
    p.add_argument("--side",choices=SIDES)
    p.add_argument("--permit-reader-dsn-file",type=Path)
    args = p.parse_args()
    require((args.action == "admit") == (args.permit_id is None) and (args.action == "run") == (args.side is not None)
            and (args.action in {"results","cases"}) == (args.permit_reader_dsn_file is not None), "REPLAY_RUNNER_ARGUMENTS_INVALID")
    if args.action == "cases":
        from github_r6_replay_case_readback import read_cases
        return read_cases(args.config,args.permit_id,args.permit_reader_dsn_file)
    controller = open_installation(args.config,check_resources=args.action in {"admit","run"},permit_reader=args.permit_reader_dsn_file)
    if args.action == "admit":
        return controller.admit()
    if args.action == "run":
        return controller.run(args.permit_id,args.side)
    if args.action == "results":
        return controller.results(args.permit_id)
    permit = controller.scoped_permit(args.permit_id)
    if args.action == "revoke":
        controller.store.revoke(args.permit_id, actor_ref=controller.phase["actor_ref"])
        permit = controller.scoped_permit(args.permit_id)
    return {"status":permit["status"],"permit_id":str(args.permit_id),"binding_digest":permit["binding_digest"],
            "used":permit["used"],"release_authorized":False}


if __name__ == "__main__":
    try:
        value = main()
        print(json.dumps(value))
        incomplete = value.get("result") == "INCOMPLETE" or value.get("business_verdict") == "SCOPED_R6_REPLAY_RECHECK_INCONCLUSIVE"
        raise SystemExit(2 if incomplete else 0)
    except Exception as error:
        print(json.dumps({"status":"REPLAY_RUNNER_UNAVAILABLE","error_code":getattr(error,"code",type(error).__name__)}))
        raise SystemExit(2) from None
