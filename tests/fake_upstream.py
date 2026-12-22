#!/usr/bin/env python3
"""Fake model server for ccp's end-to-end test: records every request exactly as received and
answers /v1/messages like Anthropic does (streamed when asked), with the text "pong".

Usage: fake_upstream.py PORT LOGDIR [--limit | --throttle]
Each request is saved as LOGDIR/<n>.json with method, path, headers and the raw body (base64).
With --limit, /v1/messages answers 429 + anthropic-ratelimit-unified-status: rejected.
"""
import base64
import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT, LOG = int(sys.argv[1]), sys.argv[2]
LIMIT = "--limit" in sys.argv
THROTTLE = "--throttle" in sys.argv
os.makedirs(LOG, exist_ok=True)
count = [0]


def sse(model):
    usage = {"input_tokens": 5, "output_tokens": 1}
    block = {"type": "text", "text": ""}
    delta = {"type": "text_delta", "text": "pong"}
    stop = "end_turn"
    if model == "local/tool" and not os.path.exists(os.path.join(LOG, "sent-tool")):
        open(os.path.join(LOG, "sent-tool"), "w").close()
        block = {"type": "tool_use", "id": "toolu_test", "name": "Bash", "input": {}}
        delta = {"type": "input_json_delta", "partial_json": json.dumps({"command": "node -e 'console.log(42)'"})}
        stop = "tool_use"
    events = [
        ("message_start", {"type": "message_start", "message": {
            "id": "msg_fake", "type": "message", "role": "assistant", "model": model, "content": [],
            "stop_reason": None, "stop_sequence": None, "usage": usage}}),
        ("content_block_start", {"type": "content_block_start", "index": 0, "content_block": block}),
        ("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": delta}),
        ("content_block_stop", {"type": "content_block_stop", "index": 0}),
        ("message_delta", {"type": "message_delta", "delta": {"stop_reason": stop, "stop_sequence": None}, "usage": usage}),
        ("message_stop", {"type": "message_stop"}),
    ]
    return "".join(f"event: {name}\ndata: {json.dumps(data)}\n\n" for name, data in events).encode()


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def handle_one(self):
        n = int(self.headers.get("content-length") or 0)
        body = self.rfile.read(n) if n else b""
        count[0] += 1
        with open(os.path.join(LOG, f"{count[0]:03d}.json"), "w") as f:
            json.dump({"method": self.command, "path": self.path,
                       "headers": [[k, v] for k, v in self.headers.items()],
                       "body_b64": base64.b64encode(body).decode()}, f)
        try:
            req = json.loads(body) if body else {}
        except ValueError:
            req = {}
        ctype = "application/json"
        if req.get('model', '').startswith('limited/') and not os.path.exists(os.path.join(LOG, 'recovered')):
            out = b'{"type":"error","error":{"type":"rate_limit_error","message":"plan exhausted"}}'
            self.send_response(429)
            self.send_header('retry-after', '600')
        elif req.get('model') == 'broken/auth':
            out = b'{"type":"error","error":{"type":"authentication_error","message":"not authorized"}}'
            self.send_response(401)
        elif req.get('model') == 'broken/overloaded':
            out = b'{"type":"error","error":{"type":"overloaded_error","message":"upstream overloaded"}}'
            self.send_response(503)
        elif (LIMIT or THROTTLE) and self.path.startswith("/v1/messages"):
            out = b'{"type":"error","error":{"type":"rate_limit_error","message":"limit"}}'
            self.send_response(429)
            if LIMIT:
                self.send_header("anthropic-ratelimit-unified-status", "rejected")
                self.send_header("anthropic-ratelimit-unified-reset", str(int(time.time()) + 3600))
            else:
                self.send_header("Retry-After", "90")
        elif self.path.startswith("/v1/messages/count_tokens"):
            out = b'{"input_tokens": 5}'
            self.send_response(200)
        elif self.path.startswith("/v1/messages"):
            model = req.get("model", "?")
            if req.get("stream"):
                out, ctype = sse(model), "text/event-stream"
            else:
                out = json.dumps({"id": "msg_fake", "type": "message", "role": "assistant", "model": model,
                                  "content": [{"type": "text", "text": "pong"}], "stop_reason": "end_turn",
                                  "stop_sequence": None, "usage": {"input_tokens": 5, "output_tokens": 1}}).encode()
            self.send_response(200)
        elif self.path.startswith("/v1/models"):
            out = json.dumps({"data": [{"id": "local/qwen3", "display_name": "Qwen3"}]}).encode()
            self.send_response(200)
        else:
            out = json.dumps({"ok": True, "n": count[0]}).encode()
            self.send_response(200)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    do_GET = do_POST = handle_one


ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
