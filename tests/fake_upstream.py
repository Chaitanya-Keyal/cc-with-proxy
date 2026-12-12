#!/usr/bin/env python3
"""Fake upstream for ccp-router tests: records every request exactly as received.

Usage: fake_upstream.py PORT LOGDIR [--limit]
Each request is saved as LOGDIR/<n>.json with method, path, headers (in order) and the raw body
(base64). With --limit, /v1/messages answers 429 + anthropic-ratelimit-unified-status: rejected.
"""
import base64, json, os, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT, LOG = int(sys.argv[1]), sys.argv[2]
LIMIT = "--limit" in sys.argv
os.makedirs(LOG, exist_ok=True)
count = [0]

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def handle_one(self):
        n = int(self.headers.get("content-length") or 0)
        body = self.rfile.read(n) if n else b""
        count[0] += 1
        with open(os.path.join(LOG, f"{count[0]:03d}.json"), "w") as f:
            json.dump({"method": self.command, "path": self.path,
                       "headers": [[k, v] for k, v in self.headers.items()],
                       "body_b64": base64.b64encode(body).decode()}, f)
        if LIMIT and self.path.startswith("/v1/messages"):
            out = b'{"type":"error","error":{"type":"rate_limit_error","message":"limit"}}'
            self.send_response(429)
            self.send_header("anthropic-ratelimit-unified-status", "rejected")
            self.send_header("anthropic-ratelimit-unified-reset", str(int(time.time()) + 3600))
        else:
            out = json.dumps({"ok": True, "n": count[0]}).encode()
            self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)
    do_GET = do_POST = handle_one

ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
