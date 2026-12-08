"""只用冻结资产启动单侧私有容器。该模块不读取数据库和批准凭据。"""
from __future__ import annotations

import json
from pathlib import Path
import re
from tempfile import TemporaryDirectory

from lease_lab_assets import docker, git_bytes, require

PROBE = Path(__file__).with_name("lease_lab_probe.py")
LABEL = "com.evid.ml.permit"
SCOPE = "com.evid.ml.experiment"
CLAIM = """
import json, os, sys, time
from pathlib import Path
from redis import Redis
from inference_service.contracts import job_key
from inference_service.worker.queue import Consumer
r = Redis.from_url(os.environ["REDIS_URL"], socket_connect_timeout=2, socket_timeout=2)
name = "evid-abandoned-owner"
owner = Consumer(name)
message, fields = owner.claim(r, 1)
job = fields[b"job_id"].decode()
if job != sys.argv[1] or not owner.update(r, message, job_key(job), "processing"):
    raise RuntimeError("ML_ORIGINAL_CLAIM_NOT_HELD")
print(json.dumps({"job_id":job,"entry_id":message.decode(),"owner":name,
    "boot_id":Path("/proc/sys/kernel/random/boot_id").read_text().strip(),"held_at_ns":time.monotonic_ns()}))
"""


def source_bytes(repo, revision):
    """已审核 Git tree → 对应源码实物。容器只读 src，候选构建命令和 Git hooks 均不执行。"""
    files = {}
    rows = git_bytes(repo, "ls-tree", "-r", "-z", revision, "--", "src/").rstrip(b"\0").split(b"\0")
    require(1 <= len(rows) <= 120, "ML_LAB_SOURCE_SET_INVALID")
    for row in rows:
        metadata, raw_path = row.split(b"\t", 1)
        path = raw_path.decode()
        require(metadata.startswith(b"100644 blob ") and
                re.fullmatch(r"src/inference_service/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.(py|txt)", path),
                "ML_LAB_SOURCE_FILE_INVALID")
        raw = git_bytes(repo, "show", revision + ":" + path)
        require(len(raw) <= 200000, "ML_LAB_SOURCE_FILE_TOO_LARGE")
        files[path] = raw
    require(set(files) >= {"src/inference_service/gateway/app.py", "src/inference_service/worker/main.py",
                           "src/inference_service/worker/imagenet_labels.txt"}, "ML_LAB_SOURCE_ENTRYPOINT_MISSING")
    return files


def materialize_bytes(directory, files):
    """持锁执行。若已物化，按完整文件集合和字节比对，禁止覆盖既有候选。"""
    if not directory.exists():
        with TemporaryDirectory(prefix="materialization-", dir=directory.parent) as temporary:
            stage = Path(temporary) / "inputs"
            stage.mkdir(mode=0o755)
            for name, raw in files.items():
                path = stage / name
                path.parent.mkdir(exist_ok=True, parents=True)
                path.write_bytes(raw)
                path.chmod(0o444)
            stage.rename(directory)
    require(directory.resolve() == directory, "ML_LAB_MATERIALIZATION_PATH_INVALID")
    paths = {p.relative_to(directory).as_posix(): p for p in directory.rglob("*") if not p.is_dir() or p.is_symlink()}
    require(paths.keys() == files.keys() and all(p.is_file() and p.resolve() == p and p.read_bytes() == files[n]
                                                for n, p in paths.items()), "ML_LAB_MATERIALIZATION_CHANGED")


