#!/usr/bin/env python3
"""End-to-end check of ccp-router against two fake upstreams (no real network, no real keys).

Proves:
  1. claude-* requests reach "Anthropic" with the exact body bytes and the same headers
     (only Host differs), including Authorization and every anthropic-beta value.
  2. prefixed requests reach the "proxy" with the proxy key only: no Authorization, no
     Claude x-api-key, no safeguards/metadata, no oauth-/dangerous-tool-use betas.
  3. on_limit: deny leaves routing alone after a 429 limit; api-key moves claude-* to api/claude-*.
  5. subscription = false: claude-* go to default_model on the proxy, nothing reaches Anthropic
     with credentials, and the no-check-model placeholder is refused locally.
  4. Fast mode: speed is only sent once the session switched it on; GET reads without switching.
Run: python3 tests/e2e.py target/release/ccp-router
"""
import base64, glob, http.client, json, os, shutil, socket, subprocess, sys, tempfile, time

ROUTER = os.path.abspath(sys.argv[1])
HERE = os.path.dirname(os.path.abspath(__file__))

def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p

def wait(port):
    for _ in range(100):
        try: socket.create_connection(("127.0.0.1", port), 0.1).close(); return
        except OSError: time.sleep(0.05)
    raise SystemExit(f"port {port} never opened")

def records(d):
    return [json.load(open(f)) for f in sorted(glob.glob(os.path.join(d, "*.json")))]

TMPS = []

def run(on_limit, limit_upstream, extra=""):
    tmp = tempfile.mkdtemp(prefix="ccp-e2e-")
    TMPS.append(tmp)
    a, p, r = free_port(), free_port(), free_port()
    procs = [
        subprocess.Popen([sys.executable, "-I", os.path.join(HERE, "fake_upstream.py"), str(a), f"{tmp}/anthropic"] + (["--limit"] if limit_upstream else [])),
        subprocess.Popen([sys.executable, "-I", os.path.join(HERE, "fake_upstream.py"), str(p), f"{tmp}/proxy"]),
    ]
    with open(f"{tmp}/key", "w") as f: f.write("proxy-client-key\n")
    with open(f"{tmp}/router.toml", "w") as f:
        f.write(f'listen = "127.0.0.1:{r}"\nanthropic_url = "http://127.0.0.1:{a}"\nproxy_url = "http://127.0.0.1:{p}"\n'
                f'proxy_key_file = "{tmp}/key"\non_limit = "{on_limit}"\nfast = ["local/*"]\n' + extra)
    env = dict(os.environ, CCP_CONFIG=f"{tmp}/router.toml")
    procs.append(subprocess.Popen([ROUTER, "serve"], env=env, stderr=open(f"{tmp}/router.log", "w")))
    for port in (a, p, r): wait(port)
    return tmp, r, procs

def post(port, body, headers):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    c.putrequest("POST", "/v1/messages?beta=true", skip_accept_encoding=True)
    for k, v in headers: c.putheader(k, v)
    c.putheader("Content-Length", str(len(body)))
    c.endheaders(); c.send(body)
    resp = c.getresponse(); out = resp.read(); c.close()
    return resp.status, out

HEADERS = [
    ("Authorization", "Bearer sk-ant-oat-FAKE-SUBSCRIPTION-TOKEN"),
    ("anthropic-version", "2023-06-01"),
    ("anthropic-beta", "oauth-2025-04-20,dangerous-tool-use-2026-09-03,context-1m-2025-08-07"),
    ("User-Agent", "claude-cli/2.1.346 (external, cli)"),
    ("x-claude-code-session-id", "sess-123"),
    ("Content-Type", "application/json"),
]
# Odd spacing and key order on purpose: the passthrough must not re-serialize.
CLAUDE_BODY = b'{"model":"claude-opus-5-5",  "metadata":{"user_id":"acct"},"safeguards":{"x":1},"messages":[{"role":"user","content":"hi \\u00e9"}],"stream":true}'

def stop(procs):
    for pr in procs: pr.terminate()
    for pr in procs: pr.wait()

ok = True
def check(name, cond):
    global ok
    print(("PASS " if cond else "FAIL ") + name); ok &= bool(cond)

