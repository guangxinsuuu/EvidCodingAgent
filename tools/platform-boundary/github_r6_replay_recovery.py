"""按已登记的许可恢复两本账之间的回执。入口只调用数据库和既有原件，不能重新发送业务请求。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
from uuid import UUID

from github_r6_replay_observation_settlement import observation_receipt
from guarded_phase import step_pool
from phase_action_settlement import CompletionReader, completed_original
from phase_evidence import digest, read_private, require
from phase_review import SIDES, experiment_locks
from saas_r6_guarded_replay import replay_step_pool
from saas_r6_post_reevaluation_originals import ReplayLedgerReader
from saas_r6_replay_settlement import replay_original


def scope_for_action(permit, action):
    """把动作唯一地定位到 B/C、该侧的部署与预算池。对账不接受客户端传入的池、路径或请求。"""
    sides = [name for name in SIDES if permit["binding"][name]["experiment_id"] == action["experiment_id"]]
    require(len(sides) == 1, "REPLAY_RECOVERY_ACTION_MISMATCH")
    side = sides[0]
    desc = action["descriptor"]
    require(action["permit_id"] == permit["id"] and action["purpose"] == "EXECUTE" and action["target_id"] is None and
            action["units"] == 1 and action["descriptor_digest"] == digest(desc) and
            desc["basis_digest"] == permit["binding"][side]["deployment_binding_digest"], "REPLAY_RECOVERY_ACTION_MISMATCH")
    key = action["operation_key"]
    pool = (replay_step_pool(key.removeprefix("post-replay."), desc["kind"], desc["effect"]) if key.startswith("post-replay.") else
            step_pool(key, desc["kind"], desc["effect"]))
    require(pool == action["pool"], "REPLAY_RECOVERY_ACTION_MISMATCH")
    return side


def bounded_original(action, receipt):
    """只有登记过的 Job 轮询允许摘要索引；短回执和实际产品写回执沿用原协议，保留旧许可的可重放性。"""
    if receipt and action["descriptor"]["kind"] == "OBSERVE_JOB":
        return observation_receipt(action, receipt)
    return receipt


def reconciled_receipt(controller, reader, dsn, permit, action, cache):
    """在每侧只取一次阶段快照。后置重放使用自己的 trial 账本，两种原件都逐一检查文件归属。"""
    side = scope_for_action(permit, action)
    expected = permit["binding"][side]
    require(expected["candidate_sha"] == controller.candidates[side]["commit"], "REPLAY_RECOVERY_CANDIDATE_MISMATCH")
    exp = expected["experiment_id"]
    folder = Path(controller.phase[side]["directory"])
    require(folder.name == exp, "REPLAY_RECOVERY_CANDIDATE_MISMATCH")
    if not action["operation_key"].startswith("post-replay."):
        if exp not in cache:
            cache[exp] = reader.experiment_snapshot(exp)
        original = next((row for row in cache[exp]["operations"] if row["operation_key"] == action["operation_key"]), None)
        if not original or original["status"] != "COMPLETED":
            return None
        if action["descriptor"]["effect"] == "WRITE" and (original["request_sent"] is not True or original["dispatch_count"] != 1 or
                not any(ref["label"] == "http_receipt" for ref in original["evidence_refs"])):
            return None
        return bounded_original(action, completed_original(cache[exp], expected, action, folder))
    trial = action["descriptor"]["replay_trial_id"]
    if (exp, trial) not in cache:
        basis = json.loads(read_private(folder / "candidate-binding.json"))["basis"]
        require(digest(basis) == expected["deployment_binding_digest"] and trial == "r6-replay-" + digest([exp, basis])[:24],
                "REPLAY_RECOVERY_TRIAL_MISMATCH")
        cache[(exp, trial)] = ReplayLedgerReader(dsn, exp, trial, folder)
    ledger = cache[(exp, trial)]
    original = ledger.get_operation(trial, action["operation_key"].removeprefix("post-replay."))
    if action["descriptor"]["effect"] == "WRITE" and (not original or original["request_sent"] is not True or
            original["dispatch_count"] != 1 or not any(ref["label"] == "http_receipt" for ref in original["evidence_refs"])):
        return None
    return replay_original(ledger, expected, action, controller.extension_digest)


def recover_batch(controller, permit_id, reader_file, *, limit=4, cursor=None):
    """扫描有界数量的既有派发，补结算原许可。游标按稳定操作 ID 前进，缺原件的操作不阻塞同页或下页。

    上次逐项提交后即使进程中断，重启可从第一页再扫。数据库为相同回执去重，已完成动作不会再次进入候选集。
    """
    require(type(limit) is int and 1 <= limit <= 8 and (cursor is None or isinstance(cursor, UUID)),
            "REPLAY_RECOVERY_PAGE_INVALID")
    require(reader_file.is_absolute() and reader_file != Path(controller.phase["experiment_dsn_file"]),
            "REPLAY_RECOVERY_DISTINCT_READER_REQUIRED")
    reader = CompletionReader(reader_file)
    dsn = read_private(reader_file, limit=16384).decode().strip()
    with experiment_locks(controller.phase):
        permit = controller.scoped_permit(permit_id)
        snapshot = reader.snapshot(permit_id)
        plan = controller.current_plan()["binding_digest"]
        require(snapshot["permit"] == permit and permit["binding"]["plan_binding_digest"] == plan, "REPLAY_RECOVERY_PLAN_CHANGED")
        actions = {row["id"]:row for row in snapshot["actions"] if row["purpose"] == "EXECUTE"}
        require(cursor is None or cursor in actions, "REPLAY_RECOVERY_PAGE_INVALID")
        pending = sorted((identity for identity, row in actions.items() if row["status"] in {"DISPATCHED", "UNKNOWN"}))
        page = [identity for identity in pending if cursor is None or identity > cursor]
        settled, unconfirmed, cache = [], [], {}
        for identity in page[:limit]:
            row = actions[identity]
            receipt = reconciled_receipt(controller, reader, dsn, permit, row, cache)
            if receipt is None:
                unconfirmed.append(str(identity))
                continue
            require(controller.current_plan()["binding_digest"] == plan, "REPLAY_RECOVERY_PLAN_CHANGED")
            controller.store.record_outcome(permit_id, identity, status="COMPLETED", receipt=receipt)
            settled.append({"action_id":str(identity), "receipt_sha256":digest(receipt)})
        # 新的在途请求可能在本次快照之后出现。源端查询保持有界，下一轮从头可见新增项。
        return {"status":"REPLAY_RECOVERY_PAGE_CHECKED", "permit_id":str(permit_id), "permit_status":permit["status"],
                "pending_in_snapshot":len(pending), "settled":settled, "original_unconfirmed":unconfirmed,
                "next_cursor":str(page[limit-1]) if len(page) > limit else None,
                "business_dispatched":False, "coverage_updated":False}


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--config", required=True, type=Path)
    p.add_argument("--permit-id", required=True, type=UUID)
    p.add_argument("--permit-reader-dsn-file", required=True, type=Path)
    p.add_argument("--limit", type=int, default=4)
    p.add_argument("--after-action-id", type=UUID)
    args = p.parse_args()
    try:
        from github_r6_replay_runner import open_installation
        control = open_installation(args.config)
        print(json.dumps(recover_batch(control, args.permit_id, args.permit_reader_dsn_file, limit=args.limit, cursor=args.after_action_id)))
    except Exception as error:
        print(json.dumps({"status":"REPLAY_RECOVERY_BLOCKED","error_code":getattr(error,"code",type(error).__name__)}))
        raise SystemExit(2) from None
