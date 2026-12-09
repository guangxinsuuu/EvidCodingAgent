"""验证 App 知识包能从部署文件读取，并拒绝身份或字节漂移。"""
import hashlib
import json
from pathlib import Path
import shutil
import tempfile
import unittest

from tools.registry.catalog_reader import load_catalog
from tools.registry.installed_knowledge import INSTALLATIONS, InstalledKnowledgeReader
from tools.registry.ml_inference_pack import REQUIREMENT, RULE, installed_catalog
from tools.registry.reference_resolver import MaterialError, ReadScope
from tools.registry.release_assembler import RULES_PATH
from tools.registry.validate_catalog import ROOT


class InstalledKnowledgeTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.installation = Path(directory.name).resolve()

    def install(self, pack_id):
        manifest = INSTALLATIONS[pack_id]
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