# 1 + 2
tmp, r, procs = run("deny", False)
try:
    post(r, CLAUDE_BODY, HEADERS)
    prefixed = CLAUDE_BODY.replace(b'"claude-opus-5-5"', b'"local/qwen3"')
    post(r, prefixed, HEADERS)
    an, px = records(f"{tmp}/anthropic"), records(f"{tmp}/proxy")
    check("claude request went to anthropic only", len(an) == 1 and len(px) == 1)
    got = an[0]
    check("anthropic body is byte-identical", base64.b64decode(got["body_b64"]) == CLAUDE_BODY)
    check("anthropic path and query kept", got["path"] == "/v1/messages?beta=true")
    sent = [(k.lower(), v) for k, v in HEADERS] + [("content-length", str(len(CLAUDE_BODY)))]
    recv = [(k.lower(), v) for k, v in got["headers"] if k.lower() != "host"]
    check("anthropic headers identical except Host (same order and values)", recv == sent)
    pr = px[0]
    ph = {k.lower(): v for k, v in pr["headers"]}
    pb = json.loads(base64.b64decode(pr["body_b64"]))
    check("proxy gets the proxy key", ph.get("x-api-key") == "proxy-client-key")
    check("proxy never sees the Claude token", "authorization" not in ph and b"FAKE-SUBSCRIPTION" not in base64.b64decode(pr["body_b64"]))
    check("proxy betas filtered", ph.get("anthropic-beta") == "context-1m-2025-08-07")
    check("proxy body: model kept, safeguards and metadata removed", pb["model"] == "local/qwen3" and "safeguards" not in pb and "metadata" not in pb)
    check("fast: no speed while the session hasn't switched it on", "speed" not in pb)
    c = http.client.HTTPConnection("127.0.0.1", r, timeout=10); c.request("POST", "/_ccp/fast/sess-123"); on = json.loads(c.getresponse().read()); c.close()
    c = http.client.HTTPConnection("127.0.0.1", r, timeout=10); c.request("GET", "/_ccp/fast/sess-123"); still = json.loads(c.getresponse().read()); c.close()
    check("fast: POST switches on, GET reads without switching", on["fast"] is True and still["fast"] is True)
    post(r, prefixed, HEADERS)
    pb2 = json.loads(base64.b64decode(records(f"{tmp}/proxy")[-1]["body_b64"]))
    check("fast: listed model goes out with speed fast", pb2.get("speed") == "fast" and pb2["model"] == "local/qwen3")
    post(r, CLAUDE_BODY, HEADERS)
    check("fast: anthropic body still byte-identical", base64.b64decode(records(f"{tmp}/anthropic")[-1]["body_b64"]) == CLAUDE_BODY)
finally:
    stop(procs)

# 3a: deny after a limit
tmp, r, procs = run("deny", True)
try:
    s1, _ = post(r, CLAUDE_BODY, HEADERS)
    s2, _ = post(r, CLAUDE_BODY, HEADERS)
    check("deny: limit answer passed through (429)", s1 == 429 and s2 == 429)
    check("deny: both requests still went to anthropic", len(records(f"{tmp}/anthropic")) == 2 and not records(f"{tmp}/proxy"))
finally:
    stop(procs)

# 3b: api-key after a limit
tmp, r, procs = run("api-key", True)
try:
    s1, _ = post(r, CLAUDE_BODY, HEADERS)
    s2, _ = post(r, CLAUDE_BODY, HEADERS)
    px = records(f"{tmp}/proxy")
    check("api-key: first request hit the limit (429)", s1 == 429)
    check("api-key: next request went to the proxy as api/claude-opus-5-5", s2 == 200 and len(px) == 1 and json.loads(base64.b64decode(px[0]["body_b64"]))["model"] == "api/claude-opus-5-5")
    check("api-key: proxy never sees the Claude token", "authorization" not in {k.lower() for k, _ in px[0]["headers"]})
finally:
    stop(procs)

# 5: no subscription
tmp, r, procs = run("deny", False, 'subscription = false\ndefault_model = "local/qwen3"\n')
try:
    s1, _ = post(r, CLAUDE_BODY, HEADERS)
    px = records(f"{tmp}/proxy")
    check("no subscription: claude-* went to the proxy as default_model", s1 == 200 and not records(f"{tmp}/anthropic") and len(px) == 1 and json.loads(base64.b64decode(px[0]["body_b64"]))["model"] == "local/qwen3")
    c = http.client.HTTPConnection("127.0.0.1", r, timeout=10); c.request("GET", "/api/hello", headers=dict(HEADERS)); c.getresponse().read(); c.close()
    an = records(f"{tmp}/anthropic")
    check("no subscription: model-less calls reach anthropic without credentials", len(an) == 1 and not {k.lower() for k, _ in an[0]["headers"]} & {"authorization", "x-api-key"})
    nocheck = CLAUDE_BODY.replace(b'"claude-opus-5-5"', b'"ccp/no-auto-mode-model-set-auto_mode_model-in-router.toml"')
    s2, _ = post(r, nocheck, HEADERS)
    check("no subscription: the no-check-model placeholder is refused, never sent on", s2 == 400 and len(records(f"{tmp}/proxy")) == 1)
finally:
    stop(procs)

for t in TMPS: shutil.rmtree(t)
print("ALL PASS" if ok else "SOME CHECKS FAILED")
sys.exit(0 if ok else 1)
