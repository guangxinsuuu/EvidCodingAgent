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
