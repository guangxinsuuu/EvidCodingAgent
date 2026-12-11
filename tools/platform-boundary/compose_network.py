#!/usr/bin/env python3
"""为已登记的本地业务实验分配显式 Docker 子网，并复核实际网络。

操作员指定部署身份与私网范围。只在 Compose 原始登记的非外部网络上叠加 IPAM，
保留原 Compose、角色配置和服务身份。地址池不足时不会删除其他容器或网络。
"""
from __future__ import annotations

import argparse
from copy import deepcopy
import fcntl
from hashlib import sha256
from ipaddress import IPv4Network, ip_network
import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import NamedTemporaryFile

from phase_evidence import EvidenceError, read_private, require

ROOT = Path(__file__).resolve().parents[2]
PLANS = ROOT / "artifacts/phase-network-allocations"
PRIVATE_RANGES = tuple(IPv4Network(value) for value in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))
PROJECT_ROOTS = {
    "evid-access": (ROOT.parent / "EvidBusinessPlatforms/.local", "compose.private.json", "project"),
    "evid-commercial": (ROOT.parent / "EvidBusinessPlatforms/.local", "compose.private.json", "project"),
    "evid-sut": (ROOT / "artifacts/product-deployments", "compose.json", "deployment_id"),
}


def load(path):
    return json.loads(read_private(path, limit=512 * 1024))


