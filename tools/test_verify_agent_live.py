"""缺少必要私有输入时应在任何模型探测或进程启动之前失败。"""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec=importlib.util.spec_from_file_location("live_driver",Path(__file__).with_name("verify-agent-live.py"))
driver=importlib.util.module_from_spec(spec);spec.loader.exec_module(driver)

class LivePreflightTests(unittest.TestCase):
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
