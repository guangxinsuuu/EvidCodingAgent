"""在独立实验网络中采集 Gateway 与 Redis 的原始观测。"""
from __future__ import annotations

from io import BytesIO
import json
from pathlib import Path
import re
import sys
import time
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from PIL import Image
from redis import Redis

QUEUE = "inference:queue:v2"
GROUP = "inference-workers"
API = "http://gateway:8080"
BOOT_ID = Path("/proc/sys/kernel/random/boot_id").read_text().strip()


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


OPENER = build_opener(ProxyHandler({}), _NoRedirect())


def request(path, *, body=None, headers=None):
    with OPENER.open(Request(API + path, data=body, headers=headers or {}), timeout=2) as response:
        raw = response.read(65537)
        if len(raw) > 65536:
            raise ValueError("ML_OBSERVATION_BODY_TOO_LARGE")
        return response.status, json.loads(raw)


def job_id(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{32}", value):
        raise ValueError("ML_OBSERVATION_JOB_ID_INVALID")
    return value


def submit():
    """一次提交固定生成的合成图像。超时交给父账本标记 UNKNOWN。"""
    image = BytesIO()
    Image.new("RGB", (48, 48), (195, 82, 17)).save(image, format="PNG")
    marker = b"egap-ml-lease-fixture"
    body = b"--" + marker + b'\r\nContent-Disposition: form-data; name="file"; filename="synthetic.png"\r\n'
    body += b"Content-Type: image/png\r\n\r\n" + image.getvalue() + b"\r\n--" + marker + b"--\r\n"
    status, value = request("/predictions", body=body,
                            headers={"Content-Type": "multipart/form-data; boundary=" + marker.decode()})
    if status != 202 or value["status"] != "queued":
        raise ValueError("ML_GATEWAY_NOT_ACCEPTED")
    return {"http_status": status, "job_id": job_id(value["id"]), "status": value["status"]}


def job(value):
    status, state = request("/predictions/" + job_id(value))
    if status != 200 or state.get("id") != value or state["status"] not in {"queued", "processing", "done", "failed"}:
        raise ValueError("ML_GATEWAY_JOB_IDENTITY_CHANGED")
    rows = state.get("predictions")
    if state["status"] == "done" and (not isinstance(rows, list) or len(rows) != 5
                                     or not all(isinstance(item.get("label"), str) and item["label"] for item in rows)):
        raise ValueError("ML_GATEWAY_PREDICTION_INCOMPLETE")
    return {"http_status": status, "job_id": value, "status": state["status"],
            "labels": [item["label"] for item in rows] if state["status"] == "done" else []}


def entry(redis, identity):
    """保持原 Redis entry ID。新 Job 成功不会填补原条目观察。"""
    if not isinstance(identity, str) or not re.fullmatch(r"[0-9]+-[0-9]+", identity):
        raise ValueError("ML_QUEUE_ENTRY_ID_INVALID")
    pending = redis.xpending_range(QUEUE, GROUP, identity, identity, 1)
    rows = redis.xrange(QUEUE, identity, identity, 1)
    owner = pending[0] if pending else None
    if owner is not None and owner["message_id"] != identity:
        raise ValueError("ML_QUEUE_PENDING_IDENTITY_CHANGED")
    return {"entry_id": identity, "present": bool(rows), "pending": owner is not None,
            "job_id": job_id(rows[0][1]["job_id"]) if rows else None,
            "consumer": owner["consumer"] if owner else None,
            "pending_idle_ms": owner["time_since_delivered"] if owner else None}


def observe(redis, original_id, original_entry, control_id, loss_ns, boot_id, deadline_ms):
    """两只 Job 使用与初始领取相同的 Docker 内核时钟，保存可复核的截止窗和队列观察。"""
    if boot_id != BOOT_ID or not 0 < deadline_ms <= 120_000 or time.monotonic_ns() < loss_ns:
        raise ValueError("ML_OBSERVATION_CLOCK_MISMATCH")
    for _ in range(700):
        original, control = job(original_id), job(control_id)
        pending = entry(redis, original_entry)
        entries = redis.xrange(QUEUE, "-", "+", 3)
        total = redis.xlen(QUEUE)
        control_pending = any(fields["job_id"] == control_id for _, fields in entries)
        sampled_ms = (time.monotonic_ns() - loss_ns) // 1_000_000
        settled = original["status"] == "done" and not pending["pending"] and not pending["present"]
        control_done = control["status"] == "done" and not control_pending
        if sampled_ms >= deadline_ms or (settled and control_done) or control["status"] == "failed":
            return {"original": original, "entry": pending, "control": control, "control_entry_present": control_pending,
                    "queue_entries_after": total, "observed_ms": sampled_ms, "boot_id": boot_id}
        time.sleep(0.1)
    raise RuntimeError("ML_OBSERVATION_LOOP_EXHAUSTED")


def main():
    action, *args = sys.argv[1:]
    redis = Redis(host="redis", port=6379, decode_responses=True, socket_connect_timeout=2, socket_timeout=2)
    if action == "prepare":
        deadline = time.monotonic() + 18
        while time.monotonic() < deadline:
            try:
                code, health = request("/health")
                if code == 200 and health.get("redis") is True and redis.ping() and redis.xlen(QUEUE) == 0:
                    result = {"gateway": "READY", "redis": "READY", "queue_entries": 0}
                    break
            except (OSError, TimeoutError):
                pass
            time.sleep(0.15)
        else:
            raise RuntimeError("ML_GATEWAY_NOT_READY")
    elif action == "submit" and not args:
        result = submit()
    elif action == "witness" and len(args) == 2:
        result = {"job": job(args[0]), "entry": entry(redis, args[1]), "boot_id": BOOT_ID}
    elif action == "observe" and len(args) == 6:
        result = observe(redis, *args[:3], int(args[3]), args[4], int(args[5]))
    else:
        raise ValueError("ML_PROBE_ACTION_UNREGISTERED")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
