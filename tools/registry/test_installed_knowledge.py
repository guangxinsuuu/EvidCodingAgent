"""验证 App 知识包能从部署文件读取，并拒绝身份或字节漂移。"""
import hashlib
import json
from pathlib import Path
import shutil
import tempfile
import unittest

from tools.registry.catalog_reader import load_catalog
from tools.registry.installed_knowledge import INSTALLATIONS, ML_CAPACITY_INSTALLATION, ML_REVISED_INSTALLATION, InstalledKnowledgeReader
from tools.registry.ml_inference_pack import CAPACITY, INVALID_IMAGE_REQUIREMENT, INVALID_IMAGE_RULE, REQUIREMENT, RULE, installed_catalog
from tools.registry.reference_resolver import MaterialError, ReadScope
from tools.registry.release_assembler import RULES_PATH
from tools.registry.validate_catalog import ROOT


class InstalledKnowledgeTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.installation = Path(directory.name).resolve()

    def install(self, pack_id, *, manifest=None):
        manifest = manifest or INSTALLATIONS[pack_id]
        row = json.loads((ROOT / manifest).read_bytes())
        for name in (manifest, *row["files"]["knowledge"]):
            target = self.installation / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / name, target)
        knowledge = row["binding"]["knowledge"]
        return knowledge["revision"], knowledge["sha256"]

    def test_saas_original_keeps_historical_identity_without_a_git_repository(self):
        revision, digest = self.install("saas-support")
        scope = ReadScope("github-test", "LOCAL_PLAN", frozenset({RULES_PATH}))
        source = InstalledKnowledgeReader(self.installation, "saas-support", revision, digest)
        reader = load_catalog(self.installation, revision, scope, source=source)
        original = reader.resolver.read_registered_material(RULES_PATH)
        local = load_catalog(ROOT, revision, scope).resolver.read_registered_material(RULES_PATH)
        self.assertEqual(original, local)
        self.assertNotEqual(original["git_commit"], revision)
        self.assertEqual(reader.validation["status"], "VALID_DRAFT_METADATA_ONLY")
        with self.assertRaisesRegex(MaterialError, "^MATERIAL_ACCESS_DENIED$"):
            reader.resolver.read_registered_material("business-source-pack/v1/contracts/standard.md")
        with self.assertRaisesRegex(MaterialError, "^INSTALLED_KNOWLEDGE_MATERIAL_NOT_BOUND$"):
            source.read(revision, RULES_PATH)

    def test_ml_loads_same_rule_and_contract_with_installed_source(self):
        revision, digest = self.install("ml-inference")
        source = InstalledKnowledgeReader(self.installation, "ml-inference", revision, digest)
        self.assertEqual(installed_catalog(self.installation, revision, [REQUIREMENT], source=source),
                         installed_catalog(ROOT, revision, [REQUIREMENT]))
        with self.assertRaisesRegex(MaterialError, "^INSTALLED_KNOWLEDGE_REVISION_MISMATCH$"):
            InstalledKnowledgeReader(self.installation, "ml-inference", "0" * 40, digest)

    def test_capacity_installation_reads_only_its_registered_rule_and_keeps_dispatch_disabled(self):
        revision, digest = self.install("ml-inference", manifest=ML_CAPACITY_INSTALLATION)
        source = InstalledKnowledgeReader(self.installation, "ml-inference", revision, digest)
        requirement, _, rule, execution, contract_id = CAPACITY
        catalog, contracts, originals = installed_catalog(self.installation, revision, [REQUIREMENT, requirement], source=source)
        self.assertEqual([row["id"] for row in catalog["requirements"]], [requirement])
        self.assertEqual(contracts, [json.loads((ROOT / execution).read_bytes())])
        self.assertEqual((contracts[0]["id"], contracts[0]["dispatch_enabled"]), (contract_id, False))
        self.assertEqual([(item["id"], path) for item, path, _ in originals], [(requirement, rule)])
        self.assertEqual(source.read(revision, rule), (ROOT / rule).read_bytes())
        with self.assertRaisesRegex(MaterialError, "^INSTALLED_KNOWLEDGE_MATERIAL_NOT_BOUND$"):
            source.read(revision, RULE)

    def test_ml_v2_reads_both_contracts_without_git_and_keeps_v1_grants_separate(self):
        revision, digest = self.install("ml-inference", manifest=ML_REVISED_INSTALLATION)
        source = InstalledKnowledgeReader(self.installation, "ml-inference", revision, digest)
        refs = [REQUIREMENT, INVALID_IMAGE_REQUIREMENT]
        catalog, contracts, originals = installed_catalog(self.installation, revision, refs, source=source)
        self.assertEqual([item["id"] for item in catalog["requirements"]], refs)
        self.assertEqual([item["id"] for item in contracts], ["ml-lease-recovery-plan.v1", "ml-invalid-image-plan.v1"])
        self.assertEqual([(item["id"], name) for item, name, _ in originals],
                         [(REQUIREMENT, RULE), (INVALID_IMAGE_REQUIREMENT, INVALID_IMAGE_RULE)])
        legacy_revision, legacy_digest = self.install("ml-inference")
        legacy_source = InstalledKnowledgeReader(self.installation, "ml-inference", legacy_revision, legacy_digest)
        legacy_catalog, legacy_contracts, _ = installed_catalog(self.installation, legacy_revision, refs, source=legacy_source)
        self.assertEqual([item["id"] for item in legacy_catalog["requirements"]], [REQUIREMENT])
        self.assertEqual([item["id"] for item in legacy_contracts], ["ml-lease-recovery-plan.v1"])
        with self.assertRaisesRegex(MaterialError, "^INSTALLED_KNOWLEDGE_BINDING_INVALID$"):
            InstalledKnowledgeReader(self.installation, "ml-inference", revision, legacy_digest)

    def test_republished_files_require_new_authority(self):
        revision, digest = self.install("ml-inference")
        source = InstalledKnowledgeReader(self.installation, "ml-inference", revision, digest)
        modified = b"Different rule at the same deployment path.\n"
        (self.installation / RULE).write_bytes(modified)
        with self.assertRaisesRegex(MaterialError, "^INSTALLED_KNOWLEDGE_DIGEST_MISMATCH$"):
            source.read(revision, RULE)
        manifest = self.installation / INSTALLATIONS["ml-inference"]
        row = json.loads(manifest.read_bytes())
        files = row["files"]["knowledge"]
        files[RULE] = hashlib.sha256(modified).hexdigest()
        row["binding"]["knowledge"]["sha256"] = hashlib.sha256(
            json.dumps(files, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        manifest.write_text(json.dumps(row))
        with self.assertRaisesRegex(MaterialError, "^INSTALLED_KNOWLEDGE_BINDING_INVALID$"):
            InstalledKnowledgeReader(self.installation, "ml-inference", revision, digest)

    def test_installed_rule_refuses_symlink_even_at_the_approved_digest(self):
        revision, digest = self.install("ml-inference")
        path = self.installation / RULE
        path.unlink()
        path.symlink_to(ROOT / RULE)
        source = InstalledKnowledgeReader(self.installation, "ml-inference", revision, digest)
        with self.assertRaisesRegex(MaterialError, "^INSTALLED_KNOWLEDGE_PATH_CHANGED$"):
            source.read(revision, RULE)
