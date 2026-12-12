#!/usr/bin/env bash
# ccp (cc with proxy): Claude Code with every model in /model.
#   - Plain Claude ids (claude-...) go to Anthropic untouched, with your own Claude login.
#   - Prefixed ids (<source>/<model>) go to your model proxy.
# Starts ccp-router if it isn't running (its systemd user service, or in the background). Arguments pass
# straight to claude.
set -euo pipefail

CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/ccp"
SETTINGS="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json"
mkdir -p "$CACHE"

addr=$(ccp-router addr)
up() { curl -s -m 1 -o /dev/null "http://$addr/_ccp/status"; }
wait_up() { for _ in $(seq 1 15); do up && return 0; sleep 0.2; done; return 1; }
if ! up; then
  # The systemd user service if there is one; if that doesn't answer, run the router ourselves.
  if systemctl --user cat ccp-router >/dev/null 2>&1; then
    systemctl --user start ccp-router 2>/dev/null || true
    wait_up || true
  fi
  if ! up; then
    nohup ccp-router serve >>"$CACHE/router.log" 2>&1 </dev/null &
    wait_up || { echo "ccp: ccp-router didn't start; see $CACHE/router.log" >&2; exit 1; }
  fi
fi

# Rebuild the /model list from the proxy; keep the last one if the proxy is unreachable.
if ! ccp-router picker "$CACHE/picker.json" >/dev/null 2>"$CACHE/picker.err"; then
  echo "ccp: couldn't refresh the model list ($(cat "$CACHE/picker.err")); using the last one" >&2
  [ -f "$CACHE/picker.json" ] || echo '{}' > "$CACHE/picker.json"
fi

# /model + Enter saves the pick to the shared settings.json, which plain `claude` also reads.
# Remember the saved model now and put it back on exit if a proxy model got saved meanwhile.
saved_model() { python3 -I -c 'import json,sys
try: print(json.load(open(sys.argv[1])).get("model") or "")
except Exception: print("")' "$SETTINGS"; }
before=$(saved_model)
restore() {
  local now; now=$(saved_model)
  case "$now" in
    */*) python3 -I - "$SETTINGS" "$before" <<'PY'
import json, os, sys, tempfile
path, before = sys.argv[1], sys.argv[2]
d = json.load(open(path))
if before and "/" not in before: d["model"] = before
else: d.pop("model", None)
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path))
with os.fdopen(fd, "w") as f: json.dump(d, f, indent=2); f.write("\n")
os.chmod(tmp, os.stat(path).st_mode & 0o777); os.replace(tmp, path)
PY
      echo "ccp: put plain claude's default model back (${before:-default}); '$now' was saved from ccp" >&2 ;;
  esac
}
trap restore EXIT

env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN \
  ANTHROPIC_BASE_URL="http://$addr" \
  claude --settings "$CACHE/picker.json" "$@"
