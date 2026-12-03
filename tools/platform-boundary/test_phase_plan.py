"""阶段观察投影的缺项和身份边界；不以合成结果充当真实业务执行。"""
from copy import deepcopy
import unittest
from phase_plan import project_case

def fixture():
    def observation(job, eligibility):
        return {"protocol_status": "VALID", "gaps": [], "terminal": True, "candidate_sha": "a" * 40,
                "requested_job_id": job, "context": {"scope": "claim"}, "decision": {"eligibility": eligibility}}
    return {"status": "OBSERVED", "j1": "job1", "j2": "job2", "before": observation("job1", "NEEDS_MORE_EVIDENCE"),
            "after": observation("job2", "INELIGIBLE"), "old_after": observation("job1", "NEEDS_MORE_EVIDENCE"),
            "retry": {"response": {"job_id": "job1", "reused": True}}}

class PhasePlanProjectionTests(unittest.TestCase):
    def test_actual_relations_without_pass_authority(self):
        case = fixture(); before = deepcopy(case)
        self.assertEqual(project_case(case), {"new_job_created": True, "retry_reused": True, "old_context_unchanged": True,
                        "initial_eligibility": "NEEDS_MORE_EVIDENCE", "final_eligibility": "INELIGIBLE"})
        self.assertEqual(case, before)
        case["old_after"]["context"]["scope"] = "different"
        self.assertFalse(project_case(case)["old_context_unchanged"])

    def test_missing_observation_and_wrong_candidate_cannot_be_false_or_pass(self):
        for stage in ("before", "after", "old_after"):
            for field, value in (("context", None), ("gaps", ["missing"]), ("terminal", False),
                                 ("candidate_sha", "another"), ("requested_job_id", "another")):
                case = fixture(); case[stage][field] = value
                with self.subTest(stage=stage, field=field), self.assertRaises(ValueError): project_case(case)
        case = fixture(); del case["retry"]["response"]["job_id"]
        with self.assertRaisesRegex(ValueError, "RECEIPT_INCOMPLETE"): project_case(case)

if __name__ == "__main__": unittest.main()