class LeaseLabEnvironment:
    """控制器的固定本机适配器。所有容器仅连接带明确所有权的内部网络。"""

    def __init__(self, scope, permit_id, basis, inputs):
        self.scope, self.permit_id, self.basis, self.inputs = scope, str(permit_id), basis, inputs
        self.network = scope + "-net"

    def name(self, role):
        return self.scope + "-" + role

    def _labels(self):
        return ("--label", LABEL + "=" + self.permit_id, "--label", SCOPE + "=" + self.scope)

    @staticmethod
    def _mount(path, target):
        require(path.exists() and path.resolve() == path and "," not in str(path), "ML_LAB_CONTAINER_MOUNT_INVALID")
        return ("--mount", f"type=bind,src={path},dst={target},readonly")

    def _run(self, role, image, command, *, mounts=(), environment=(), memory="256m"):
        args = ("run", "-d", "--pull", "never", "--name", self.name(role), *self._labels(),
                "--network", self.network, "--network-alias", role, "--cap-drop", "ALL",
                "--security-opt", "no-new-privileges", "--read-only", "--user", "65534:65534",
                "--pids-limit", "120", "--memory", memory, "--cpus", "1", "--tmpfs", "/tmp:size=32m,mode=1777")
        instance = docker(*args, *mounts, *environment, image, *command).decode().strip()
        require(re.fullmatch(r"[a-f0-9]{64}", instance), "ML_LAB_CONTAINER_IDENTITY_INVALID")
        return instance

    def _product_mounts(self):
        return (*self._mount(self.inputs / "src", "/product/src"),
                *self._mount(self.inputs / "model.onnx", "/fixture/model.onnx"))

    def _product_env(self):
        return ("--env", "PYTHONPATH=/product/src", "--env", "REDIS_URL=redis://redis:6379/0",
                "--env", "MODEL_PATH=/fixture/model.onnx", "--env",
                "LABELS_PATH=/product/src/inference_service/worker/imagenet_labels.txt",
                "--env", f"WORKER_LEASE_MS={self.basis['lease_ms']}")

    def prepare(self):
        """准备空队列和 HTTP 网关。后续提交仍需各自的许可屏障。"""
        network = docker("network", "create", "--internal", "--driver", "bridge", *self._labels(),
                         "--subnet", self.basis["subnet"], self.network).decode().strip()
        require(re.fullmatch(r"[a-f0-9]{64}", network), "ML_LAB_NETWORK_IDENTITY_INVALID")
        redis = self._run("redis", self.basis["redis_image"],
                          ("redis-server", "--dir", "/tmp", "--save", "", "--appendonly", "no", "--protected-mode", "no"))
        probe = self._run("probe", self.basis["runtime_image"], ("sleep", "3600"),
                          mounts=self._mount(PROBE, "/trusted/probe.py"))
        gateway = self._run("gateway", self.basis["runtime_image"],
                            ("python", "-m", "uvicorn", "inference_service.gateway.app:app", "--host", "0.0.0.0",
                             "--port", "8080"), mounts=self._product_mounts(), environment=self._product_env())
        binding = {"network": network, "redis": redis, "probe": probe, "gateway": gateway}
        self.assert_current(binding)
        return {**binding, "initial": self.probe("prepare")}

    def assert_current(self, binding):
        """在产品副作用前复核实际网络、容器 ID、镜像及所有权。"""
        network, = json.loads(docker("network", "inspect", self.network))
        require(network["Id"] == binding["network"] and network["Internal"] is True and
                network["Labels"].get(LABEL) == self.permit_id and network["Labels"].get(SCOPE) == self.scope,
                "ML_LAB_NETWORK_CHANGED")
        expected_roles = ["redis", "probe", "gateway"] + (["worker"] if "worker" in binding else [])
        containers = json.loads(docker("container", "inspect", *(self.name(role) for role in expected_roles)))
        for role, container in zip(expected_roles, containers, strict=True):
            config = container["Config"]
            image = self.basis["redis_image"] if role == "redis" else self.basis["runtime_image"]
            require(container["Id"] == binding[role] and container["Image"] == image and container["State"]["Running"] and
                    config["Labels"].get(LABEL) == self.permit_id and config["Labels"].get(SCOPE) == self.scope and
                    list(container["NetworkSettings"]["Networks"]) == [self.network] and
                    not container["HostConfig"].get("PortBindings") and container["HostConfig"]["ReadonlyRootfs"],
                    "ML_LAB_CONTAINER_CHANGED")

    def probe(self, operation, *args):
        """独立采集器无候选源码挂载。输出状态来自真实 HTTP 和 Redis。"""
        return json.loads(docker("exec", self.name("probe"), "python", "/trusted/probe.py", operation, *map(str, args)))

    def abandon(self, job_id):
        """受控的一次性 Worker 领取并退出，原流条目由正式 Worker 自行恢复。"""
        value = json.loads(docker("exec", self.name("gateway"), "python", "-c", CLAIM, job_id))
        require(value.get("job_id") == job_id and re.fullmatch(r"[0-9]+-[0-9]+", value.get("entry_id", "")),
                "ML_LAB_CLAIM_IDENTITY_INVALID")
        return value

    def start_replacement(self):
        identity = self._run("worker", self.basis["runtime_image"], ("python", "-m", "inference_service.worker.main"),
                             mounts=self._product_mounts(), environment=self._product_env(), memory="1024m")
        return {"worker": identity}

    def cleanup(self):
        """先核对整组标签和容器名，再按准确 ID 回收。该补偿只作用于本侧专有资源。"""
        containers = docker("ps", "-aq", "--filter", "label=" + LABEL + "=" + self.permit_id,
                            "--filter", "label=" + SCOPE + "=" + self.scope).decode().split()
        networks = docker("network", "ls", "-q", "--filter", "label=" + LABEL + "=" + self.permit_id,
                          "--filter", "label=" + SCOPE + "=" + self.scope).decode().split()
        if containers:
            rows = json.loads(docker("container", "inspect", *containers))
            names = {"/" + self.name(role) for role in ("redis", "probe", "gateway", "worker")}
            require(all(row["Name"] in names and row["Config"]["Labels"].get(SCOPE) == self.scope and
                        row["Config"]["Labels"].get(LABEL) == self.permit_id for row in rows),
                    "ML_LAB_CLEANUP_OWNERSHIP_CHANGED")
            docker("container", "rm", "-f", *(row["Id"] for row in rows))
        if networks:
            row, = json.loads(docker("network", "inspect", *networks))
            require(row["Name"] == self.network and row["Labels"].get(SCOPE) == self.scope and
                    row["Labels"].get(LABEL) == self.permit_id, "ML_LAB_CLEANUP_NETWORK_CHANGED")
            docker("network", "rm", row["Id"])
        return {"removed_containers": len(containers), "removed_networks": len(networks)}
