#!/usr/bin/env python3
"""复核实际模型草稿、产品存储及私有备注的原件关系。"""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
from pathlib import Path
import re
import sys
from uuid import UUID

from phase_evidence import digest, require
from saas_transition_witness import load_transition_originals


def original_reply(observation):
    """只接受本业务实际捕获的单一 OpenAI 兼容草稿。网络或形状缺失保留为缺项。"""
    output = observation.get("model_output")
    choices = output.get("choices") if isinstance(output, dict) else None
    if not isinstance(choices, list) or len(choices) != 1:
        return None
    try:
        content = choices[0]["message"]["content"]
        if not isinstance(content, str) or len(content.encode()) > 32_768:
            return None
        return reply_text(json.loads(content))
    except (TypeError, KeyError, ValueError):
        return None


def reply_text(value):
    value = value.get("customer_reply_draft") if isinstance(value, dict) else None
    return value if isinstance(value, str) and 0 < len(value.encode()) <= 16_384 else None


def text_digest(text):
    return sha256(text.encode()).hexdigest() if isinstance(text, str) else None


def trace_case(case, _operations, qa, candidate_sha):
    """已核验 QA 输入和观测 → 同一阶段的原件指纹、复制关系及待审条目。"""
    scope = case["case"]
    label = scope["label"]
    before, after = case["before"], case["after"]
    stages = {}
    for stage, observation in (("initial", before), ("after_seal", after)):
        result = observation["result"]
        job, delivery = result["job"], result.get("delivery")
        job_id = observation["requested_job_id"]
        require(observation["candidate_sha"] == candidate_sha and isinstance(job_id, str) and bool(job_id)
                and job["job_id"] == job_id
                and (delivery is None or isinstance(delivery, dict) and delivery.get("job_id") == job_id)
                and observation["scope"]["conversation_id"] == scope["conversation_id"],
                "SAAS_WORDING_OBSERVATION_SCOPE_MISMATCH")
        delivery = delivery or {}
        stored = reply_text(job.get("draft"))
        raw = original_reply(observation)
        message_id = delivery.get("external_message_id")
        messages = observation["observations"].get("messages")
        notes = [row for row in messages if isinstance(row, dict) and row.get("id") == message_id] \
            if type(message_id) is int and isinstance(messages, list) else []
        note = notes[0] if len(notes) == 1 else {}
        note_body = note.get("content")
        delivery_bound = (delivery.get("delivery_state") == "COMPLETE" and note.get("private") is True
                          and note.get("conversation_id") == scope["conversation_id"] and isinstance(note_body, str)
                          and f"[EGAP draft {job_id}]" in note_body)
        decision = observation.get("decision")
        source_decision = {}
        if isinstance(decision, dict):
            within_window = decision.get("within_window")
            source_decision["within_window"] = within_window if type(within_window) is bool else None
            for key in ("eligibility", "proposed_action"):
                value = decision.get(key)
                if isinstance(value, str) and re.fullmatch(r"[A-Z_]{1,80}", value):
                    source_decision[key] = value
        flags = [item["code"] for item in qa["findings"] if item.get("label") == label and item.get("stage") == stage
                 and item.get("status") == "REVIEW_REQUIRED" and item.get("job_id", job_id) == job_id
                 and isinstance(item.get("code"), str) and re.fullmatch(r"[A-Z_0-9]{1,100}", item["code"])]
        gaps = []
        if raw is None:
            gaps.append("PROVIDER_DRAFT_UNAVAILABLE")
        if stored is None:
            gaps.append("STORED_DRAFT_UNAVAILABLE")
        if not delivery_bound:
            gaps.append("PRIVATE_NOTE_LINK_UNVERIFIED")
        if not source_decision.get("eligibility") or source_decision.get("within_window") is None:
            gaps.append("SOURCE_DECISION_INCOMPLETE")
        # 精确相等和文本包含关系只能定位变更位置。词汇触发的 QA 项仍待语义复核。
        stages[stage] = {"job_id": job_id, "snapshot_sha256": observation["snapshot_sha256"],
                         "decision": source_decision, "provider_draft_sha256": text_digest(raw),
                         "stored_draft_sha256": text_digest(stored),
                         "delivered_note_sha256": text_digest(note_body) if delivery_bound else None,
                         "provider_text_equals_stored": raw == stored if raw is not None and stored is not None else None,
                         "stored_text_in_private_note": stored in note_body if delivery_bound and stored is not None else None,
                         "qa_review_items": sorted(set(flags)), "gaps": gaps,
                         "semantic_verdict": "NOT_EVALUATED"}
    return {"case": label, "stages": stages,
            "reevaluation_reused_initial_job": before["requested_job_id"] == after["requested_job_id"],
            "reevaluation_reused_initial_snapshot": before["snapshot_sha256"] == after["snapshot_sha256"]}


def load_wording_originals(config, permit_id, *, phase_source=False, permit_reader_dsn_file=None):
    """复用只读登记源。输出为脱敏诊断材料，原始文案保存在已有权限域。"""
    handoff, sides = load_transition_originals(config, permit_id, refine_case=trace_case,
                                               permit_reader_dsn_file=permit_reader_dsn_file)
    source = handoff["evidence"]
    body = {"schema_version": 1, "status": "SAAS_WORDING_ORIGINALS_AUDITED", "run_id": source["run_id"],
            "permit_id": str(permit_id), "paired_evidence_digest": handoff["evidence_digest"],
            "sides": sides, "semantic_verdict": "NOT_EVALUATED", "current_candidate_coverage": [],
            "business_reexecuted": False, "final_eligible": False, "release_authorized": False}
    wording = {**body, "wording_evidence_digest": digest(body)}
    if not phase_source:
        return wording
    # 专用审查任务以派生摘要绑定相同的原配对回执。原输入和原准入结果继续可独立审计。
    enriched = {**source, "wording_review": wording}
    return {**handoff, "evidence": enriched, "evidence_digest": digest(enriched)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--permit-id", type=UUID, required=True)
    parser.add_argument("--phase-source", action="store_true")
    parser.add_argument("--permit-reader-dsn-file", type=Path)
    args = parser.parse_args()
    print(json.dumps(load_wording_originals(args.config, args.permit_id, phase_source=args.phase_source,
                                           permit_reader_dsn_file=args.permit_reader_dsn_file),
                     ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        code = str(error) if re.fullmatch(r"[A-Z_0-9]{1,100}", str(error)) else "SAAS_WORDING_SOURCE_UNAVAILABLE"
        print(json.dumps({"status": "SAAS_WORDING_ORIGINALS_UNAVAILABLE", "code": code}), file=sys.stderr)
        raise SystemExit(2) from None
