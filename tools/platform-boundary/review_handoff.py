#!/usr/bin/env python3
"""从实时规划账本导出准确阶段计划；这是执行前交接，不是执行入口。

CLI → read_review_snapshot(只读一致性快照) → 已构建 TS 编译/绑定器 → 私有交接件。
不接受离线 full-evidence 作为执行依据；凭据只从操作员配置文件加载，不启动产品或模型。
当前来源使用必须重新授权；下游派发仍须重查来源访问、准确部署和执行许可。
"""
from __future__ import annotations

import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import re
import subprocess
from uuid import UUID

from phase_evidence import EvidenceError, read_private, require

ROOT = Path(__file__).resolve().parents[2]
NODE_VALIDATOR = """
import {readFileSync} from 'node:fs';
import {buildAcceptedPhaseHandoff,buildRegisteredLocalPhaseHandoff} from './packages/verify-runtime/dist/phase-handoff.js';
import {ProjectReviewAdmission} from './packages/verify-runtime/dist/registered-review.js';
import {SourceReaderSet} from './packages/verify-runtime/dist/source-authority.js';
try {
  const input=JSON.parse(readFileSync(0,'utf8'));
  const result=input.registered_local_project === null
    ? buildAcceptedPhaseHandoff(input.snapshot,input.expected)
    : buildRegisteredLocalPhaseHandoff(input.snapshot,input.expected,new ProjectReviewAdmission(input.registered_local_project));
  const bundle=input.snapshot.run.bundle;
  let receipts=[];
  if(bundle.external_sources?.length) {
    if(!input.source_config_files?.length) throw new Error('PHASE_HANDOFF_SOURCE_READER_REQUIRED');
    receipts=await SourceReaderSet.fromFiles(input.source_config_files).authorize(bundle);
  }
  result.source_access={status:receipts.length ? 'REAUTHORIZED' : 'NO_EXTERNAL_SOURCES',receipts,
    reusable_authorization:false};
  process.stdout.write(JSON.stringify(result));
} catch(error) {
  const code=/^[A-Z][A-Z0-9_]{2,100}$/.test(error?.message ?? '') ? error.message : 'PHASE_HANDOFF_VALIDATION_FAILED';
  process.stdout.write(JSON.stringify({error_code:code}));process.exitCode=2;
}
"""


def _json(value):
    """仅序列化 PG 原生 UUID/时间；不 stringify 业务对象或吞掉未知类型。"""
    if isinstance(value, (datetime, UUID)):
        return str(value)
    raise TypeError("UNSUPPORTED_REVIEW_VALUE")


def read_review_snapshot(dsn, run_id):
    """固定 SQL/固定 schema，只读事务；三类原件来自同一个 MVCC 截面。

    不读取 token_hash、模型请求或 outbox。输入必须是一个准确 Run UUID，
    不允许通过 Agent 传入 SQL、表名或连接地址；连接串由受信 CLI 从私有文件载入。
    """
    import psycopg
    from psycopg.rows import dict_row

    require(str(UUID(run_id)) == run_id, "PHASE_HANDOFF_RUN_ID_INVALID")
    with psycopg.connect(dsn, row_factory=dict_row, connect_timeout=5,
                         application_name="egap_phase_handoff_readonly") as conn:
        conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        conn.execute("SET LOCAL statement_timeout = '10s'")
        row = conn.execute("SELECT id,bundle,bundle_digest,state FROM verify_runtime.runs WHERE id=%s", (run_id,)).fetchone()
        require(row is not None, "PHASE_HANDOFF_RUN_NOT_FOUND")
        ops = conn.execute("SELECT id,proposal_id,proposal,status,result FROM verify_runtime.operations "
                           "WHERE run_id=%s ORDER BY created_at,id LIMIT 257", (run_id,)).fetchall()
        calls = conn.execute("SELECT id,status,basis,context_ref,applied,proposal,raw_response FROM verify_runtime.calls "
                             "WHERE run_id=%s ORDER BY created_at,id LIMIT 129", (run_id,)).fetchall()
        observed = conn.execute("SELECT transaction_timestamp() AS at").fetchone()["at"]
    require(len(ops) <= 256 and len(calls) <= 128, "PHASE_HANDOFF_HISTORY_LIMIT")
    value = json.dumps({"run": row, "operations": ops, "calls": calls, "observed_at": observed},
                       ensure_ascii=False, allow_nan=False, default=_json)
    require(len(value.encode()) <= 24 * 1024 * 1024, "PHASE_HANDOFF_SNAPSHOT_LIMIT")
    return json.loads(value)


