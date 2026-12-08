"""ML 恢复实验使用的不可变本机资产与受信命令入口。"""
from __future__ import annotations

from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools/platform-boundary"))
from phase_evidence import canonical, digest, read_private, require

ARTIFACTS = ROOT / "artifacts/ml-inference"
LOCK = ROOT / "sut/ml-inference/upstream.lock.json"
DOCKER_BASE = "python@sha256:22eafb370920ad8b429e0aec3fff433e0669968519f5d60469d83729c138b28b"
REDIS_BASE = "redis@sha256:858f009f9709ce576febc734aa78b8f6d624b82571f9ddb6bda4377c833b3499"
IMAGE_ID = re.compile(r"sha256:[0-9a-f]{64}")
GIT_SHA = re.compile(r"[0-9a-f]{40}")


def within_assets(path):
    """调用者只能指定当前项目的准确私有 ML 资产，拒绝跨目录和符号链接。"""
    path = Path(path).absolute()
    require(path.resolve() == path and path.is_relative_to(ARTIFACTS), "ML_LAB_ASSET_PATH_INVALID")
    return path


def private_create(path, value):
    """先以私有权限排他创建，再写入完整回执。异常不会覆盖以前的证据。"""
    payload = canonical(value) + b"\n"
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "wb") as handle:
        handle.write(payload)
        handle.flush()
        os.fsync(handle.fileno())


def docker(*args, timeout=30):
    """仅接收受信代码装配的 Docker 参数。失败保留固定错误码，避免透出环境或内部日志。"""
    try:
        result = subprocess.run(("docker", *args), capture_output=True, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise RuntimeError("ML_LAB_DOCKER_RESULT_UNKNOWN") from None
    require(result.returncode == 0, "ML_LAB_DOCKER_FAILED")
    return result.stdout


def image_receipt(ref):
    value, = json.loads(docker("image", "inspect", ref))
    require(IMAGE_ID.fullmatch(value["Id"]) and value["Os"] == "linux" and value["Architecture"] == "arm64",
            "ML_LAB_IMAGE_IDENTITY_INVALID")
    labels = value.get("Config", {}).get("Labels") or {}
    return {"image_id": value["Id"], "platform": "linux/arm64",
            "ml_dependency_lock_sha256": labels.get("com.evid.ml.dependency-lock"),
            "ml_requirements_sha256": labels.get("com.evid.ml.requirements")}


def git_bytes(repo, *args):
    """只读取本机对象，禁用 replace ref 与全局配置，且不调用候选钩子。"""
    env = {key: value for key, value in os.environ.items() if key in {"PATH", "LANG", "LC_ALL"}}
    env.update(GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_SYSTEM="/dev/null", GIT_NO_REPLACE_OBJECTS="1")
    result = subprocess.run(("git", "-C", str(repo), "-c", "core.hooksPath=/dev/null", *args),
                            env=env, timeout=15, capture_output=True, check=False)
    require(result.returncode == 0, "ML_LAB_GIT_OBJECT_UNAVAILABLE")
    return result.stdout


def upstream_lock():
    return json.loads(LOCK.read_bytes())


def approved_dependency_lock(repo, baseline):
    """Docker 依赖安装只用登记的上游锁。候选和工作树都不能提供安装参数。"""
    require(GIT_SHA.fullmatch(baseline), "ML_LAB_BASELINE_INVALID")
    expected, = [item for item in upstream_lock()["source_files"] if item["path"] == "uv.lock"]
    raw = git_bytes(repo, "show", baseline + ":uv.lock")
    require(len(raw) == expected["size"] and sha256(raw).hexdigest() == expected["sha256"], "ML_LAB_DEPENDENCY_LOCK_CHANGED")
    return raw
