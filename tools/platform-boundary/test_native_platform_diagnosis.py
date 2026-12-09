"""资源预检的退出原因、端点漂移和正常迁移必须保持不同语义。"""
import unittest

from native_platform_diagnosis import component_gaps


class NativePlatformDiagnosisTest(unittest.TestCase):
    def row(self, role, state, *, port="4017", code=0, oom=False):
        return {"Id": role, "Image": "sha256:image", "Config": {"Labels": {
            "com.docker.compose.service": role, "com.docker.compose.project": "fixture", "evid.platform_instance": "fixture",
        }}, "State": {"Status": state, "ExitCode": code, "OOMKilled": oom},
            "NetworkSettings": {"Ports": {"8080/tcp": [{"HostIp": "127.0.0.1", "HostPort": port}]}}}

    def test_restart_keeps_identity_but_a_different_published_port_requires_requalification(self):
        registry = {"containers": [{"container_id": "keycloak", "role": "keycloak", "image_id": "sha256:image"}],
                    "endpoints": {"keycloak": "http://127.0.0.1:4017"}}
        self.assertEqual(component_gaps("fixture", registry, [self.row("keycloak", "running")]), [])
        self.assertEqual(component_gaps("fixture", registry, [self.row("keycloak", "running", port="4018")]),
                         [{"component": "keycloak", "code": "REGISTERED_LOOPBACK_ENDPOINT_CHANGED"}])
        self.assertEqual(component_gaps("fixture", registry, [self.row("keycloak", "exited", code=137, oom=True)]),
                         [{"component": "keycloak", "code": "COMPONENT_OOM_TERMINATED", "exit_code": 137}])

    def test_migrations_and_wrong_ownership_are_distinguished(self):
        registry = {"containers": [{"container_id": "lago-migrate", "role": "lago-migrate", "image_id": "sha256:image"}],
                    "endpoints": {}}
        migration = self.row("lago-migrate", "exited")
        self.assertEqual(component_gaps("fixture", registry, [migration]), [])
        wrong = migration["Config"]["Labels"]
        wrong["evid.platform_instance"] = "other"
        self.assertEqual(component_gaps("fixture", registry, [migration]),
                         [{"component": "lago-migrate", "code": "REGISTERED_CONTAINER_IDENTITY_CHANGED"}])
