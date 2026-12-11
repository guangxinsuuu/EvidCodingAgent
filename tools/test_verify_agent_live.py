"""缺少必要私有输入时应在任何模型探测或进程启动之前失败。"""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch, Mock

spec=importlib.util.spec_from_file_location("live_driver",Path(__file__).with_name("verify-agent-live.py"))
driver=importlib.util.module_from_spec(spec);spec.loader.exec_module(driver)

class LivePreflightTests(unittest.TestCase):
    def test_pending_required_rule_never_starts_graph_and_closes_the_empty_run(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            self.build_fixture(root)
            bundle, database = root / "bundle.json", root / "database"
            bundle.write_text("{}")
            database.write_text("postgresql://unused")
            database.chmod(0o600)
            endpoint = "http://127.0.0.1:1234"
            def build(directory, *_args):
                (directory / "build-provenance.private.json").write_text("{}")
                return {"status": "BUILT_FROM_CURRENT_INPUTS"}

            with patch.object(driver, "ROOT", root), patch.object(driver, "VERIFY_SERVICE", root / "services/verify-agent"), \
                    patch.object(driver, "RUNTIME_PACKAGE", root / "packages/verify-runtime"), \
                    patch.object(driver, "build_runtime", side_effect=build), patch.object(driver, "validate_runtime_build"), \
                    patch.object(driver, "spawn", return_value=Mock(pid=1234)) as spawn, \
                    patch.object(driver, "wait_model", return_value={"models": [{"name": "test:model", "digest": "b" * 64}]}), \
                    patch.object(driver, "wait_runtime", return_value={"runtime": endpoint}), \
                    patch.object(driver, "read_json", side_effect=[{"planning_basis": {"eligible_requirement_refs": ["R2"]}},
                                                                  {"status": "CANCELLED"}]) as fetch, \
                    patch.object(driver, "stop_owned", return_value={}), patch.object(driver, "export_ledger") as export, \
                    contextlib.redirect_stdout(io.StringIO()):
                code = driver.main(["--bundle", str(bundle), "--database-url-file", str(database),
                                    "--output-directory", str(root / "artifacts/pending-rule"),
                                    "--model-endpoint", endpoint, "--model", "test:model",
                                    "--require-planning-requirement", "R2", "--require-planning-requirement", "R4"])
            self.assertEqual(code, 2)
            spawn.assert_called_once()  # 唯一进程是 Runtime，Graph 没有获得任何模型命令。
            self.assertEqual(fetch.call_args_list[-1].kwargs["method"], "POST")
            self.assertTrue(fetch.call_args_list[-1].args[0].endswith("/cancel"))
            export.assert_called_once()
            outcome = json.loads((root / "artifacts/pending-rule/summary.json").read_text())
            self.assertEqual(outcome["error_code"], "EXPECTED_PLANNING_REQUIREMENTS_UNAVAILABLE")
            self.assertEqual(outcome["planning_preflight"]["missing"], ["R4"])
            self.assertEqual(outcome["planning_preflight"]["cancel_status"], "CANCELLED")

    def test_predeclared_digest_mismatch_never_creates_runtime_or_calls_model(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary).resolve();self.build_fixture(root)
            bundle=root/'bundle.json';bundle.write_text('{}')
            database=root/'database';database.write_text('postgresql://unused');database.chmod(0o600)
            def build(directory,*args):
                (directory/'build-provenance.private.json').write_text('{}')
                return {'status':'BUILT_FROM_CURRENT_INPUTS'}
            with patch.object(driver,'ROOT',root),patch.object(driver,'VERIFY_SERVICE',root/'services/verify-agent'),\
                    patch.object(driver,'build_runtime',side_effect=build),patch.object(driver,'spawn') as spawn,\
                    patch.object(driver,'wait_model',return_value={'models':[{'name':'test:model','digest':'b'*64}]}),\
                    contextlib.redirect_stdout(io.StringIO()):
                code=driver.main(['--bundle',str(bundle),'--database-url-file',str(database),
                    '--output-directory',str(root/'artifacts/frozen-model'),'--model','test:model',
                    '--model-endpoint','http://127.0.0.1:1234','--expected-model-digest','a'*64])
            self.assertEqual(code,2);spawn.assert_not_called()
            summary=json.loads((root/'artifacts/frozen-model/summary.json').read_text())
            self.assertEqual(summary['error_code'],'PREDECLARED_MODEL_DIGEST_MISMATCH')
            self.assertFalse((root/'artifacts/frozen-model/runtime-config.json').exists())

    def test_owned_server_profile_freezes_binary_and_only_explicit_settings(self):
        with tempfile.TemporaryDirectory() as temporary:
            binary=Path(temporary)/'ollama';binary.write_bytes(b'controlled executable fixture')
            with patch.object(driver.subprocess,'run',return_value=Mock(stdout='ollama version is 0.11.10\n')):
                profile=driver.server_profile('FLASH_F16_SERIAL',str(binary),borrowed=False)
                default=driver.server_profile('DEFAULT',str(binary),borrowed=False)
            self.assertEqual(profile['server_binary']['binary_sha256'],driver.sha256(binary.read_bytes()).hexdigest())
            self.assertEqual(profile['server_binary']['version'],'0.11.10')
            self.assertEqual(profile['environment'],{'OLLAMA_FLASH_ATTENTION':'1','OLLAMA_KV_CACHE_TYPE':'f16',
                'OLLAMA_NUM_PARALLEL':'1','OLLAMA_MAX_LOADED_MODELS':'1'})
            self.assertEqual(default['environment'],{})
            self.assertNotEqual(driver.profile_digest(profile),driver.profile_digest(default))
            self.assertNotIn(str(binary),json.dumps(profile))

    def test_borrowed_endpoint_cannot_claim_owned_configuration_or_probe_a_binary(self):
        with patch.object(driver.subprocess,'run') as execute:
            profile=driver.server_profile('DEFAULT',None,borrowed=True)
            self.assertEqual(profile['ownership'],'BORROWED_ENDPOINT');self.assertIsNone(profile['server_binary'])
            for name in ('FLASH_F16_SERIAL','arbitrary'):
                with self.assertRaisesRegex(driver.DriverError,'SERVER_PROFILE_REQUIRES_OWNED_PROCESS'):
                    driver.server_profile(name,None,borrowed=True)
            execute.assert_not_called()

    def test_effective_profile_requires_all_observed_values_and_keeps_mismatches(self):
        profile={'name':'FLASH_F16_SERIAL','ownership':'OWNED_PROCESS'}
        valid='llama_context: flash_attn = 1\nllama_kv_cache_unified: K (f16): 448 MiB, V (f16): 448 MiB\nparallel=1\n'
        with tempfile.TemporaryDirectory() as temporary:
            path=Path(temporary)/'ollama.log'
            self.assertEqual(driver.observe_server_profile(profile,path)['status'],'NOT_OBSERVED')
            for text,status in [(valid,'MATCHED'),(valid.replace('flash_attn = 1','flash_attn = 0'),'MISMATCH'),
                                (valid+'llama_context: flash_attn = 0\n','CONFLICTING'),
                                (valid.replace('parallel=1',''),'NOT_OBSERVED')]:
                path.write_text(text+'private://must-not-leak\n')
                result=driver.observe_server_profile(profile,path)
                self.assertEqual(result['status'],status);self.assertNotIn('must-not-leak',json.dumps(result))

    def test_flash_profile_with_borrowed_endpoint_fails_before_build_or_process_start(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary).resolve();bundle=root/'bundle.json';bundle.write_text('{}')
            database=root/'database';database.write_text('postgresql://unused');database.chmod(0o600)
            with patch.object(driver,'ROOT',root),patch.object(driver,'build_runtime') as build,\
                    patch.object(driver,'spawn') as spawn,patch.object(driver,'wait_model') as probe,contextlib.redirect_stdout(io.StringIO()):
                result=driver.main(['--bundle',str(bundle),'--database-url-file',str(database),
                    '--output-directory',str(root/'artifacts/run'),'--model-endpoint','http://127.0.0.1:1234',
                    '--server-profile','FLASH_F16_SERIAL'])
            self.assertEqual(result,2);build.assert_not_called();spawn.assert_not_called();probe.assert_not_called()

    def build_fixture(self, root):
        for name in ('package.json','pnpm-lock.yaml','pnpm-workspace.yaml','tsconfig.json',
                     'packages/verify-runtime/package.json','packages/verify-runtime/tsconfig.json',
                     'packages/contracts/package.json','packages/contracts/tsconfig.json',
                     'packages/verify-runtime/src/main.ts','packages/contracts/src/verify.ts',
                     'node_modules/typescript/bin/tsc','packages/verify-runtime/dist/main.js',
                     'packages/contracts/dist/verify.js','services/verify-agent/.venv/bin/python'):
            path=root/name;path.parent.mkdir(parents=True,exist_ok=True);path.write_text('fixture')
        directory=root/'artifacts'/'run';directory.mkdir(parents=True)
        return directory

    def test_build_failure_never_probes_or_starts_model_and_keeps_failure_summary(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary).resolve();self.build_fixture(root)
            bundle=root/'bundle.json';bundle.write_text('{}')
            database=root/'database';database.write_text('postgresql://unused');database.chmod(0o600)
            stream=io.StringIO()
            with patch.object(driver,'ROOT',root),patch.object(driver,'VERIFY_SERVICE',root/'services/verify-agent'),\
                    patch.object(driver,'build_runtime',side_effect=driver.DriverError('RUNTIME_BUILD_FAILED')),\
                    patch.object(driver,'spawn') as spawn,patch.object(driver,'wait_model') as probe,contextlib.redirect_stdout(stream):
                code=driver.main(['--bundle',str(bundle),'--database-url-file',str(database),'--output-directory',str(root/'artifacts/failed')])
            self.assertEqual(code,2);spawn.assert_not_called();probe.assert_not_called()
            summary=json.loads((root/'artifacts/failed/summary.json').read_text())
            self.assertEqual(summary['error_code'],'RUNTIME_BUILD_FAILED');self.assertEqual(summary['processes'],{})
            self.assertFalse((root/'artifacts/failed/runtime-config.json').exists())

    def test_forced_build_records_exact_inputs_and_outputs_in_private_file(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary).resolve();out=self.build_fixture(root);process=Mock(returncode=0)
            def compile(*args,**kwargs):
                (root/'packages/verify-runtime/dist/main.js').write_text('fresh compiled output')
            process.wait.side_effect=compile
            with patch.object(driver,'ROOT',root),patch.object(driver,'spawn',return_value=process) as spawn,patch.object(driver,'stop_owned') as stop:
                result=driver.build_runtime(out,'node',{})
            self.assertEqual(spawn.call_args.args[0][-3:],['-b','packages/verify-runtime','--force'])
            self.assertEqual(result['outputs_sha256']['packages/verify-runtime/dist/main.js'],driver.sha256(b'fresh compiled output').hexdigest())
            self.assertIn('packages/verify-runtime/src/main.ts',result['inputs_sha256'])
            self.assertEqual((out/'build-provenance.private.json').stat().st_mode & 0o077,0)
            stop.assert_called_once_with(process,'runtime-build')

    def test_failed_timed_out_changed_or_missing_build_never_gets_success_receipt(self):
        for failure in ('exit','timeout','input_change','missing_output'):
            with self.subTest(failure=failure),tempfile.TemporaryDirectory() as temporary:
                root=Path(temporary).resolve();out=self.build_fixture(root);process=Mock(returncode=0)
                if failure=='exit':process.returncode=1
                if failure=='timeout':process.wait.side_effect=driver.subprocess.TimeoutExpired('compiler',90)
                if failure=='input_change':process.wait.side_effect=lambda **_: (root/'packages/verify-runtime/src/main.ts').write_text('changed during build')
                if failure=='missing_output':(root/'packages/verify-runtime/dist/main.js').unlink()
                with patch.object(driver,'ROOT',root),patch.object(driver,'spawn',return_value=process),patch.object(driver,'stop_owned') as stop:
                    with self.assertRaises(driver.DriverError):driver.build_runtime(out,'node',{})
                stop.assert_called_once();self.assertFalse((out/'build-provenance.private.json').exists())

    def test_loaded_modules_must_match_build_including_contracts_and_current_sources(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary).resolve();out=self.build_fixture(root);process=Mock(returncode=0)
            with patch.object(driver,'ROOT',root),patch.object(driver,'RUNTIME_PACKAGE',root/'packages/verify-runtime'),\
                    patch.object(driver,'spawn',return_value=process),patch.object(driver,'stop_owned'):
                receipt=driver.build_runtime(out,'node',{})
                modules={'main.js':receipt['outputs_sha256']['packages/verify-runtime/dist/main.js'],
                         '../../contracts/dist/verify.js':receipt['outputs_sha256']['packages/contracts/dist/verify.js']}
                driver.validate_runtime_build(receipt,{'identities':{'module_sha256':modules}})
                for bad in ({}, {'main.js':'stale'}, {'../../../outside.js':'hash'}):
                    with self.assertRaises(driver.DriverError):driver.validate_runtime_build(receipt,{'identities':{'module_sha256':bad}})
                (root/'packages/verify-runtime/src/main.ts').write_text('changed after build')
                with self.assertRaisesRegex(driver.DriverError,'RUNTIME_BUILD_INPUT_CHANGED'):
                    driver.validate_runtime_build(receipt,{'identities':{'module_sha256':modules}})

    def test_invalid_confirmation_never_starts_or_probes_model(self):
        for kind in ("missing","readable_by_others","symlink"):
            with self.subTest(kind=kind),tempfile.TemporaryDirectory() as temporary:
                root=Path(temporary).resolve();bundle=root/"bundle.json";bundle.write_text('{}')
                database=root/"database.private";database.write_text('postgresql://unused');database.chmod(0o600)
                confirmation=root/"confirmation.private"
                if kind=="readable_by_others":confirmation.write_text('{}');confirmation.chmod(0o644)
                if kind=="symlink":confirmation.symlink_to(database)
                stream=io.StringIO()
                with patch.object(driver,"ROOT",root),patch.object(driver,"spawn") as spawn,patch.object(driver,"wait_model") as probe,contextlib.redirect_stdout(stream):
                    result=driver.main(['--bundle',str(bundle),'--database-url-file',str(database),
                        '--output-directory',str(root/'artifacts'/'test'), '--planning-confirmation-file',str(confirmation)])
                self.assertEqual(result,2)
                self.assertEqual(json.loads(stream.getvalue())['error_code'],'PRIVATE_PLANNING_CONFIRMATION_FILE_REQUIRED')
                spawn.assert_not_called();probe.assert_not_called()

if __name__=='__main__':unittest.main()
