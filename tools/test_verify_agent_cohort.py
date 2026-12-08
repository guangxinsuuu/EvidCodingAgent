"""评测控制器的故障/身份检查；固定替身不计入模型质量或业务覆盖。"""
from copy import deepcopy
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("cohort_tested", Path(__file__).with_name("verify-agent-cohort.py"))
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)


class CohortTests(unittest.TestCase):
    def test_normal_stopped_run_is_evaluated_but_missing_export_or_cleanup_is_not(self):
        summary={'status':'INCOMPLETE','exit_code':2,'agent_exit_code':0,'agent_outcome':'STOPPED','runtime_status':'STOPPED',
                 'ledger_export':'EXPORTED_FULL_LOCAL_RUN','cleanup':[{'name':name,'owned':True,'status':'STOPPED_OWNED_PROCESS'} for name in ('graph','runtime','ollama')]}
        self.assertTrue(module.evaluable_run(summary))
        for change in (lambda s:s.update(ledger_export='FAILED_EVIDENCE_GAP'),lambda s:s.update(agent_exit_code=1),
                       lambda s:s['cleanup'][0].update(status='CLEANUP_UNCONFIRMED'),lambda s:s.update(error_code='PROCESS_TIMEOUT')):
            bad=deepcopy(summary);change(bad);self.assertFalse(module.evaluable_run(bad))
        usage=module.known_usage({'calls':[{'usage':{'prompt_tokens':30,'output_tokens':5}}, {'usage':None},
                                           {'usage':{'prompt_tokens':True,'output_tokens':-1}}]})
        self.assertEqual(usage,{'model_calls':3,'known_prompt_tokens':30,'known_output_tokens':5,'calls_with_incomplete_usage':2})

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve(); self.prepared = self.root / "artifacts/prepared"
        self.prepared.mkdir(parents=True); self.folder = self.root / "artifacts/cohort"
        self.script = self.root / "tools/verify-agent-cohort.py"; self.script.parent.mkdir(); self.script.write_text("trusted controller")
        self.profile = {"schema_version":1,"name":"DEFAULT","ownership":"OWNED_PROCESS","environment":{},"server_binary":{"binary_sha256":"b"*64,"version":"test"}}
        for item in [patch.object(module,"ROOT",self.root),patch.object(module,"HERE",self.script),patch.object(module.DRIVER,"runtime_build_inputs",return_value={}),
                     patch.object(module.DRIVER,"server_profile",return_value=self.profile)]:
            item.start();self.addCleanup(item.stop)
        self.manifest = {"runtime_build_provenance_required":True,"server_profile_provenance_required":True,
                         "sample_exposure":"TEST_PROTOCOL_ONLY","implementation_sha256":{},"cases":[]}
        for index, case_id in enumerate(("a","b","c","d")):
            bundle_path = self.prepared / f"{case_id}-bundle.private.json"
            bundle_path.write_text(json.dumps({"candidate_sha": str(index)*40}))
            self.manifest["cases"].append({"case_id":case_id,"candidate":str(index)*40,"bundle_sha256":module.hashed(bundle_path)})
            (self.prepared/f"{case_id}-planning-confirmation.private.json").write_text('{}')
            (self.prepared/f"{case_id}-rubric.private.json").write_text(json.dumps({
                "expected_outcome":"TARGETED_PHASE_PLAN" if index<3 else "GROUNDED_CAPABILITY_GAP",
                "relation":"BROKEN","witnesses":{},"qualification":{"discriminating":True}}))
        self.write_manifest()

    def write_manifest(self):
        (self.prepared/"manifest.private.json").write_text(json.dumps(self.manifest))

    def freeze(self):
        module.freeze(self.prepared,self.folder,"test:model","a"*64,"DEFAULT")
        return module.frozen(self.folder)[0]

    def claim(self, policy, index=0):
        slot=policy["slots"][index];target=self.folder/slot["slot_id"];target.mkdir()
        module.private(target/"claim.private.json",{"policy_sha256":module.hashed(self.folder/"policy.private.json"),
            "slot":slot,"claimed_at":module.now()})
        return target

    def test_freeze_requires_exact_cohort_and_preserves_private_original(self):
        policy=self.freeze()
        self.assertEqual(len(policy['slots']),8);self.assertEqual(policy['seeds'],[19,23])
        self.assertEqual([s['case_id'] for s in policy['slots']],list('abcdabcd'))
        self.assertEqual((self.folder/'policy.private.json').stat().st_mode&0o777,0o600)
        with self.assertRaisesRegex(ValueError,'NEW_COHORT'):self.freeze()
        self.assertEqual(module.inspect(self.folder)[1]['status'],'INCOMPLETE')
        bad=deepcopy(policy);bad['slots'][0]['slot_id']='../outside'
        with self.assertRaisesRegex(ValueError,'FIXED_SCHEDULE'):module.validate_schedule(bad)
        bad=deepcopy(policy);bad['slots']=bad['slots'][:4]
        with self.assertRaisesRegex(ValueError,'FIXED_SCHEDULE'):module.validate_schedule(bad)

    def test_duplicate_candidate_or_missing_operator_confirmation_never_freezes(self):
        self.manifest['cases'][1]['candidate']=self.manifest['cases'][0]['candidate'];self.write_manifest()
        with self.assertRaisesRegex(ValueError,'DISTINCT'):self.freeze()
        self.assertFalse(self.folder.exists())
        self.manifest['cases'][1]['candidate']='1'*40;self.write_manifest()
        (self.prepared/'b-planning-confirmation.private.json').unlink()
        with self.assertRaises(FileNotFoundError):self.freeze()
        self.assertFalse(self.folder.exists(),'不能悄悄生成校准确认来消除缺项')

    def test_release_gate_pins_its_scoring_version_and_requires_independent_main_arm_witnesses(self):
        self.manifest.update(suite="release_gate", evaluation_version=7)
        self.write_manifest()
        with self.assertRaisesRegex(ValueError, "CASE_DISCRIMINATING_ARMS_REQUIRED"):
            self.freeze()
        for case in self.manifest["cases"][:3]:
            rubric = self.prepared / f"{case['case_id']}-rubric.private.json"
            value = module.read(rubric)
            value["qualification"]["discriminating_cases"] = ["late_usage"]
            rubric.write_text(json.dumps(value))
        policy = self.freeze()
        self.assertEqual(policy["evaluation_version"], 7)
        policy["evaluation_version"] = 6
        (self.folder / "policy.private.json").write_text(json.dumps(policy))
        with self.assertRaisesRegex(ValueError, "COHORT_EVALUATOR_VERSION_MISMATCH"):
            module.frozen(self.folder)

    def test_source_and_bundle_drift_invalidate_frozen_cohort(self):
        self.freeze();self.script.write_text('changed implementation')
        with self.assertRaisesRegex(ValueError,'IMPLEMENTATION_DRIFT'):module.frozen(self.folder)
        self.script.write_text('trusted controller')
        (self.prepared/'a-bundle.private.json').write_text('{"changed":true}')
        with self.assertRaisesRegex(ValueError,'INPUT_DRIFT'):module.frozen(self.folder)

    def test_all_eight_automatic_results_still_need_negative_semantic_review(self):
        policy=self.freeze()
        rows=[{'slot_id':s['slot_id'],'run_id':str(i),'status':'SUPPORTED_PLAN' if s['expected_outcome']=='TARGETED_PHASE_PLAN'
            else 'GAP_REVIEW_REQUIRED'} for i,s in enumerate(policy['slots'])]
        result=module.summarize(policy,rows)
        self.assertEqual(result['status'],'AUTOMATED_CRITERIA_MET_REVIEW_REQUIRED')
        self.assertEqual(result['supported_positive_runs'],6);self.assertEqual(result['structural_negative_runs'],2)
        self.assertEqual(result['planning_quality_gate'],'CLOSED');self.assertFalse(result['business_execution_authorized'])
        self.assertEqual(module.summarize(policy,rows[:1])['status'],'INCOMPLETE')
        for status in ('UNKNOWN','QUALITY_FAILED','ENGINEERING_FAILED'):
            broken=deepcopy(rows[:1]);broken[0]['status']=status
            self.assertEqual(module.summarize(policy,broken)['status'],'CLOSED_FAILED_OR_UNKNOWN')
        duplicate=deepcopy(rows);duplicate[1]['run_id']=duplicate[0]['run_id']
        with self.assertRaisesRegex(ValueError,'DUPLICATE_RUN'):module.summarize(policy,duplicate)
        wrong=deepcopy(rows);wrong[3]['status']='SUPPORTED_PLAN'
        with self.assertRaisesRegex(ValueError,'OUTCOME_SCOPE'):module.summarize(policy,wrong)
        with self.assertRaisesRegex(ValueError,'RUN_ORDER'):module.summarize(policy,rows[1:2])

    def test_claim_without_completion_never_dispatches_again_and_lock_is_exclusive(self):
        policy=self.freeze();self.claim(policy)
        with patch.object(module.subprocess,'run') as spawn,patch.object(module.EVAL,'evaluate') as evaluate:
            result=module.run_next(self.folder,self.root/'unused-private-dsn')
            self.assertEqual(result['status'],'CLOSED_FAILED_OR_UNKNOWN')
            spawn.assert_not_called();evaluate.assert_not_called()
        with module.exclusive(self.folder):
            with self.assertRaises(BlockingIOError):
                with module.exclusive(self.folder):pass

    def test_failed_owned_slot_keeps_original_and_prevents_second_launch(self):
        self.freeze()
        def driver(command,**kwargs):
            run=Path(command[command.index('--output-directory')+1]);run.mkdir()
            module.private(run/'summary.json',{'finished_at':module.now(),'exit_code':2,'run_id':'failed-run'})
            self.assertEqual(command[command.index('--expected-model-digest')+1],'a'*64)
            return subprocess.CompletedProcess(command,2)
        with patch.object(module.subprocess,'run',side_effect=driver) as spawn:
            first=module.run_next(self.folder,self.root/'private-dsn')
            second=module.run_next(self.folder,self.root/'private-dsn')
        self.assertEqual(first,second);self.assertEqual(spawn.call_count,1)
        self.assertEqual(first['slots'][0]['status'],'ENGINEERING_FAILED')
        result=self.folder/'00-a-19/result.private.json'
        saved=module.read(result);self.assertIn('run/summary.json',saved['inputs_sha256'])
        changed=deepcopy(saved);changed['status']='SUPPORTED_PLAN';result.write_text(json.dumps(changed))
        with self.assertRaisesRegex(ValueError,'RECORDED_RESULT_MISMATCH'):module.inspect(self.folder)
        result.write_text(json.dumps(saved))
        (result.parent/'run/summary.json').write_text('{}')
        with self.assertRaisesRegex(ValueError,'RESULT_INPUT_DRIFT'):module.inspect(self.folder)

    def test_cancellation_and_failed_driver_keep_usage_without_invoking_quality_evaluator(self):
        for agent_exit_code, expected in ((2, "ENGINEERING_FAILED"), (0, "CANCELLED")):
            with self.subTest(agent_exit_code=agent_exit_code):
                self.folder = self.root / "artifacts" / f"cohort-{agent_exit_code}"
                policy = self.freeze()
                target = self.claim(policy)
                run = target / "run"
                run.mkdir()
                run_id = "original-run"
                summary = {
                    "run_id": run_id, "finished_at": module.now(), "status": "INCOMPLETE",
                    "exit_code": 2, "agent_exit_code": agent_exit_code, "runtime_status": "CANCELLED",
                    "agent_outcome": "CANCELLED" if agent_exit_code == 0 else "RUNTIME_HTTP_409",
                    "ledger_export": "EXPORTED_FULL_LOCAL_RUN",
                    "cleanup": [{"name": name, "owned": True, "status": "ALREADY_EXITED"}
                                for name in ("graph", "runtime", "ollama")],
                }
                ledger = {
                    "schema_version": 1, "run_id": run_id,
                    "run": {"id": run_id, "created_at": module.now(),
                            "bundle": {"candidate_sha": policy["slots"][0]["candidate"]},
                            "state": {"run_id": run_id, "status": "CANCELLED", "model_calls_used": 2}},
                    "calls": [
                        {"id": "call-1", "run_id": run_id, "usage": {"prompt_tokens": 10, "output_tokens": 4}},
                        {"id": "call-2", "run_id": run_id, "usage": {"prompt_tokens": 11}},
                    ],
                }
                module.private(run / "summary.json", summary)
                module.private(run / "full-evidence.json", ledger)
                with patch.object(module.EVAL, "evaluate") as evaluate, patch.object(module.subprocess, "run") as spawn:
                    result = module.run_next(self.folder, self.root / "unused")
                    evaluate.assert_not_called()
                    spawn.assert_not_called()
                self.assertEqual(result["slots"][0]["status"], expected)
                self.assertEqual(result["known_usage"], {
                    "model_calls": 2, "known_prompt_tokens": 21, "known_output_tokens": 4,
                    "calls_with_incomplete_usage": 1})
                self.assertEqual(result["attempts_without_usage_export"], 0)
                self.assertEqual(result["planning_quality_gate"], "CLOSED")

    def test_actual_model_request_budget_and_digest_bound_independently_of_summary(self):
        policy=self.freeze();slot=policy['slots'][0]
        evaluation={'evaluation_version':6,'run_id':'run','candidate':slot['candidate'],'case_id':slot['case_id'],
                    'expected_outcome':slot['expected_outcome'],'supported_plan':True}
        config={'model':{'name':policy['model'],'digest':policy['model_digest'],'timeoutMs':180000,'maxOutputTokens':3000,
                         'seed':19,'serverProfileDigest':policy['server_profile_digest']}}
        ledger={'run':{'state':{'run_id':'run','model_calls_used':1,'limits':policy['limits'],'review_planning_mode':'CAPABILITY_FIRST','status':'PLANNED',
                'identities':{'model_manifest_digest':policy['model_digest'],'model_server_profile_sha256':policy['server_profile_digest']}}},
                'calls':[{'status':'COMPLETED','request':{'model':policy['model'],'options':{'seed':19,'temperature':0,'num_ctx':16384,'num_predict':3000}}}]}
        self.assertEqual(module.check_run(policy,slot,ledger,config,evaluation),'SUPPORTED_PLAN')
        for change,code in [(lambda d:d['run']['state']['identities'].update(model_manifest_digest='changed'),'RUNTIME_CONDITIONS'),
            (lambda d:d['run']['state'].update(limits={**policy['limits'],'model_calls':12}),'RUNTIME_CONDITIONS'),
            (lambda d:d['calls'][0]['request']['options'].update(seed=23),'ACTUAL_MODEL_REQUEST')]:
            changed=deepcopy(ledger);change(changed)
            with self.assertRaisesRegex(ValueError,code):module.check_run(policy,slot,changed,config,evaluation)
        ledger['calls'][0]['status']='UNKNOWN'
        self.assertEqual(module.check_run(policy,slot,ledger,config,evaluation),'UNKNOWN')

    def test_original_evaluator_recovery_recomputes_and_rejects_forged_success(self):
        # 真实文件/原评价器路径，固定的 STOPPED 账本不代表一次真实模型运行。
        # 预期是 QUALITY_FAILED，避免测试装置自己签发模型成功。
        policy=self.freeze();slot=policy['slots'][0];target=self.claim(policy);run=target/'run';run.mkdir()
        options={'seed':19,'temperature':0,'num_ctx':16384,'num_predict':3000}
        identities={'module_sha256':{'runtime.js':'compiled-fixture'},'model_manifest_digest':policy['model_digest'],
                    'model_server_profile_sha256':policy['server_profile_digest']}
        state={'run_id':'original-run','limits':policy['limits'],'identities':identities,'status':'STOPPED',
               'review_cycle':{},'model_calls_used':1,'reads_used':0,'review_planning_mode':'CAPABILITY_FIRST'}
        bundle = {"candidate_sha": slot["candidate"]}
        ledger={'schema_version':1,'run_id':'original-run','run':{'id':'original-run','bundle':bundle,'bundle_digest':module.EVAL.digest(bundle),
                'state':state,'created_at':module.now()},'calls':[{'id':'call-1','run_id':'original-run','status':'COMPLETED','request':{'model':policy['model'],'options':options}}],
                'operations':[]}
        observation={'profile_digest':policy['server_profile_digest'],'status':'NOT_OBSERVED',
                     'observed':{'flash_attention':[],'kv_cache_k':[],'kv_cache_v':[],'parallelism':[]}}
        config={'model':{'name':policy['model'],'digest':policy['model_digest'],'timeoutMs':180000,'maxOutputTokens':3000,
                         'seed':19,'serverProfileDigest':policy['server_profile_digest']}}
        files={'summary.json':{'status':'INCOMPLETE','exit_code':2,'agent_exit_code':0,'agent_outcome':'STOPPED','runtime_status':'STOPPED',
                              'ledger_export':'EXPORTED_FULL_LOCAL_RUN','cleanup':[{'name':name,'owned':True,'status':'STOPPED_OWNED_PROCESS'} for name in ('graph','runtime','ollama')],
                              'finished_at':module.now(),'run_id':'original-run',
                              'model':{'server_profile_digest':policy['server_profile_digest']},'server_profile_observation':observation},
               'release-bundle.json':bundle,'final-projection.json':state,'full-evidence.json':ledger,'runtime-config.json':config,
               'server-profile.private.json':self.profile,'server-profile-observation.private.json':observation,
               'build-provenance.private.json':{'schema_version':1,'status':'BUILT_FROM_CURRENT_INPUTS',
                   'inputs_sha256':{'tools/verify-agent-cohort.py':module.hashed(self.script)},
                   'outputs_sha256':{'packages/verify-runtime/dist/runtime.js':'compiled-fixture'}}}
        for name,value in files.items():module.private(run/name,value)
        (run/'ollama.log').write_text('no inference configuration for this protocol fixture')
        with patch.object(module.EVAL,'ROOT',self.root):
            first=module.inspect(self.folder)[1];self.assertEqual(first['status'],'CLOSED_FAILED_OR_UNKNOWN')
            self.assertEqual(first['slots'][0]['status'],'QUALITY_FAILED')
            evaluation=run/'independent-evaluation.private.json';original=evaluation.read_bytes()
            result=target/'result.private.json';saved_result=result.read_bytes();result.unlink()
            # 模拟已有评价、但控制器尚未来得及登记结果的中断窗口；只读原 Run。
            second=module.inspect(self.folder)[1];self.assertEqual(first,second)
            self.assertEqual(evaluation.read_bytes(),original)
            changed=module.read(evaluation);changed['supported_plan']=True;evaluation.write_text(json.dumps(changed))
            saved=module.read(result);saved['inputs_sha256']['run/independent-evaluation.private.json']=module.hashed(evaluation)
            result.write_text(json.dumps(saved))
            with self.assertRaisesRegex(ValueError,'EXISTING_RESULT_MISMATCH'):module.inspect(self.folder)
            self.assertNotEqual(result.read_bytes(),saved_result,'篡改原件保留在测试目录，拒绝后不悄悄修成成功')


if __name__=='__main__':unittest.main()
