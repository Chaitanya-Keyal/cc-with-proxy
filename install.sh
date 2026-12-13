#!/usr/bin/env bash
# Install ccp (cc with proxy): Claude Code with every model your model proxy serves.
#
#   curl -fsSL --retry 4 --retry-all-errors https://raw.githubusercontent.com/Chaitanya-Keyal/cc-with-proxy/main/install.sh | bash
#
# Or from a clone: ./install.sh   (builds from source with cargo)
#
# Options:
#   --from-source   build with cargo even if a prebuilt binary exists
#   --version vX.Y.Z  install that release instead of the latest
#   --no-service    don't set up the systemd user service (ccp then starts the router itself)
#   --uninstall     remove ccp, ccp-router and the service (keeps ~/.config/ccp)
#
# Installs to ~/.local/bin (override with CCP_BIN_DIR). Asks for your proxy's URL and client key
# the first time; the key is stored in ~/.config/ccp/proxy-key (mode 600), never echoed.
set -euo pipefail

REPO="Chaitanya-Keyal/cc-with-proxy"
BIN_DIR="${CCP_BIN_DIR:-$HOME/.local/bin}"
CONF_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/ccp"
CMD_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/commands"   # Claude Code commands (/fast-gpt)
PLUGIN_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/ccp/plugin"   # ccp's Claude Code plugin (/fast-gpt)
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
FROM_SOURCE=0 VERSION="" SERVICE=1 UNINSTALL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --from-source) FROM_SOURCE=1 ;;
    --version) VERSION="${2:?--version needs a tag}"; shift ;;
    --no-service) SERVICE=0 ;;
    --uninstall) UNINSTALL=1 ;;
    -h|--help) sed -n '2,16p' "$0" 2>/dev/null || true; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

say() { printf '\033[1m%s\033[0m\n' "$*"; }
warn() { printf 'ccp install: %s\n' "$*" >&2; }
die() { warn "$*"; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }
has_systemd() { have systemctl && systemctl --user show-environment >/dev/null 2>&1; }
# Prompts read from the terminal, so `curl ... | bash` can still ask; without one, defaults apply.
has_tty() { { : </dev/tty; } 2>/dev/null; }
ask() { local v=""; if has_tty; then read -r -p "$1" v </dev/tty || true; fi; printf '%s' "${v:-$2}"; }

if [ "$UNINSTALL" = 1 ]; then
  # Only touch the service this install wrote (its unit runs this BIN_DIR's router): systemctl
  # always talks to the real user session, whatever folders were passed in.
  UNIT="$UNIT_DIR/ccp-router.service"
  if [ -f "$UNIT" ] && grep -qF "$BIN_DIR/ccp-router" "$UNIT"; then
    if has_systemd; then systemctl --user disable --now ccp-router 2>/dev/null || true; fi
    rm -f -- "$UNIT"
    if has_systemd; then systemctl --user daemon-reload || true; fi
  fi
  rm -f -- "$BIN_DIR/ccp" "$BIN_DIR/ccp-router"
  # The /fast-gpt command, only if it is still ccp's.
  if [ -f "$CMD_DIR/fast-gpt.md" ] && grep -qF "ccp-router fast" "$CMD_DIR/fast-gpt.md"; then rm -f -- "$CMD_DIR/fast-gpt.md"; fi
  rm -rf -- "$PLUGIN_DIR"
  say "Removed ccp. Your settings are still in $CONF_DIR (delete it yourself if you want)."
  exit 0
fi

for c in curl python3; do have "$c" || die "needs $c"; done
have claude || warn "Claude Code (claude) isn't on PATH; install it before running ccp"

WORK=$(mktemp -d)
trap 'rm -rf -- "$WORK"' EXIT
SRC=""   # folder holding ccp, examples/ and target/.../ccp-router

# 1. Get the files: this clone, a prebuilt release, or a source build.
HERE=$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)
if [ -n "$HERE" ] && [ -f "$HERE/Cargo.toml" ] && [ -f "$HERE/src/main.rs" ]; then
  have cargo || die "building from this clone needs Rust (https://rustup.rs)"
  say "Building from $HERE"
  (cd "$HERE" && cargo build --release --locked)
  SRC="$HERE"; ROUTER="$HERE/target/release/ccp-router"
else
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) TARGET=x86_64 ;;
    Linux-aarch64|Linux-arm64) TARGET=arm64 ;;
    *) TARGET="" ;;
  esac
  if [ "$FROM_SOURCE" = 0 ] && [ -n "$TARGET" ]; then
    if [ -z "$VERSION" ]; then
      VERSION=$(curl -fsSL --retry 4 --retry-all-errors "https://api.github.com/repos/$REPO/releases/latest" | python3 -c 'import json,sys; print(json.load(sys.stdin)["tag_name"])' 2>/dev/null || true)
    fi
  fi
  if [ "$FROM_SOURCE" = 0 ] && [ -n "$TARGET" ] && [ -n "$VERSION" ]; then
    NAME="ccp-linux-$TARGET.tar.gz"
    BASE="https://github.com/$REPO/releases/download/$VERSION"
    say "Downloading $NAME ($VERSION)"
    curl -fsSL --retry 4 --retry-all-errors -o "$WORK/$NAME" "$BASE/$NAME"
    curl -fsSL --retry 4 --retry-all-errors -o "$WORK/SHA256SUMS" "$BASE/SHA256SUMS"
    (cd "$WORK" && grep " $NAME\$" SHA256SUMS | sha256sum -c - >/dev/null) || die "checksum mismatch for $NAME"
    tar -xzf "$WORK/$NAME" -C "$WORK"
    SRC="$WORK/ccp-linux-$TARGET"; ROUTER="$SRC/ccp-router"
  else
    have cargo || die "no prebuilt binary for $(uname -s) $(uname -m); install Rust (https://rustup.rs) and run again"
    REF="${VERSION:-main}"
    say "Building $REF from source"
    curl -fsSL --retry 4 --retry-all-errors "https://github.com/$REPO/archive/$REF.tar.gz" | tar -xz -C "$WORK"
    SRC=$(echo "$WORK"/cc-with-proxy-*)
    (cd "$SRC" && cargo build --release --locked)
    ROUTER="$SRC/target/release/ccp-router"
  fi
