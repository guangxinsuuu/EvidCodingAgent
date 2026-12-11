#!/usr/bin/env python3
"""support:build → 冻结 Git 对象 → 构建镜像 → 交给独立部署入口核对。

构建操作单独升级。执行器仍按已登记的版本核对历史许可与独立 QA。
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile
from uuid import uuid4

import product
from tools.registry.reference_resolver import MaterialError


def build_context(repo: Path, commit: str, destination: Path) -> dict:
    """复用 Git 文件校验，在私有临时目录内固定 Docker COPY 所见的权限。"""
    source = product.build_context(repo, commit, destination)
    # Git 不记录目录权限。镜像中的非 root 进程需要遍历源码目录；外层临时目录仍保持私有。
    for directory, _, _ in os.walk(destination):
        Path(directory).chmod(0o755)
    return source


def build(repo: Path, commit: str, *, no_cache: bool = False) -> dict:
    """新操作与唯一镜像 tag 在派发前入账。超时保留原身份，由 build-status 查询。"""
    operation = uuid4().hex
    tag = f"evid-support-build:{operation}"
    product.BUILDS.mkdir(parents=True, exist_ok=True)
    record_path = product.BUILDS / f"{operation}.json"
    with tempfile.TemporaryDirectory(prefix="evid-context-") as temporary:
        context = Path(temporary) / "context"
        context.mkdir()
        source = build_context(repo, commit, context)
        record = {
            "schema_version": 1, "operation_id": operation, "tag": tag, "status": "BUILDING", "source": source,
            "egap_commit": product.deployment.command(["git", "rev-parse", "HEAD"]),
            "host_source_sha256": product.sha(Path(__file__)),
            "context_reader_sha256": product.sha(Path(product.__file__)),
            "cache_policy": "BYPASS" if no_cache else "REUSE_ALLOWED",
        }
        product.deployment.save(record_path, record)
        # 历史缓存可能保留旧目录权限。跳过缓存必须是显式的新构建，便于审计和限额。
        command = ["docker", "build"]
        if no_cache:
            command.append("--no-cache")
        command.extend(["--build-arg", f"PRODUCT_REVISION={commit}", "--tag", tag, str(context)])
        try:
            result = subprocess.run(command, cwd=product.ROOT, capture_output=True, text=True, timeout=600,
                                    env={key: value for key, value in os.environ.items() if key in product.SYSTEM_ENV})
        except subprocess.TimeoutExpired:
            record["status"] = "UNKNOWN"
            product.deployment.save(record_path, record)
            return {"status": "UNKNOWN", "operation_id": operation}
        log = product.BUILDS / f"{operation}.private.log"
        with open(log, "x", opener=lambda path, flags: os.open(path, flags, 0o600)) as stream:
            stream.write(result.stdout + result.stderr)
        if result.returncode != 0:
            record["status"] = "FAILED"
            product.deployment.save(record_path, record)
            return {"status": "FAILED", "operation_id": operation}
    # 继续写入相同镜像索引，由 product.py 的部署与受信观察复用。
    return product.reconcile_build(operation)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--product-repo", type=Path, required=True)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--no-cache", action="store_true", help="登记新构建并绕过历史 Docker 构建缓存")
    args = parser.parse_args()
    try:
        result = build(args.product_repo, args.commit, no_cache=args.no_cache)
    except (MaterialError, ValueError, KeyError, OSError, RuntimeError, subprocess.SubprocessError) as error:
        result = {"status": "INCOMPLETE", "error_code": getattr(error, "code", "PRODUCT_HOST_OPERATION_FAILED")}
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result.get("status") == "BUILT" else 2


if __name__ == "__main__":
    raise SystemExit(main())
