#!/usr/bin/env python3
"""End-to-end test: the real `claude -p` with ccp's plugin installed from this checkout (as a local
marketplace), against two fake servers standing in for Anthropic and
the model proxy. Needs Claude Code (`claude`) on PATH.

Usage: python3 tests/e2e.py
Every run uses its own Claude Code config folder, so nothing touches your own settings or login.
"""
import base64
import glob
import json
import os
import re
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KEY = "test-proxy-key"
failures = []


def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f"  ({detail})"))
    if not ok:
        failures.append(name)


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class Upstream:
    def __init__(self, tmp, name, limit=False):
        self.log = os.path.join(tmp, name)
        self.port = free_port()
        args = [sys.executable, "-I", os.path.join(ROOT, "tests", "fake_upstream.py"), str(self.port), self.log]
        self.proc = subprocess.Popen(args + (["--throttle"] if limit == "throttle" else ["--limit"] if limit else []))
        for _ in range(50):
            try:
                socket.create_connection(("127.0.0.1", self.port), timeout=0.2).close()
                break
            except OSError:
                time.sleep(0.1)
        self.url = f"http://127.0.0.1:{self.port}"

    def requests(self, path="/v1/messages"):
        out = []
        for f in sorted(glob.glob(os.path.join(self.log, "*.json"))):
            r = json.load(open(f))
            if r["path"].split("?")[0] == path:
                r["headers"] = {k.lower(): v for k, v in r["headers"]}
                body = base64.b64decode(r["body_b64"])
                r["json"] = json.loads(body) if body else {}
                out.append(r)
        return out

    def stop(self):
        self.proc.terminate()
        self.proc.wait()


class Run:
    """One Claude Code config folder and ccp config, with fake Anthropic and proxy servers."""

    def __init__(self, config, limit=False, login=True):
        self.tmp = tempfile.mkdtemp(prefix="ccp-e2e-")
        self.anthropic, self.proxy = Upstream(self.tmp, "anthropic", limit), Upstream(self.tmp, "proxy")
        self.config = os.path.join(self.tmp, "config.toml")
        with open(self.config, "w") as f:
            f.write(config)
        self.claude_dir = os.path.join(self.tmp, "claude")
        os.makedirs(self.claude_dir)
        # A made-up API key gets past Claude Code's login check (a made-up claude.ai token doesn't:
        # Claude Code then can't fetch the account's plugin network policy). The fake Anthropic gets no key.
        with open(self.settings_path, "w") as f:
            json.dump({"apiKeyHelper": "echo test-anthropic-key"} if login else {"theme": "dark"}, f)
        # Install the plugin, then set its options with a fake key on stdin.
        for cmd, stdin in ((["marketplace", "add", ROOT], None), (["install", "ccp@cc-with-proxy"], None),
                           (["configure", "ccp@cc-with-proxy", "--values-stdin"],
                            json.dumps({"proxy_url": self.proxy.url, "proxy_key": KEY}))):
            p = subprocess.run(["claude", "plugin", *cmd], env=self.env(), cwd=self.tmp, input=stdin,
                               capture_output=True, text=True, timeout=60)
            if p.returncode != 0:
                sys.exit(f"e2e: claude plugin {' '.join(cmd)} failed: {p.stdout}{p.stderr}")
        self.base = json.load(open(self.settings_path))

    def env(self, extra=None):
        env = {k: v for k, v in os.environ.items() if not k.startswith(("ANTHROPIC_", "CLAUDE_", "CCP"))}
        env.update(CCP_CONFIG=self.config, XDG_CACHE_HOME=os.path.join(self.tmp, "cache"),
                   XDG_CONFIG_HOME=os.path.join(self.tmp, "cfg"), HOME=self.tmp,
                   ANTHROPIC_BASE_URL=self.anthropic.url, CLAUDE_CONFIG_DIR=self.claude_dir,
                   CLAUDE_CODE_MAX_RETRIES="0")
        env.update(extra or {})
        return env

    @property
    def settings_path(self):
        return os.path.join(self.claude_dir, "settings.json")

    def settings(self):
        return json.load(open(self.settings_path))

    def claude(self, *args, prompt="Reply with one word", extra_env=None):
        """`claude -p`; returns (exit code, output)."""
        try:
            p = subprocess.run(["claude", "-p", prompt, *args], env=self.env(extra_env), cwd=self.tmp,
                               stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=180)
        except subprocess.TimeoutExpired:
            return -1, "timed out after 180s"
        return p.returncode, p.stdout + p.stderr

    def requests(self):
        return self.anthropic.requests(), self.proxy.requests()

    def edit_store(self, pattern, new):
        """Change ccp's saved state, such as when a pause ends, instead of waiting for it."""
        [path] = Path(self.claude_dir, "plugins", "store").glob("ccp_*.json")
        text, n = re.subn(pattern, new, path.read_text(), count=1)
        path.write_text(text)
        return n == 1

    def stop(self):
        self.anthropic.stop()
        self.proxy.stop()


