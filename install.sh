#!/usr/bin/env bash
# Optional convenience for a checkout or a shell without an open Claude Code session.
# Claude Code owns the install and the credentials. Never touch other programs or services.
set -euo pipefail

market=cc-with-proxy
plugin=ccp@$market
source=Chaitanya-Keyal/cc-with-proxy
if [[ -n ${BASH_SOURCE[0]:-} ]]; then
  here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
  if [[ -f $here/.claude-plugin/marketplace.json && -f $here/plugin/hooks/register.ts ]]; then
    source=$here
  fi
fi

case ${1:-} in
  --uninstall)
    # Stop if cleanup failed: removing the plugin first would lose its settings history.
    if result=$(CCP_UNINSTALL=1 claude -p --no-session-persistence /usage </dev/null); then
      case $result in
        *"Removed ccp's"*|*"Nothing of ccp's"*) printf '%s\n' "$result" ;;
        *) echo 'Could not confirm settings cleanup. Leaving the plugin installed.' >&2; exit 1 ;;
      esac
    else
      echo 'Settings cleanup failed. Leaving the plugin installed.' >&2
      exit 1
    fi
    claude plugin uninstall "$plugin"
    claude plugin marketplace remove "$market"
    exit ;;
  --version) source="Chaitanya-Keyal/cc-with-proxy#${2:?--version needs a tag}" ;;
  '') ;;
  *) echo 'Usage: install.sh [--version TAG | --uninstall]' >&2; exit 2 ;;
esac

claude plugin marketplace add "$source"
claude plugin install "$plugin"
printf '%s\n' 'In Claude Code, use /plugin to configure ccp with the proxy URL and client key.' \
  'Start a new session, then use /model and /usage.'
