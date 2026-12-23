# ccp for Claude Code

```text
/plugin install ccp --marketplace Chaitanya-Keyal/cc-with-proxy
```

Use `/model` to switch between Claude and models served by a proxy you choose. Configure the proxy URL and client key in the plugin's **Configure** dialog, then restart Claude Code. Use `/usage` to check the connection, `/fast` to toggle priority service on supported models, and `/fallback` to turn fallbacks off or on for the session. See the [configuration guide](https://github.com/Chaitanya-Keyal/cc-with-proxy#configure-routing) for optional settings.

## What leaves your machine

- The plugin requests `/v1/models` from your proxy at startup and when you open `/usage`. Claude Code stores the proxy key as a sensitive plugin option. The plugin sends it to the configured proxy, not to the model through a prompt.
- Model IDs with a prefix such as `local/` send the model request to that proxy. This can include previous turns, code, files, images, tool definitions, tool results and the session ID. Switching models does not clear the conversation. Your proxy and its upstreams set their own retention policies.
- Claude requests normally keep Claude Code's destination and login. Configured fallbacks can send that conversation automatically to another proxy provider or back to Claude, on a rate limit or a temporary proxy error. The plugin stores rate-limit pauses locally and skips a paused model until it is time to try it again. Without a subscription, the proxy handles all model requests. Proxy requests exclude Claude authentication headers, account metadata, Anthropic-only request fields (`thread`, `diagnostics`) and Anthropic's server-side review request (`safeguards` and its beta header). With `proxy_reviews_auto_mode = true` the review request goes to the proxy, whose reviewer then sees the conversation and tool calls.
- An optional `auto_mode_model` and its `auto_mode_fallbacks` can receive Claude Code's local safety checks, including tool inputs and conversation context. Backups are tried on rate limits, not on a denial or an invalid verdict. If the subscription is unavailable and no proxy checker is active, the plugin denies actions that require classification (with `proxy_reviews_auto_mode`, the proxy's verdict decides, and a check with no checker still fails). It does not issue approvals.
- `/usage` attempts to run `cswap codex list --json` locally, then `codex-profiles status --json` if that has no current limits. If installed, `cswap` may contact ChatGPT for the usage of each saved account, renew expired Codex logins and ask your proxy which account it uses, and `codex-profiles` may contact the account provider. The plugin displays plan and usage figures and does not save the command output or send it to your proxy.

## Local changes

The plugin reads optional settings from `~/.config/ccp/config.toml`. It updates `modelPicker` in Claude Code's user settings and tracks the generated list in plugin storage. It can set `CLAUDE_CODE_AUTO_MODE_MODEL` for a configured checker. No-subscription mode also sets a placeholder `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_DEFAULT_MODEL` and, unless `proxy_reviews_auto_mode` is on, `CLAUDE_CODE_AUTO_MODE_SERVER=0`. In that mode it runs `/model` to move a session off a Claude model, which saves the proxy model it picks as Claude Code's default. A temporary subscription limit does not enable no-subscription login settings.

Claude usage and reset information stay in plugin storage until replaced or removed. Under `~/.cache/ccp`, request logs contain up to 300 lines per session with model IDs, request paths, routing, timings and status, not request bodies. Startup prunes logs older than seven days and fast-mode and fallback markers older than thirty days. Claude Code also receives debug log entries.

Before uninstalling, close other sessions and run `CCP_UNINSTALL=1 claude -p /usage` to remove generated settings. Confirm cleanup, then uninstall the plugin through Claude Code. The optional configuration and cache are yours to keep or remove.

License: MIT.
