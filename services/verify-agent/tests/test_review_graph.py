"""v3 的逻辑职责分支复用同一决策模型；fake Runtime 只证明路由，不证明业务判断正确。"""
from copy import deepcopy
import unittest

from verify_agent.graph import run_agent
from verify_agent.protocol import ROOT, parse_json
from test_graph import FakeRuntime, RUN_ID


class ReviewRuntime(FakeRuntime):
    def __init__(self):
        super().__init__()
        corpus = parse_json((ROOT / "protocols/verify-agent/v3/conformance.json").read_bytes())
        rows = {row["name"]: row["value"] for row in corpus["cases"] if row["valid"]}
        self.queue = [rows[name] for name in ("valid_direction", "valid_read", "valid_partial_draft", "valid_complete_draft", "valid_accept_plan")]
        self.projection["review_cycle"] = {"directions": []}

    def decide(self, run_id, command_id, based_on_decision_revision):
        self.decisions.append(deepcopy(self.projection))
        p = deepcopy(self.queue[len(self.submissions)])
        p.update(proposal_id="c5adfd90-895a-4b74-a84d-" + f"{based_on_decision_revision:012x}",
                 based_on_decision_revision=based_on_decision_revision, candidate_epoch=1,
                 context_view_ref=self.projection["context_view_ref"])
        result = {"status": "COMPLETED", "model_call_id": "model:" + str(based_on_decision_revision), "proposal": p}
        self.projection["pending_decision"] = result
        return deepcopy(result)

    def submit_proposal(self, run_id, submitted):
        self.submissions.append(deepcopy(submitted))
        revision = self.projection["decision_basis_revision"] + 1
        self.projection.update(pending_decision=None, decision_basis_revision=revision,
                               context_view_ref="context:" + str(revision), next_command_id="decision:" + str(revision))
        action = submitted["action_kind"]
        if action == "UPDATE_DIRECTION":
            self.projection["review_cycle"]["directions"] = [{"focus": submitted["payload"]["focus"]}]
        if action == "PLAN_DRAFT":
            self.projection["latest_feedback"] = {"status": "NEEDS_REVISION" if revision == 3 else "BOUND_PLAN", "executed": False}
        if action == "ACCEPT_PLAN":
            self.projection["status"] = "PLANNED"
        return {"status": "COMPLETED", "operation_id": "operation:" + str(revision)}


class ReviewGraphTests(unittest.TestCase):
    def test_prerequisite_read_returns_to_main_without_submitting_a_model_proposal(self):
        class PrerequisiteRuntime(ReviewRuntime):
            def decide(self, run_id, command_id, based_on_decision_revision):
                if based_on_decision_revision == 1:
                    self.projection.update(decision_basis_revision=2, context_view_ref="context:2",
                                           next_command_id="decision:2")
                    return {"status": "PLANNING_PREREQUISITE_READ", "operation_id": "original:rule",
                            "operation_status": "COMPLETED"}
                return super().decide(run_id, command_id, based_on_decision_revision)

        runtime = PrerequisiteRuntime()
        del runtime.queue[1]
        report = run_agent(runtime, RUN_ID)
        self.assertEqual(report["outcome"], "PLANNED")
        self.assertEqual([item["action_kind"] for item in runtime.submissions],
                         ["UPDATE_DIRECTION", "PLAN_DRAFT", "PLAN_DRAFT", "ACCEPT_PLAN"])
        self.assertEqual([row for row in report["trace"] if row.get("status") == "PLANNING_PREREQUISITE_READ"],
                         [{"node": "decide_next_action", "status": "PLANNING_PREREQUISITE_READ", "action_kind": "READ",
                           "operation_id": "original:rule", "operation_status": "COMPLETED"}])

    def test_branches_return_to_main_decision_and_bound_plan_requires_acceptance(self):
        runtime = ReviewRuntime()
        report = run_agent(runtime, RUN_ID)
        self.assertEqual(report["outcome"], "PLANNED")
        self.assertEqual([p["action_kind"] for p in runtime.submissions],
                         ["UPDATE_DIRECTION", "READ", "PLAN_DRAFT", "PLAN_DRAFT", "ACCEPT_PLAN"])
        self.assertEqual(runtime.decisions[-1]["status"], "ACTIVE")
        self.assertEqual(runtime.decisions[-1]["latest_feedback"]["status"], "BOUND_PLAN")
        nodes = [row["node"] for row in report["trace"]]
        for node in ("analyze_change_impact", "investigate_evidence", "plan_experiment", "update_review_direction"):
            self.assertIn(node, nodes)
        self.assertEqual(nodes.count("decide_next_action"), 5)
        self.assertFalse(report["projection"]["final_eligibility"]["eligible"])

    def test_capability_selection_returns_to_main_and_resumes_without_reselection(self):
        runtime = ReviewRuntime()
        select = deepcopy(runtime.queue[0])
        select.update(action_kind="SELECT_CAPABILITY", hypothesis_updates=[], payload={"selection": {
            "capability_ref": "experiment.usage_reassessment", "requirement_ref": "R6",
            "hypothesis_ref": "hypothesis:new-job", "diff_ref": "diff:admission",
            "changed_fields": ["facts_changed"], "observation_field": "new_job_created",
            "reachability_reason": "重新评估将经过被修改的准入条件。",
            "discrimination_reason": "观察新事实是否产生新 Job，区分复用旧快照的可能。",
        }})
        runtime.queue.insert(2, select)
        first = run_agent(runtime, RUN_ID, max_iterations=3)
        self.assertEqual(first["outcome"], "LOCAL_STEP_LIMIT")
        self.assertIn("select_capability", [row["node"] for row in first["trace"]])
        self.assertEqual(runtime.submissions[-1]["action_kind"], "SELECT_CAPABILITY")
        self.assertEqual(first["projection"]["current_candidate_coverage"], [])
        self.assertFalse(first["projection"]["final_eligibility"]["eligible"])
        resumed = run_agent(runtime, RUN_ID)
        self.assertEqual(resumed["outcome"], "PLANNED")
        self.assertEqual([p["action_kind"] for p in runtime.submissions],
                         ["UPDATE_DIRECTION", "READ", "SELECT_CAPABILITY", "PLAN_DRAFT", "PLAN_DRAFT", "ACCEPT_PLAN"])
        self.assertEqual(resumed["iterations_this_process"], 3)
        self.assertEqual(resumed["business_verdict"], "NOT_EVALUATED")


if __name__ == "__main__":
    unittest.main()
