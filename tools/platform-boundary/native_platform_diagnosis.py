#!/usr/bin/env python3
"""实验平台登记 → Docker 实物 → 可追踪的环境诊断。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import sys

from bind_platform import BoundaryError, binding, command, digest
from phase_evidence import read_private


def component_gaps(project, receipt, observed):
    """实际身份、退出原因和端口分开报告。正常结束的迁移任务仍符合登记。"""
    by_id = {row["Id"]: row for row in observed}
    issues = []
    for expected in receipt["containers"]:
        role = expected["role"]
        if not re.fullmatch(r"[a-z0-9-]{1,64}", role):
            raise BoundaryError("PLATFORM_COMPONENT_ROLE_INVALID")
        component = by_id.get(expected["container_id"])
        if component is None:
            issues.append({"component": role, "code": "REGISTERED_CONTAINER_NOT_OBSERVED"})
            continue
        config, state = component["Config"], component["State"]
        labels = config["Labels"]
        if (component["Image"] != expected["image_id"] or labels.get("com.docker.compose.service") != role or
                labels.get("com.docker.compose.project") != project or labels.get("evid.platform_instance") != project):
            issues.append({"component": role, "code": "REGISTERED_CONTAINER_IDENTITY_CHANGED"})
            continue

        if state["Status"] != "running":
            if not (role.endswith("-migrate") and state["Status"] == "exited" and state["ExitCode"] == 0):
                issues.append({"component": role,
                               "code": "COMPONENT_OOM_TERMINATED" if state["OOMKilled"] is True else "COMPONENT_NOT_RUNNING",
                               "exit_code": state["ExitCode"]})
            continue

        if role in receipt["endpoints"]:
            ports = [port for values in component["NetworkSettings"]["Ports"].values() for port in values or []]
            if (len(ports) != 1 or ports[0]["HostIp"] != "127.0.0.1" or
                    receipt["endpoints"][role] != "http://127.0.0.1:" + ports[0]["HostPort"]):
                issues.append({"component": role, "code": "REGISTERED_LOOPBACK_ENDPOINT_CHANGED"})
    return issues


def diagnose_native_platform(repo, project):
    """原 binding 是准入权威。只在它已定位到部署漂移时再读原容器，保留具体故障。"""
    try:
        _, platform = binding(repo, project)
        return {"status": "PLATFORM_BINDING_OBSERVED", "project": project,
                "manifest_sha256": platform["manifest_sha256"], "issues": [], "execution_authorized": False}
    except BoundaryError as error:
        code = str(error)
        if code not in ("PLATFORM_DEPLOYMENT_DRIFT", "PLATFORM_ENDPOINT_DRIFT"):
            raise
        path = repo / ".local" / project / "deployment-receipt.json"
        registered = read_private(path, limit=4 * 1024 * 1024)
        receipt = json.loads(registered)
        try:
            observed = json.loads(command(["docker", "inspect", *[row["container_id"] for row in receipt["containers"]]]))
            issues = component_gaps(project, receipt, observed)
        except BoundaryError:
            issues = [{"code": "DEPLOYMENT_REOBSERVATION_UNAVAILABLE"}]
        # 诊断和准入分属两个观测时点。即使组件已恢复，原次失败仍需重新准入。
        return {"status": "PLATFORM_REQUALIFICATION_REQUIRED", "project": project, "code": code,
                "registered_receipt_sha256": digest(registered),
                "issues": issues or [{"code": "DRIFT_NOT_REPRODUCED_IN_SECOND_READ"}],
                "execution_authorized": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--platform-repo", type=Path, required=True)
    parser.add_argument("--project", required=True)
    args = parser.parse_args()
    result = diagnose_native_platform(args.platform_repo, args.project)
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result["status"] == "PLATFORM_BINDING_OBSERVED" else 2


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (BoundaryError, OSError, ValueError, KeyError, TypeError) as error:
        print(json.dumps({"status": "NATIVE_PLATFORM_DIAGNOSIS_UNAVAILABLE", "execution_authorized": False,
                          "code": str(error) if isinstance(error, BoundaryError) else type(error).__name__}), file=sys.stderr)
        raise SystemExit(2) from None
