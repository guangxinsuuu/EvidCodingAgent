"""部署登记的固定知识原件，独立于产品候选与控制面 Git 历史。"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import stat
from typing import Protocol

from .reference_resolver import MaterialError, _registered_path
from .validate_catalog import PACK, parse_yaml

INSTALLATIONS = {
    "saas-support": "config/saas-support-business-pack.v1.json",
    "ml-inference": "config/ml-inference-business-pack.v1.json",
}
ML_REVISED_INSTALLATION = "config/ml-inference-business-pack.v2.json"
ML_CAPACITY_INSTALLATION = "config/ml-inference-capacity-business-pack.v1.json"
ML_ADDITIONAL_INSTALLATIONS = (ML_REVISED_INSTALLATION, ML_CAPACITY_INSTALLATION)
MAX_BYTES = 1024 * 1024
SHA = re.compile(r"[a-f0-9]{64}")
REVISION = re.compile(r"[a-f0-9]{40}")


class BlobReader(Protocol):
    """目录的固定版本材料读取接口。正文访问仍由 ReferenceResolver 控制。"""

    def read(self, commit: str, path: str) -> bytes: ...


def _require(ok, code):
    if not ok:
        raise MaterialError(code)


def _read(root: Path, name: str) -> bytes:
    """从同一打开文件描述符限制读取，不跟随符号链接或特殊文件。"""
    path = root / _registered_path(name)
    try:
        _require(path.resolve(strict=True) == path, "INSTALLED_KNOWLEDGE_PATH_CHANGED")
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            _require(stat.S_ISREG(info.st_mode) and info.st_size <= MAX_BYTES, "INSTALLED_KNOWLEDGE_FILE_INVALID")
            raw = stream.read(MAX_BYTES + 1)
            _require(len(raw) == info.st_size, "INSTALLED_KNOWLEDGE_FILE_CHANGED")
            return raw
    except (OSError, RuntimeError):
        raise MaterialError("INSTALLED_KNOWLEDGE_UNAVAILABLE") from None


def registered_installation(root: Path, pack_id: str, catalog_commit: str) -> dict:
    """按安装登记的完整来源版本选择清单；请求不能提供任意清单路径。"""
    primary = INSTALLATIONS[pack_id]
    paths = (primary, *ML_ADDITIONAL_INSTALLATIONS) if pack_id == "ml-inference" else (primary,)
    found = False
    for path in paths:
        if not (root / path).exists():
            continue
        found = True
        installation = json.loads(_read(root, path))
        if installation["binding"]["knowledge"]["revision"] == catalog_commit:
            return installation
    raise MaterialError("INSTALLED_KNOWLEDGE_REVISION_MISMATCH" if found else "INSTALLED_KNOWLEDGE_UNAVAILABLE")


class InstalledKnowledgeReader:
    """App 装配 → 固定安装清单 → 目录校验器和已有正文 ACL。

    目录文件与规则原文可对应两个历史修订。安装以文件摘要核对实物，仍使用这些修订
    标识区分来源。这个端口只为已登记知识文件提供读取，不能打开执行资产或产品源码。
    """

    def __init__(self, root: Path, pack_id: str, catalog_commit: str, approved_digest: str):
        self._root = root.resolve()
        try:
            installation = registered_installation(self._root, pack_id, catalog_commit)
            binding = installation["binding"]
            knowledge = binding["knowledge"]
            self._files = installation["files"]["knowledge"]
            _require(installation["schema_version"] == 1
                     and installation["authority_scope"] == "LOCAL_CALIBRATION"
                     and binding["pack_id"] == pack_id and knowledge["asset_id"] == pack_id + ".knowledge"
                     and isinstance(self._files, dict) and 1 <= len(self._files) <= 64
                     and all(_registered_path(name) and isinstance(sha, str) and SHA.fullmatch(sha)
                             for name, sha in self._files.items()), "INSTALLED_KNOWLEDGE_BINDING_INVALID")
            # 绑定来自 App 在创建项目时冻结的摘要。即使资产与本地清单同时更新，
            # 旧配置也必须拒绝这次装配，避免混用两版规则。
            manifest_digest = hashlib.sha256(json.dumps(
                self._files, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
            _require(manifest_digest == knowledge["sha256"] == approved_digest,
                     "INSTALLED_KNOWLEDGE_BINDING_INVALID")
            self._revision = knowledge["revision"]
            _require(REVISION.fullmatch(self._revision) and self._revision == catalog_commit,
                     "INSTALLED_KNOWLEDGE_REVISION_MISMATCH")
            self._basis = self._revision
            if pack_id == "saas-support":
                provenance = parse_yaml(self.read(self._revision, str(PACK / "provenance.yaml")))
                self._basis = provenance["catalog_basis_commit"]
                _require(REVISION.fullmatch(self._basis), "INSTALLED_KNOWLEDGE_BASIS_INVALID")
        except MaterialError:
            raise
        except (AttributeError, KeyError, TypeError, ValueError):
            raise MaterialError("INSTALLED_KNOWLEDGE_BINDING_INVALID") from None

    def read(self, commit: str, name: str) -> bytes:
        name = _registered_path(name)
        expected = self._revision if name.startswith(str(PACK) + "/") else self._basis
        _require(commit == expected and name in self._files, "INSTALLED_KNOWLEDGE_MATERIAL_NOT_BOUND")
        raw = _read(self._root, name)
        _require(hashlib.sha256(raw).hexdigest() == self._files[name], "INSTALLED_KNOWLEDGE_DIGEST_MISMATCH")
        return raw
