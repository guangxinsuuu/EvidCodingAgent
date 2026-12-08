#!/usr/bin/env python3
"""构建本机 ML 执行镜像。网络只用于安装固定且带哈希的公开二进制依赖。"""
from __future__ import annotations

import argparse
from importlib.metadata import distributions
import json
from pathlib import Path
import re
import tomllib

from lease_lab_assets import (DOCKER_BASE, REDIS_BASE, approved_dependency_lock, docker, image_receipt,
                              private_create, require, sha256, within_assets)

RUNTIME_DOCKERFILE = """\
FROM {base}
COPY requirements.txt /tmp/requirements.txt
RUN python -m pip install --disable-pip-version-check --index-url https://pypi.org/simple \\
    --require-hashes --only-binary=:all: --no-cache-dir -r /tmp/requirements.txt \\
    && python -m pip check \\
    && python -c 'import onnxruntime, fastapi, redis, PIL, uvicorn; assert onnxruntime.get_available_providers()'
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONNOUSERSITE=1 OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1
"""


def locked_requirements(raw_lock, inventory):
    """根据已验收的运行依赖集合选取版本，安装物仍须匹配上游锁中的 wheel 哈希。"""
    packages = {(p["name"], p["version"]): p for p in tomllib.loads(raw_lock.decode())["package"]}
    selected = {}
    for raw_name, version in inventory:
        name = re.sub(r"[-_.]+", "-", raw_name).lower()
        require(re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", name) and
                re.fullmatch(r"[0-9][a-zA-Z0-9.+-]*", version) and name not in selected,
                "ML_RUNTIME_INVENTORY_INVALID")
        package = packages.get((name, version))
        require(package is not None and package.get("source") == {"registry": "https://pypi.org/simple"},
                "ML_RUNTIME_UNREGISTERED_DEPENDENCY")
        hashes = sorted({wheel["hash"] for wheel in package.get("wheels", [])})
        require(hashes and all(re.fullmatch(r"sha256:[0-9a-f]{64}", value) for value in hashes),
                "ML_RUNTIME_WHEELS_NOT_PINNED")
        target = "uvicorn[standard]" if name == "uvicorn" else name
        selected[name] = f"{target}=={version} " + " ".join("--hash=" + value for value in hashes)
    require({"onnxruntime", "fastapi", "redis", "pillow", "uvicorn"} <= set(selected), "ML_RUNTIME_INVENTORY_INCOMPLETE")
    return ("\n".join(selected[name] for name in sorted(selected)) + "\n").encode()


def prepare(repo, baseline, site_packages, output):
    """本机依赖验收 → 上游锁校验 → 镜像构建 → 固定运行制品回执。"""
    repo, site_packages, output = (within_assets(path) for path in (repo, site_packages, output))
    require(output.parent.is_dir() and re.fullmatch(r"lease-runtime-[a-z0-9-]{3,40}", output.name),
            "ML_RUNTIME_OUTPUT_INVALID")
    lock = approved_dependency_lock(repo, baseline)
    # 只读取已经验收的环境中的 distribution 元数据，不 import 任何候选或依赖模块。
    inventory = [(item.metadata["Name"], item.version) for item in distributions(path=[str(site_packages)])]
    requirements = locked_requirements(lock, inventory)
    lock_sha, req_sha = sha256(lock).hexdigest(), sha256(requirements).hexdigest()
    output.mkdir(mode=0o700)
    (output / "requirements.txt").write_bytes(requirements)
    dockerfile = RUNTIME_DOCKERFILE.format(base=DOCKER_BASE).encode()
    (output / "Dockerfile").write_bytes(dockerfile)
    docker("build", "--platform", "linux/arm64", "--pull=false", "--label", "com.evid.ml.dependency-lock=" + lock_sha,
           "--label", "com.evid.ml.requirements=" + req_sha, "--iidfile", str(output / "image.id"),
           str(output), timeout=240)
    image = image_receipt((output / "image.id").read_text().strip())
    require(image["ml_dependency_lock_sha256"] == lock_sha and image["ml_requirements_sha256"] == req_sha,
            "ML_RUNTIME_BUILD_IDENTITY_MISMATCH")
    receipt = {"status": "REGISTERED_ML_RUNTIME_IMAGE", "runtime": image, "redis": image_receipt(REDIS_BASE),
               "dockerfile_sha256": sha256(dockerfile).hexdigest(), "base": image_receipt(DOCKER_BASE)}
    private_create(output / "build.private.json", receipt)
    return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repository", type=Path, required=True)
    parser.add_argument("--baseline", required=True)
    parser.add_argument("--inventory-site-packages", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    result = prepare(args.repository, args.baseline, args.inventory_site_packages, args.output)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
