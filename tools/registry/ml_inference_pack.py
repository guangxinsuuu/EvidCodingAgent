"""从受信安装读取 ML 规划资产。候选 Git 与规则材料使用各自来源。"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

from .installed_knowledge import BlobReader, _read, registered_installation
from .reference_resolver import LocalGitReader, MaterialError

ROOT = Path(__file__).resolve().parents[2]
RULE = "registry/packs/ml-inference/lease-recovery.txt"
CONTRACT = "protocols/verify-agent/capabilities/ml-lease-recovery-plan.v1.json"
REQUIREMENT = "ML.JOB_RECOVERY"
INVALID_IMAGE_RULE = "registry/packs/ml-inference/invalid-image-settlement.txt"
INVALID_IMAGE_CONTRACT = "protocols/verify-agent/capabilities/ml-invalid-image-plan.v1.json"
INVALID_IMAGE_REQUIREMENT = "ML.INVALID_IMAGE"
RECOVERY = (REQUIREMENT, "已受理推理任务的 Worker 恢复", RULE, CONTRACT, "ml-lease-recovery-plan.v1")
INVALID_IMAGE = (INVALID_IMAGE_REQUIREMENT, "不可解码图片的失败隔离", INVALID_IMAGE_RULE, INVALID_IMAGE_CONTRACT,
                 "ml-invalid-image-plan.v1")
CAPACITY = ("ML.QUEUE_CAPACITY", "推理网关满队列背压", "registry/packs/ml-inference/queue-capacity.txt",
            "protocols/verify-agent/capabilities/ml-queue-capacity-plan.v1.json", "ml-queue-capacity-plan.v1")
# 容量实验单独启用。已登记的恢复、坏图流程继续使用原安装版本。
PROFILES = {"local-advisory.v1": (RECOVERY,), "local-advisory.v2": (RECOVERY, INVALID_IMAGE),
            "local-queue-capacity.v1": (CAPACITY,)}


def installed_catalog(root, catalog_commit, requirement_refs, *, source: BlobReader | None = None):
    """已登记产品 → 安装锁 → 固定版本规则原件和规划合同。

    catalog_commit 来自同一安装绑定。受信装配器不从候选读取规则或允许调用方
    以请求里的文件路径决定规则。目录缺项保留给公共 ReviewRequest 检查。
    """
    try:
        record = registered_installation(ROOT, "ml-inference", catalog_commit)
        binding = record["binding"]
        if (record["schema_version"] != 1 or record["authority_scope"] != "LOCAL_CALIBRATION"
                or binding["pack_id"] != "ml-inference"):
            raise MaterialError("ML_PACK_INSTALLATION_INVALID")
        profiles = PROFILES[binding["revision"]]
        for role in ("knowledge", "execution"):
            manifest = record["files"][role]
            manifest_sha = hashlib.sha256(json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
            if manifest_sha != binding[role]["sha256"]:
                raise MaterialError("ML_PACK_ASSET_MISMATCH")
        reader = LocalGitReader(root) if source is None else source
        requirements, contracts, originals = [], [], []
        for requirement, title, rule_path, contract_path, contract_id in profiles:
            rule = reader.read(catalog_commit, rule_path)
            contract_bytes = _read(ROOT, contract_path)
            if (hashlib.sha256(rule).hexdigest() != record["files"]["knowledge"][rule_path]
                    or hashlib.sha256(contract_bytes).hexdigest() != record["files"]["execution"][contract_path]):
                raise MaterialError("ML_PACK_ASSET_MISMATCH")
            contract = json.loads(contract_bytes)
            if (contract["id"] != contract_id or contract["dispatch_enabled"] is not False
                    or contract["supported_requirements"] != [requirement]):
                raise MaterialError("ML_PACK_CONTRACT_INVALID")
            contracts.append(contract)
            if requirement in requirement_refs:
                reference = {"id": requirement, "title": title, "material_ref": "rule:" + requirement,
                             "review_status": "LOCAL_CALIBRATION"}
                requirements.append(reference)
                originals.append((reference, rule_path, rule))
    except MaterialError:
        raise
    except (KeyError, TypeError, ValueError, OSError, AttributeError):
        raise MaterialError("ML_PACK_INSTALLATION_INVALID") from None
    catalog = {
        "status": "DRAFT", "scope": "LOCAL_SYNTHETIC", "dispatch_authorized": False,
        "requirements": requirements,
        "capabilities": [{"id": contract["capability_ref"], "planning_contract_ref": contract["id"],
                          "requirement_refs": contract["supported_requirements"], "kind": "PHASE_PLAN", "dispatch_enabled": False}
                         for contract in contracts],
        "sources": [],
        "projection": "ALLOWLIST_NO_HISTORICAL_ANSWERS",
    }
    return catalog, contracts, originals
