#!/usr/bin/env python3
"""操作员确认本地交接件后，在独占容器执行同一 B/C 的四次商业纯函数观察。"""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
from secrets import token_hex
from selectors import DefaultSelector, EVENT_READ
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import monotonic

from commercial_handoff import ROOT, load_commercial_handoff
from commercial_fixture import SOURCE_PATH, validate_result
from phase_evidence import EvidenceError, canonical, digest, read_private, require

sys.path.insert(0, str(ROOT))
from tools.registry.reference_resolver import LocalGitReader, MaterialError

PREFIX = "services/genai-support-sut/"
SOURCE = SOURCE_PATH.removeprefix(PREFIX)
OWNER_LABEL = "egap.local.commercial-observation"
SIDES = ("baseline", "candidate")
CONDITIONS = ("primary", "control")
ENVIRONMENT = ["PATH=/usr/local/bin:/usr/bin:/bin", "LANG=C.UTF-8", "PYTHONPATH=/opt/product/src"]
PROBE = r"""
import json
from genai_support.integrations.commercial import commercial_decision
with open('/trusted/commercial-input.json', encoding='utf8') as stream:
    outcome = commercial_decision(json.load(stream))
print(json.dumps(outcome, ensure_ascii=False, allow_nan=False))
"""


def private_write(file: Path, value: dict) -> None:
    with os.fdopen(os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "wb") as handle:
        handle.write(canonical(value) + b"\n")
        handle.flush()
        os.fsync(handle.fileno())


def checked_sources(binding: dict, repository: Path) -> tuple[dict, dict]:
    """只取两棵冻结树的登记文件。单模块替换不能代表多文件版本或共享工作树。"""
    product, plan = binding["product_binding"], binding["plan"]
    require(product and product["product_id"] == "evid-support" and product["logical_prefix"] == PREFIX
            and plan["entrypoint"] == {"path": SOURCE_PATH, "symbol": "commercial_decision"}, "COMMERCIAL_RUN_SOURCE_NOT_REGISTERED")
    git = LocalGitReader(repository)
    require(git._git("config", "--local", "--get", "remote.origin.url").decode().strip() == product["repository_url"],
            "COMMERCIAL_RUN_REPOSITORY_MISMATCH")
    require(git._git("diff-tree", "--no-commit-id", "--name-only", "--no-renames", "-r",
                     binding["baseline_sha"], binding["candidate_sha"], "--").decode().splitlines() == [SOURCE],
            "COMMERCIAL_RUN_SINGLE_MODULE_REQUIRED")
    sources, identities = {}, {}
    for side in SIDES:
        commit = binding[side + "_sha"]
        tree = git._git("rev-parse", "--verify", commit + "^{tree}").decode().strip()
        require(product[side] == {"commit": commit, "tree": tree}, "COMMERCIAL_RUN_TREE_MISMATCH")
        raw = git.read(commit, SOURCE)
        hashed = sha256(raw).hexdigest()
        baseline_review = plan.get("baseline_source_review") or {}
        expected = baseline_review.get("source_sha256", plan["source_sha256"]) if side == "baseline" else plan["candidate_source_sha256"]
        require(hashed == expected, "COMMERCIAL_RUN_SOURCE_DIGEST_MISMATCH")
        sources[side], identities[side] = raw, {"commit": commit, "tree": tree, "source_sha256": hashed}
    return sources, identities


