"""在私有实验网络观察一次满队列请求及相同队列的原始条目。"""
from __future__ import annotations

from itertools import islice
import json
import re
import sys
from urllib.error import HTTPError

from redis import Redis

from probe import QUEUE, job, job_id, submit


def submit_at_capacity():
    """返回已确认的 HTTP 契约响应。连接中断和意外状态继续由父账本对账。"""
    try:
        return submit()
    except HTTPError as error:
        if error.code != 503:
            raise
        with error:
            raw = error.read(8193)
        if len(raw) > 8192:
            raise ValueError("ML_CAPACITY_RESPONSE_TOO_LARGE")
        body = json.loads(raw)
        return {"http_status": 503, "job_id": None, "status": None,
                "detail": body.get("detail"), "claims_job_identity": "id" in body}


def observe(redis, first_id):
    """无 Worker 且仅本侧探针可提交。分别读回流条目与 Job 键。"""
    rows = redis.xrange(QUEUE, "-", "+", count=3)
    jobs = list(islice(redis.scan_iter(match="inference:job:*", count=10), 4))
    if len(rows) != redis.xlen(QUEUE) or len(jobs) > 3:
        raise ValueError("ML_CAPACITY_QUEUE_OBSERVATION_INCOMPLETE")
    entries = []
    for identity, fields in rows:
        if not re.fullmatch(r"[0-9]+-[0-9]+", identity):
            raise ValueError("ML_CAPACITY_ENTRY_IDENTITY_INVALID")
        entries.append({"entry_id": identity, "job_id": job_id(fields.get("job_id"))})
    return {"entries": entries, "job_keys": sorted(jobs), "original": job(first_id)}


def main():
    action, *args = sys.argv[1:]
    if action == "submit-at-capacity" and not args:
        result = submit_at_capacity()
    elif action == "observe-capacity" and len(args) == 1:
        redis = Redis(host="redis", port=6379, decode_responses=True, socket_connect_timeout=2, socket_timeout=2)
        result = observe(redis, args[0])
    else:
        raise ValueError("ML_CAPACITY_PROBE_ACTION_INVALID")
    print(json.dumps(result, allow_nan=False))


if __name__ == "__main__":
    main()
