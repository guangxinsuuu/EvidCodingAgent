"""无网络容器中的 Codex 单轮提案。业务输入和模型回执仅经受信宿主 stdio 传递。

入口请求 → 本机临时目录/输出 Schema → Codex CLI → 容器内回环 Responses。
Responses 监听器把一次模型请求交给宿主，宿主的结构化文本回给 CLI。
它不执行模型工具，不提供宿主文件、凭据或任意网络代理。
"""
from __future__ import annotations

import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Lock, Thread

MAX_FRAME = 256 * 1024
MAX_OUTPUT = 128 * 1024


def read_frame():
    line = sys.stdin.buffer.readline(MAX_FRAME + 1)
    if not line.endswith(b"\n") or len(line) > MAX_FRAME:
        raise ValueError("FRAME_INVALID")
    return json.loads(line)


def output(kind, **fields):
    print(json.dumps({"kind": kind, **fields}, ensure_ascii=False, allow_nan=False), flush=True)


def events(text, model, usage):
    """由宿主已取得的单轮原始模型输出生成 Codex 所需 Responses 流；无工具事件。"""
    part = {"type": "output_text", "text": text, "annotations": []}
    item = {"id": "msg_egap", "type": "message", "role": "assistant", "status": "completed", "content": [part]}
    response = {"id": "resp_egap", "object": "response", "status": "in_progress", "model": model, "output": [],
                "error": None, "incomplete_details": None}
    location = {"item_id": item["id"], "output_index": 0, "content_index": 0}
    frames = [
        ("response.created", {"response": response}),
        ("response.output_item.added", {"item": {**item, "content": [], "status": "in_progress"}, "output_index": 0}),
        ("response.content_part.added", {**location, "part": {**part, "text": ""}}),
        ("response.output_text.delta", {**location, "delta": text}),
        ("response.output_text.done", {**location, "text": text}),
        ("response.output_item.done", {"output_index": 0, "item": item}),
        ("response.completed", {"response": {**response, "status": "completed", "output": [item], "usage": usage}}),
    ]
    return "".join(f"event: {name}\ndata: {json.dumps({'type': name, 'sequence_number': i, **body})}\n\n"
                   for i, (name, body) in enumerate(frames)).encode()


def run(spec, directory):
    model = spec["model"]
    prompt = spec["prompt"]
    if set(spec) != {"kind", "model", "prompt", "schema", "timeout_seconds"} or spec["kind"] != "START" \
            or not re.fullmatch(r"[A-Za-z0-9_.:/-]{1,160}", model) or not isinstance(prompt, str) or not prompt \
            or type(spec["timeout_seconds"]) is not int or not 5 <= spec["timeout_seconds"] <= 300 \
            or type(spec["schema"]) is not dict:
        raise ValueError("START_INVALID")
    lock, request_hashes = Lock(), []

    class Responses(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            if self.path != "/v1/responses":
                self.send_error(404)
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= MAX_FRAME:
                    raise ValueError("REQUEST_LENGTH_INVALID")
                raw = self.rfile.read(length)
                request = json.loads(raw)
                if request.get("model") != model or request.get("stream") is not True:
                    raise ValueError("REQUEST_IDENTITY_INVALID")
                with lock:
                    if request_hashes:
                        raise ValueError("REPLAY_DENIED")
                    request_hashes.append(hashlib.sha256(raw).hexdigest())
                    output("MODEL_REQUEST", request_sha256=request_hashes[0])
                    reply = read_frame()
                if set(reply) != {"kind", "text", "input_tokens", "output_tokens"} or reply["kind"] != "MODEL_RESULT" \
                        or not isinstance(reply["text"], str) or not 0 < len(reply["text"].encode()) <= MAX_OUTPUT \
                        or any(type(reply[k]) is not int or reply[k] < 0 for k in ("input_tokens", "output_tokens")):
                    raise ValueError("RESPONSE_INVALID")
                usage = {"input_tokens": reply["input_tokens"], "output_tokens": reply["output_tokens"],
                         "total_tokens": reply["input_tokens"] + reply["output_tokens"],
                         "input_tokens_details": {"cached_tokens": 0}, "output_tokens_details": {"reasoning_tokens": 0}}
                result = events(reply["text"], model, usage)
            except (ValueError, KeyError, TypeError):
                self.send_error(422)
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(result)))
            self.end_headers()
            self.wfile.write(result)

    schema_file, result_file = directory / "schema.json", directory / "result.json"
    schema_file.write_text(json.dumps(spec["schema"]), encoding="utf8")
    state_dir = directory / "home"
    state_dir.mkdir(mode=0o700)
    server = ThreadingHTTPServer(("127.0.0.1", 0), Responses)
    Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_port}/v1"
    args = ["/opt/egap/codex", "-a", "never", "exec", "--sandbox", "read-only", "--ephemeral", "--ignore-user-config",
            "--ignore-rules", "--skip-git-repo-check", "--json", "--color", "never", "--cd", str(directory), "--model", model,
            "--output-schema", str(schema_file), "--output-last-message", str(result_file),
            "-c", 'model_provider="egap_local"', "-c", f"model_providers.egap_local.base_url={json.dumps(base)}",
            "-c", 'model_providers.egap_local.name="EGAP local model via stdio"',
            "-c", 'model_providers.egap_local.wire_api="responses"',
            "-c", "model_providers.egap_local.request_max_retries=0",
            "-c", "model_providers.egap_local.stream_max_retries=0", "-"]
    try:
        child = subprocess.run(args, input=prompt.encode(), cwd=directory, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               env={"HOME": str(state_dir), "CODEX_HOME": str(state_dir), "PATH": "/usr/bin:/bin",
                                    "LANG": "C.UTF-8", "TMPDIR": str(directory)}, timeout=spec["timeout_seconds"], check=False)
    finally:
        server.shutdown()
        server.server_close()
    if len(child.stdout) > MAX_FRAME or not result_file.is_file() or result_file.stat().st_size > MAX_OUTPUT:
        raise ValueError("CODEX_OUTPUT_UNAVAILABLE")
    trace = [json.loads(line) for line in child.stdout.splitlines()]
    completed = [event for event in trace if event.get("type") == "turn.completed"]
    # 本地权重不在 Codex 自带的模型元数据表，版本会在开场给出已知提示。
    # 允许该固定提示，其余非文本事件仍不能当作一次纯提案。
    metadata_warning = (f"Model metadata for `{model}` not found. Defaulting to fallback metadata; "
                        "this can degrade performance and cause issues.")
    unexpected = [event for event in trace if event.get("type", "").startswith("item.") and
                  event.get("item", {}).get("type") not in {"agent_message", "reasoning"} and
                  event.get("item") != {"id": event.get("item", {}).get("id"), "type": "error", "message": metadata_warning}]
    if child.returncode:
        raise ValueError("CODEX_EXEC_FAILED")
    if unexpected or any(item.get("type")=="turn.failed" for item in trace):
        raise ValueError("CODEX_UNEXPECTED_ITEM")
    if len(request_hashes) != 1 or len(completed) != 1:
        raise ValueError("CODEX_TURN_UNCONFIRMED")
    return json.loads(result_file.read_text(encoding="utf8"))


if __name__ == "__main__":
    try:
        with TemporaryDirectory(prefix="egap-codex-") as working:
            output("PROPOSAL", proposal=run(read_frame(), Path(working)))
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        stable = str(error) if isinstance(error, ValueError) and re.fullmatch(r"[A-Z_]{5,45}", str(error)) else "RUNNER_UNAVAILABLE"
        output("NO_PROPOSAL", code=stable)
        sys.exit(2)