def docker_capture(command: list[str], *, host: str | None = None, seconds: int = 10, cap: int = 262_144) -> bytes:
    """外部输出有读上限。失败只留固定错误码，避免将候选 stdout 或环境配置写到日志。"""
    env = {key: value for key, value in os.environ.items() if host is None or key not in {"DOCKER_HOST", "DOCKER_CONTEXT"}}
    endpoint = ["--host", host] if host else []
    with subprocess.Popen(["docker", *endpoint, *command], env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
        deadline, data = monotonic() + seconds, bytearray()
        try:
            with DefaultSelector() as selector:
                selector.register(proc.stdout, EVENT_READ)
                while selector.select(max(0, deadline - monotonic())):
                    chunk = os.read(proc.stdout.fileno(), min(8192, cap + 1 - len(data)))
                    if not chunk:
                        break
                    data.extend(chunk)
                    require(len(data) <= cap, "COMMERCIAL_RUN_OUTPUT_LIMIT")
                    require(monotonic() < deadline, "COMMERCIAL_RUN_TIMEOUT")
                else:
                    raise EvidenceError("COMMERCIAL_RUN_TIMEOUT")
            require(proc.wait(timeout=max(0.1, deadline - monotonic())) == 0, "COMMERCIAL_RUN_PROCESS_FAILED")
            return bytes(data)
        finally:
            if proc.poll() is None:
                proc.kill()


def verify_image(image: str, baseline: str) -> str:
    # 固定本机 daemon 与不可变镜像，不从网络拉取运行材料。镜像基线由操作员登记。
    host = os.getenv("DOCKER_HOST") or docker_capture(["context", "inspect", "--format", '{{(index .Endpoints "docker").Host}}']).decode().strip()
    require(host.startswith("unix://"), "COMMERCIAL_RUN_LOCAL_DOCKER_REQUIRED")
    image_id, revision = docker_capture(["image", "inspect", "--format",
        '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}', image], host=host).decode().split()
    require(image_id == image and revision == baseline, "COMMERCIAL_RUN_IMAGE_IDENTITY_MISMATCH")
    return host


def observe(host: str, image: str, source: Path, input_file: Path, name: str, owner: str) -> dict:
    """每个工况加载一次新容器。只挂载模块和输入副本，无凭据、网络或其他业务资源。"""
    try:
        raw = docker_capture(["run", "--rm", "--pull", "never", "--name", name, "--label", f"{OWNER_LABEL}={owner}",
            "--network", "none", "--user", "65534:65534", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
            "--read-only", "--log-driver", "none", "--pids-limit", "32", "--memory", "288m", "--cpus", "1",
            "--entrypoint", "/usr/bin/env", "--mount", f"type=bind,source={source},target=/opt/product/{SOURCE},readonly",
            "--mount", f"type=bind,source={input_file},target=/trusted/commercial-input.json,readonly",
            image, "-i", *ENVIRONMENT, "/usr/bin/timeout", "--kill-after=2s", "15s",
            "/usr/local/bin/python", "-B", "-s", "-c", PROBE], host=host, seconds=20)
        return validate_result(json.loads(raw))["decision"]
    finally:
        # --rm 通常已清理。仍存在时按同一独占名称和标签定位容器 ID，避免影响其他资源。
        owned = docker_capture(["container", "ls", "--all", "--no-trunc", "--filter", f"name=^/{name}$",
            "--filter", f"label={OWNER_LABEL}={owner}", "--format", "{{.ID}}"], host=host).decode().splitlines()
        if owned:
            require(len(owned) == 1 and re.fullmatch(r"[a-f0-9]{64}", owned[0]), "COMMERCIAL_RUN_CONTAINER_IDENTITY_MISMATCH")
            docker_capture(["rm", "-fv", owned[0]], host=host)


def same_value(actual, expected) -> bool:
    """JSON 将整数和小数都视为 number，布尔值仍是不同类型。"""
    if type(actual) in (int, float) and type(expected) in (int, float):
        return actual == expected
    return type(actual) is type(expected) and actual == expected


def compare(plan: dict, outputs: dict, authority: dict | None, predictions: dict | None = None) -> dict:
    """独立从实际值计算断言和两类对照关系。复用已登记算子，不采用候选自报的 PASS。"""
    assertions = {}
    forecasts = {}
    case_relation = {}
    assertion, = plan["assertions"]
    field = assertion["field"].removeprefix("decision.")
    operator, expected = assertion["operator"], assertion["value"]
    if authority:
        require(authority["observation_field"] == assertion["field"] and authority["operator"] == operator,
                "COMMERCIAL_RUN_ASSERTION_SCOPE_MISMATCH")
        rule_value = authority["expected_value"]
        if rule_value in ("true", "false", "null") and operator == "EQUALS":
            rule_value = json.loads(rule_value)
        require(same_value(rule_value, expected), "COMMERCIAL_RUN_ASSERTION_VALUE_MISMATCH")
    for side in SIDES:
        main, control = (outputs[side][condition][field] for condition in CONDITIONS)
        if operator == "EQUALS" or operator == "UNCHANGED":
            result = same_value(main, expected)
        elif operator == "NOT_EQUALS":
            result = not same_value(main, expected)
        elif operator == "CONTAINS":
            result = isinstance(main, (str, list)) and expected in main
        elif operator in ("PRESENT", "ABSENT"):
            result = (main is not None) == (operator == "PRESENT")
        elif operator in ("GREATER_THAN", "LESS_THAN"):
            result = type(main) in (int, float) and (main > expected if operator == "GREATER_THAN" else main < expected)
        else:
            raise EvidenceError("COMMERCIAL_RUN_ASSERTION_UNSUPPORTED")
        assertions[side] = result
        forecasts[side] = same_value(main, plan["change_relation"]["expected_" + side][assertion["observation_ref"]])
        case_relation[side] = "SAME" if same_value(main, control) else "DIFFERENT"
    stable_control = same_value(outputs["baseline"]["control"][field], outputs["candidate"]["control"][field])
    comparisons = {"baseline_primary_to_control": case_relation["baseline"], "candidate_primary_to_control": case_relation["candidate"],
                   "control_between_versions": "SAME" if stable_control else "DIFFERENT"}
    return {"field": assertion["field"], "expectation_source": authority["id"] if authority else "MODEL_DRAFT_ASSERTION",
            "assertions_met": assertions, "forecasts_matched": forecasts, "primary_to_control_relation": case_relation,
            "control_stable_between_versions": stable_control,
            **({"control_forecasts_matched": {key: value == predictions[key] for key, value in comparisons.items()}}
               if predictions else {}),
            "scoped_counterexample": bool(authority and assertions["baseline"] and not assertions["candidate"] and stable_control)}


def run(approval: dict, approved_digest: str, repository: Path, image: str, experiment: Path) -> dict:
    binding, plan = approval["binding"], approval["binding"]["plan"]
    require(approval["binding_digest"] == approved_digest == digest(binding), "COMMERCIAL_RUN_APPROVAL_MISMATCH")
    sources, identities = checked_sources(binding, repository)
    inputs = {condition: plan[condition + "_context"] for condition in CONDITIONS}
    input_refs = {condition: digest(payload) for condition, payload in inputs.items()}
    require(all(ref == plan[condition + "_context_sha256"] for condition, ref in input_refs.items()),
            "COMMERCIAL_RUN_INPUT_DIGEST_MISMATCH")
    subject = {"schema_version": 1, "experiment_id": experiment.name, "approved_binding_digest": approved_digest, "run_id": binding["run_id"],
               "sources": identities, "image": image, "inputs": input_refs, "runner_source_sha256": sha256(Path(__file__).read_bytes()).hexdigest()}
    manifest, evidence = experiment / "subject.private.json", experiment / "result.private.json"
    if experiment.exists():
        require(json.loads(read_private(manifest)) == subject, "COMMERCIAL_RUN_EXPERIMENT_IDENTITY_CONFLICT")
        require(evidence.is_file(), "COMMERCIAL_RUN_ALREADY_REGISTERED_UNSETTLED")
        packet = json.loads(read_private(evidence))
        require(packet.get("subject_sha256") == digest(subject) and packet.get("evidence_sha256") == digest(packet.get("evidence")),
                "COMMERCIAL_RUN_EVIDENCE_MISMATCH")
        observed: dict = {side: {} for side in SIDES}
        for side in SIDES:
            for condition in CONDITIONS:
                receipt = json.loads(read_private(experiment / (side + "-" + condition + "-observation.private.json")))
                require(digest(receipt["observed_output"]) == receipt["observation_sha256"]
                        == packet["evidence"]["observation_sha256"][side][condition], "COMMERCIAL_RUN_EVIDENCE_MISMATCH")
                observed[side][condition] = receipt["observed_output"]
        require(packet["evidence"]["assessment"] == compare(plan, observed, binding.get("normative_assertion"),
                binding.get("control_comparisons")),
                "COMMERCIAL_RUN_EVIDENCE_MISMATCH")
        return {**packet, "reused": True}
    host = verify_image(image, binding["baseline_sha"])
    experiment.mkdir(mode=0o700)
    private_write(manifest, subject)
    outputs: dict = {side: {} for side in SIDES}
    owner = token_hex(16)
    with TemporaryDirectory(prefix="sandbox-", dir=experiment) as directory:
        stage = Path(directory)
        for side in SIDES:
            source = stage / (side + ".py")
            source.write_bytes(sources[side]); source.chmod(0o644)
            for condition in CONDITIONS:
                input_file = stage / (side + "-" + condition + ".json")
                input_file.write_bytes(canonical(inputs[condition])); input_file.chmod(0o644)
                name = "egap-commercial-" + token_hex(10)
                # 先登记计划 dispatch，任何不确定退出都保留原记录。相同试验不重新执行。
                private_write(experiment / (side + "-" + condition + "-dispatch.private.json"),
                              {"container": name, "owner": owner, "subject_sha256": digest(subject), "input_sha256": input_refs[condition]})
                output = observe(host, image, source, input_file, name, owner)
                outputs[side][condition] = output
                private_write(experiment / (side + "-" + condition + "-observation.private.json"),
                              {"observed_output": output, "observation_sha256": digest(output)})
    observations = {"status": "COMMERCIAL_COMPONENT_OBSERVED", "observation_sha256": {
        side: {condition: digest(value) for condition, value in row.items()} for side, row in outputs.items()},
        "assessment": compare(plan, outputs, binding.get("normative_assertion"), binding.get("control_comparisons")),
        "scope": "ISOLATED_REGISTERED_COMPONENT",
        "native_business_executed": False, "current_candidate_coverage_updated": False,
        "final_eligible": False, "release_authorized": False}
    packet = {"subject_sha256": digest(subject), "evidence_sha256": digest(observations), "evidence": observations}
    private_write(evidence, packet)
    return {**packet, "reused": False}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ledger-dsn-file", type=Path, required=True)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--expected-baseline", required=True)
    parser.add_argument("--expected-candidate", required=True)
    parser.add_argument("--expected-bundle-digest", required=True)
    parser.add_argument("--approved-binding-digest", required=True)
    parser.add_argument("--repository", type=Path, required=True)
    parser.add_argument("--image-id", required=True)
    parser.add_argument("--experiment", required=True)
    args = parser.parse_args()
    os.umask(0o077)
    folder = ROOT / "artifacts/commercial-component-experiments"
    require(re.fullmatch(r"[a-z0-9_-]{3,64}", args.experiment) and re.fullmatch(r"sha256:[a-f0-9]{64}", args.image_id)
            and re.fullmatch(r"[a-f0-9]{64}", args.approved_binding_digest)
            and args.repository.is_absolute() and args.repository.resolve() == args.repository and folder.resolve() == folder,
            "COMMERCIAL_RUN_INSTALLATION_INVALID")
    approval = load_commercial_handoff(args.ledger_dsn_file, args.run_id, args.expected_baseline,
                                       args.expected_candidate, args.expected_bundle_digest)
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    print(json.dumps(run(approval, args.approved_binding_digest, args.repository, args.image_id, folder / args.experiment)))


if __name__ == "__main__":
    try:
        main()
    except (EvidenceError, MaterialError, OSError, KeyError, ValueError, subprocess.SubprocessError) as error:
        print(json.dumps({"status":"COMMERCIAL_COMPONENT_UNSETTLED", "error_code":getattr(error, "code", type(error).__name__)}))
        raise SystemExit(2) from None
