"""配对入口的中断、终态和恢复协议。原生 QA 由独立平台验收。"""
from uuid import uuid4
import unittest

from execution_permits import PermitError, QA_READINESS
from qa_phase_pair import run_approved_pair


class PairFixture:
    def __init__(self):
        self.permit_id = uuid4()
        self.calls = []
        self.state = "ACTIVE"
        self.phase = {"actor_ref": "lab:pair_fixture"}
        self.binding = {side: {"experiment_id": side} for side in ("baseline", "candidate")}
        self.store = self
        self.actions = []
        self.fail_side = None

    def admit(self):
        self.calls.append(("admit", self.permit_id))
        return {"permit_id": str(self.permit_id)}

    def permit(self, permit_id):
        assert permit_id == self.permit_id
        return {"status": self.state, "binding": self.binding}

    def snapshot(self, permit_id):
        return {"permit": self.permit(permit_id), "actions": list(self.actions)}

    def mark_business_completed(self, side):
        for key in QA_READINESS["saas-phase-v1"]:
            self.actions.append({"operation_key": key, "experiment_id": side, "status": "COMPLETED"})

    def run(self, permit_id, side):
        assert permit_id == self.permit_id and self.state == "ACTIVE"
        self.calls.append(("run", side))
        if side == self.fail_side:
            raise RuntimeError("ORIGINAL_BUSINESS_UNCONFIRMED")
        self.mark_business_completed(side)

    def check(self, permit_id, side):
        assert permit_id == self.permit_id
        self.calls.append(("check", side))
        original = next((row for row in self.actions if row["operation_key"] == "verify.qa" and row["experiment_id"] == side), None)
        if original:
            original["status"] = "COMPLETED"
        else:
            self.actions.append({"operation_key": "verify.qa", "experiment_id": side, "status": "COMPLETED"})

    def results(self, permit_id):
        assert permit_id == self.permit_id
        self.calls.append(("results", self.state))
        assert len([row for row in self.actions if row["operation_key"] == "verify.qa" and row["status"] == "COMPLETED"]) == 2
        return {"baseline": "PASS_SCOPED_DETERMINISTIC_CHECKS", "candidate": "FAIL"}

    def revoke(self, permit_id, *, actor_ref):
        assert permit_id == self.permit_id and actor_ref == self.phase["actor_ref"]
        if self.state == "ACTIVE":
            self.calls.append(("revoke", permit_id))
            self.state = "REVOKED"


class PairTests(unittest.TestCase):
    def setUp(self):
        self.fixture = PairFixture()
        self.preflights = []
        self.progress = []

    def pair(self, permit=None):
        return run_approved_pair(self.fixture, permit,
                                 preflight=lambda _, sides: self.preflights.append(sides),
                                 progress=lambda *steps: self.progress.append(steps))

    def test_new_pair_retains_the_actual_candidate_failure_and_closes_permission(self):
        result = self.pair()
        self.assertEqual(self.preflights, [("baseline", "candidate"), ("baseline",), ("candidate",)])
        self.assertEqual(self.fixture.calls, [
            ("admit", self.fixture.permit_id), ("run", "baseline"), ("check", "baseline"),
            ("run", "candidate"), ("check", "candidate"), ("results", "ACTIVE"), ("revoke", self.fixture.permit_id)])
        self.assertEqual(result["result"]["candidate"], "FAIL")
        self.assertEqual(result["execution_permission_now"], "REVOKED")
        self.assertFalse(result["release_authorized"])

    def test_interrupted_candidate_resumes_same_permit_and_skips_completed_baseline(self):
        self.fixture.fail_side = "candidate"
        with self.assertRaisesRegex(RuntimeError, "ORIGINAL_BUSINESS_UNCONFIRMED"):
            self.pair()
        self.assertIn(("PERMIT_BOUND", self.fixture.permit_id), self.progress)
        self.assertEqual(self.fixture.state, "ACTIVE")
        self.fixture.fail_side = None
        self.fixture.calls.clear()
        self.pair(self.fixture.permit_id)
        self.assertEqual(self.fixture.calls[:3], [("run", "candidate"), ("check", "candidate"), ("results", "ACTIVE")])

    def test_qa_reconciliation_and_terminal_replay_do_not_reexecute_business(self):
        for side in ("baseline", "candidate"):
            self.fixture.mark_business_completed(side)
        self.fixture.actions.append({"operation_key": "verify.qa", "experiment_id": "baseline", "status": "UNKNOWN"})
        self.fixture.state = "REVOKED"
        self.pair(self.fixture.permit_id)
        self.assertEqual(self.fixture.calls, [("check", "baseline"), ("check", "candidate"), ("results", "REVOKED")])
        self.fixture.calls.clear()
        self.pair(self.fixture.permit_id)
        self.assertEqual(self.fixture.calls, [("results", "REVOKED")])
        self.assertEqual(self.preflights, [])

    def test_revoked_unfinished_product_side_is_not_dispatched(self):
        self.fixture.state = "REVOKED"
        with self.assertRaisesRegex(PermitError, "PAIR_EXECUTION_REVOKED_WITH_INCOMPLETE_SIDE"):
            self.pair(self.fixture.permit_id)
        self.assertEqual(self.fixture.calls, [])

    def test_terminal_pair_can_use_the_historical_reader_without_reentering_execution(self):
        self.pair()
        self.fixture.calls.clear()
        recorded = {"candidate": "FAIL", "recorded_executor": "approved earlier build"}
        result = run_approved_pair(self.fixture, self.fixture.permit_id,
                                   preflight=lambda *_: self.fail("settled pair rechecked the live platform"),
                                   progress=lambda *_: None, readback=lambda _: recorded)
        self.assertEqual(result["result"], recorded)
        self.assertEqual(self.fixture.calls, [])
