"""子网方案只改变本部署的 IPAM，既有服务地址、权限与外部网络不参与分配。"""
from copy import deepcopy
from ipaddress import IPv4Network
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from compose_network import EvidenceError, assign_subnets, desired_networks, load, observed_networks, reserve_plan, verified_merge


class ComposeNetworkTests(unittest.TestCase):
    def setUp(self):
        self.project = "evid-access-000011112222"
        self.base = {"name": self.project, "services": {"access": {"image": "sha256:" + "a" * 64, "read_only": True}},
                     "networks": {"core": {"name": "native-shared", "external": True},
                                  "product-access": {"name": self.project + "-product-access", "internal": True, "ipam": {}}}}
        requested = desired_networks(self.base)
        self.plan = assign_subnets("10.254.88.0/24", requested, [IPv4Network("10.254.88.0/27")])

    def test_allocation_skips_existing_and_does_not_overwrite_external_networks(self):
        self.assertEqual(set(self.plan), {"product-access"})
        self.assertEqual(self.plan["product-access"]["subnet"], "10.254.88.32/27")
        with self.assertRaisesRegex(EvidenceError, "PHASE_NETWORK_POOL_INVALID"):
            assign_subnets("11.254.88.0/24", desired_networks(self.base), [])
        with self.assertRaisesRegex(EvidenceError, "PHASE_NETWORK_PRIVATE_POOL_EXHAUSTED"):
            assign_subnets("10.254.88.0/27", desired_networks(self.base), [IPv4Network("10.254.88.0/24")])

    def test_docker_resolved_override_cannot_change_service_or_external_network(self):
        valid = deepcopy(self.base)
        valid["networks"]["product-access"]["ipam"] = {"config": [{"subnet": "10.254.88.32/27"}]}
        verified_merge(self.base, valid, self.plan)
        for modify in (lambda v: v["services"]["access"].update(read_only=False),
                       lambda v: v["networks"]["core"].update(name="other-runtime")):
            changed = deepcopy(valid)
            modify(changed)
            with self.assertRaisesRegex(EvidenceError, "PHASE_NETWORK_OVERLAY_CHANGED_NON_IPAM_CONFIG"):
                verified_merge(self.base, changed, self.plan)

    def test_same_network_name_is_insufficient_to_adopt_a_different_project_network(self):
        planned = self.plan["product-access"]
        actual = {planned["name"]: {"Driver": "bridge", "Internal": True, "Id": "current-network",
            "Labels": {"com.docker.compose.project": self.project, "com.docker.compose.network": "product-access"},
            "IPAM": {"Config": [{"Subnet": planned["subnet"]}]}}}
        self.assertEqual(observed_networks(self.project, self.plan, actual)["product-access"]["network_id"], "current-network")
        actual[planned["name"]]["Labels"]["com.docker.compose.project"] = "foreign-project"
        with self.assertRaisesRegex(EvidenceError, "PHASE_NETWORK_LIVE_BINDING_MISMATCH"):
            observed_networks(self.project, self.plan, actual, allow_missing=True)

    def test_plan_reservation_publishes_only_complete_content_and_never_replaces_identity(self):
        with TemporaryDirectory() as directory:
            receipt = Path(directory).resolve() / "reservation.private.json"
            with self.assertRaises(TypeError):
                reserve_plan(receipt, {"invalid": object()})
            self.assertFalse(receipt.exists())
            reserve_plan(receipt, {"networks": self.plan})
            with self.assertRaises(FileExistsError):
                reserve_plan(receipt, {"networks": {}})
            self.assertEqual(load(receipt), {"networks": self.plan})
