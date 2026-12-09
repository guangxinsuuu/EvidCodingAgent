"""隔离观察器通过原生 HTTP 与 Redis 检查坏图片及其健康对照。"""
from __future__ import annotations

from hashlib import sha256
from io import BytesIO
import json
import math
import sys
import time
from urllib.error import HTTPError

from PIL import Image
from redis import Redis
from redis.exceptions import ResponseError

from lease_lab_probe import BOOT_ID, QUEUE, entry, job_id, main as prepare, request


def submit(redis, profile):
    """提交一次合成图片，在 Worker 未消费前绑定 HTTP Job 与实际流条目。"""
    if profile == "invalid":
        payload = b"egap synthetic fixture: these bytes are not an image"
    elif profile == "valid":
        image = BytesIO()
        Image.new("RGB", (48, 48), (195, 82, 17)).save(image, format="PNG")
        payload = image.getvalue()
    else:
        raise ValueError("ML_INVALID_IMAGE_FIXTURE_UNKNOWN")
    boundary = b"egap-ml-image-settlement"
    body = (b"--" + boundary + b'\r\nContent-Disposition: form-data; name="file"; filename="synthetic.png"\r\n'
            b"Content-Type: image/png\r\n\r\n" + payload + b"\r\n--" + boundary + b"--\r\n")
    basis = {"fixture": profile, "fixture_sha256": sha256(payload).hexdigest(), "boot_id": BOOT_ID}
    try:
        code, reply = request("/predictions", body=body,
                              headers={"Content-Type": "multipart/form-data; boundary=" + boundary.decode()})
    except HTTPError as rejected:
        # 收到拒绝与连接未知分开。保存 HTTP 状态，避免把拒绝翻译成一个失败 Job。
        return {**basis, "http_status": rejected.code}
    accepted_ns = time.monotonic_ns()
    if code != 202 or reply.get("status") != "queued":
        return {**basis, "http_status": code}
    identity = job_id(reply["id"])
    rows = redis.xrange(QUEUE, "-", "+", 3)
    entries = [entry_id for entry_id, fields in rows if fields.get("job_id") == identity]
    if len(entries) != 1:
        # HTTP 可能已经受理。仍原样记录 Job，后续检查缺条目时阻断业务归因。
        return {**basis, "http_status": code, "job_id": identity, "accepted_ns": accepted_ns}
    return {**basis, "http_status": code, "job_id": identity, "accepted_ns": accepted_ns, "entry_id": entries[0]}


def poll(redis, identity, entry_id, accepted_ns, boot_id, deadline_ms):
    """HTTP 终态与队列结清分别读取。控制器用相同观察器计时窗口比较 B/C。"""
    if boot_id != BOOT_ID or not 0 < deadline_ms <= 30000 or not 0 < accepted_ns <= time.monotonic_ns():
        raise ValueError("ML_INVALID_IMAGE_CLOCK_MISMATCH")
    for _ in range(340):
        code, state = request("/predictions/" + job_id(identity))
        try:
            pending = entry(redis, entry_id)
        except ResponseError as error:
            # Worker 会在加载模型后才建立消费组。只等待已受理的原 Job，期间
            # 无消费组不表示条目已结清。超出窗口交回控制器保留缺少观察。
            if not str(error).startswith("NOGROUP") or (time.monotonic_ns() - accepted_ns) // 1_000_000 >= deadline_ms:
                raise
            time.sleep(0.1)
            continue
        if code != 200 or state.get("id") != identity or pending["present"] and pending["job_id"] != identity:
            raise ValueError("ML_INVALID_IMAGE_OBSERVATION_SCOPE_MISMATCH")
        predictions = state.get("predictions")
        if predictions is not None and (not isinstance(predictions, list) or not all(
            isinstance(row, dict) and isinstance(row.get("label"), str) and row["label"]
            and type(row.get("score")) in {float, int} and math.isfinite(row["score"]) for row in predictions
        )):
            raise ValueError("ML_INVALID_IMAGE_PREDICTION_SHAPE_UNKNOWN")
        error = state.get("error")
        if error is not None and not isinstance(error, str):
            raise ValueError("ML_INVALID_IMAGE_ERROR_SHAPE_UNKNOWN")
        observed_ns = time.monotonic_ns()
        elapsed = (observed_ns - accepted_ns) // 1_000_000
        status = state["status"]
        if elapsed >= deadline_ms or status in {"failed", "done"} and not pending["pending"] and not pending["present"]:
            return {"http_status": code, "job_id": identity, "entry_id": entry_id, "status": status,
                    "error_present": bool(error), "prediction_count": None if predictions is None else len(predictions),
                    "entry_present": pending["present"], "entry_pending": pending["pending"], "elapsed_ms": elapsed,
                    "boot_id": BOOT_ID, "observed_ns": observed_ns}
        time.sleep(0.1)
    raise RuntimeError("ML_INVALID_IMAGE_OBSERVATION_UNRESOLVED")


def main():
    action, *args = sys.argv[1:]
    if action == "prepare" and not args:
        return prepare()
    redis = Redis(host="redis", port=6379, decode_responses=True, socket_connect_timeout=2, socket_timeout=2)
    if action == "submit-invalid-image" and len(args) == 1:
        result = submit(redis, args[0])
    elif action == "observe-invalid-image" and len(args) == 5:
        result = poll(redis, args[0], args[1], int(args[2]), args[3], int(args[4]))
    else:
        raise ValueError("ML_INVALID_IMAGE_PROBE_ACTION_UNKNOWN")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
