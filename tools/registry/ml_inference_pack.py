"""从受信安装读取 ML 规划资产。候选 Git 与规则材料使用各自来源。"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

from .installed_knowledge import BlobReader
from .reference_resolver import LocalGitReader, MaterialError

ROOT = Path(__file__).resolve().parents[2]
INSTALLATION = "config/ml-inference-business-pack.v1.json"
RULE = "registry/packs/ml-inference/lease-recovery.txt"
CONTRACT = "protocols/verify-agent/capabilities/ml-lease-recovery-plan.v1.json"
REQUIREMENT = "ML.JOB_RECOVERY"


def installed_catalog(root, catalog_commit, requirement_refs, *, source: BlobReader | None = None):
    """已登记产品 → 安装锁 → 固定版本规则原件和规划合同。

    catalog_commit 来自同一安装绑定。受信装配器不从候选读取规则或允许调用方
    以请求里的文件路径决定规则。目录缺项保留给公共 ReviewRequest 检查。
    """
    try:
        installation = _installed_bytes(INSTALLATION)
        record = json.loads(installation)
        binding = record["binding"]
        if (record["schema_version"] != 1 or record["authority_scope"] != "LOCAL_CALIBRATION"
                or binding["pack_id"] != "ml-inference"):
            raise MaterialError("ML_PACK_INSTALLATION_INVALID")
        if catalog_commit != binding["knowledge"]["revision"]:
            raise MaterialError("ML_PACK_CATALOG_REVISION_MISMATCH")
        contract_bytes = _installed_bytes(CONTRACT)
        rules = (LocalGitReader(root) if source is None else source).read(catalog_commit, RULE)
        for role, path, raw in (("knowledge", RULE, rules), ("execution", CONTRACT, contract_bytes)):
            manifest = record["files"][role]
            manifest_sha = hashlib.sha256(json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
            if hashlib.sha256(raw).hexdigest() != manifest.get(path) or manifest_sha != binding[role]["sha256"]:
                raise MaterialError("ML_PACK_ASSET_MISMATCH")
        contract = json.loads(contract_bytes)
        if (contract["id"] != "ml-lease-recovery-plan.v1" or contract["dispatch_enabled"] is not False
                or contract["supported_requirements"] != [REQUIREMENT]):
            raise MaterialError("ML_PACK_CONTRACT_INVALID")
    except MaterialError:
        raise
    except (KeyError, TypeError, ValueError, OSError, AttributeError):
        raise MaterialError("ML_PACK_INSTALLATION_INVALID") from None
    requirement = {"id": REQUIREMENT, "title": "已受理推理任务的 Worker 恢复",
                   "material_ref": "rule:" + REQUIREMENT, "review_status": "LOCAL_CALIBRATION"}
    catalog = {
        "status": "DRAFT", "scope": "LOCAL_SYNTHETIC", "dispatch_authorized": False,
        "requirements": [requirement] if REQUIREMENT in requirement_refs else [],
        "capabilities": [{"id": contract["capability_ref"], "planning_contract_ref": contract["id"],
                          "requirement_refs": [REQUIREMENT], "kind": "PHASE_PLAN", "dispatch_enabled": False}],
        "sources": [],
        "projection": "ALLOWLIST_NO_HISTORICAL_ANSWERS",
    }
    return catalog, contract, rules


def _installed_bytes(name):
    path = ROOT / name
    if path != path.resolve():
        raise MaterialError("ML_PACK_INSTALLATION_INVALID")
    return path.read_bytes()