def scenario(name, config, *args, limit=False, prompt="Reply with one word", extra_env=None):
    r = Run(config, limit=limit)
    try:
        code, out = r.claude(*args, prompt=prompt, extra_env=extra_env)
        a, p = r.requests()
        return code, out, a, p, r.tmp
    finally:
        r.stop()


def main():
    if not shutil.which("claude"):
        sys.exit("e2e: needs Claude Code (claude) on PATH")

    # 1. A Claude model goes to Anthropic, with the body Claude Code wrote.
    code, out, a, p, _ = scenario("claude", "", "--model", "claude-sonnet-5-5")
    check("claude model: answered", code == 0 and "pong" in out, out[-300:])
    check("claude model: went to Anthropic", len(a) >= 1 and not p, f"anthropic={len(a)} proxy={len(p)}")
    check("claude model: body untouched", bool(a) and a[-1]["json"].get("model") == "claude-sonnet-5-5"
          and "metadata" in a[-1]["json"], a[-1]["json"].keys() if a else "")

    # 2. A proxy model goes to the proxy, with the proxy's key and nothing of Claude's login.
    code, out, a, p, _ = scenario("proxy", 'max_tools = { "local/" = 5 }\n', "--model", "local/qwen3")
    check("proxy model: answered", code == 0 and "pong" in out, out[-300:])
    check("proxy model: went to the proxy", len(p) >= 1 and not a, f"anthropic={len(a)} proxy={len(p)}")
    if p:
        r = p[-1]
        check("proxy model: proxy key", r["headers"].get("x-api-key") == KEY)
        check("proxy model: no Claude login", "authorization" not in r["headers"] and "cookie" not in r["headers"],
              [k for k in r["headers"] if k in ("authorization", "cookie")])
        check("proxy model: no oauth beta", "oauth" not in r["headers"].get("anthropic-beta", ""))
        check("proxy model: no metadata, safeguards, thread or diagnostics",
              not {"metadata", "safeguards", "thread", "diagnostics"} & set(r["json"]))
        check("proxy model: tool limit", len(r["json"].get("tools", [])) <= 5, len(r["json"].get("tools", [])))
        check("proxy model: no fast unless asked", "speed" not in r["json"])

    # 3. A :fast id goes out with speed = fast.
    code, out, a, p, _ = scenario("fast id", "", "--model", "local/qwen3:fast")
    check("fast id: speed fast", bool(p) and p[-1]["json"].get("speed") == "fast" and p[-1]["json"].get("model") == "local/qwen3",
          p[-1]["json"].get("speed") if p else "no request")

    # 4. /fast on a proxy model: answered by the mod, no model call, marker file for status lines.
    code, out, a, p, tmp = scenario("/fast", 'fast = ["local/*"]\n', "--model", "local/qwen3", prompt="/fast")
    check("/fast: answered locally", "Fast mode on" in out and not p and not a, out[-300:])
    check("/fast: status line marker", len(glob.glob(os.path.join(tmp, "cache", "ccp", "fast", "*"))) == 1)
    code, out, a, p, tmp = scenario("fast typo", 'fast = ["local/*"]\n', "--model", "local/qwen3", prompt="/fast of")
    check("/fast: typo does not toggle or call a model", "Usage: /fast" in out and not a and not p
          and not glob.glob(os.path.join(tmp, "cache", "ccp", "fast", "*")), out[-300:])

    # 5. /usage: ccp's page, no model call. It also brings /model's list in settings.json up to date,
    # keeping everything else there; uninstalling takes it back out.
    r = Run("")
    try:
        code, out = r.claude("--model", "local/qwen3", prompt="/usage")
        a, p = r.requests()
        check("/usage: ccp's page", "Proxy" in out and "1 model in /model" in out and not p and not a, out[-400:])
        s = r.settings()
        rows = s.get("modelPicker", {}).get("options", [])
        check("/model list in settings.json", [x["model"] for x in rows] == ["local/qwen3"] and s.get("apiKeyHelper"), s)
        check("proxy key not in settings.json", KEY not in open(r.settings_path).read())
        code, out = r.claude(prompt="/usage", extra_env={"CCP_UNINSTALL": "1"})
        s = r.settings()
        check("uninstall: /model list removed, the rest kept", s == r.base and "Removed ccp's" in out, f"{s} {out[-200:]}")
        check("settings.json: no temp files left", not [f for f in os.listdir(r.claude_dir) if ".ccp-" in f], os.listdir(r.claude_dir))
    finally:
        r.stop()

    # /usage with a stand-in cswap: which ChatGPT account the proxy uses.
    r = Run("")
    try:
        bin_dir = os.path.join(r.tmp, "bin")
        os.makedirs(bin_dir)
        cswap = os.path.join(bin_dir, "cswap")
        with open(cswap, "w") as f:
            f.write('#!/bin/sh\necho "$*" >> "$HOME/cswap-calls"\ncat "$HOME/cswap.json"\n')
        os.chmod(cswap, 0o755)

        def chatgpt(proxy=None):
            accounts = [{"number": str(n), "alias": alias, "email": f"{n}@example.test", "active": n == 1,
                         "plan": {"label": plan},
                         "usage": {"state": "ok", "windows": [{"usedPercent": used, "seconds": 18000, "resetAt": None}]}}
                        for n, alias, plan, used in ((1, None, "Plus", 10), (2, "office", "Pro", 20))]
            view = {"schemaVersion": 1, "activeAccountNumber": "1", "accounts": accounts}
            if proxy:
                view["proxy"] = {"state": "ok", "selected": None, "selectedOnlyOnProxy": False, **proxy}
            with open(os.path.join(r.tmp, "cswap.json"), "w") as f:
                json.dump(view, f)
            _, out = r.claude("--model", "local/qwen3", prompt="/usage",
                              extra_env={"PATH": bin_dir + os.pathsep + os.environ["PATH"]})
            return out[out.find("ChatGPT plan"):out.find("\n\nProxy")]

        here, there = "  5-hour   10% used", "  5-hour   20% used"
        for name, proxy, expected in (
                ("cswap without a proxy", None, f"ChatGPT plan (Plus)\n{here}"),
                ("the proxy uses this login", {"selected": "1"}, f"ChatGPT plan (Plus), this computer and the proxy\n{here}"),
                ("the proxy uses another account", {"selected": "2"},
                 f"ChatGPT plan (Plus), this computer\n{here}\n\nChatGPT plan (Pro), the proxy: office\n{there}"),
                ("the proxy can't be reached", {"state": "unreachable"},
                 f"ChatGPT plan (Plus)\n{here}\n  proxy account unknown: cswap can't reach the proxy")):
            shown = chatgpt(proxy)
            check(f"/usage, {name}", shown == expected, repr(shown))
        calls = open(os.path.join(r.tmp, "cswap-calls")).read().splitlines()
        check("/usage only lists accounts, once each time", calls == ["codex list --json"] * 4, calls)
    finally:
        r.stop()

    # 6. Subscription limit: the same request goes on to on_limit's model at once.
    code, out, a, p, _ = scenario("limit", 'on_limit = "local/qwen3"\n', "--model", "claude-sonnet-5-5", limit=True)
    check("limit: answered from on_limit's model", code == 0 and "pong" in out, out[-300:])
    check("limit: Anthropic first, then the proxy", len(a) >= 1 and bool(p) and p[-1]["json"].get("model") == "local/qwen3",
          f"anthropic={len(a)} proxy={[r['json'].get('model') for r in p]}")

    chains = '''max_tools = { "limited/" = 2 }
[fallbacks]
"claude-*" = ["limited/a", "limited/a:fast", "local/qwen3"]
"limited/*" = ["claude-sonnet-5-5", "local/qwen3"]
"broken/*" = ["local/qwen3"]
'''
    r = Run(chains, limit=True)
    try:
        code, out = r.claude('--model', 'claude-sonnet-5-5')
        a, p = r.requests()
        check('ordered fallback skips the fast variant of a limited model', code == 0 and 'pong' in out and len(a) == 1
              and [x['json']['model'] for x in p] == ['limited/a', 'local/qwen3'])
        check('each fallback starts with the original tools and proxy credentials', len(p) == 2
              and len(p[0]['json']['tools']) == 2 < len(p[1]['json']['tools'])
              and all(x['headers'].get('x-api-key') == KEY for x in p))
        _, usage = r.claude('--model', 'claude-sonnet-5-5', prompt='/usage')
        check('/usage lists cooldowns and active route', 'Claude limit reached' in usage
              and 'limited/a limit reached, trying again within a minute' in usage
              and 'Chat fallback: claude-sonnet-5-5 → local/qwen3' in usage, usage[:300])
        code, out = r.claude('--model', 'claude-sonnet-5-5')
        a, p = r.requests()
        check('another session skips Claude and the paused model', code == 0 and len(a) == 1
              and [x['json']['model'] for x in p] == ['limited/a', 'local/qwen3', 'local/qwen3'])
    finally:
        r.stop()

    # A proxy 429 (Retry-After: 10 minutes) pauses that model only, for a minute at most.
    r = Run('[fallbacks]\n"limited/*" = ["local/qwen3"]\n')
    try:
        sent = lambda: [x['json']['model'] for x in r.requests()[1]]
        expire = lambda: r.edit_store(r'("model_pause:limited/a": )\d+', r'\g<1>1000000000')
        r.claude(prompt='/usage')
        old = r.edit_store(r'^\{', '{"proxy_pause:limited/": 4000000000,')
        r.claude('--model', 'limited/a')
        check('an old prefix-wide pause is ignored', old and sent() == ['limited/a', 'local/qwen3'], sent())
        _, usage = r.claude('--model', 'limited/a', prompt='/usage')
        check('/usage says when the paused model is tried again', 'limited/ limit' not in usage
              and 'Chat fallback: limited/a → local/qwen3, trying limited/a again within a minute' in usage
              and 'limited/a limit reached, trying again within a minute' in usage, usage[:400])
        r.claude('--model', 'limited/b')
        check('a sibling model is still tried', sent()[2:] == ['limited/b', 'local/qwen3'], sent())
        ok = expire()
        code, out = r.claude('--model', 'limited/a')
        check('still limited after the pause: falls back in the same request', ok and code == 0 and 'pong' in out
              and sent()[4:] == ['limited/a', 'local/qwen3'], sent())
        Path(r.proxy.log, 'recovered').touch()  # such as an account switch on the proxy
        r.claude('--model', 'limited/a')
        ok = expire()
        code, out = r.claude('--model', 'limited/a')
        check('the model comes back by itself after the pause', ok and code == 0
              and sent()[6:] == ['local/qwen3', 'limited/a'], sent())
        _, usage = r.claude('--model', 'limited/a', prompt='/usage')
        check('no notice once it is back', 'Chat fallback' not in usage and 'limited/a limit' not in usage, usage[:300])
    finally:
        r.stop()

    r = Run('')
    try:
        outs = [r.claude('--model', 'limited/a') for _ in range(2)]
        p = r.requests()[1]
        check("without a backup, every request gets the provider's own 429", len(p) == 2
              and all(code != 0 and 'plan exhausted' in out for code, out in outs), outs)
    finally:
        r.stop()

    # /fallback off: one session stays on its model, during a limit and after a resume. Others don't change.
    r = Run('on_limit = "local/qwen3"\n[fallbacks]\n"limited/*" = ["local/qwen3"]\n"broken/*" = ["local/qwen3"]\n', limit=True)
    try:
        sent = lambda: [x['json']['model'] for x in r.requests()[1]]
        sid = '11111111-1111-4111-8111-111111111111'
        # The real pause is a minute at most: too short for the runs below on a slow machine.
        hold = lambda: r.edit_store(r'("model_pause:limited/a": )\d+', r'\g<1>4000000000')
        r.claude('--model', 'limited/a', '--session-id', sid)
        check('/fallback: on by default', sent() == ['limited/a', 'local/qwen3'], sent())
        same = ('--resume', sid, '--model')
        _, out = r.claude(*same, 'limited/a', prompt='/fallback of')
        _, usage = r.claude(*same, 'limited/a', prompt='/usage')
        check('/fallback: a typo changes nothing', 'Usage: /fallback [on | off]' in out and 'fallbacks on for this session' in usage, out)
        hold()
        _, out = r.claude(*same, 'limited/a', prompt='/fallback off')
        _, usage = r.claude(*same, 'limited/a', prompt='/usage')
        check('/fallback off: answered locally, shown in /usage', 'Fallbacks off' in out and len(sent()) == 2
              and 'fallbacks off for this session' in usage
              and 'Chat: limited/a rate-limited; fallbacks are off (/fallback on)' in usage, out + usage[:300])
        code, out = r.claude(*same, 'limited/a')
        check("/fallback off: the paused model's own 429", code != 0 and 'plan exhausted' in out and sent()[2:] == ['limited/a'], sent())
        code, out = r.claude(*same, 'broken/overloaded')
        check('/fallback off: a temporary error is not rerouted', code != 0 and set(sent()[3:]) == {'broken/overloaded'}, sent())
        n = len(sent())
        hold()
        code, out = r.claude(*same, 'claude-sonnet-5-5')
        check('/fallback off: a Claude limit ignores on_limit', code != 0 and len(sent()) == n and r.requests()[0], out[-300:])
        r.claude('--model', 'limited/a')
        check('/fallback off: another session still falls back', sent()[n:] == ['local/qwen3'], sent())
        _, out = r.claude(*same, 'limited/a', prompt='/fallback')
        code, _ = r.claude(*same, 'limited/a')
        check('/fallback toggles back on', 'Fallbacks on' in out and code == 0 and sent()[n + 1:] == ['local/qwen3'], sent())
    finally:
        r.stop()

    code, out, a, p, _ = scenario('reverse', chains, '--model', 'limited/a:fast')
    check('proxy to Claude restores original credentials and model request', code == 0 and 'pong' in out
          and len(a) == len(p) == 1 and a[0]['headers'].get('x-api-key') == 'test-anthropic-key'
          and a[0]['json']['model'] == 'claude-sonnet-5-5' and 'metadata' in a[0]['json']
          and 'speed' not in a[0]['json'] and len(a[0]['json']['tools']) > 2
          and p[0]['json'].get('speed') == 'fast' and p[0]['headers'].get('x-api-key') == KEY)
    code, out, a, p, _ = scenario('auth error', chains, '--model', 'broken/auth')
    check('authentication failures never trigger a fallback', code != 0 and not a and bool(p)
          and all(x['json']['model'] == 'broken/auth' for x in p))
    code, out, a, p, _ = scenario('proxy overloaded', chains, '--model', 'broken/overloaded')
    check('a transient proxy failure advances to the next destination', code == 0 and 'pong' in out and not a
          and [x['json']['model'] for x in p] == ['broken/overloaded', 'local/qwen3'], out[-300:])

    # The fallback asks for a harmless tool that requires classification. The fake
    # checker's ordinary 'pong' is not a valid verdict and must never approve it.
    for checker in ("", "local/check"):
        r = Run(f'on_limit = "local/tool"\nauto_mode_model = "{checker}"\n', limit=True)
        try:
            r.claude(prompt="/usage")  # apply any startup-only checker setting
            code, out = r.claude("--permission-mode", "auto", "--model", "claude-sonnet-5-5")
            a, p = r.requests()
            ids = [x["json"].get("model") for x in p]
            results = [block for x in p for msg in x["json"].get("messages", [])
                       for block in msg.get("content", []) if isinstance(block, dict)
                       and block.get("tool_use_id") == "toolu_test"]
            # The CLI reports a failed evaluation as an error, unlike a plugin denial.
            check(f"auto mode during limit: checker {checker or 'unset'}", code == (1 if checker else 0)
                  and len(a) == 1 and len(ids) >= 2 and ids[0] == ids[-1] == 'local/tool'
                  and set(ids[1:-1]) == ({checker} if checker else set()), f"exit={code}, routes={ids}")
            check("no check or invalid verdict blocks the action", results and results[-1].get("is_error")
                  and (checker or "No active proxy safety checker" in str(results[-1]["content"])), out[:120])
            check("temporary limit keeps the login", "ANTHROPIC_AUTH_TOKEN" not in r.settings().get("env", {}))
        finally:
            r.stop()

    # With a subscription the classifier starts on Claude; auto_mode_model and its fallbacks take
    # over only while Claude is limited. The backup's fake response is not a verdict, so Claude Code
    # must still block the action.
    for claude_limited in (False, True, "throttle"):
        r = Run('auto_mode_model = "limited/check"\nauto_mode_fallbacks = ["claude-sonnet-5-5", "backup/check"]\n'
                '[fallbacks]\n"limited/*" = ["wrong/chat"]\n', limit=claude_limited)
        try:
            r.claude(prompt='/usage')
            r.claude('--permission-mode', 'auto', '--model', 'local/tool')
            a, p = r.requests()
            ids = [x['json']['model'] for x in p]
            results = [block for msg in p[-1]['json']['messages'] for block in msg.get('content', [])
                       if isinstance(block, dict) and block.get('tool_use_id') == 'toolu_test'] if p else []
            check(f'checker starts on Claude (Claude limited: {claude_limited})',
                  ids[:1] == ['local/tool'] and bool(a) and all(
                      x['json']['model'].startswith('claude-') and x['headers'].get('x-api-key') == 'test-anthropic-key' for x in a), ids)
            check('checker reaches the proxy only if Claude is limited',
                  ('limited/check' in ids) == ('backup/check' in ids) == bool(claude_limited)
                  and 'wrong/chat' not in ids and ids[-1:] == ['local/tool'], ids)
            check('invalid verdict does not approve tool use', results and results[-1].get('is_error'))
            _, usage = r.claude('--model', 'local/tool', prompt='/usage')
            shown = 'Auto mode fallback: Claude → backup/check' in usage
            check('/usage distinguishes checker fallback from chat',
                  shown == bool(claude_limited) and 'Chat fallback:' not in usage, usage[:300])
            if claude_limited == "throttle":
                check('a general 429 only cools down Claude as a checker', 'Claude checker limit reached' in usage
                      and 'Claude limit reached' not in usage, usage[:300])
        finally:
            r.stop()

    # Without a subscription, auto_mode_model is Claude Code's checker, with its fallbacks after it,
    # and nothing reaches Anthropic.
    r = Run('subscription = false\ndefault_model = "local/tool"\nauto_mode_model = "limited/check"\n'
            'auto_mode_fallbacks = ["claude-sonnet-5-5", "backup/check"]\n', login=False)
    try:
        r.claude(prompt="/usage", extra_env={"ANTHROPIC_AUTH_TOKEN": "ccp-no-subscription"})
        r.claude('--permission-mode', 'auto', '--model', 'local/tool')
        a, p = r.requests()
        ids = [x['json']['model'] for x in p]
        results = [block for msg in p[-1]['json']['messages'] for block in msg.get('content', [])
                   if isinstance(block, dict) and block.get('tool_use_id') == 'toolu_test'] if p else []
        check('no subscription: checker is auto_mode_model, then its proxy fallbacks', not a
              and ids[:2] == ['local/tool', 'limited/check'] and 'backup/check' in ids
              and ids[-1:] == ['local/tool'], f'anthropic={len(a)} proxy={ids}')
        check('no subscription: invalid verdict does not approve tool use', results and results[-1].get('is_error'))
    finally:
        r.stop()

    # 7. Limit with on_limit = deny: Claude Code shows the limit; nothing goes to the proxy.
    code, out, a, p, _ = scenario("deny", "", "--model", "claude-sonnet-5-5", limit=True,
                                  extra_env={"CLAUDE_CODE_MAX_RETRIES": "0"})
    check("deny: nothing to the proxy", not p and len(a) >= 1, f"anthropic={len(a)} proxy={len(p)}")

    # 8. No subscription: the first run (with a made-up token) puts the environment
    # Claude Code needs in settings.json; after that Claude Code starts with no login at all, Claude
    # ids go to default_model, and nothing reaches Anthropic.
    r = Run('subscription = false\ndefault_model = "local/qwen3"\n', login=False)
    try:
        r.claude(prompt="/usage", extra_env={"ANTHROPIC_AUTH_TOKEN": "ccp-no-subscription"})
        env = r.settings().get("env", {})
        check("no subscription: settings env", env.get("ANTHROPIC_DEFAULT_MODEL") == "local/qwen3"
              and env.get("CLAUDE_CODE_AUTO_MODE_SERVER") == "0" and "ANTHROPIC_AUTH_TOKEN" in env, env)
        code, out = r.claude()
        a, p = r.requests()
        check("no subscription: answered", code == 0 and "pong" in out, out[-300:])
        check("no subscription: default_model, nothing to Anthropic", not a and bool(p) and all(x["json"].get("model") == "local/qwen3" for x in p),
              f"anthropic={len(a)} proxy={[x['json'].get('model') for x in p]}")
        # A -p run on a Claude model is answered by default_model and its output stays the reply alone:
        # ccp moves only sessions with a screen off Claude models (Claude Code's own /model).
        code, out = r.claude("--model", "claude-opus-5-5")
        check("no subscription: -p on a Claude model prints only the reply", code == 0 and out.strip() == "pong", out[-300:])
        r.claude(prompt="/usage", extra_env={"CCP_UNINSTALL": "1"})
        check("no subscription: uninstall takes the env back", r.settings() == r.base, r.settings())
        no_login = {"ANTHROPIC_AUTH_TOKEN": "ccp-no-subscription"}
        r.claude(prompt="/usage", extra_env=no_login)
        before = tuple(map(len, r.requests()))
        # A config typo, or a missing connection option, must never send the prompt upstream.
        config = Path(r.config)
        valid = config.read_text()
        config.write_text(valid + "invalid_key = true\n")
        code, out = r.claude("--model", "claude-sonnet-5-5")
        check("broken no-subscription settings: no request sent", code != 0 and "unknown setting" in out
              and tuple(map(len, r.requests())) == before, out[-300:])
        config.write_text(valid)
        settings = r.settings()
        del settings["pluginConfigs"]["ccp@cc-with-proxy"]["options"]["proxy_url"]
        Path(r.settings_path).write_text(json.dumps(settings))
        code, out = r.claude("--model", "claude-sonnet-5-5")
        check("missing proxy URL in no-subscription mode: no request sent", code != 0
              and "Configure the proxy URL" in out and tuple(map(len, r.requests())) == before, out[-300:])
        p = subprocess.run([os.path.join(ROOT, "install.sh"), "--uninstall"], cwd=r.tmp, env=r.env(),
                           capture_output=True, text=True, timeout=60)
        settings = r.settings()
        check("uninstall cleans managed settings with an unset proxy option", p.returncode == 0
              and "modelPicker" not in settings and "ANTHROPIC_AUTH_TOKEN" not in settings.get("env", {})
              and "ccp@cc-with-proxy" not in settings.get("enabledPlugins", {}), p.stdout + p.stderr)
    finally:
        r.stop()

    # 9. Auto mode's placeholder check model is refused by the mod, not sent anywhere.
    code, out, a, p, _ = scenario("no check model", "", "--model", "ccp/no-auto-mode-model-set-auto_mode_model-in-config.toml")
    check("no check model: refused", "auto mode has no safety-check model" in out and not p and not a, out[-300:])

    # 10. Broken settings: a proxy model's request is refused, not sent to Anthropic.
    code, out, a, p, _ = scenario("broken settings", "nope = 1\n", "--model", "local/qwen3")
    check("broken settings: refused", "unknown setting" in out and not p and not a, out[-300:])

    # 11. show_speed: each response's speed is measured for the status line; off by default.
    for on in (True, False):
        r = Run("show_speed = true\n" if on else "")
        try:
            log = os.path.join(r.tmp, "debug.log")
            code, out = r.claude("--model", "local/qwen3", "--debug-file", log)
            lines = [l for l in open(log, errors="replace") if "ccp speed: " in l] if os.path.exists(log) else []
            shown = any("local/qwen3 · " in l and " tok/s · ttft " in l for l in lines)
            check(f"show_speed {'on' if on else 'off'}", code == 0 and "pong" in out and shown == on, lines[-1:] or out[-200:])
        finally:
            r.stop()

    # 12. Message threads: a continuation is refused locally, and a successful
    # second request must include the original messages, not just the newest.
    def full_history(requests):
        if len(requests) != 2 or any('thread' in req['json'] for req in requests):
            return False

        def messages(req):
            for msg in req['json']['messages']:
                blocks = msg['content']
                if isinstance(blocks, str):
                    blocks = [{'type': 'text', 'text': blocks}]
                yield msg['role'], [{k: v for k, v in b.items() if k != 'cache_control'} for b in blocks]

        first, second = [list(messages(req)) for req in requests]
        return (len(first) == 2 and len(second) == 4 and second[:2] == first
                and {'type': 'text', 'text': 'Reply with one word'} in first[0][1]
                and [role for role, _ in second[2:]] == ['assistant', 'user'])

    for name, config, model, limit in (("proxy model", "", "local/tool", False),
                                       ("fallback", '[fallbacks]\n"claude-*" = ["local/tool"]\n', "claude-sonnet-5-5", True)):
        r = Run(config, limit=limit)
        try:
            live = {"CLAUDE_CODE_TETHER_LIVE": "1"}
            args = ("--model", model, "--dangerously-skip-permissions")
            code, out = r.claude(*args, extra_env=live)
            _, p = r.requests()
            refused = (code != 0 and 'Restart with' in out and len(p) == 1
                       and 'thread' not in p[0]['json'] and len(p[0]['json']['messages']) == 2)
            check(f"threads, {name}: continuation refused or full history sent",
                  refused or (code == 0 and full_history(p)), out[-300:])
            before = len(p)
            check(f"threads, {name}: turned off in settings.json",
                  r.settings().get("env", {}).get("CLAUDE_CODE_TETHER_LIVE") == "0", r.settings().get("env"))
            os.remove(os.path.join(r.proxy.log, "sent-tool"))
            code, out = r.claude(*args, extra_env=live)
            _, p = r.requests()
            check(f"threads, {name}: after a restart every request has the whole conversation",
                  code == 0 and full_history(p[before:]), out[-300:])
        finally:
            r.stop()

    print("ALL PASS" if not failures else f"{len(failures)} FAILED: {', '.join(failures)}")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
