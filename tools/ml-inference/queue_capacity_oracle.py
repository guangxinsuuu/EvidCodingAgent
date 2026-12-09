"""独立校准断言。只消费已绑定的 Gateway 和 Redis 原件。"""
import re

from lease_lab_assets import require

OBSERVATIONS = ("ml.prepare", "ml.submit.original", "ml.witness", "ml.submit.control", "ml.observe.pair")
JOB = re.compile(r"[a-f0-9]{32}")


def assess_capacity(raw):
    """真正到达容量才把 503 和请求副作用联系起来。一般故障与缺项仍须查证。"""
    fresh, accepted, filled, attempted, final = (raw[key]["result"] for key in OBSERVATIONS)
    first_id = accepted.get("job_id")
    require(fresh["initial"] == {"gateway": "READY", "redis": "READY", "queue_entries": 0} and
            accepted["http_status"] == 202 and accepted["status"] == "queued" and
            isinstance(first_id, str) and JOB.fullmatch(first_id), "ML_CAPACITY_FIRST_REQUEST_UNPROVEN")
    original = {"http_status": 200, "job_id": first_id, "status": "queued", "labels": []}
    original_key = "inference:job:" + first_id
    require(filled["original"] == final["original"] == original and
            len(filled["entries"]) == 1 and filled["entries"][0]["job_id"] == first_id and
            filled["job_keys"] == [original_key] and filled["entries"][0] in final["entries"],
            "ML_CAPACITY_LIMIT_PRECONDITION_UNPROVEN")
    status = attempted["http_status"]
    created = attempted.get("job_id")
    if status == 503:
        require(attempted.get("detail") == "queue is full, retry shortly",
                "ML_CAPACITY_REJECTION_CAUSE_UNPROVEN")
        preserved = (created is None and attempted["claims_job_identity"] is False and
                     final["entries"] == filled["entries"] and final["job_keys"] == filled["job_keys"])
    else:
        require(status == 202 and attempted["status"] == "queued" and isinstance(created, str) and JOB.fullmatch(created) and
                created != first_id and any(row["job_id"] == created for row in final["entries"]) and
                "inference:job:" + created in final["job_keys"], "ML_CAPACITY_SECOND_REQUEST_UNPROVEN")
        preserved = False
    return {"first_http_status": 202, "full_http_status": status, "entries_before": 1,
            "entries_after": len(final["entries"]), "jobs_after": len(final["job_keys"]),
            "capacity_preserved": preserved, "original_job_id": first_id, "extra_job_id": created}