def validate_snapshot(snapshot, expected, source_config_files=(), *, registered_local_project=None):
    """复用 TS 编译器与来源 reader；缺 reader、ACL 拒绝、源不可用都不回退旧包。"""
    require(len(source_config_files) <= 4, "PHASE_HANDOFF_SOURCE_READER_LIMIT")
    response = subprocess.run(["node", "--input-type=module", "-e", NODE_VALIDATOR], cwd=ROOT,
                              input=json.dumps({"snapshot": snapshot, "expected": expected,
                                                "source_config_files": [str(path) for path in source_config_files],
                                                "registered_local_project": registered_local_project},
                                               ensure_ascii=False, allow_nan=False),
                              text=True, capture_output=True, timeout=20, check=False)
    require(len(response.stdout.encode()) <= 512 * 1024, "PHASE_HANDOFF_RESPONSE_LIMIT")
    try:
        result = json.loads(response.stdout)
    except (ValueError, TypeError):
        raise EvidenceError("PHASE_HANDOFF_VALIDATOR_UNAVAILABLE") from None
    if response.returncode:
        code = result.get("error_code", "")
        raise EvidenceError(code if re.fullmatch(r"[A-Z][A-Z0-9_]{2,100}", code) else "PHASE_HANDOFF_VALIDATION_FAILED")
    require(result.get("status") == "ACCEPTED_PHASE_PLAN_REVALIDATED" and result.get("execution_authorized") is False,
            "PHASE_HANDOFF_RESPONSE_INVALID")
    return result


def load_handoff(dsn_file, run_id, baseline, candidate, source_config_files=(), *, registered_local_project=None):
    """受信调用者提供准确期望身份；不得把现有 run 中的版本自动当作用户目标。"""
    require(all(re.fullmatch(r"[a-f0-9]{40}", value or "") for value in (baseline, candidate)),
            "PHASE_HANDOFF_REVISION_REQUIRED")
    dsn = read_private(dsn_file, limit=16384).decode().strip()
    return validate_snapshot(read_review_snapshot(dsn, run_id),
                             {"run_id": run_id, "baseline_sha": baseline, "candidate_sha": candidate}, source_config_files,
                             registered_local_project=registered_local_project)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ledger-dsn-file", type=Path, required=True)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--expected-baseline", required=True)
    parser.add_argument("--expected-candidate", required=True)
    parser.add_argument("--source-reader-config", type=Path, action="append", default=[])
    parser.add_argument("--registered-local-project", type=Path, help="受信本地项目登记文件，仅重验已有规划")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    output = args.output.absolute()
    folder = ROOT / "artifacts/phase-review-handoffs"
    require(output.parent == folder and output.resolve() == output and
            not any(p.is_symlink() for p in (output, *output.parents)) and
            re.fullmatch(r"[a-zA-Z0-9_-]{3,100}\.private\.json", output.name), "PHASE_HANDOFF_OUTPUT_INVALID")
    project = json.loads(read_private(args.registered_local_project, limit=32768)) if args.registered_local_project else None
    if args.registered_local_project:
        require(isinstance(project, dict), "REGISTERED_HANDOFF_PROJECT_INVALID")
    result = load_handoff(args.ledger_dsn_file, args.run_id, args.expected_baseline, args.expected_candidate,
                          args.source_reader_config, registered_local_project=project)
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    # 交接件一次创建、拒绝覆盖；变更后的权威快照应获得新文件，不能篡改原交接历史。
    fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as stream:
        json.dump(result, stream, ensure_ascii=False, indent=2, allow_nan=False)
        stream.write("\n")
    print(json.dumps({"status": result["status"], "run_id": args.run_id, "binding_digest": result["binding_digest"],
                      "output": str(output.relative_to(ROOT)), "execution_authorized": False}))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"status": "NOT_HANDED_OFF", "error_code": error.code if isinstance(error, EvidenceError)
                          else type(error).__name__}))
        raise SystemExit(2)
