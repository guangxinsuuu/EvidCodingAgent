"""构建输入隔离测试：真实 Git 对象、脏工作树、未跟踪凭据与链接边界。"""
import json
import os
from pathlib import Path
from stat import S_IMODE
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import deployment
import product
import product_build
from tools.registry.reference_resolver import MaterialError


class BuildContextTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.repo = self.root / "repo"; self.repo.mkdir()
        self.context = self.root / "context"; self.context.mkdir()
        self.git("init", "-q")
        self.git("config", "user.name", "Build Test")
        self.git("config", "user.email", "test@example.invalid")
        self.git("remote", "add", "origin", "https://github.com/guangxinsuuu/EvidSupportSUT.git")
        (self.repo / "Dockerfile").write_text("FROM scratch\n")
        (self.repo / "app.py").write_text("value = 1\n")
        (self.repo / ".gitattributes").write_text("app.py export-ignore\n")

    def git(self, *args):
        return subprocess.run(["git", *args], cwd=self.repo, check=True, capture_output=True, text=True).stdout.strip()

    def commit(self):
        self.git("add", "."); self.git("commit", "-qm", "candidate")
        return self.git("rev-parse", "HEAD")

    def test_only_committed_objects_enter_build_context(self):
        commit = self.commit()
        (self.repo / "app.py").write_text("dirty value\n")
        (self.repo / ".local").mkdir()
        (self.repo / ".local/credentials.private.json").write_text("private sentinel")
        source = product.build_context(self.repo, commit, self.context)
        self.assertEqual((self.context / "app.py").read_text(), "value = 1\n")
        self.assertFalse((self.context / ".local").exists())
        self.assertFalse((self.context / ".git").exists())
        self.assertEqual(source["commit"], commit)

    def test_build_context_package_directories_are_traversable_with_private_umask(self):
        package = self.repo / "src" / "genai_support"
        package.mkdir(parents=True)
        (package / "container_runtime.py").write_text("value = 1\n")
        commit = self.commit()
        previous = os.umask(0o077)
        try:
            product_build.build_context(self.repo, commit, self.context)
        finally:
            os.umask(previous)

        for directory in (self.context, self.context / "src", self.context / "src" / "genai_support"):
            self.assertEqual(S_IMODE(directory.stat().st_mode), 0o755)
        self.assertEqual(S_IMODE(self.root.stat().st_mode), 0o700)
        self.assertEqual(S_IMODE((self.context / "src/genai_support/container_runtime.py").stat().st_mode), 0o644)

    def test_clean_rebuild_uses_its_own_record_and_bypasses_cache(self):
        commit = self.commit()
        builds = self.root / "builds"
        docker_reply = subprocess.CompletedProcess(args=[], returncode=0, stdout="", stderr="")
        docker = Mock(return_value=docker_reply)
        with (patch.object(product, "BUILDS", builds), patch.object(deployment, "command", return_value="a" * 40),
              patch.object(product_build, "subprocess", SimpleNamespace(run=docker)),
              patch.object(product, "reconcile_build") as reconcile):
            product_build.build(self.repo, commit)
            product_build.build(self.repo, commit, no_cache=True)

        first, second = (call.args[0] for call in docker.call_args_list)
        self.assertEqual(first[:3], ["docker", "build", "--build-arg"])
        self.assertEqual(second[:4], ["docker", "build", "--no-cache", "--build-arg"])
        first_id, second_id = (call.args[0] for call in reconcile.call_args_list)
        self.assertNotEqual(first_id, second_id)
        records = [json.loads((builds / f"{identity}.json").read_text()) for identity in (first_id, second_id)]
        self.assertEqual([record["cache_policy"] for record in records], ["REUSE_ALLOWED", "BYPASS"])
        self.assertEqual([record["source"]["commit"] for record in records], [commit, commit])

    def test_committed_private_files_and_links_fail_closed(self):
        (self.repo / ".env").write_text("private sentinel")
        commit = self.commit()
        with self.assertRaisesRegex(MaterialError, "PRIVATE_SOURCE_FORBIDDEN"):
            product.build_context(self.repo, commit, self.context)
        self.git("rm", ".env")
        (self.repo / "outside").symlink_to("/etc/passwd")
        commit = self.commit()
        with self.assertRaisesRegex(MaterialError, "BUILD_CONTEXT_REGULAR_FILES_ONLY"):
            product.build_context(self.repo, commit, self.context)

    def test_role_configs_do_not_share_observer_or_administrator_credentials(self):
        image = "sha256:" + "a" * 64
        def docker(args, **kwargs):
            if args[-1] == "{{.Id}}": return "sha256:" + "b" * 64
            return json.dumps([{"Config": {"Labels": {"org.opencontainers.image.revision": "c" * 40}}}])
        with patch.object(deployment, "DEPLOYMENTS", self.root / "deployments"), patch.object(deployment, "command", docker):
            directory = deployment.prepare(image)
        compose = json.loads((directory / "compose.json").read_text())
        for role in ("api", "relay", "worker", "gateway"):
            conf = json.loads((directory / (role + ".private.json")).read_text())
            self.assertNotIn("admin_database_url", conf)
            self.assertNotIn("support_observer", json.dumps(conf))
            self.assertEqual(compose["services"][role]["volumes"], [f"{directory}/{role}.private.json:/run/secrets/role.json:ro"])
        self.assertNotIn("access", compose["services"]["gateway"]["networks"])


