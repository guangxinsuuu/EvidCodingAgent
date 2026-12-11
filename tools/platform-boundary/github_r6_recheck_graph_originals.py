#!/usr/bin/env python3
"""基于 GitHub C1 的已结算 QA 原件，输出既有复验 MCP 协议所需材料。"""
from hashlib import sha256
import argparse
import json
from pathlib import Path
import sys

from github_r6_recheck_readback import open_readback, read_closed_recheck
from phase_evidence import canonical, digest
from saas_r6_recheck_originals import project_originals


def read_graph_originals(filename):
    """复用原生复验、Git 差异和独立 QA 投影，按原字节格式给 Runtime 校验摘要。"""
    controller, permit_id = open_readback(filename)
    result = read_closed_recheck(controller, permit_id)
    subject = controller.subject
    repository = json.loads(controller.ticket_bytes)["verified_git_repository"]
    evidence = canonical(project_originals(result, subject, repository))
    return {"status": "LOCAL_RECHECK_RESULT_ORIGINALS_READY", "evidence_json": evidence.decode(),
            "evidence_digest": sha256(evidence).hexdigest(), "native_recheck_evidence_digest": digest(result),
            "approval_id": subject["reviewed_object_digest"], "finding_run_id": subject["original_review_run_id"],
            "origin_digest": digest(subject["github_origin"])}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(read_graph_originals(args.config), ensure_ascii=False, allow_nan=False))
    except Exception:
        print(json.dumps({"status": "GITHUB_R6_RECHECK_GRAPH_ORIGINALS_UNAVAILABLE"}), file=sys.stderr)
        raise SystemExit(2) from None
