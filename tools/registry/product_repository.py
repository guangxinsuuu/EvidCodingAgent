"""受信产品登记 → 独立 Git checkout → 带真实来源身份的材料命名空间。

产品仓库的物理路径是 src/...；历史能力合同中的逻辑名仍为
services/genai-support-sut/src/...。映射显式记录，不能把逻辑名冒充实际 Git 路径。
模型不能提供注册文件或扩展读取白名单；本机 origin 核验也不声称远端签名证明。
"""
from __future__ import annotations

import json
from pathlib import Path
import re

from .reference_resolver import LocalGitReader, MaterialError, _registered_path

REGISTRATION = Path(__file__).resolve().parents[2] / "config/external-products.v1.json"
GITHUB_URL = re.compile(r"https://github\.com/[A-Za-z0-9-]{1,39}/[A-Za-z0-9_.-]{1,100}\.git", re.ASCII)
GITHUB_ID = re.compile(r"[1-9][0-9]{0,19}", re.ASCII)


def github_registration(value: object) -> dict:
    """安装侧交接只允许绑定 App 已读取的仓库身份，不修改产品源路径白名单。"""
    if not isinstance(value, dict) or value.keys() != {"repository_url", "installation_id", "repository_id"}:
        raise MaterialError("PRODUCT_GITHUB_SOURCE_INVALID")
    url = value["repository_url"]
    if (not isinstance(url, str) or not GITHUB_URL.fullmatch(url) or url.rsplit("/", 1)[-1] in {"..git", "...git"}
            or not all(isinstance(value[key], str) and GITHUB_ID.fullmatch(value[key])
                       for key in ("installation_id", "repository_id"))):
        raise MaterialError("PRODUCT_GITHUB_SOURCE_INVALID")
    return dict(value)


class ProductGitReader(LocalGitReader):
    def __init__(self, root: Path, *, product_id: str, authority_root: Path, github_repository: dict | None = None):
        super().__init__(root)
        if self.root == authority_root.resolve():
            raise MaterialError("PRODUCT_REPOSITORY_MUST_BE_SEPARATE")
        profiles = json.loads(REGISTRATION.read_text())["products"]
        matches = [profile for profile in profiles if profile["id"] == product_id]
        if len(matches) != 1:
            raise MaterialError("PRODUCT_NOT_REGISTERED")
        self.profile = matches[0]
        self.prefix = self.profile["logical_prefix"]
        self.github_repository = github_registration(github_repository) if github_repository is not None else None
        self.repository_url = (self.github_repository or self.profile)["repository_url"]
        # 工作树必须是真正独立的仓库根，不能给子目录而让 Git 向上回落到 EGAP。
        actual = self._git("rev-parse", "--show-toplevel").decode().strip()
        if Path(actual).resolve() != self.root:
            raise MaterialError("PRODUCT_REPOSITORY_ROOT_REQUIRED")
        origin = self._git("config", "--get", "remote.origin.url").decode().strip()
        if origin != self.repository_url:
            raise MaterialError("PRODUCT_REPOSITORY_ORIGIN_MISMATCH")

    def logical_path(self, physical: str) -> str:
        return self.prefix + _registered_path(physical)

    def physical_path(self, logical: str) -> str:
        if not logical.startswith(self.prefix):
            raise MaterialError("SOURCE_FILE_MISSING")
        return _registered_path(logical[len(self.prefix):])

    def allowed(self, logical: str) -> bool:
        physical = self.physical_path(logical)
        return physical in self.profile["source_files"] or any(physical.startswith(p) for p in self.profile["source_prefixes"])

    def read(self, commit: str, path: str) -> bytes:
        return super().read(commit, self.physical_path(path))

    def binding(self, baseline: str, candidate: str, egap_root: Path, *, installed_platform_commit: str | None = None) -> dict:
        """产品身份来自 Git 对象。Gitless 部署可用 GitHub App 的安装版本记录装配器来源。"""
        def revision(commit: str) -> dict:
            if not re.fullmatch(r"[a-f0-9]{40}", commit):
                raise MaterialError("PRODUCT_COMMIT_INVALID")
            return {"commit": commit, "tree": self._git("rev-parse", commit + "^{tree}").decode().strip()}
        github = self.github_repository
        if installed_platform_commit is not None:
            if not github or not re.fullmatch(r"[a-f0-9]{40}", installed_platform_commit) or installed_platform_commit == "0" * 40:
                raise MaterialError("PRODUCT_INSTALLED_PLATFORM_COMMIT_INVALID")
            if (egap_root / ".git").exists() and LocalGitReader(egap_root)._git("rev-parse", "HEAD").decode().strip() != installed_platform_commit:
                raise MaterialError("PRODUCT_INSTALLED_PLATFORM_COMMIT_MISMATCH")
            platform_commit = installed_platform_commit
        else:
            platform_commit = LocalGitReader(egap_root)._git("rev-parse", "HEAD").decode().strip()
        return {"schema_version": 2 if github else 1, "product_id": self.profile["id"],
            "repository_url": self.repository_url, "logical_prefix": self.prefix,
            "baseline": revision(baseline), "candidate": revision(candidate),
            "egap_commit": platform_commit,
            "authority": "REGISTERED_GITHUB_ADVISORY_SOURCE" if github else "OPERATOR_REGISTERED_LOCAL_CHECKOUT",
            "remote_attestation": False,
            **({"github_repository": {key: github[key] for key in ("installation_id", "repository_id")}} if github else {})}