class DeploymentReconciliationTests(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.directory = Path(root.name) / "evid-sut-0123456789ab"
        self.directory.mkdir()
        self.image = "sha256:" + "a" * 64
        services = {role: {"image": self.image} for role in ("database", "queue", "init", "api", "relay", "worker", "gateway")}
        services["database"]["healthcheck"] = {"test": ["CMD", "pg_isready"]}
        deployment.save(self.directory / "compose.json", {"name": self.directory.name, "services": services})
        deployment.save(self.directory / "manifest.json", {"deployment_id": self.directory.name,
                        "product_revision": "a" * 40, "product_image_id": self.image})
        self.rows = {role: self.container(role) for role in services}
        self.active = self.directory / "active.json"
        self.receipt = self.directory / "deployment-receipt.json"
        state_patch = patch.object(product, "STATE", self.directory)
        state_patch.start()
        self.addCleanup(state_patch.stop)

    def container(self, role):
        ports = {deployment.ENDPOINT_PORTS[role]: [{"HostIp": "127.0.0.1", "HostPort": "31337"}]} if role in deployment.ENDPOINT_PORTS else {}
        state = {"Status": "exited" if role == "init" else "running", "ExitCode": 0, "OOMKilled": False}
        if role == "database":
            state["Health"] = {"Status": "healthy"}
        return {"Id": "container-" + role, "Image": self.image, "Config": {"Labels": {
                "com.docker.compose.project": self.directory.name, "com.docker.compose.service": role}},
                "State": state, "NetworkSettings": {"Ports": ports}, "Mounts": []}

    def docker(self, args, *, timeout=120):
        if args[-2:] == ["up", "-d"]:
            return ""
        if args[-3:] == ["ps", "-a", "-q"]:
            return "\n".join(row["Id"] for row in self.rows.values())
        self.assertEqual(args, ["docker", "inspect", *(row["Id"] for row in self.rows.values())])
        return json.dumps(list(self.rows.values()))

    def test_partial_start_records_failed_roles_even_when_endpoints_are_published(self):
        del self.rows["worker"]
        self.rows["init"]["State"]["ExitCode"] = 1
        self.rows["gateway"]["State"].update(Status="exited", ExitCode=137, OOMKilled=False)
        self.rows["database"]["State"]["Health"]["Status"] = "starting"
        with patch.object(deployment, "command", side_effect=self.docker):
            start = product.start(self.directory)
            observed = product.status(self.directory)
        self.assertEqual(start["status"], "INCOMPLETE")
        self.assertEqual(start["deployment_id"], self.directory.name)
        self.assertEqual(start["missing_roles"], ["worker"])
        self.assertEqual(start["unready_roles"], ["database", "gateway", "init"])
        self.assertEqual(start["missing_endpoints"], [])
        self.assertFalse(self.active.exists())
        self.assertEqual(observed["roles"]["gateway"], "exited")
        self.assertEqual(observed["role_details"]["gateway"]["exit_code"], 137)
        self.assertIs(observed["role_details"]["gateway"]["oom_killed"], False)
        self.assertEqual(observed["role_details"]["database"]["health"], "starting")
        self.assertTrue(self.receipt.is_file())

    def test_start_timeout_returns_original_id_and_readback_only_observes(self):
        def interrupted(args, *, timeout=120):
            if args[-2:] == ["up", "-d"]:
                raise subprocess.TimeoutExpired(args, timeout)
            return self.docker(args, timeout=timeout)

        with patch.object(deployment, "command", side_effect=interrupted) as command:
            start = product.start(self.directory)
            self.assertEqual(command.call_count, 1)
            observed = product.status(self.directory)
        self.assertEqual(start["status"], "UNKNOWN")
        self.assertEqual(start["deployment_id"], observed["deployment_id"])
        self.assertEqual(observed["missing_roles"], [])
        self.assertEqual(observed["unready_roles"], [])
        self.assertFalse(self.active.exists())
        self.assertEqual([call.args[0][1] for call in command.call_args_list], ["compose", "compose", "inspect"])

    def test_docker_unavailable_and_observed_absence_have_distinct_meaning(self):
        self.receipt.write_text("original observation")
        with patch.object(deployment, "command", side_effect=RuntimeError("Docker unavailable")):
            unavailable = product.status(self.directory)
        self.rows.clear()
        with patch.object(deployment, "command", side_effect=self.docker):
            absent = product.status(self.directory)
        self.assertEqual(unavailable, {"status": "UNKNOWN", "deployment_id": self.directory.name,
                         "error_code": "PRODUCT_DEPLOYMENT_OBSERVATION_UNAVAILABLE"})
        self.assertEqual(absent["status"], "OBSERVED")
        self.assertEqual(absent["roles"], {})
        self.assertEqual(len(absent["missing_roles"]), 7)
        self.assertEqual(self.receipt.read_text(), "original observation")

    def test_fully_observed_roles_can_be_selected(self):
        with patch.object(deployment, "command", side_effect=self.docker):
            start = product.start(self.directory)
        self.assertEqual(start["status"], "STARTED_NOT_BUSINESS_VERIFIED")
        self.assertEqual(json.loads(self.active.read_text()), {"deployment_id": self.directory.name})
