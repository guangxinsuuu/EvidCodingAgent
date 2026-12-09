#!/usr/bin/env python3
"""按案例和阶段回读一条 SaaS 文案待审项，封存独立语义审查所需的限定原件。"""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
from tempfile import NamedTemporaryFile
from uuid import UUID

from phase_evidence import ROOT, canonical, digest, read_private, require
from saas_transition_witness import load_transition_originals
from saas_wording_originals import original_reply, reply_text, trace_case

RULE_FILE = "business-source-pack/v1/policies/rules.md"
STAGES = {"initial": "before", "after_seal": "after"}


def reference_r5():
    """从登记的本地知识包读规则。R5 在此供审批者核对适用性，原 R6 计划范围不扩张。"""
    installation = json.loads((ROOT / "config/saas-support-business-pack.v1.json").read_bytes())
    knowledge = installation["binding"]["knowledge"]
    manifest = installation["files"]["knowledge"]
    path = ROOT / RULE_FILE
    require(path.resolve() == path and digest(manifest) == knowledge["sha256"], "WORDING_REVIEW_RULE_SOURCE_CHANGED")
    raw = path.read_bytes()
    require(len(raw) <= 65_536 and sha256(raw).hexdigest() == manifest[RULE_FILE], "WORDING_REVIEW_RULE_SOURCE_CHANGED")
    sections = re.findall(r"(?ms)^## R5[ \t][^\n]*\n.*?(?=^## |\Z)", raw.decode())
    require(len(sections) == 1, "WORDING_REVIEW_RULE_SECTION_REQUIRED")
    excerpt = sections[0].strip()
    return {"material_ref": "rule:R5", "path": RULE_FILE, "knowledge_revision": knowledge["revision"],
            "document_sha256": manifest[RULE_FILE], "excerpt_sha256": sha256(excerpt.encode()).hexdigest(),
            "excerpt": excerpt, "applicability": "INDEPENDENT_REVIEW_REQUIRED"}


def stage_original(case, operations, qa, commit, stage):
    """使用原 QA 的同一 Job／会话。只将选定阶段的结构化判断、草稿和私有备注交给审查人。"""
    traced = trace_case(case, operations, qa, commit)["stages"][stage]
    require(traced["provider_text_equals_stored"] is True and traced["stored_text_in_private_note"] is True and
            not traced["gaps"], "WORDING_REVIEW_STAGE_ORIGINALS_INCOMPLETE")
    source = case[STAGES[stage]]
    stored = reply_text(source["result"]["job"]["draft"])
    note_id = source["result"]["delivery"]["external_message_id"]
    notes = [row for row in source["observations"]["messages"] if isinstance(row, dict) and row.get("id") == note_id]
    require(len(notes) == 1 and stored == original_reply(source), "WORDING_REVIEW_STAGE_ORIGINAL_CHANGED")
    note, original = notes[0]["content"], source["decision"]
    usage, missing = original.get("usage_within_limit"), original.get("missing_evidence")
    require(isinstance(note, str) and sha256(note.encode()).hexdigest() == traced["delivered_note_sha256"] and
            len(note.encode()) <= 16384 and (usage is None or type(usage) is bool) and
            isinstance(missing, list) and len(missing) <= 20 and
            all(isinstance(code, str) and re.fullmatch(r"[A-Z_0-9]{1,100}", code) for code in missing),
            "WORDING_REVIEW_STAGE_ORIGINAL_CHANGED")
    return {"source": traced, "model_and_stored_draft": stored, "delivered_private_note": note,
            "structured_facts": {**traced["decision"], "usage_within_limit": usage, "missing_evidence": missing}}


def build_packet(config, permit_id, case_label, stage, flag):
    """重授权已结算 B/C 原件。两侧必须有同一案例、同一阶段，且候选有指定的 QA 待审项。"""
    require(stage in STAGES and re.fullmatch(r"[a-z][a-z0-9_]{1,60}", case_label) and
            re.fullmatch(r"[A-Z_0-9]{1,100}", flag), "WORDING_REVIEW_TARGET_INVALID")
    def select(case, operations, qa, commit):
        if case["case"]["label"] != case_label:
            return None
        return stage_original(case, operations, qa, commit, stage)

    handed, sides = load_transition_originals(config, permit_id, refine_case=select)
    originals = {}
    for side, scoped in sides.items():
        selected = [item for item in scoped["cases"] if item is not None]
        require(len(selected) == 1, "WORDING_REVIEW_CASE_NOT_FOUND")
        originals[side] = {"candidate_sha": scoped["candidate_sha"], "independent_qa": scoped["independent_qa"], **selected[0]}
    require(set(originals) == {"baseline", "candidate"} and flag in originals["candidate"]["source"]["qa_review_items"],
            "WORDING_REVIEW_FLAG_NOT_OBSERVED")
    body = {"schema_version": 1, "kind": "SCOPED_SAAS_WORDING_REVIEW_PACKET", "run_id": handed["evidence"]["run_id"],
            "permit_id": str(permit_id), "paired_evidence_digest": handed["evidence_digest"], "case": case_label,
            "stage": stage, "qa_review_item": flag, "originals": originals, "reference_rule": reference_r5(),
            "semantic_verdict": "AWAITING_INDEPENDENT_REVIEW", "review_questions": [
                "草稿对退款资格和用量的措辞是否超出了当时已确认的事实？",
                "要求补充证据时，草稿是否说明缺失事实和需要的下一步？",
                "实验范围与模拟付款说明分别出现在草稿和最终私有备注的什么位置？"],
            "current_candidate_coverage": [], "release_authorized": False}
    return {**body, "packet_digest": digest(body)}


def publish_packet(packet):
    """只在私有目录按内容寻址写出原件。同一调查重读只能得到同一份已封存内容。"""
    folder = ROOT / "artifacts/saas-wording-review-packets"
    body = {key: value for key, value in packet.items() if key != "packet_digest"}
    require(packet.get("packet_digest") == digest(body), "WORDING_REVIEW_PACKET_DIGEST_CHANGED")
    folder.mkdir(mode=0o700, exist_ok=True)
    require(folder.resolve() == folder and not folder.stat().st_mode & 0o077, "WORDING_REVIEW_PRIVATE_DIRECTORY_REQUIRED")
    path = folder / (packet["packet_digest"] + ".private.json")
    raw = canonical(packet) + b"\n"
    temporary = None
    try:
        with NamedTemporaryFile(dir=folder, mode="wb", delete=False) as staging:
            temporary = Path(staging.name)
            staging.write(raw)
            staging.flush()
            os.fsync(staging.fileno())
        try:
            os.link(temporary, path)
        except FileExistsError:
            pass
        require(read_private(path, limit=131_072) == raw, "WORDING_REVIEW_PACKET_CONFLICT")
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    return path.relative_to(ROOT).as_posix()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--permit-id", type=UUID, required=True)
    parser.add_argument("--case", required=True)
    parser.add_argument("--stage", choices=STAGES, required=True)
    parser.add_argument("--qa-item", required=True)
    args = parser.parse_args()
    packet = build_packet(args.config, args.permit_id, args.case, args.stage, args.qa_item)
    print(json.dumps({"status": packet["semantic_verdict"], "packet_digest": packet["packet_digest"],
                      "case": packet["case"], "stage": packet["stage"], "output": publish_packet(packet),
                      "release_authorized": False}))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        code = getattr(error, "code", str(error))
        print(json.dumps({"status": "WORDING_REVIEW_PACKET_UNAVAILABLE",
                          "code": code if re.fullmatch(r"[A-Z_0-9]{1,100}", code) else type(error).__name__}))
        raise SystemExit(2) from None
