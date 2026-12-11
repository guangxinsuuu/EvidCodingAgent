#!/usr/bin/env python3
"""可复现的本地 Verify Agent 校准启动器，不导入或启动被测业务。

operator → 固定发布材料包 → 自有/借用 Ollama → TS PostgreSQL Runtime →
Python LangGraph → 本 run 的只读账本导出 → 精确回收本启动器拥有的进程。
本工具不 pull 模型、不启动云端推理、不生成 PASS、不删除数据库或历史证据。
数据库连接文件必须指向操作者为这次验证准备的专用 PostgreSQL 数据库。
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from uuid import uuid4


ROOT = Path(__file__).resolve().parents[1]
VERIFY_SERVICE = ROOT / "services/verify-agent"
RUNTIME_PACKAGE = ROOT / "packages/verify-runtime"
MAX_RESPONSE_BYTES = 2 * 1024 * 1024
SERVER_PROFILES = ("DEFAULT", "FLASH_F16_SERIAL")

# 固定程序而非模型生成脚本；凭据从 0600 config 读入，不放 argv/environment。
# 表名在代码中冻结，所有 SQL 值通过参数绑定；只导出准确 run，不扫整库。
EXPORT_LEDGER = r"""
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
const [configPath, outputPath, packagePath] = process.argv.slice(1);
const config = JSON.parse(await readFile(configPath, 'utf8'));
const require = createRequire(packagePath);
const { Pool } = require('pg');
const pool = new Pool({connectionString:config.database_url, max:1, connectionTimeoutMillis:3000});
try {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const runs = await client.query('SELECT id,bundle_digest,state,bundle,created_at FROM verify_runtime.runs WHERE id=$1', [config.run_id]);
    if (runs.rows.length !== 1) throw new Error('RUN_NOT_FOUND');
    const output = {schema_version:1, run_id:config.run_id, exported_at:new Date().toISOString(), scope:'LOCAL_SYNTHETIC_PLANNING', run:runs.rows[0]};
    for (const table of ['calls', 'operations', 'outbox', 'events']) {
      const order = table === 'events' ? 'seq' : 'created_at,id';
      output[table] = (await client.query(`SELECT * FROM verify_runtime.${table} WHERE run_id=$1 ORDER BY ${order}`, [config.run_id])).rows;
    }
    await client.query('COMMIT');
    await writeFile(outputPath, JSON.stringify(output, null, 2)+'\n', {flag:'wx', mode:0o600});
  } finally {client.release();}
} finally {await pool.end();}
"""


class DriverError(RuntimeError):
    """只使用固定错误码，避免连接串和模型正文出现在错误信息里。"""


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, file, code, message, headers, new_url):
        return None


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def private_write(path: Path, value: object, *, text: bool = False) -> None:
    """0600 原子更新本轮账本；输出目录独占创建，因此不会覆盖上一轮证据。"""
    temporary = path.with_name(path.name + "." + uuid4().hex + ".tmp")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
            stream.write(str(value) if text else json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def clean_environment() -> dict[str, str]:
    """子进程只继承本地运行需要的非凭据项，不继承任意云端模型/trace出口。"""
    environment = {key: os.environ[key] for key in ("PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL") if key in os.environ}
    environment.update(PYTHONNOUSERSITE="1", LANGSMITH_TRACING="false", LANGCHAIN_TRACING_V2="false")
    return environment


def profile_digest(value: dict) -> str:
    return sha256(json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def server_profile(name: str, binary: str | None, *, borrowed: bool) -> dict:
    """启动器冻结服务器配置；不是模型可修改的参数，也不是实际 GPU 内核的证明。

    DEFAULT 保留既有行为。加速配置只作用于本次自建服务，不能给借用的用户服务
    声称设置了环境变量。模型/seed/上下文/输出与调用预算仍由原 Runtime 控制。
    """
    if name not in SERVER_PROFILES or borrowed and name != "DEFAULT":
        raise DriverError("SERVER_PROFILE_REQUIRES_OWNED_PROCESS")
    identity = None
    if not borrowed:
        if binary is None:
            raise DriverError("INSTALLED_LOCAL_OLLAMA_REQUIRED")
        fingerprint = sha256()
        with Path(binary).open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                fingerprint.update(chunk)
        version = subprocess.run([binary, "--version"], capture_output=True, text=True,
                                 env=clean_environment(), timeout=5, check=False)
        match = re.search(r"ollama version is ([A-Za-z0-9.+_-]{1,80})", version.stdout)
        identity = {"binary_sha256": fingerprint.hexdigest(), "version": match.group(1) if match else None}
    return {"schema_version": 1, "name": name, "ownership": "BORROWED_ENDPOINT" if borrowed else "OWNED_PROCESS",
            "server_binary": identity,
            "environment": {} if name == "DEFAULT" else {"OLLAMA_FLASH_ATTENTION": "1", "OLLAMA_KV_CACHE_TYPE": "f16",
                                                          "OLLAMA_NUM_PARALLEL": "1", "OLLAMA_MAX_LOADED_MODELS": "1"},
            "scope": "REQUESTED_SERVER_CONFIGURATION_NOT_KERNEL_ATTESTATION"}


def observe_server_profile(profile: dict, log_path: Path) -> dict:
    """服务停止后只提取日志中的配置值；缺日志/矛盾/未生效分别保留，不重跑模型。

    这些是本机服务自报的运行参数，不是硬件远程证明。原日志仍在私有目录，公开
    摘要不带模型路径、提示词、URL 或其他环境变量；未读到的值不能填默认值。
    """
    text = log_path.read_text(errors="replace") if profile["ownership"] == "OWNED_PROCESS" and log_path.is_file() else ""
    observed = {
        "flash_attention": sorted(set(int(v) for v in re.findall(r"llama_context:\s*flash_attn\s*=\s*([01])", text))),
        "kv_cache_k": sorted(set(re.findall(r"\bK \(([A-Za-z0-9_]+)\):", text))),
        "kv_cache_v": sorted(set(re.findall(r"\bV \(([A-Za-z0-9_]+)\):", text))),
        "parallelism": sorted(set(int(v) for v in re.findall(r"\bparallel=(\d+)\b", text))),
    }
    complete = all(observed.values())
    consistent = all(len(values) == 1 for values in observed.values())
    expected = {"flash_attention": [1], "kv_cache_k": ["f16"], "kv_cache_v": ["f16"], "parallelism": [1]}
    status = "NOT_OBSERVED" if not complete else "CONFLICTING" if not consistent else \
        "MATCHED" if profile["name"] == "FLASH_F16_SERIAL" and observed == expected else \
        "MISMATCH" if profile["name"] == "FLASH_F16_SERIAL" else "OBSERVED_DEFAULTS"
    return {"schema_version": 1, "profile_digest": profile_digest(profile), "status": status, "observed": observed,
            "basis": "OWNED_SERVER_LOG_NOT_HARDWARE_ATTESTATION" if profile["ownership"] == "OWNED_PROCESS" else "BORROWED_SERVER_CONFIGURATION_UNOBSERVED"}


def local_endpoint(value: str) -> str:
    parsed = urlsplit(value)
    if (parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or parsed.port is None
            or parsed.username is not None or parsed.password is not None
            or parsed.path not in ("", "/") or parsed.query or parsed.fragment):
        raise DriverError("LOCAL_MODEL_ENDPOINT_REQUIRED")
    return value.rstrip("/")


def read_json(endpoint: str, *, token: str | None = None, method: str = "GET") -> dict:
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    request = Request(endpoint, headers=headers, method=method)
    opener = build_opener(ProxyHandler({}), NoRedirect())
    with opener.open(request, timeout=3) as response:
        raw = response.read(MAX_RESPONSE_BYTES + 1)
        if len(raw) > MAX_RESPONSE_BYTES:
            raise DriverError("READINESS_RESPONSE_TOO_LARGE")
    value = json.loads(raw)
    if not isinstance(value, dict):
        raise DriverError("READINESS_RESPONSE_INVALID")
    return value


def wait_model(endpoint: str, process: subprocess.Popen | None, timeout: float = 25) -> dict:
    """只对无副作用的本地 readiness GET 做有界等待，不重试模型推理请求。"""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process is not None and process.poll() is not None:
            raise DriverError("OWNED_MODEL_SERVER_EXITED")
        try:
            result = read_json(endpoint + "/api/tags")
            if process is not None and process.poll() is not None:
                raise DriverError("OWNED_MODEL_SERVER_EXITED")
            return result
        except (URLError, HTTPError, OSError):
            time.sleep(0.15)
    raise DriverError("MODEL_READINESS_TIMEOUT")


def wait_runtime(path: Path, process: subprocess.Popen, run_id: str, timeout: float = 25) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise DriverError("RUNTIME_START_FAILED")
        if path.is_file():
            try:
                value = json.loads(path.read_text(encoding="utf-8"))
                if value.get("run_id") != run_id or value.get("pid") != process.pid:
                    raise DriverError("RUNTIME_READY_IDENTITY_MISMATCH")
                local_endpoint(value["runtime"])
                return value
            except json.JSONDecodeError:
                # Runtime 当前直接写 ready 文件；只允许在写入窗口内重读。
                pass
        time.sleep(0.1)
    raise DriverError("RUNTIME_READINESS_TIMEOUT")


def spawn(command: list[str], log_path: Path, environment: dict[str, str]) -> subprocess.Popen:
    descriptor = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "wb") as output:
        # 自建会话把本轮 server 和其 model runner 子进程与用户的其他服务隔开。
        return subprocess.Popen(command, cwd=ROOT, env=environment, stdin=subprocess.DEVNULL,
                                stdout=output, stderr=subprocess.STDOUT, start_new_session=True)


def stop_owned(process: subprocess.Popen, name: str) -> dict:
    """只回收本启动器保存的 Popen 身份和其自建会话，不按名称/端口扫描杀进程。"""
    result = {"name": name, "pid": process.pid, "owned": True, "returncode_before_cleanup": process.poll()}
    if process.poll() is None:
        try:
            # 同时通知 server 与其 runner，防止 server 退出后模型子进程残留。
            if os.getpgid(process.pid) != process.pid:
                raise DriverError("OWNED_PROCESS_GROUP_CHANGED")
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                if process.poll() is None and os.getpgid(process.pid) == process.pid:
                    os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=5)
            result["status"] = "STOPPED_OWNED_PROCESS"
        except ProcessLookupError:
            process.wait(timeout=5)
            result["status"] = "ALREADY_EXITED"
    else:
        result["status"] = "ALREADY_EXITED"
    result["returncode"] = process.returncode
    return result


def export_ledger(node: str, config: Path, directory: Path) -> None:
    """读取真实 PostgreSQL 的本 run 记录；导出失败必须在 summary 标为缺口。"""
    result = subprocess.run([node, "--input-type=module", "-e", EXPORT_LEDGER, str(config),
                             str(directory / "full-evidence.json"), str(RUNTIME_PACKAGE / "package.json")],
                            cwd=ROOT, env=clean_environment(), capture_output=True, timeout=20, check=False)
    if result.returncode != 0:
        # pg 错误可能带连接信息，绝不写入公开 summary；证据状态明确标记未导出。
        raise DriverError("LEDGER_EXPORT_FAILED")


def runtime_build_inputs() -> dict[str, str]:
    """固定 Runtime/Contracts 构建输入；不读取 .env、凭据或业务原件。"""
    paths = set(ROOT.glob("tsconfig*.json"))
    paths.update(ROOT / name for name in ("package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"))
    for package in ("verify-runtime", "contracts"):
        base = ROOT / "packages" / package
        paths.update(base / name for name in ("package.json", "tsconfig.json"))
        paths.update((base / "src").rglob("*.ts"))
    paths.update((ROOT / "protocols").rglob("*.json"))
    paths.update((ROOT / "config").glob("*.json"))
    return {str(path.relative_to(ROOT)): sha256(path.read_bytes()).hexdigest() for path in sorted(paths)}


def build_runtime(directory: Path, node: str, environment: dict[str, str]) -> dict:
    """main → 强制编译 → 准确源/产物回执 → 才允许模型服务与 Runtime 启动。

    不能以 dist 存在或 mtime 新鲜冒充源码对应：Git fast-forward 后旧 dist 仍可能存在。
    使用已安装编译器，不安装依赖；任何失败/并发源变更均阻止模型调用。编译子进程
    有独立会话与超时，沿用 stop_owned 精确回收，失败也不会回退到旧 JS。
    """
    compiler = ROOT / "node_modules/typescript/bin/tsc"
    if not compiler.is_file():
        raise DriverError("INSTALLED_TYPESCRIPT_COMPILER_REQUIRED")
    before = runtime_build_inputs()
    process = spawn([node, str(compiler), "-b", "packages/verify-runtime", "--force"],
                    directory / "build.log", environment)
    try:
        try:
            process.wait(timeout=90)
        except subprocess.TimeoutExpired:
            raise DriverError("RUNTIME_BUILD_TIMEOUT") from None
        if process.returncode != 0:
            raise DriverError("RUNTIME_BUILD_FAILED")
    finally:
        stop_owned(process, "runtime-build")
    if runtime_build_inputs() != before:
        raise DriverError("RUNTIME_BUILD_INPUT_CHANGED")
    outputs = {str(path.relative_to(ROOT)): sha256(path.read_bytes()).hexdigest()
               for package in ("verify-runtime", "contracts")
               for path in sorted((ROOT / "packages" / package / "dist").rglob("*.js"))}
    if "packages/verify-runtime/dist/main.js" not in outputs or "packages/contracts/dist/verify.js" not in outputs:
        raise DriverError("RUNTIME_BUILD_OUTPUT_MISSING")
    receipt = {"schema_version": 1, "status": "BUILT_FROM_CURRENT_INPUTS", "built_at": now(),
               "compiler_entrypoint_sha256": sha256(compiler.read_bytes()).hexdigest(),
               "inputs_sha256": before, "outputs_sha256": outputs,
               "scope": "LOCAL_BUILD_RECEIPT_NOT_SIGNED_CI_ATTESTATION"}
    private_write(directory / "build-provenance.private.json", receipt)
    return receipt


def validate_runtime_build(receipt: dict, projection: dict) -> None:
    """首个模型调用前核对 Runtime 实际加载的全部模块与本轮构建回执。"""
    if runtime_build_inputs() != receipt["inputs_sha256"]:
        raise DriverError("RUNTIME_BUILD_INPUT_CHANGED")
    modules = projection.get("identities", {}).get("module_sha256")
    if not isinstance(modules, dict) or not modules:
        raise DriverError("RUNTIME_BUILD_IDENTITY_MISSING")
    for name, actual in modules.items():
        path = (RUNTIME_PACKAGE / "dist" / name).resolve()
        if not path.is_relative_to(ROOT) or receipt["outputs_sha256"].get(str(path.relative_to(ROOT))) != actual:
            raise DriverError("RUNTIME_BUILD_IDENTITY_MISMATCH")


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run a bounded local Verify Agent calibration and preserve real evidence")
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--output-directory", type=Path, required=True, help="artifacts/ 或 tmp/ 下新的独占目录")
    parser.add_argument("--database-url-file", type=Path, required=True, help="0600 专用数据库连接文件")
    parser.add_argument("--planning-confirmation-file", type=Path, help="操作员为准确冻结包生成的私有校准确认；非执行许可")
    parser.add_argument("--require-planning-requirement", action="append", default=[],
                        help="可重复指定本次选测必须准入的规则。用 Runtime 的已核对范围检查，缺项时不启动 Graph")
    parser.add_argument("--source-reader-config", type=Path, action="append", default=[], help="真实来源 reader 配置，可重复；不进入模型材料")
    parser.add_argument("--planning-mode", choices=("CAPABILITY_FIRST", "DIRECT_DRAFT"), default="CAPABILITY_FIRST",
                        help="受信启动器固定规划模式；DIRECT_DRAFT 用于同条件接口对比，模型不可修改")
    parser.add_argument("--planning-prerequisite-reads", action="store_true",
                        help="由 Runtime 读唯一前置证据窗口，记录实际 READ 预算")
    parser.add_argument("--model", default="qwen2:7b")
    parser.add_argument("--expected-model-digest", help="可选的预登记模型摘要；不匹配时在任何生成调用前停止")
    parser.add_argument("--model-endpoint", help="借用既有回环 Ollama；本工具不会停止它")
    parser.add_argument("--server-profile", choices=SERVER_PROFILES, default="DEFAULT",
                        help="仅自建 Ollama 可选 FLASH_F16_SERIAL；冻结实际二进制和配置，不提高模型预算")
    parser.add_argument("--max-model-calls", type=int, default=6)
    parser.add_argument("--max-reads", type=int, default=4)
    parser.add_argument("--max-plan-repairs", type=int, default=1,
                        help="0–2 次 CHECK 修正调用，包含在模型总调用额度内；不得由 READ 重置")
    parser.add_argument("--model-timeout-seconds", type=int, default=180)
    parser.add_argument("--max-output-tokens", type=int, default=2000)
    parser.add_argument("--seed", type=int, default=19, help="冻结的本地生成seed；不在失败后换seed重试")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    directory = args.output_directory.resolve()
    summary: dict = {"schema_version": 1, "run_id": str(uuid4()), "started_at": now(), "status": "PREPARING",
                     "planning_mode": args.planning_mode,
                     "planning_prerequisite_reads": "SINGLE_WINDOW_V1" if args.planning_prerequisite_reads else None,
                     "scope": "LOCAL_SYNTHETIC_PLANNING", "business_verdict": "NOT_EVALUATED",
                     "ledger_export": "NOT_ATTEMPTED", "cleanup": [], "processes": {}}
    owned: list[tuple[str, subprocess.Popen]] = []
    directory_created = False
    runtime_ready = False
    profile = None
    config_path = directory / "runtime-config.json"
    node = shutil.which("node")
    return_code = 2
    try:
        if not any(directory.is_relative_to(ROOT / parent) for parent in ("artifacts", "tmp")):
            raise DriverError("PRIVATE_ARTIFACT_DIRECTORY_REQUIRED")
        if not args.bundle.is_file() or args.bundle.is_symlink():
            raise DriverError("REGULAR_RELEASE_BUNDLE_REQUIRED")
        if (not args.database_url_file.is_file() or args.database_url_file.is_symlink()
                or args.database_url_file.stat().st_mode & 0o077):
            raise DriverError("PRIVATE_DATABASE_URL_FILE_REQUIRED")
        # 检查私有确认文件权限。内容、来源和包摘要仍由 Runtime 准入，不在此复制规则。
        if args.planning_confirmation_file and (not args.planning_confirmation_file.is_file()
                or args.planning_confirmation_file.is_symlink()
                or args.planning_confirmation_file.stat().st_mode & 0o077):
            raise DriverError("PRIVATE_PLANNING_CONFIRMATION_FILE_REQUIRED")
        if (not 1 <= args.max_model_calls <= 12 or not 1 <= args.max_reads <= 8
                or not 0 <= args.max_plan_repairs <= 2 or args.max_plan_repairs >= args.max_model_calls
                or not 0 <= args.seed <= 2147483647 or not 1 <= args.model_timeout_seconds <= 180 or not 128 <= args.max_output_tokens <= 3000):
            raise DriverError("INVALID_LOCAL_BUDGET")
        if args.planning_prerequisite_reads and args.planning_mode != "CAPABILITY_FIRST":
            raise DriverError("INVALID_PLANNING_PREREQUISITE_READ_POLICY")
        if not re.fullmatch(r"[A-Za-z0-9._:/-]{1,160}", args.model):
            raise DriverError("INVALID_MODEL_NAME")
        if args.expected_model_digest is not None and not re.fullmatch(r"[0-9a-f]{64}", args.expected_model_digest):
            raise DriverError("INVALID_EXPECTED_MODEL_DIGEST")
        if args.model_endpoint and args.server_profile != "DEFAULT":
            raise DriverError("SERVER_PROFILE_REQUIRES_OWNED_PROCESS")
        python = VERIFY_SERVICE / ".venv/bin/python"
        if not node or not python.is_file():
            raise DriverError("BUILD_AND_VERIFY_ENVIRONMENT_REQUIRED")
        # 仅检查连接字符串类型；Runtime/pg 决定实际连通性，日志不输出 URL。
        database_url = args.database_url_file.read_text(encoding="utf-8").strip()
        if urlsplit(database_url).scheme not in {"postgres", "postgresql"}:
            raise DriverError("POSTGRESQL_URL_REQUIRED")
        directory.mkdir(mode=0o700, parents=True, exist_ok=False)
        directory_created = True
        private_write(directory / "summary.json", summary)
        bundle = json.loads(args.bundle.read_text(encoding="utf-8"))
        private_write(directory / "release-bundle.json", bundle)
        environment = clean_environment()
        build_receipt = build_runtime(directory, node, environment)
        summary["runtime_build"] = {"status": build_receipt["status"],
                                    "receipt_sha256": sha256((directory / "build-provenance.private.json").read_bytes()).hexdigest()}

        model_process = None
        if args.model_endpoint:
            endpoint = local_endpoint(args.model_endpoint)
            profile = server_profile(args.server_profile, None, borrowed=True)
        else:
            binary = shutil.which("ollama")
            models = Path.home() / ".ollama/models"
            if not binary or not models.is_dir():
                raise DriverError("INSTALLED_LOCAL_OLLAMA_REQUIRED")
            profile = server_profile(args.server_profile, binary, borrowed=False)
            with socket.socket() as reservation:
                reservation.bind(("127.0.0.1", 0))
                port = reservation.getsockname()[1]
            endpoint = f"http://127.0.0.1:{port}"
            model_environment = {**environment, "OLLAMA_HOST": f"127.0.0.1:{port}",
                                 "OLLAMA_MODELS": str(models), "OLLAMA_NO_CLOUD": "1", **profile["environment"]}
            model_process = spawn([binary, "serve"], directory / "ollama.log", model_environment)
            owned.append(("ollama", model_process))
            summary["processes"]["ollama"] = {"pid": model_process.pid, "owned": True}
        private_write(directory / "server-profile.private.json", profile)
        tags = wait_model(endpoint, model_process)
        selected = next((row for row in tags.get("models", []) if row.get("name") == args.model), None)
        if not selected or not re.fullmatch(r"[0-9a-f]{64}", selected.get("digest", "")):
            raise DriverError("MODEL_NOT_INSTALLED_NO_AUTOMATIC_DOWNLOAD")
        # Cohort 启动器冻结的是模型文件身份，不仅是可变 tag。允许读取 tags 确认
        # 已安装模型，但摘要漂移不能创建 Runtime Run 或消耗一次生成调用。
        if args.expected_model_digest is not None and selected["digest"] != args.expected_model_digest:
            raise DriverError("PREDECLARED_MODEL_DIGEST_MISMATCH")
        summary["model"] = {"name": args.model, "digest": selected["digest"], "endpoint": endpoint,
                            "owned_server": model_process is not None, "server_profile_digest": profile_digest(profile)}
        private_write(directory / "model-observation.json", summary["model"])
        token = secrets.token_urlsafe(32)
        private_write(directory / "planner-token", token + "\n", text=True)
        config = {"database_url": database_url, "review_planning_mode": args.planning_mode,
                  "model": {"endpoint": endpoint, "name": args.model, "digest": selected["digest"],
                            "timeoutMs": args.model_timeout_seconds * 1000, "maxOutputTokens": args.max_output_tokens, "seed": args.seed,
                            "serverProfileDigest": profile_digest(profile)},
                  "prompt_path": str(VERIFY_SERVICE / "planner-prompt.txt"),
                  "bundle_path": str(directory / "release-bundle.json"), "run_id": summary["run_id"],
                  "planner_token": token, "limits": {"model_calls": args.max_model_calls, "reads": args.max_reads,
                                                       "no_progress": 2, "plan_repairs": args.max_plan_repairs},
                  "port": 0, "ready_path": str(directory / "runtime-ready.json")}
        # 可信启动器注入，不允许任务包/模型自行声明权限。Runtime 再核验文件权限和绑定。
        if args.planning_prerequisite_reads:
            config["planning_prerequisite_reads"] = "SINGLE_WINDOW_V1"
        if args.planning_confirmation_file:
            config["planning_confirmation_file"] = str(args.planning_confirmation_file.resolve())
        if args.source_reader_config:
            config["source_reader_configs"] = [str(path.resolve()) for path in args.source_reader_config]
        private_write(config_path, config)
        runtime = spawn([node, str(RUNTIME_PACKAGE / "dist/main.js"), "--config", str(config_path)],
                        directory / "runtime.log", environment)
        owned.append(("runtime", runtime))
        summary["processes"]["runtime"] = {"pid": runtime.pid, "owned": True}
        ready = wait_runtime(directory / "runtime-ready.json", runtime, summary["run_id"])
        runtime_ready = True
        run_url = ready["runtime"] + "/runs/" + summary["run_id"]
        projection = read_json(run_url, token=token)
        validate_runtime_build(build_receipt, projection)
        if args.require_planning_requirement:
            eligible = (projection.get("planning_basis") or {}).get("eligible_requirement_refs") or []
            missing = sorted(set(args.require_planning_requirement) - set(eligible))
            summary["planning_preflight"] = {"required": sorted(set(args.require_planning_requirement)),
                                             "eligible": eligible, "missing": missing}
            if missing:
                # 本启动器刚创建的 Run 尚无模型或工具副作用。正式取消后保留零调用账本。
                try:
                    stopped = read_json(run_url + "/cancel", token=token, method="POST")
                    private_write(directory / "final-projection.json", stopped)
                    summary["planning_preflight"]["cancel_status"] = stopped.get("status")
                except (URLError, OSError, ValueError, DriverError):
                    summary["planning_preflight"]["cancel_status"] = "UNCONFIRMED"
                raise DriverError("EXPECTED_PLANNING_REQUIREMENTS_UNAVAILABLE")
        summary.update(status="RUNNING", runtime=ready["runtime"])
        private_write(directory / "summary.json", summary)
        graph = spawn([str(python), "-m", "verify_agent", "--runtime", ready["runtime"], "--run-id", summary["run_id"],
                       "--token-file", str(directory / "planner-token"), "--output", str(directory / "agent-report.json")],
                      directory / "graph.log", {**environment, "PYTHONPATH": str(VERIFY_SERVICE / "src")})
        owned.append(("graph", graph))
        summary["processes"]["graph"] = {"pid": graph.pid, "owned": True}
        private_write(directory / "summary.json", summary)
        # 总执行上限包含每次模型调用及固定端口开销；超时不是“没有发生”。
        graph.wait(timeout=args.max_model_calls * (args.model_timeout_seconds + 15) + 60)
        report_path = directory / "agent-report.json"
        if not report_path.is_file():
            raise DriverError("AGENT_REPORT_MISSING")
        report = json.loads(report_path.read_text(encoding="utf-8"))
        projection = read_json(run_url, token=token)
        private_write(directory / "final-projection.json", projection)
        complete = graph.returncode == 0 and report.get("outcome") == "PLANNED"
        summary.update(status="PLANNED" if complete else "INCOMPLETE", agent_outcome=report.get("outcome"), agent_exit_code=graph.returncode,
                       runtime_status=projection.get("status"), task_identity=projection.get("task_identity"),
                       budgets=projection.get("budgets"), model_call_count=len(projection.get("model_calls", [])),
                       operation_count=len(projection.get("operations", [])), final_eligibility=projection.get("final_eligibility"))
        return_code = 0 if complete else 2
    except KeyboardInterrupt:
        summary.update(status="INTERRUPTED", error_code="OPERATOR_INTERRUPTED")
    except subprocess.TimeoutExpired:
        summary.update(status="FAILED", error_code="PROCESS_TIMEOUT_OUTCOME_UNCONFIRMED")
    except (DriverError, OSError, ValueError, URLError) as error:
        summary.update(status="FAILED", error_code=str(error) if isinstance(error, DriverError) else type(error).__name__)
    finally:
        if directory_created:
            # graph 已经结束或失败；先回收，避免导出时它仍产生新操作。
            for name, process in reversed(owned):
                try:
                    summary["cleanup"].append(stop_owned(process, name))
                except (OSError, DriverError, subprocess.TimeoutExpired) as error:
                    summary["cleanup"].append({"name": name, "pid": process.pid, "status": "CLEANUP_UNCONFIRMED",
                                               "error_type": type(error).__name__})
                    return_code = 2
            if runtime_ready and node:
                try:
                    export_ledger(node, config_path, directory)
                    summary["ledger_export"] = "EXPORTED_FULL_LOCAL_RUN"
                except (DriverError, OSError, subprocess.TimeoutExpired):
                    summary["ledger_export"] = "FAILED_EVIDENCE_GAP"
                    return_code = 2
            if profile is not None:
                try:
                    observation = observe_server_profile(profile, directory / "ollama.log")
                    private_write(directory / "server-profile-observation.private.json", observation)
                    summary["server_profile_observation"] = observation
                except OSError:
                    # 收尾证据失败不能丢掉已导出的账本和清理状态；评价器会因缺回执拒绝资格。
                    observation = {"status": "EVIDENCE_GAP"}
                    summary["server_profile_observation"] = observation
                    return_code = 2
                if profile["name"] == "FLASH_F16_SERIAL" and observation["status"] != "MATCHED":
                    return_code = 2
                    if summary["status"] == "PLANNED":
                        summary["status"] = "INCOMPLETE_SERVER_CONFIGURATION"
            summary["finished_at"] = now()
            summary["exit_code"] = return_code
            private_write(directory / "summary.json", summary)
        print(json.dumps({"run_id": summary["run_id"], "status": summary["status"],
                          "agent_outcome": summary.get("agent_outcome"), "business_verdict": "NOT_EVALUATED",
                          "error_code": summary.get("error_code"), "output_directory": str(directory),
                          "ledger_export": summary["ledger_export"]}, ensure_ascii=False))
    return return_code


if __name__ == "__main__":
    raise SystemExit(main())
