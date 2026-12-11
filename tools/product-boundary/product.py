#!/usr/bin/env python3
"""pnpm support:* → EGAP 受信宿主 → 固定 Git 构建上下文 / 独立 Docker 工程。

不运行产品 checkout 里的 deploy.py，也不使用产品 .venv。候选只在构建与运行
容器内执行；宿主复制固定 Git 对象，不携带产品工作树中的 .local/凭据。
此本机 Docker 信任域仍不等于企业沙盒、远端构建签名或 IAM。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from uuid import uuid4

import deployment

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from tools.registry.product_repository import ProductGitReader
from tools.registry.reference_resolver import LocalGitReader, MaterialError

STATE = ROOT / "artifacts/product-host"
BUILDS = STATE / "builds"
PYTHON = Path(__file__).resolve().parent / ".venv/bin/python"
SYSTEM_ENV = {"PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"}


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def checkout(repo: Path) -> ProductGitReader:
    return ProductGitReader(repo, product_id="evid-support", authority_root=ROOT)


def build_context(repo: Path, commit: str, destination: Path) -> dict:
    """Git blob → 新的空目录；拒绝软链接/子模块，不执行 export-ignore、filter 或 hook。

    构建上下文来自已提交普通文件，工作树中即使有明文凭据也不进入 Docker。
    清单覆盖传给构建器的字节；Dockerfile 对镜像内容的选择仍属于待审查产品变化。
    """
    git = checkout(repo)
    if not re.fullmatch(r"[a-f0-9]{40}", commit) or git._git("cat-file", "-t", commit).strip() != b"commit":
        raise MaterialError("PRODUCT_COMMIT_REQUIRED")
    listing = git._git("ls-tree", "-r", "-z", commit).split(b"\0")
    reader = LocalGitReader(repo)
    files, total = [], 0
    for entry in filter(None, listing):
        meta, raw_path = entry.split(b"\t", 1)
        mode, kind, blob = meta.split()
        path = raw_path.decode("utf-8")
        if mode not in (b"100644", b"100755") or kind != b"blob":
            raise MaterialError("BUILD_CONTEXT_REGULAR_FILES_ONLY")
        if any(part in {".local", "artifacts", ".venv"} for part in Path(path).parts):
            raise MaterialError("BUILD_CONTEXT_PRIVATE_PATH")
        raw = reader.read(commit, path)
        total += len(raw)
        if total > 20 * 1024 * 1024 or len(files) >= 2000:
            raise MaterialError("BUILD_CONTEXT_TOO_LARGE")
        target = destination / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(raw)
        target.chmod(0o755 if mode == b"100755" else 0o644)
        files.append({"path": path, "blob": blob.decode(), "sha256": hashlib.sha256(raw).hexdigest(), "mode": mode.decode()})
    if not (destination / "Dockerfile").is_file():
        raise MaterialError("PRODUCT_DOCKERFILE_REQUIRED")
    # Git 不记录目录权限。Docker COPY 会保留子目录权限，所以要在冻结上下文中统一目录模式，
    # 让以非 root UID 运行的镜像能导入源码。build() 的外层临时目录仍保持私有。
    for directory, _, _ in os.walk(destination):
        Path(directory).chmod(0o755)
    return {"repository_url": git.profile["repository_url"], "commit": commit,
            "tree": git._git("rev-parse", commit + "^{tree}").decode().strip(), "files": files,
            "bytes": total, "scope": "LOCAL_SYNTHETIC_PRODUCT"}


def build(repo: Path, commit: str, *, no_cache: bool = False) -> dict:
    """冻结 Git 输入并登记新的构建。build-status 查询同一 tag，未知结果不会自动重建。"""
    operation = uuid4().hex
    BUILDS.mkdir(parents=True, exist_ok=True)
    record_path = BUILDS / (operation + ".json")
    tag = "evid-support-build:" + operation
    with tempfile.TemporaryDirectory(prefix="evid-context-") as temporary:
        context = Path(temporary) / "context"
        context.mkdir()
        source = build_context(repo, commit, context)
        record = {"schema_version": 1, "operation_id": operation, "tag": tag, "status": "BUILDING", "source": source,
                  "cache_policy": "BYPASS" if no_cache else "REUSE_ALLOWED",
                  "egap_commit": deployment.command(["git", "rev-parse", "HEAD"]), "host_source_sha256": sha(Path(__file__))}
        deployment.save(record_path, record)
        # 历史缓存可能留有旧的目录权限。由显式新操作跳过缓存，保留旧镜像与回执以便对账。
        command = ["docker", "build"]
        if no_cache:
            command.append("--no-cache")
        command.extend(["--build-arg", "PRODUCT_REVISION=" + commit, "--tag", tag, str(context)])
        try:
            result = subprocess.run(command, cwd=ROOT, capture_output=True, text=True, timeout=600,
                env={key:value for key,value in os.environ.items() if key in SYSTEM_ENV})
        except subprocess.TimeoutExpired:
            record["status"] = "UNKNOWN"
            deployment.save(record_path, record)
            return {"status": "UNKNOWN", "operation_id": operation}
        log = BUILDS / (operation + ".private.log")
        with log.open("w") as stream:
            os.chmod(log, 0o600)
            stream.write(result.stdout + result.stderr)
        if result.returncode:
            record["status"] = "FAILED"
            deployment.save(record_path, record)
            return {"status": "FAILED", "operation_id": operation}
    return reconcile_build(operation)


def reconcile_build(operation: str) -> dict:
    """只查询原构建的唯一 tag；不重复执行 Dockerfile 或下载依赖。"""
    if not re.fullmatch(r"[a-f0-9]{32}", operation):
        raise MaterialError("BUILD_OPERATION_INVALID")
    path = BUILDS / (operation + ".json")
    record = json.loads(path.read_text())
    image = json.loads(deployment.command(["docker", "image", "inspect", record["tag"]]))[0]
    if image["Config"].get("Labels", {}).get("org.opencontainers.image.revision") != record["source"]["commit"]:
        raise MaterialError("BUILD_REVISION_MISMATCH")
    record.update(status="BUILT", image_id=image["Id"])
    deployment.save(path, record)
    deployment.save(BUILDS / (image["Id"].removeprefix("sha256:") + ".image.json"), record)
    return {"status": "BUILT", "operation_id": operation, "image_id": image["Id"], "product_commit": record["source"]["commit"]}


def registered_directory(identity: str | None) -> Path:
    if identity is None:
        identity = json.loads((STATE / "active.json").read_text())["deployment_id"]
    if not re.fullmatch(r"evid-sut-[a-f0-9]{12}", identity):
        raise MaterialError("DEPLOYMENT_ID_INVALID")
    directory = deployment.DEPLOYMENTS / identity
    manifest = json.loads((directory / "manifest.json").read_text())
    if manifest["deployment_id"] != identity or sha(directory / "compose.json") != manifest["compose_sha256"]:
        raise MaterialError("DEPLOYMENT_SPEC_CHANGED")
    for role, expected in manifest.get("role_config_sha256", {}).items():
        if role not in {"init", "api", "relay", "worker", "gateway", "model-access"} or sha(directory / (role + ".private.json")) != expected:
            raise MaterialError("DEPLOYMENT_ROLE_CONFIG_CHANGED")
    return directory


def start(directory: Path, *, network_pool: str | None = None, select_active: bool = True) -> dict:
    """核对来源 → 启动原工程 → inspect；完整观察后才替换默认部署指针。

    Docker 超时可能已创建部分容器。将原 ID 交给 status 对账，启动入口不自动重发。
    """
    from platform_attachment import validate_attachment
    validate_attachment(directory)
    manifest = json.loads((directory / "manifest.json").read_text())
    if "commercial_source_binding" in manifest:
        from commercial_attachment import validate
        validate(manifest["commercial_source_binding"])
    from model_attachment import validate as validate_model
    validate_model(directory, running=False)
    identity = {"deployment_id": directory.name, "product_commit": manifest["product_revision"],
                "image_id": manifest["product_image_id"]}
    try:
        if network_pool is None:
            deployment.command(["docker", "compose", "-f", str(directory / "compose.json"), "up", "-d"])
        else:
            sys.path.insert(0, str(ROOT / "tools/platform-boundary"))
            from compose_network import operate
            operate(directory.name, network_pool, start=True)
        receipt = deployment.inspect(directory, allow_absent=True, timeout=12)
        incomplete = {key: receipt[key] for key in ("missing_roles", "unready_roles", "missing_endpoints")}
        if any(incomplete.values()):
            return {**identity, "status": "INCOMPLETE", "error_code": "PRODUCT_START_INCOMPLETE", **incomplete}
        validate_model(directory)
    except (OSError, subprocess.TimeoutExpired, RuntimeError, ValueError) as error:
        code = getattr(error, "code", None)
        if isinstance(error, (OSError, subprocess.TimeoutExpired)) or code == "PHASE_DOCKER_COMMAND_UNCONFIRMED":
            return {**identity, "status": "UNKNOWN", "error_code": code or "PRODUCT_START_UNCONFIRMED"}
        return {**identity, "status": "INCOMPLETE", "error_code": code or "PRODUCT_HOST_OPERATION_FAILED"}
    if select_active:
        deployment.save(STATE / "active.json", {"deployment_id": receipt["deployment_id"]})
    return {**identity, "status": "STARTED_NOT_BUSINESS_VERIFIED", "endpoints": receipt["endpoints"]}


def status(directory: Path) -> dict:
    """通过当前 Docker 观察对账原部署。保留 roles 字段，补充故障信息与实际缺失角色。"""
    try:
        receipt = deployment.inspect(directory, allow_absent=True, timeout=12)
    except (OSError, RuntimeError, subprocess.TimeoutExpired):
        return {"status": "UNKNOWN", "deployment_id": directory.name,
                "error_code": "PRODUCT_DEPLOYMENT_OBSERVATION_UNAVAILABLE"}
    return {"status": "OBSERVED", "deployment_id": directory.name, "product_commit": receipt["product_revision"],
            **{key: receipt[key] for key in ("observed_at", "endpoints", "missing_roles", "unready_roles", "missing_endpoints")},
            "roles": {row["role"]: row["state"] for row in receipt["containers"]},
            "role_details": {row["role"]: {key: row[key] for key in ("container_id", "state", "exit_code", "oom_killed", "health")}
                             for row in receipt["containers"]}}


def up(repo: Path, image: str, *, platform: dict | None = None, commercial_project: str | None = None,
       local_model: str | None = None, model_call_limit: int = 8, prepare_only: bool = False,
       network_pool: str | None = None, select_active: bool = True) -> dict:
    """固定受信构建与配置后才启动；prepare_only 留下精确 ID，供可恢复的启动流程继续。"""
    product = checkout(repo)
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", image):
        raise MaterialError("IMMUTABLE_IMAGE_REQUIRED")
    record = json.loads((BUILDS / (image.removeprefix("sha256:") + ".image.json")).read_text())
    if record["status"] != "BUILT" or record["image_id"] != image or record["source"]["repository_url"] != product.profile["repository_url"]:
        raise MaterialError("TRUSTED_BUILD_RECEIPT_REQUIRED")
    if product._git("rev-parse", record["source"]["commit"] + "^{tree}").decode().strip() != record["source"]["tree"]:
        raise MaterialError("PRODUCT_TREE_MISMATCH")
    directory = deployment.prepare(image)
    if platform:
        from platform_attachment import attach
        attach(directory, **platform)
    if commercial_project:
        if not platform:
            raise MaterialError("COMMERCIAL_NATIVE_PLATFORM_REQUIRED")
        from commercial_attachment import attach as attach_commercial
        attach_commercial(directory, platform["repo"], commercial_project)
    if local_model:
        from model_attachment import attach as attach_model
        attach_model(directory, local_model, model_call_limit)
    manifest = json.loads((directory / "manifest.json").read_text())
    if manifest["product_revision"] != record["source"]["commit"]:
        raise MaterialError("DEPLOYMENT_BUILD_MISMATCH")
    manifest.update(compose_sha256=sha(directory / "compose.json"), build_operation_id=record["operation_id"],
        product_repository_url=product.profile["repository_url"], egap_host_commit=deployment.command(["git", "rev-parse", "HEAD"]),
        egap_host_source_sha256=sha(Path(__file__)),
        host_module_sha256={str(path.relative_to(ROOT)): sha(path) for path in (
            Path(__file__), Path(deployment.__file__), Path(__file__).with_name("platform_attachment.py"),
            Path(__file__).with_name("commercial_attachment.py"),
            Path(__file__).with_name("model_attachment.py"),
            ROOT / "tools/platform-boundary/bind_platform.py")},
        role_config_sha256={role: sha(directory / (role + ".private.json")) for role in
                           ("init", "api", "relay", "worker", "gateway", *(("model-access",) if local_model else ()))})
    deployment.save(directory / "manifest.json", manifest)
    registered = registered_directory(directory.name)
    if prepare_only:
        return {"status": "PREPARED_NOT_STARTED", "deployment_id": registered.name,
                "product_commit": manifest["product_revision"], "image_id": image}
    return start(registered, network_pool=network_pool, select_active=select_active)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("setup", "build", "build-status", "up", "start", "status", "smoke", "stop", "down"))
    parser.add_argument("--product-repo", type=Path)
    parser.add_argument("--commit")
    parser.add_argument("--no-cache", action="store_true", help="build 创建新构建记录，并跳过历史 Docker 构建缓存")
    parser.add_argument("--image")
    parser.add_argument("--operation")
    parser.add_argument("--deployment")
    parser.add_argument("--reference-reader-config", type=Path)
    parser.add_argument("--platform-repo", type=Path)
    parser.add_argument("--platform-project")
    parser.add_argument("--platform-enrollment", type=Path)
    parser.add_argument("--platform-seed", type=Path)
    parser.add_argument("--platform-access-id")
    parser.add_argument("--commercial-project")
    parser.add_argument("--local-model")
    parser.add_argument("--model-call-limit", type=int, default=8)
    parser.add_argument("--prepare-only", action="store_true", help="up 只登记部署，记录可恢复启动的准确 ID")
    parser.add_argument("--network-pool", help="由操作员指定的本机实验私网 CIDR，供该部署单独分配子网")
    parser.add_argument("--no-select", action="store_true", help="启动但不替换默认 active 部署")
    args = parser.parse_args()
    if args.no_cache and args.action != "build":
        parser.error("--no-cache requires build")
    if args.action == "setup":
        uv = ROOT / "tmp/genai-tooling/bin/uv"
        if not uv.is_file():
            raise MaterialError("PINNED_UV_REQUIRED")
        deployment.command([str(uv), "sync", "--locked", "--project", str(Path(__file__).parent),
            "--python", sys.executable, "--no-managed-python", "--cache-dir", str(ROOT / "tmp/uv-cache")])
        result = {"status": "HOST_ENV_READY"}
    elif args.action == "build":
        if not args.product_repo or not args.commit:
            raise MaterialError("PRODUCT_REPO_AND_COMMIT_REQUIRED")
        result = build(args.product_repo, args.commit, no_cache=args.no_cache)
    elif args.action == "build-status":
        result = reconcile_build(args.operation or "")
    elif args.action == "up":
        if not args.product_repo:
            raise MaterialError("PRODUCT_REPOSITORY_REQUIRED")
        platform_args = (args.platform_repo, args.platform_project, args.platform_enrollment, args.platform_seed)
        if (any(platform_args) or args.platform_access_id) and not all(platform_args):
            raise MaterialError("COMPLETE_PLATFORM_BINDING_REQUIRED")
        platform = dict(repo=args.platform_repo.resolve(), project=args.platform_project,
            enrollment_path=args.platform_enrollment, seed_path=args.platform_seed, access_id=args.platform_access_id) if all(platform_args) else None
        result = up(args.product_repo, args.image or "", platform=platform, commercial_project=args.commercial_project,
                    local_model=args.local_model, model_call_limit=args.model_call_limit, prepare_only=args.prepare_only,
                    network_pool=args.network_pool, select_active=not args.no_select)
    else:
        directory = registered_directory(args.deployment)
        if args.action == "start":
            result = start(directory, network_pool=args.network_pool, select_active=not args.no_select)
        elif args.action == "status":
            result = status(directory)
        elif args.action == "smoke":
            if not args.product_repo or not PYTHON.is_file():
                raise MaterialError("PRODUCT_REPO_AND_HOST_SETUP_REQUIRED")
            if not args.reference_reader_config:
                raise MaterialError("INDEPENDENT_ACCEPTANCE_READER_REQUIRED")
            output = ROOT / "artifacts/product-boundary" / ("run-" + uuid4().hex)
            environment = {key:value for key,value in os.environ.items() if key in SYSTEM_ENV}
            os.execve(PYTHON, [str(PYTHON), str(Path(__file__).with_name("observe_product.py")), "--deployment", str(directory),
                "--product-repo", str(args.product_repo.resolve()), "--output", str(output),
                "--reference-reader-config", str(args.reference_reader_config.resolve())], environment)
        else:
            # down 保留专有卷；删除业务数据必须是另一个明确操作，不能由清理默认触发。
            deployment.inspect(directory)
            deployment.command(["docker", "compose", "-f", str(directory / "compose.json"), args.action])
            result = {"status": "STOPPED" if args.action == "stop" else "CONTAINERS_REMOVED_DATA_RETAINED", "deployment_id": directory.name}
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result.get("status") not in {"FAILED", "UNKNOWN", "INCOMPLETE"} else 2


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (MaterialError, ValueError, KeyError, OSError, RuntimeError, subprocess.SubprocessError) as error:
        print(json.dumps({"status": "INCOMPLETE", "error_code": getattr(error, "code", "PRODUCT_HOST_OPERATION_FAILED")}))
        raise SystemExit(2)
