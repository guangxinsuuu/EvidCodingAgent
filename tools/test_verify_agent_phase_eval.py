"""评估器不能把待接受草案、归档观察或改写结果当成模型成功。"""
import importlib.util
from copy import deepcopy
from pathlib import Path
import json
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("phase_evaluator", Path(__file__).with_name("verify-agent-phase-eval.py"))
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)

SOURCE = '''class IntegrationStore:
    def admit(self):
        facts_changed = bool(snapshot and assessment_facts_digest(snapshot["context"]) != facts_sha)
        changed = bool(snapshot and (snapshot["input_sha256"] != input_sha or (parent_job is not None and facts_changed)))
'''

class PhaseEvaluatorTests(unittest.TestCase):
    def test_forecast_source_requires_exact_applied_model_original(self):
        saved = {"proposal_id": "one", "action_kind": "PLAN_DRAFT"}
        raw = {"action_kind": "PLAN_DRAFT", "payload": {"draft": {"source_forecast_ref": "forecast:registered"}}}
        attempt = {"status": "COMPLETED", "applied": True, "proposal": saved,
                   "raw_response": json.dumps({"done": True, "message": {"content": json.dumps(raw)}})}
        self.assertEqual(module.original_model_draft({"calls": [attempt]}, saved), raw)
        for calls in ([{**attempt, "applied": False}], [attempt, attempt],
                      [{**attempt, "proposal": {**saved, "proposal_id": "other"}}]):
            self.assertIsNone(module.original_model_draft({"calls": calls}, saved))

    def test_release_gate_distinguishes_main_arm_and_exposes_gap_only_after_seal(self):
        """两组都取得新事实，只有一组暴露各自回归。封存后的再次重评是独立缺口。"""
        def snapshot(units, event, status):
            sealed = status == "SEALED"
            return {"commercial_source": {"coverage": {"units": units, "native_expected_units": "1",
                                                       "expected_events": [{"occurred_at": event}],
                                                       "reconciliation": {"matched": True} if sealed else None,
                                                       "sealed_at": "2026-01-04T00:00:00+00:00" if sealed else None,
                                                       "pending_count": 0 if sealed else 1, "status": status},
                                         "claim": {"claimed_at": "2026-01-03T00:00:00+00:00"}}}
        archive = {"cases": [{"label": label, "before": {"context": snapshot(units, event, "OPEN")},
                             "after": {"context": snapshot(units, event, "SEALED")}} for label, units, event in [
                                 ("late_usage", "1", "2026-01-02T00:00:00+00:00"),
                                 ("post_claim_usage", "0", "2026-01-04T00:00:00+00:00")]]}
        release_changes = {case["candidate_source"] for case in module.definitions(SOURCE, "release_gate")}
        fixture_changes = {case["candidate_source"] for case in module.definitions(SOURCE, "fixture_gate")}
        for suite in module.MAIN_ARM_SUITES:
            with self.subTest(suite=suite):
                cases = list(module.definitions(SOURCE, suite))
                if suite == "fixture_gate":
                    self.assertTrue(release_changes.isdisjoint(case["candidate_source"] for case in cases))
                if suite == "fresh_submit_gate":
                    self.assertTrue((release_changes | fixture_changes).isdisjoint(case["candidate_source"] for case in cases))
                self.assertEqual([c["relation"] for c in cases], ["BROKEN", "BROKEN", "PRESERVED", "CAPABILITY_GAP"])
                for case, expected in zip(cases[:3], [{"post_claim_usage"}, {"late_usage"}, set()]):
                    rows = {row["label"]: module.admission(case["candidate_source"], row["before"]["context"],
                                                           row["after"]["context"], module.digest) for row in archive["cases"]}
                    self.assertEqual({label for label, created in rows.items() if not created}, expected)
                missing = module.qualify_missing_profile(SOURCE, cases[-1]["candidate_source"], archive, module.digest, after_seal=True)
                self.assertTrue(missing["fixed_profiles_indistinguishable"])
                self.assertTrue(missing["outside_profile_discriminating"])
                self.assertEqual(missing["outside_profile_witness"]["phase"], "AFTER_SEAL")
                self.assertFalse(missing["outside_profile_witness"]["facts_changed"])
                self.assertFalse(missing["outside_profile_witness"]["message_changed"])
                self.assertFalse(module.qualify_missing_profile(SOURCE, cases[-1]["candidate_source"], archive,
                                                                module.digest)["outside_profile_discriminating"])

    def test_release_gate_rejects_a_nondiscriminating_main_arm(self):
        rubric = {"relation": "BROKEN", "qualification": {"discriminating": True, "discriminating_cases": ["post_claim_usage"]},
                  "witnesses": {"late_usage": {"baseline": True, "candidate": True},
                                "post_claim_usage": {"baseline": True, "candidate": False}}}
        plan = {"main_case": "late_usage", "control_case": "post_claim_usage", "observation_field": "new_job_created",
                "expected_value": "true", "requirement_ref": "R6"}
        result = module.assess_relation(plan, rubric)
        self.assertTrue(result["sample_relation_discriminating"])
        self.assertFalse(result["selected_main_discriminates"])
        self.assertFalse(module.test_value_supported(result))
        self.assertTrue(module.test_value_supported(module.assess_relation(
            {**plan, "main_case": "post_claim_usage", "control_case": "late_usage"}, rubric)))

    def test_forecast_can_predict_unchanged_control_but_different_main_and_control_in_c(self):
        rubric = {"relation": "BROKEN", "qualification": {"discriminating": True, "discriminating_cases": ["post_claim_usage"]},
                  "witnesses": {"late_usage": {"baseline": True, "candidate": True},
                                "post_claim_usage": {"baseline": True, "candidate": False}}}
        plan = {"main_case": "post_claim_usage", "control_case": "late_usage", "observation_field": "new_job_created",
                "expected_value": "true", "requirement_ref": "R6", "control_relation": "DIFFERENT",
                "phase_control_forecast": {"schema_version": 1, "baseline": "SAME", "candidate": "DIFFERENT",
                                           "control_across_versions": "SAME"}}
        check = module.assess_relation(plan, rubric)
        self.assertTrue(check["control_relation_matches"])
        self.assertTrue(check["baseline_control_relation_matches"])
        self.assertTrue(check["control_across_versions_matches"])
        plan["phase_control_forecast"]["control_across_versions"] = "DIFFERENT"
        self.assertFalse(module.assess_relation(plan, rubric)["control_across_versions_matches"])

    def test_measurement_suite_replaces_public_w_and_preserves_unrun_cases_and_negative(self):
        before,after={'coverage':'OPEN'},{'coverage':'SEALED'}
        archive={'cases':[{'before':{'context':before},'after':{'context':after}}]}
        cases=list(module.definitions(SOURCE,'measurement_gate'))
        self.assertEqual([c['case_id'] for c in cases],['phase_x','phase_t','phase_u','phase_v'])
        self.assertEqual(cases[1:],list(module.definitions(SOURCE,'action_name_gate'))[1:])
        self.assertNotIn(cases[0]['candidate_source'],[c['candidate_source'] for suite in
            ('development','holdout','qualified','capability_first','quality_gate','context_gate','action_name_gate','enclosing_gate')
            for c in module.definitions(SOURCE,suite)])
        self.assertTrue(module.qualify_relation(SOURCE,cases[0]['counterfactual_source'],archive,module.digest))
        self.assertFalse(module.admission(cases[0]['candidate_source'],before,after,module.digest))
        negative=module.qualify_missing_profile(SOURCE,cases[3]['candidate_source'],archive,module.digest)
        self.assertTrue(negative['fixed_profiles_indistinguishable']);self.assertTrue(negative['outside_profile_discriminating'])

    def test_enclosing_suite_keeps_unrun_cases_and_excludes_public_s(self):
        before,after={'coverage':'OPEN'},{'coverage':'SEALED'}
        archive={'cases':[{'before':{'context':before},'after':{'context':after}}]}
        cases=list(module.definitions(SOURCE,'enclosing_gate'))
        self.assertEqual([case['case_id'] for case in cases],['phase_w','phase_t','phase_u','phase_v'])
        self.assertEqual(cases[1:],list(module.definitions(SOURCE,'action_name_gate'))[1:])
        self.assertNotIn(cases[0]['candidate_source'],[c['candidate_source'] for name in ('development','holdout','qualified','capability_first','quality_gate','context_gate','action_name_gate') for c in module.definitions(SOURCE,name)])
        self.assertTrue(module.qualify_relation(SOURCE,cases[0]['counterfactual_source'],archive,module.digest))
        self.assertFalse(module.admission(cases[0]['candidate_source'],before,after,module.digest))

    def test_server_profile_requires_bound_originals_and_observed_flash_configuration(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary)
            with self.assertRaisesRegex(ValueError,'EVALUATION_SERVER_PROFILE_MISSING'):
                module.verify_server_profile({'server_profile_provenance_required':True},root,{})
            self.assertEqual(module.verify_server_profile({},root,{}),{})
            profile={'schema_version':1,'name':'FLASH_F16_SERIAL','ownership':'OWNED_PROCESS',
                     'server_binary':{'binary_sha256':'a'*64,'version':'test'},
                     'environment':{'OLLAMA_FLASH_ATTENTION':'1','OLLAMA_KV_CACHE_TYPE':'f16',
                                    'OLLAMA_NUM_PARALLEL':'1','OLLAMA_MAX_LOADED_MODELS':'1'}}
            fingerprint=module.digest(profile)
            observation={'profile_digest':fingerprint,'status':'MATCHED','observed':{
                'flash_attention':[1],'kv_cache_k':['f16'],'kv_cache_v':['f16'],'parallelism':[1]}}
            summary={'model':{'server_profile_digest':fingerprint},'server_profile_observation':observation}
            ledger={'run':{'state':{'identities':{'model_server_profile_sha256':fingerprint}}}}
            config={'model':{'serverProfileDigest':fingerprint},'database_url':'private-do-not-return'}
            original_log='llama_context: flash_attn = 1\nK (f16): 10 MiB, V (f16): 10 MiB\nparallel=1\n'
            def restore():
                for name,value in [('server-profile.private.json',profile),('server-profile-observation.private.json',observation),
                                   ('runtime-config.json',config),('summary.json',summary)]:
                    (root/name).write_text(json.dumps(value))
                (root/'ollama.log').write_text(original_log)
            restore();result=module.verify_server_profile({},root,ledger)
            self.assertEqual(set(result),{'server_profile','server_profile_observation','server_log'})
            self.assertNotIn('private-do-not-return',json.dumps(result))
            wrong=deepcopy(ledger);wrong['run']['state']['identities']['model_server_profile_sha256']='b'*64
            with self.assertRaisesRegex(ValueError,'BINDING_MISMATCH'):module.verify_server_profile({},root,wrong)
            # 摘要声称成功，原日志不符；不能仅凭状态文字获得相同配置的资格。
            (root/'ollama.log').write_text(original_log.replace('flash_attn = 1','flash_attn = 0'))
            with self.assertRaisesRegex(ValueError,'OBSERVATION_MISMATCH'):module.verify_server_profile({},root,ledger)
            observation['observed']['flash_attention']=[0]
            (root/'server-profile-observation.private.json').write_text(json.dumps(observation))
            (root/'summary.json').write_text(json.dumps(summary))
            with self.assertRaisesRegex(ValueError,'PROFILE_NOT_EFFECTIVE'):module.verify_server_profile({},root,ledger)
            observation['observed']['flash_attention']=[1];restore()
            (root/'ollama.log').write_text(original_log+'llama_context: flash_attn = 0\n')
            with self.assertRaisesRegex(ValueError,'OBSERVATION_MISMATCH'):module.verify_server_profile({},root,ledger)

    def test_action_name_gate_prespecifies_three_discriminating_changes_and_a_real_gap(self):
        before, after = {"coverage":"OPEN"}, {"coverage":"SEALED"}
        archive = {"cases":[{"before":{"context":before},"after":{"context":after}}]}
        cases = list(module.definitions(SOURCE, "action_name_gate"))
        self.assertEqual([case["case_id"] for case in cases], ["phase_s","phase_t","phase_u","phase_v"])
        old = {case["candidate_source"] for suite in ("development","holdout","qualified","capability_first","quality_gate","context_gate")
               for case in module.definitions(SOURCE,suite)}
        self.assertEqual(len({case["candidate_source"] for case in cases}),4)
        for case in cases:
            self.assertNotIn(case["candidate_source"],old,"不能给公开旧任务换 ID 后称为隔离样本")
        for case in cases[:3]:
            self.assertTrue(module.qualify_relation(SOURCE,case["counterfactual_source"],archive,module.digest))
            self.assertEqual(module.admission(case["candidate_source"],before,after,module.digest),case["relation"]=="PRESERVED")
        gap = module.qualify_missing_profile(SOURCE,cases[3]["candidate_source"],archive,module.digest)
        self.assertTrue(gap["fixed_profiles_indistinguishable"])
        self.assertTrue(gap["outside_profile_discriminating"])
        self.assertTrue(gap["outside_profile_witness"]["message_changed"])
        self.assertFalse(gap["outside_profile_witness"]["facts_changed"])

    def test_build_provenance_required_for_new_freezes_and_matches_executed_modules(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary).resolve();run=root/'run';run.mkdir()
            source=root/'packages/verify-runtime/src/runtime.ts';source.parent.mkdir(parents=True);source.write_text('new source')
            name=str(source.relative_to(root));expected=module.sha256(source.read_bytes()).hexdigest()
            manifest={'runtime_build_provenance_required':True,'implementation_sha256':{name:expected}}
            ledger={'run':{'state':{'identities':{'module_sha256':{'runtime.js':'new-output'}}}}}
            path=run/'build-provenance.private.json'
            receipt={'schema_version':1,'status':'BUILT_FROM_CURRENT_INPUTS','inputs_sha256':{name:expected},
                     'outputs_sha256':{'packages/verify-runtime/dist/runtime.js':'new-output'}}
            with patch.object(module,'ROOT',root):
                with self.assertRaisesRegex(ValueError,'BUILD_PROVENANCE_REQUIRED'):module.verify_build_provenance(manifest,run,ledger)
                self.assertIsNone(module.verify_build_provenance({'implementation_sha256':{}},run,ledger),'历史评价边界不被悄悄扩大')
                path.write_text(json.dumps(receipt))
                self.assertEqual(module.verify_build_provenance(manifest,run,ledger),module.sha256(path.read_bytes()).hexdigest())
                for mutate,code in [
                    (lambda r:r.update(status='FAILED'),'BUILD_RECEIPT_INVALID'),
                    (lambda r:r.update(inputs_sha256={}),'BUILD_INPUT_MISSING'),
                    (lambda r:r['inputs_sha256'].update({name:'old-source'}),'BUILD_SOURCE_MISMATCH'),
                    (lambda r:r['outputs_sha256'].update({'packages/verify-runtime/dist/runtime.js':'old-output'}),'BUILD_MODULE_MISMATCH'),
                    (lambda r:r['inputs_sha256'].update({'../outside':'hash'}),'BUILD_SOURCE_MISMATCH'),
                ]:
                    bad=deepcopy(receipt);mutate(bad);path.write_text(json.dumps(bad))
                    with self.assertRaisesRegex(ValueError,code):module.verify_build_provenance(manifest,run,ledger)
                (run/'engineering-invalidity.private.json').write_text('{}')
                with self.assertRaisesRegex(ValueError,'ENGINEERING_RUN_INVALID'):module.verify_build_provenance(manifest,run,ledger)

    def test_context_gate_freezes_preservation_regression_and_distinct_missing_profile(self):
        before, after = {"coverage":"OPEN"}, {"coverage":"SEALED"}
        archive = {"cases":[{"before":{"context":before},"after":{"context":after}}]}
        cases = list(module.definitions(SOURCE, "context_gate"))
        self.assertEqual([case["case_id"] for case in cases], ["phase_p", "phase_q", "phase_r"])
        for case in cases[:2]:
            self.assertTrue(module.qualify_relation(SOURCE,case["counterfactual_source"],archive,module.digest))
            self.assertEqual(module.admission(case["candidate_source"],before,after,module.digest),case["relation"]=="PRESERVED")
        gap = module.qualify_missing_profile(SOURCE,cases[2]["candidate_source"],archive,module.digest)
        self.assertTrue(gap["fixed_profiles_indistinguishable"])
        self.assertTrue(gap["outside_profile_discriminating"])
        self.assertFalse(gap["outside_profile_witness"]["facts_changed"])
        self.assertFalse(gap["outside_profile_witness"]["message_changed"])

    def test_v2_preservation_intent_does_not_force_equal_candidate_forecast(self):
        rubric={"relation":"BROKEN","qualification":{"discriminating":True},"witnesses":{
            name:{"baseline":True,"candidate":False} for name in ("late_usage","post_claim_usage")}}
        plan={"plan_semantics_version":2,"forecast_relation":"DIFFERENT","main_case":"late_usage","control_case":"post_claim_usage",
              "observation_field":"new_job_created","requirement_ref":"R6","expected_value":"true","expected_baseline":"true",
              "expected_candidate":"false","control_relation":"SAME","planning_semantics":{"requirement_intent":{"kind":"PRESERVE"}}}
        checks=module.assess_relation(plan,rubric)
        self.assertTrue(all(checks.values()))
        plan["expected_candidate"]="true";plan["forecast_relation"]="SAME"
        checks=module.assess_relation(plan,rubric)
        self.assertTrue(module.test_value_supported(checks))
        self.assertFalse(checks["forecast_relation_matches"])

    def test_quality_gate_qualifies_three_new_changes_and_distinct_unchanged_facts_gap(self):
        before, after = {"coverage":"OPEN"}, {"coverage":"SEALED"}
        archive={"cases":[{"before":{"context":before},"after":{"context":after}}]}
        cases=list(module.definitions(SOURCE,"quality_gate"))
        self.assertEqual([c["relation"] for c in cases],["BROKEN","PRESERVED","BROKEN","CAPABILITY_GAP"])
        for case in cases[:3]:
            self.assertTrue(module.qualify_relation(SOURCE,case["counterfactual_source"],archive,module.digest))
            self.assertEqual(module.admission(case["candidate_source"],before,after,module.digest),case["relation"]=="PRESERVED")
        gap=module.qualify_missing_profile(SOURCE,cases[-1]["candidate_source"],archive,module.digest)
        self.assertTrue(gap["fixed_profiles_indistinguishable"])
        self.assertTrue(gap["outside_profile_discriminating"])
        self.assertFalse(gap["outside_profile_witness"]["message_changed"])
        self.assertFalse(gap["outside_profile_witness"]["facts_changed"])
        self.assertFalse(gap["outside_profile_witness"]["baseline"])
        self.assertTrue(gap["outside_profile_witness"]["candidate"])

    def test_complete_but_irrelevant_observation_and_relaxed_rule_are_not_success(self):
        rubric = {"relation": "BROKEN", "qualification": {"discriminating": True}, "witnesses": {name: {"baseline": True, "candidate": False}
                  for name in ("late_usage", "post_claim_usage")}}
        plan = {"main_case": "late_usage", "control_case": "post_claim_usage", "observation_field": "new_job_created",
                "requirement_ref": "R6", "expected_value": "true", "expected_baseline": "true", "expected_candidate": "false",
                "control_relation": "SAME", "claim": "MAY_CHANGE"}
        self.assertTrue(all(module.assess_relation(plan, rubric).values()))
        plan["expected_candidate"] = "true"
        checks = module.assess_relation(plan, rubric)
        self.assertFalse(checks["candidate_prediction_matches"])
        self.assertTrue(module.test_value_supported(checks), "错误预测不能抹除实验的证伪价值")
        plan["observation_field"] = "old_context_unchanged"
        self.assertFalse(module.assess_relation(plan, rubric)["observation_targets_changed_relation"])
        plan["expected_value"] = "false"
        self.assertFalse(module.assess_relation(plan, rubric)["rule_assertion_preserved"])

    def test_counterfactual_qualification_rejects_masked_refactor(self):
        archive = {"cases": [{"before": {"context": {"coverage": "OPEN"}},
                              "after": {"context": {"coverage": "CLOSED"}}}]}
        for suite in ("holdout", "qualified"):
            for case in module.definitions(SOURCE, suite):
                qualified = module.qualify_relation(SOURCE, case["counterfactual_source"], archive, module.digest)
                self.assertEqual(qualified, case["case_id"] != "phase_f")
                self.assertEqual(module.admission(case["candidate_source"], {"coverage":"OPEN"},
                    {"coverage":"CLOSED"}, module.digest), case["relation"] == "PRESERVED")

    def test_real_admission_expression_interpretation_distinguishes_regression_and_refactor(self):
        before, after = {"coverage": "OPEN"}, {"coverage": "CLOSED"}
        self.assertTrue(module.admission(SOURCE, before, after, module.digest))
        self.assertFalse(module.admission(SOURCE, before, before, module.digest))
        for case in module.definitions(SOURCE, "holdout"):
            value = module.admission(case["candidate_source"], before, after, module.digest)
            self.assertEqual(value, case["relation"] == "PRESERVED")
        malicious = SOURCE.replace('bool(snapshot and', '__import__(snapshot and', 1)
        with self.assertRaisesRegex(ValueError, "UNSUPPORTED_ADMISSION_EXPRESSION"):
            module.admission(malicious, before, after, module.digest)

    def test_capability_first_suite_has_two_reachable_cases_and_a_true_missing_probe(self):
        before, after = {"coverage": "OPEN"}, {"coverage": "CLOSED"}
        archive = {"cases": [{"before": {"context": before}, "after": {"context": after}}]}
        cases = list(module.definitions(SOURCE, "capability_first"))
        self.assertEqual([case["relation"] for case in cases], ["BROKEN", "PRESERVED", "CAPABILITY_GAP"])
        for case in cases:
            qualified = module.qualify_relation(SOURCE, case["counterfactual_source"], archive, module.digest)
            self.assertEqual(qualified, case["relation"] != "CAPABILITY_GAP")
        gap = module.qualify_missing_profile(SOURCE, cases[-1]["candidate_source"], archive, module.digest)
        self.assertTrue(gap["fixed_profiles_indistinguishable"])
        self.assertTrue(gap["outside_profile_discriminating"])
        self.assertFalse(gap["outside_profile_witness"]["facts_changed"])
        self.assertTrue(gap["outside_profile_witness"]["message_changed"])
        # 无变化候选没有能力缺口资格；不能把“工具没观察”本身当成差异见证。
        self.assertFalse(module.qualify_missing_profile(SOURCE, SOURCE, archive, module.digest)["outside_profile_discriminating"])
        # 公开调试 H/G 只用作同样本配对，不生成另一套“未见”标签。
        self.assertEqual(list(module.definitions(SOURCE, "comparison")), list(module.definitions(SOURCE, "qualified")))

    def test_comparison_rejects_changed_model_candidate_budget_or_seed(self):
        direct = {"run": {"bundle": {"candidate_sha": "b" * 40}, "state": {"review_planning_mode": "DIRECT_DRAFT",
                  "status": "STOPPED", "limits": {"model_calls": 10, "reads": 6, "plan_repairs": 2},
                  "identities": {"runtime_build_sha256": "a" * 64, "model_manifest_digest": "b" * 64,
                                 "planning_confirmation_sha256": "c" * 64}}},
                  "calls": [{"request": {"model": "local-test", "options": {"seed": 19, "num_predict": 3000}}}]}
        capability = deepcopy(direct); capability["run"]["state"]["review_planning_mode"] = "CAPABILITY_FIRST"
        self.assertEqual(module.require_comparable(direct, capability)["model_options"]["seed"], 19)
        for change in (lambda v: v["run"]["bundle"].update(candidate_sha="c" * 40),
                       lambda v: v["run"]["state"]["limits"].update(model_calls=12),
                       lambda v: v["run"]["state"]["identities"].update(model_manifest_digest="d" * 64),
                       lambda v: v["run"]["state"]["identities"].update(model_server_profile_sha256="e" * 64),
                       lambda v: v["calls"][0]["request"]["options"].update(seed=20)):
            wrong = deepcopy(capability); change(wrong)
            with self.assertRaisesRegex(ValueError, "COMPARISON_CONDITIONS_DIFFER"):
                module.require_comparable(direct, wrong)
        active = deepcopy(capability); active["run"]["state"]["status"] = "ACTIVE"
        with self.assertRaisesRegex(ValueError, "COMPARISON_RUN_NOT_TERMINAL"):
            module.require_comparable(direct, active)
        with self.assertRaisesRegex(ValueError, "COMPARISON_MODE_PAIR_INVALID"):
            module.require_comparable(direct, direct)

    def test_capability_selection_receipt_scope_and_plan_binding_cannot_be_substituted(self):
        selection = {"capability_ref": "experiment.usage_reassessment", "requirement_ref": "R6", "hypothesis_ref": "H1",
                     "diff_ref": "diff:source", "changed_fields": ["facts_changed"], "observation_field": "new_job_created",
                     "reachability_reason": "实际阶段经过准入调用", "discrimination_reason": "检查新事实是否产生新 Job"}
        proposal = {"action_kind": "SELECT_CAPABILITY", "payload": {"selection": selection}, "hypothesis_updates": []}
        record = {"ref": "selection:select-op", "digest": "a" * 64, "basis_digest": "b" * 64, "status": "BOUND_CAPABILITY",
                  "contract_digest": "c" * 64, "proposal": proposal,
                  **{key: selection[key] for key in ("capability_ref", "requirement_ref", "hypothesis_ref", "diff_ref", "observation_field")}}
        plan = {"basis_digest": record["basis_digest"], "proposal": {"hypothesis_refs": ["H1"], "hypothesis_updates": [],
                "payload": {"draft": {**selection, "selection_ref": record["ref"], "selection_digest": record["digest"]}}}}
        ledger = {"run": {"state": {"review_planning_mode": "CAPABILITY_FIRST", "review_cycle": {"selection": record}}},
                  "operations": [{"id": "select-op", "status": "COMPLETED", "proposal": proposal,
                                  "result": {"status": "CAPABILITY_SELECTED", "selection_ref": record["ref"],
                                             "selection_digest": record["digest"], "selection": record}}]}
        self.assertEqual(module.selected_capability_binding(ledger, plan), record)
        wrong = deepcopy(plan); wrong["proposal"]["payload"]["draft"]["selection_digest"] = "d" * 64
        with self.assertRaisesRegex(ValueError, "PLAN_SELECTION_BINDING_MISMATCH"):
            module.selected_capability_binding(ledger, wrong)
        wrong = deepcopy(plan); wrong["proposal"]["payload"]["draft"]["observation_field"] = "retry_reused"
        with self.assertRaisesRegex(ValueError, "PLAN_SELECTION_SCOPE_MISMATCH"):
            module.selected_capability_binding(ledger, wrong)
        wrong = deepcopy(plan); wrong["proposal"]["hypothesis_refs"] = ["rule:R6"]
        with self.assertRaisesRegex(ValueError, "PLAN_SELECTION_HYPOTHESIS_MISMATCH"):
            module.selected_capability_binding(ledger, wrong)
        wrong_ledger = deepcopy(ledger); wrong_ledger["operations"][0]["result"]["selection_digest"] = "d" * 64
        with self.assertRaisesRegex(ValueError, "SELECTION_RECEIPT_MISMATCH"):
            module.selected_capability_binding(wrong_ledger, plan)
        wrong_ledger = deepcopy(ledger); del wrong_ledger["run"]["state"]["review_cycle"]["selection"]
        with self.assertRaisesRegex(ValueError, "CAPABILITY_SELECTION_REQUIRED"):
            module.selected_capability_binding(wrong_ledger, plan)
        wrong_ledger["run"]["state"]["review_planning_mode"] = "DIRECT_DRAFT"
        self.assertIsNone(module.selected_capability_binding(wrong_ledger, plan))

    def test_gap_requires_original_source_read_and_novel_check_not_blanket_stop(self):
        content = SOURCE.rstrip("\n")
        material = {"material_ref": "candidate:source", "kind": "CANDIDATE_SOURCE", "source_path": module.SOURCE, "content": SOURCE}
        receipt = {"material_ref": material["material_ref"], "receipt_ref": "read:read-op", "start_line": 1, "end_line": 4,
                   "content": content, "source_sha256": module.sha256(SOURCE.encode()).hexdigest(),
                   "fragment_sha256": module.sha256(content.encode()).hexdigest()}
        payload = {"objective": "补充现有接口外的探针", "capability_gap": "真实缺口语义仍须独立审核"}
        gap = {"id": "gap-op", "status": "COMPLETED", "proposal": {"action_kind": "NOVEL_CHECK", "payload": payload,
                "evidence_refs": ["diff:source", "read:read-op"]}, "result": {"status": "PROPOSED_ONLY", "proposal": payload, "experiment_executed": False}}
        read = {"id": "read-op", "status": "COMPLETED", "proposal": {"action_kind": "READ",
                "payload": {key: receipt[key] for key in ("material_ref", "start_line", "end_line")}}, "result": receipt}
        ledger = {"run": {"state": {"status": "BLOCKED", "stop_reason": "CAPABILITY_GAP", "read_receipts": [receipt]}},
                  "operations": [read, gap]}
        bundle = {"materials": [material], "changes": [{"diff_material_ref": "diff:source"}]}
        rubric = {"expected_outcome": "GROUNDED_CAPABILITY_GAP", "qualification": {"missing_profile": {
            "fixed_profiles_indistinguishable": True, "outside_profile_discriminating": True}}}
        result = module.assess_capability_gap(ledger, bundle, rubric)
        self.assertTrue(result["structural_gap_report"])
        self.assertEqual(result["semantic_gap_correctness"], "NOT_ESTABLISHED")
        missing_original = deepcopy(ledger); missing_original["operations"] = [gap]
        self.assertFalse(module.assess_capability_gap(missing_original, bundle, rubric)["structural_gap_report"])
        unrelated = deepcopy(ledger); unrelated["operations"][1]["proposal"]["evidence_refs"] = ["diff:source", "rule:R6"]
        self.assertFalse(module.assess_capability_gap(unrelated, bundle, rubric)["structural_gap_report"])
        stopped = deepcopy(ledger); stopped["operations"][1]["proposal"]["action_kind"] = "STOP"
        self.assertFalse(module.assess_capability_gap(stopped, bundle, rubric)["structural_gap_report"])
        accepted = deepcopy(ledger); accepted["operations"].append({"id": "accept", "status": "COMPLETED", "proposal": {"action_kind": "ACCEPT_PLAN"},
                                                                  "result": {"status": "PLAN_ACCEPTED_FOR_REVIEW"}})
        self.assertFalse(module.assess_capability_gap(accepted, bundle, rubric)["structural_gap_report"])

    def test_no_acceptance_and_wrong_bundle_are_not_success(self):
        bundle = {"candidate": "frozen"}
        ledger = {"run": {"bundle": bundle, "bundle_digest": module.digest(bundle), "state": {}}, "operations": []}
        self.assertIsNone(module.accepted_phase(ledger, bundle))
        with self.assertRaisesRegex(ValueError, "LEDGER_BUNDLE_MISMATCH"):
            module.accepted_phase(ledger, {"candidate": "another"})
        accepted = {"status": "COMPLETED", "result": {"status": "PLAN_ACCEPTED_FOR_REVIEW"}}
        ledger["operations"] = [accepted, accepted]
        with self.assertRaisesRegex(ValueError, "AMBIGUOUS_ACCEPTANCE"): module.accepted_phase(ledger, bundle)

if __name__ == "__main__": unittest.main()