def command(args, *, body=None, timeout=30):
    """只消费本机 Docker 的结构化回执。通用终端不回显解析后的 Compose 或容器配置。"""
    try:
        result = subprocess.run(["docker", *args], input=body, text=True, capture_output=True,
                                timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise EvidenceError("PHASE_DOCKER_COMMAND_UNCONFIRMED") from None
    require(result.returncode == 0, "PHASE_DOCKER_COMMAND_REJECTED")
    return result.stdout


def registered_spec(project):
    require(re.fullmatch(r"evid-(access|commercial|sut)-[a-f0-9]{12}", project), "PHASE_NETWORK_PROJECT_INVALID")
    parent, filename, name_field = PROJECT_ROOTS[project.rsplit("-", 1)[0]]
    directory = parent / project
    manifest = load(directory / "manifest.json")
    path = directory / filename
    raw = read_private(path, limit=512 * 1024)
    fingerprint = sha256(raw).hexdigest()
    require(manifest.get(name_field) == project and manifest.get("compose_sha256") == fingerprint,
            "PHASE_NETWORK_COMPOSE_IDENTITY_MISMATCH")
    for role, expected in manifest.get("role_config_sha256", {}).items():
        require(re.fullmatch(r"[a-z-]{1,40}", role), "PHASE_NETWORK_ROLE_INVALID")
        # 旧平台使用 0444 的角色文件供容器 UID 读取。这里只核对固定内容摘要，不将配置交给 CLI 输出。
        config = directory / (role + ".private.json")
        require(config.is_file() and not config.is_symlink() and sha256(config.read_bytes()).hexdigest() == expected,
                "PHASE_NETWORK_ROLE_CONFIGURATION_DRIFT")
    if "access_config_sha256" in manifest:
        config = directory / "access.private.json"
        require(config.is_file() and not config.is_symlink() and
                sha256(config.read_bytes()).hexdigest() == manifest["access_config_sha256"], "PHASE_NETWORK_ROLE_CONFIGURATION_DRIFT")
    spec = json.loads(raw)
    require(spec.get("name") == project and isinstance(spec.get("networks"), dict), "PHASE_NETWORK_COMPOSE_SCOPE_MISMATCH")
    return path, fingerprint


def desired_networks(rendered):
    """外部网络由独立平台持有。只选择本工程已有定义且尚未配置 IPAM 的 bridge 网络。"""
    project = rendered["name"]
    planned = {}
    for key, row in sorted(rendered["networks"].items()):
        if row.get("external", False) or row.get("ipam"):
            continue
        name = row.get("name")
        require(name in {project + "_" + key, project + "-" + key} and row.get("driver", "bridge") == "bridge",
                "PHASE_NETWORK_NOT_OWNED_BRIDGE")
        planned[key] = {"name": name, "internal": row.get("internal", False)}
    require(planned, "PHASE_NETWORK_ALLOCATION_NOT_REQUIRED")
    return planned


def private_pool(pool):
    pool = IPv4Network(pool, strict=True)
    require(pool.prefixlen <= 27 and any(pool.subnet_of(block) for block in PRIVATE_RANGES), "PHASE_NETWORK_POOL_INVALID")
    return pool


def assign_subnets(pool, requested, occupied):
    """固定顺序从批准的私网内分配 /27。已存在和已保留的网段都不能复用。"""
    pool = private_pool(pool)
    available = (block for block in pool.subnets(new_prefix=27) if not any(block.overlaps(old) for old in occupied))
    plan = {}
    for key, network in sorted(requested.items()):
        block = next(available, None)
        require(block is not None, "PHASE_NETWORK_PRIVATE_POOL_EXHAUSTED")
        plan[key] = {**network, "subnet": str(block)}
    return plan


def live_networks(context):
    ids = command([*context, "network", "ls", "-q"]).split()
    return {row["Name"]: row for row in json.loads(command([*context, "network", "inspect", *ids]))} if ids else {}


def ipv4_subnets(row):
    for config in row.get("IPAM", {}).get("Config") or []:
        if "Subnet" in config and (subnet := ip_network(config["Subnet"])).version == 4:
            yield subnet


def occupied_subnets(live, daemon, directory=PLANS):
    """运行中网络和同一 Docker 的历史保留都占容量。跨守护进程的保留不影响本机。"""
    occupied = [block for row in live.values() for block in ipv4_subnets(row)]
    for existing in directory.glob("*.private.json"):
        previous = load(existing)
        if previous["docker_daemon_id"] == daemon:
            occupied.extend(IPv4Network(row["subnet"]) for row in previous["networks"].values())
    return occupied


def available_subnets(pool, occupied):
    """按实际重叠区间计数。合并重复记录和更窄的网段，避免枚举大私网内的所有 /27。"""
    pool = private_pool(pool)
    first, last = int(pool.network_address), int(pool.broadcast_address)
    intervals = sorted(((max(int(block.network_address), first) - first) // 32,
                        (min(int(block.broadcast_address), last) - first) // 32)
                       for block in occupied if block.overlaps(pool))
    unavailable, previous_end = 0, -1
    for start, end in intervals:
        unavailable += max(0, end - max(start, previous_end + 1) + 1)
        previous_end = max(previous_end, end)
    return pool.num_addresses // 32 - unavailable


def local_docker_binding():
    context_name = command(["context", "show"]).strip()
    require(re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", context_name), "PHASE_DOCKER_CONTEXT_INVALID")
    host = command(["context", "inspect", context_name, "--format", "{{.Endpoints.docker.Host}}"]).strip()
    require(host.startswith("unix://"), "PHASE_LOCAL_DOCKER_REQUIRED")
    context = ["--context", context_name]
    return context, command([*context, "info", "--format", "{{.ID}}"]).strip()


def observe_capacity(pool, needed):
    """只读预检整个实验的地址容量。实际启动仍在文件锁内分配并验证网络。"""
    require(type(needed) is int and needed > 0, "PHASE_NETWORK_CAPACITY_REQUEST_INVALID")
    private_pool(pool)
    context, daemon = local_docker_binding()
    available = available_subnets(pool, occupied_subnets(live_networks(context), daemon))
    return {"status": "PHASE_NETWORK_CAPACITY_AVAILABLE" if available >= needed else "PHASE_NETWORK_CAPACITY_INSUFFICIENT",
            "pool": pool, "required_subnets": needed, "available_subnets": available, "subnet_prefix": 27,
            "reserved_by_this_check": False}


def verified_merge(original, merged, networks):
    """Compose 合并后的全量配置必须与基底一致，允许变化只来自已登记子网字段。"""
    restored = deepcopy(merged)
    for key, planned in networks.items():
        row = restored.get("networks", {}).get(key, {})
        ipam = row.pop("ipam", None)
        require(isinstance(ipam, dict) and ipam.get("config") == [{"subnet": planned["subnet"]}] and
                ipam.get("driver", "default") == "default" and set(ipam) <= {"config", "driver"},
                "PHASE_NETWORK_OVERLAY_MISMATCH")
        if "ipam" in original["networks"][key]:
            # Compose 会把未配置的 IPAM 规范化为空对象；比较时恢复原表示形式。
            row["ipam"] = original["networks"][key]["ipam"]
    require(restored == original, "PHASE_NETWORK_OVERLAY_CHANGED_NON_IPAM_CONFIG")


def observed_networks(project, networks, live, *, allow_missing=False):
    actual = {}
    for key, planned in networks.items():
        row = live.get(planned["name"])
        if allow_missing and row is None:
            continue
        require(row is not None and row.get("Driver") == "bridge" and row.get("Internal") is planned["internal"] and
                row.get("Labels", {}).get("com.docker.compose.project") == project and
                row.get("Labels", {}).get("com.docker.compose.network") == key and
                list(ipv4_subnets(row)) == [IPv4Network(planned["subnet"])], "PHASE_NETWORK_LIVE_BINDING_MISMATCH")
        actual[key] = {"network_id": row["Id"], **planned}
    return actual


def reserve_plan(path, plan):
    """写完方案再独占发布文件名。进程中断时不会留下一份半写的可恢复部署身份。"""
    with NamedTemporaryFile(mode="w", dir=path.parent, prefix=".allocation-", encoding="utf-8") as staging:
        json.dump(plan, staging, indent=2)
        staging.write("\n")
        staging.flush()
        os.fsync(staging.fileno())
        os.link(staging.name, path)


def operate(project, pool, *, start):
    base, fingerprint = registered_spec(project)
    context, daemon = local_docker_binding()
    compose = [*context, "compose", "-f", str(base)]
    original = json.loads(command([*compose, "config", "--format", "json"]))
    requested = desired_networks(original)
    PLANS.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = PLANS / (project + ".private.json")
    identity = {"schema_version": 1, "project": project, "base_compose_sha256": fingerprint, "docker_daemon_id": daemon, "pool": pool}
    with (PLANS / ".allocation.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        live = live_networks(context)
        if path.exists():
            plan = load(path)
            require(all(plan.get(key) == value for key, value in identity.items()) and set(plan["networks"]) == set(requested),
                    "PHASE_NETWORK_PLAN_IDENTITY_CHANGED")
            networks = plan["networks"]
        else:
            require(start and not any(row["name"] in live for row in requested.values()), "PHASE_NEW_NETWORK_PLAN_REQUIRED")
            networks = assign_subnets(pool, requested, occupied_subnets(live, daemon))
            # 原子留下网段身份，再让 Compose 创建资源。失败重试沿用同一份分配。
            reserve_plan(path, {**identity, "networks": networks})
        pool_network = IPv4Network(pool, strict=True)
        subnets = [IPv4Network(row["subnet"], strict=True) for row in networks.values()]
        require({key: {name: row[name] for name in ("name", "internal")} for key, row in networks.items()} == requested and
                len(set(subnets)) == len(subnets) and all(net.prefixlen == 27 and net.subnet_of(pool_network) for net in subnets),
                "PHASE_NETWORK_PLAN_ALLOCATION_MISMATCH")
        observed_networks(project, networks, live, allow_missing=start)
        override = json.dumps({"networks": {key: {"ipam": {"config": [{"subnet": row["subnet"]}]}}
                                             for key, row in networks.items()}})
        overlay = [*compose, "-f", "-"]
        verified_merge(original, json.loads(command([*overlay, "config", "--format", "json"], body=override)), networks)
        if start:
            require(sha256(read_private(base)).hexdigest() == fingerprint, "PHASE_NETWORK_COMPOSE_IDENTITY_MISMATCH")
            command([*overlay, "up", "-d", "--pull", "never"], body=override, timeout=240)
        return {"status": "PHASE_NETWORKS_CONFIRMED", "project": project, "base_compose_sha256": fingerprint,
                "network_count": len(observed_networks(project, networks, live_networks(context)))}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("up", "status", "capacity"))
    parser.add_argument("--project")
    parser.add_argument("--pool", required=True)
    parser.add_argument("--required-subnets", type=int)
    args = parser.parse_args()
    try:
        if args.action == "capacity":
            require(args.project is None, "PHASE_NETWORK_CAPACITY_REQUEST_INVALID")
            result = observe_capacity(args.pool, args.required_subnets)
            print(json.dumps(result))
            return 0 if result["status"] == "PHASE_NETWORK_CAPACITY_AVAILABLE" else 2
        require(args.project is not None and args.required_subnets is None, "PHASE_NETWORK_PROJECT_INVALID")
        print(json.dumps(operate(args.project, args.pool, start=args.action == "up")))
    except (EvidenceError, OSError, ValueError, KeyError, TypeError) as error:
        print(json.dumps({"status": "INCOMPLETE", "error_code": getattr(error, "code", "PHASE_NETWORK_STATE_INVALID")}))
        raise SystemExit(2) from None


if __name__ == "__main__":
    raise SystemExit(main())