fi

# 2. Install the binaries.
mkdir -p "$BIN_DIR"
install -m 755 "$ROUTER" "$BIN_DIR/ccp-router"
install -m 755 "$SRC/ccp" "$BIN_DIR/ccp"
say "Installed ccp and ccp-router in $BIN_DIR"
# ccp's plugin (/fast-gpt), which ccp loads. v0.2.0 had a prompt-file command instead: remove it.
if [ -f "$CMD_DIR/fast-gpt.md" ] && grep -qF "ccp-router fast" "$CMD_DIR/fast-gpt.md"; then rm -f -- "$CMD_DIR/fast-gpt.md"; fi
if [ -f "$SRC/plugin/.claude-plugin/plugin.json" ]; then
  rm -rf -- "$PLUGIN_DIR"
  mkdir -p "$PLUGIN_DIR"
  cp -R "$SRC/plugin/.claude-plugin" "$SRC/plugin/hooks" "$PLUGIN_DIR/"
  rm -rf -- "$PLUGIN_DIR/.claude-plugin/types"
fi

# 3. Settings, the first time only.
mkdir -p "$CONF_DIR"
install -m 644 "$SRC/examples/router.toml" "$CONF_DIR/router.example.toml"
if [ ! -f "$CONF_DIR/router.toml" ]; then
  URL=$(ask "Model proxy URL [http://127.0.0.1:8317]: " "http://127.0.0.1:8317")
  NO_SUB=""
  case "$(ask "Do you sign in to Claude Code with a Claude subscription (Pro, Max, Team)? [Y/n] " y)" in
    [nN]*)
      DEFAULT_MODEL=$(ask "Proxy model Claude Code uses by default and for background tasks (e.g. gpt/gpt-6): " "")
      AUTO_MODEL=$(ask "Proxy model for auto mode's safety check (Enter for none: auto mode then denies instead of approving): " "")
      NO_SUB="subscription = false
default_model = \"$DEFAULT_MODEL\"
${AUTO_MODEL:+auto_mode_model = \"$AUTO_MODEL\"}" ;;
  esac
  umask 077
  cat > "$CONF_DIR/router.toml" <<EOF
# ccp settings. Every option is explained in router.example.toml next to this file.
# Restart after edits: systemctl --user restart ccp-router (or just run ccp again without systemd).
proxy_url = "${URL%/}"
proxy_key_file = "$CONF_DIR/proxy-key"
on_limit = "deny"
$NO_SUB
EOF
  umask 022
  say "Wrote $CONF_DIR/router.toml"
fi
if [ ! -s "$CONF_DIR/proxy-key" ]; then
  KEY=""
  if has_tty; then read -r -s -p "Proxy client key (hidden; Enter to add it later): " KEY </dev/tty || true; echo; fi
  if [ -n "$KEY" ]; then
    (umask 077; printf '%s\n' "$KEY" > "$CONF_DIR/proxy-key")
    say "Saved the key in $CONF_DIR/proxy-key"
  else
    warn "no key yet: put your proxy client key in $CONF_DIR/proxy-key (chmod 600)"
  fi
  unset KEY
fi

# 4. Run the router.
DEFAULT_UNIT_DIR="$HOME/.config/systemd/user"
if [ "$SERVICE" = 1 ] && has_systemd && [ "$UNIT_DIR" != "$DEFAULT_UNIT_DIR" ]; then
  say "Custom XDG_CONFIG_HOME: skipped the systemd service; ccp starts ccp-router in the background"
elif [ "$SERVICE" = 1 ] && has_systemd; then
  mkdir -p "$UNIT_DIR"
  sed "s#%h/.local/bin/ccp-router#$BIN_DIR/ccp-router#" "$SRC/examples/ccp-router.service" > "$UNIT_DIR/ccp-router.service"
  systemctl --user daemon-reload
  if [ -s "$CONF_DIR/proxy-key" ]; then
    systemctl --user enable --now ccp-router >/dev/null 2>&1 && systemctl --user restart ccp-router
    say "ccp-router runs as a systemd user service"
  else
    systemctl --user enable ccp-router >/dev/null 2>&1
    say "ccp-router will start once the key is in place (systemctl --user start ccp-router)"
  fi
elif [ "$SERVICE" = 1 ]; then
  say "No systemd user session here: ccp starts ccp-router in the background when you run it"
else
  say "Skipped the systemd service: ccp starts ccp-router in the background when you run it"
fi

# 5. Check the proxy answers.
if [ -s "$CONF_DIR/proxy-key" ]; then
  if out=$("$BIN_DIR/ccp-router" picker "$WORK/picker.json" 2>&1); then
    say "Proxy OK: $out"
  else
    warn "couldn't read the proxy's model list: $out"
    warn "check proxy_url in $CONF_DIR/router.toml and the key, then run ccp"
  fi
fi

case ":$PATH:" in *":$BIN_DIR:"*) ;; *) warn "$BIN_DIR isn't on your PATH; add it to use ccp" ;; esac
say "Done. Run: ccp   (then /model to pick any model)"
