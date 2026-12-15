"""可选 Docker 验收。两个独立 Python 进程分别死在 create 与 start 已成功、应用回执尚未保存的边界。"""
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

import replay_lookup_lab as lab
from lookup_trial_lifecycle import write_once
from phase_evidence import ROOT,digest
from replay_lookup_lab import Trial,evaluate


def calibration_plan(area_name,stage,image):
    return {"schema_version":2,"scope":"DISPOSABLE_LIFECYCLE_CALIBRATION","trial_id":digest([area_name,stage]),
            "versions":{r:{"product_image_id":image,"postgres_image_id":image} for r in ("baseline","candidate")}}


def crash(area,stage,image):
    plan=calibration_plan(area.name,stage,image);directory=area/plan["trial_id"]
    directory.mkdir(mode=0o700);write_once(directory/"plan.json",plan);(directory/"lock").touch(mode=0o600)
    trial=Trial(directory,plan);original=lab.docker
    # 仅模拟进程与网络名称空间。没有数据库口令、挂载、端口或真实客服工作负载。
    args=["--user","65534:65534","--entrypoint","sleep",image,"240"]
    database=trial.container("database",image,"none",args)
    def interrupt(*command,**kwargs):
        result=original(*command,**kwargs)
        if command[0]==stage:os._exit(78)
        return result
    lab.docker=interrupt
    trial.container("candidate",image,"container:"+database,args)
    raise AssertionError("worker did not die at requested boundary")


class RealRecoveryTests(unittest.TestCase):
    @unittest.skipUnless(os.environ.get("EGAP_LOOKUP_RECOVERY_IMAGE"),"requires an installed Docker image ID")
    def test_crash_recover_originals_without_dispatching_or_deleting_siblings(self):
        image=os.environ["EGAP_LOOKUP_RECOVERY_IMAGE"]
        self.assertRegex(image,r"^sha256:[0-9a-f]{64}$")
        lab.image_id(image)
        with TemporaryDirectory(prefix="egap-owned-lookup-") as tmp:
            area=Path(tmp).resolve()
            plans={stage:calibration_plan(area.name,stage,image) for stage in ("create","start")}
            def act(stage,mode):
                p=plans[stage];return evaluate(area,p,b"",b"",b"",mode,digest(p))
            try:
                for stage in plans:
                    child=subprocess.run([sys.executable,str(Path(__file__).resolve()),"--crash",str(area),stage,image],
                                         stdin=subprocess.DEVNULL,capture_output=True,timeout=55)
                    self.assertEqual(child.returncode,78)
                    directory=area/plans[stage]["trial_id"]
                    self.assertTrue((directory/"candidate.creation.json").exists())
                    self.assertEqual((directory/"candidate.id.json").exists(),stage=="start")
                    self.assertEqual((directory/"candidate.start.json").exists(),stage=="start")
                orphan=act("create","stop")
                self.assertEqual(orphan["resources"]["candidate"]["resource"],"CREATED")
                self.assertEqual(orphan["resources"]["candidate"]["result"],"NOT_DISPATCHED")
                # 被停止的只有第一个实验。另一个已派发原容器仍在运行，后续只能登记 UNKNOWN。
                directory=area/plans["start"]["trial_id"]
                candidate=json.loads((directory/"candidate.id.json").read_bytes())
                self.assertEqual(lab.docker("inspect","--format","{{.State.Status}}",candidate["id"]),b"running")
                launched=act("start","stop")
                self.assertEqual(launched["resources"]["candidate"]["resource"],"RUNNING")
                self.assertEqual(launched["resources"]["candidate"]["result"],"UNKNOWN")
                for stage,expected in (("create",orphan),("start",launched)):
                    for command in ("status","run","stop"):self.assertEqual(act(stage,command),expected)
                    self.assertEqual(lab.docker("ps","-a","--filter","label="+lab.LABEL+".plan="+digest(plans[stage]),"--format","{{.ID}}"),b"")
                    self.assertIsNone(expected["component_verdict"]);self.assertEqual(expected["current_candidate_coverage"],[])
                if os.environ.get("EGAP_RETAIN_LOOKUP_RECOVERY_PROOF")=="1":
                    folder=ROOT/"artifacts/verify-agent/lookup-stop-calibration";folder.mkdir(mode=0o700,parents=True,exist_ok=True)
                    write_once(folder/(area.name+".json"),{"scope":"DISPOSABLE_LIFECYCLE_CALIBRATION","image_id":image,
                               "create":orphan,"start":launched,"verified_sibling_still_running":True,"remaining_resources":0})
            finally:
                # 测试失败时仍按本次随机命名空间与登记指纹尝试精确清理，绝不对其它实验执行全局清理。
                for stage,plan in plans.items():
                    if (area/plan["trial_id"]/"plan.json").exists():act(stage,"stop")


if __name__=="__main__":
    if len(sys.argv)==5 and sys.argv[1]=="--crash":crash(Path(sys.argv[2]),sys.argv[3],sys.argv[4])
    else:unittest.main()
