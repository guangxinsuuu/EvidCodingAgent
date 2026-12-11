#!/usr/bin/env python3
"""从实时 Verify Runtime 账本准备本地商业纯函数检查的私有交接件。"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools/platform-boundary"))
from phase_evidence import EvidenceError, read_private, require
from review_handoff import read_review_snapshot

VALIDATOR = r"""
import {readFileSync} from 'node:fs';
import {buildCommercialPlanHandoff} from './packages/verify-runtime/dist/commercial-plan-handoff.js';
try {
  const {snapshot, expected} = JSON.parse(readFileSync(0, 'utf8'));
  process.stdout.write(JSON.stringify(buildCommercialPlanHandoff(snapshot, expected)));
} catch (error) {
  const code = /^[A-Z][A-Z0-9_]{2,100}$/.test(error?.message ?? '') ? error.message : 'COMMERCIAL_HANDOFF_INVALID';
  process.stdout.write(JSON.stringify({error_code:code}));
  process.exitCode = 2;
}
"""


def load_commercial_handoff(dsn_file: Path, run_id: str, baseline: str, candidate: str, bundle_digest: str) -> dict:
    """只读 PG 截面 → 编译器重验。输入必须由操作者独立指定，不能用导出的模型 JSON 充当账本。"""
    require(all(re.fullmatch(r"[a-f0-9]{40}", value or "") for value in (baseline, candidate))
            and re.fullmatch(r"[a-f0-9]{64}", bundle_digest or ""), "COMMERCIAL_HANDOFF_IDENTITY_REQUIRED")
    dsn = read_private(dsn_file, limit=16_384).decode().strip()
    snapshot = read_review_snapshot(dsn, run_id)
    expected = {"run_id": run_id, "baseline_sha": baseline, "candidate_sha": candidate, "bundle_digest": bundle_digest}
    result = subprocess.run(["node", "--input-type=module", "-e", VALIDATOR], cwd=ROOT,
                            input=json.dumps({"snapshot": snapshot, "expected": expected}, allow_nan=False),
                            text=True, capture_output=True, timeout=20, check=False)
    require(len(result.stdout) <= 262_144, "COMMERCIAL_HANDOFF_RESPONSE_LIMIT")
    try:
        value = json.loads(result.stdout)
    except ValueError:
        raise EvidenceError("COMMERCIAL_HANDOFF_VALIDATOR_UNAVAILABLE") from None
    require(isinstance(value, dict), "COMMERCIAL_HANDOFF_RESPONSE_INVALID")
    if result.returncode:
        code = value.get("error_code", "")
        raise EvidenceError(code if re.fullmatch(r"[A-Z][A-Z0-9_]{2,100}$", code) else "COMMERCIAL_HANDOFF_INVALID")
    require(value.get("status") == "COMMERCIAL_PLAN_REVALIDATED" and value.get("execution_authorized") is False
            and value.get("release_authorized") is False, "COMMERCIAL_HANDOFF_RESPONSE_INVALID")
    return value


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ledger-dsn-file", type=Path, required=True)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--expected-baseline", required=True)
    parser.add_argument("--expected-candidate", required=True)
    parser.add_argument("--expected-bundle-digest", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    output, directory = args.output.absolute(), ROOT / "artifacts/commercial-plan-handoffs"
    require(output.parent == directory and output.resolve() == output
            and not any(path.is_symlink() for path in (output, *output.parents))
            and re.fullmatch(r"[A-Za-z0-9_-]{3,100}\.private\.json", output.name), "COMMERCIAL_HANDOFF_OUTPUT_INVALID")
    value = load_commercial_handoff(args.ledger_dsn_file, args.run_id, args.expected_baseline,
                                    args.expected_candidate, args.expected_bundle_digest)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    # 原交接件不覆盖。Stdout 只输出身份和结果，模型原文、输入上下文及 DSN 留在受保护范围。
    with os.fdopen(os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "w") as handle:
        json.dump(value, handle, ensure_ascii=False, indent=2, allow_nan=False)
        handle.write("\n")
    print(json.dumps({"status": value["status"], "run_id": args.run_id, "binding_digest": value["binding_digest"],
                      "output": str(output.relative_to(ROOT)), "execution_authorized": False}))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(json.dumps({"status": "NOT_HANDED_OFF", "error_code": error.code if isinstance(error, EvidenceError)
                          else type(error).__name__}))
        raise SystemExit(2) from None
