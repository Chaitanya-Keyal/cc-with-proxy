# cc-with-proxy

`ccp` is a Claude Code plugin. Run `claude` as usual and use `/model` to switch between your Claude subscription and models served by your proxy, even in the middle of a conversation. Your choice stays saved unless you switch for the session only.

You need Claude Code with mods (tested on 2.1.354) and a proxy that accepts Anthropic Messages requests at `/v1/messages` and lists models at `/v1/models`. Give every proxy model a prefixed ID such as `local/qwen3`. There's no separate launcher or local service to run.

## Install

In Claude Code:

```text
/plugin marketplace add Chaitanya-Keyal/cc-with-proxy
/plugin install ccp@cc-with-proxy
/plugin configure ccp@cc-with-proxy
```

Enter the proxy URL and its client key in **Configure**, not in the chat. Use HTTPS except for a trusted local proxy. Claude Code saves the key as a sensitive plugin option. Never give the proxy your Claude login.

Start a new `claude` session. `/usage` checks the proxy and refreshes `/model`. If you already maintain a custom `modelPicker` in user settings, back it up and remove that setting before letting ccp manage it. The plugin leaves a conflicting picker alone.

From a local checkout, `./install.sh` adds this directory as a marketplace and installs the plugin in place. Keep the checkout where it is. To update a GitHub install, use Claude Code's plugin manager. For a pinned release, add `#vX.Y.Z` to the repository name when adding the marketplace.

## Use it

| Command | What happens |
|---|---|
| `/model` | Claude models stay first. Proxy models follow, grouped by source. Enter saves a default; `s` switches for the session. |
| `/fast` | On Claude, the built-in command. On a proxy model, toggles priority service for models listed in `fast`. The hint follows the selected model. |
| `/fallback [on \| off]` | Turns [fallbacks](#ordered-rate-limit-fallbacks) off or on for this session. |
| `/usage` | Claude five-hour and weekly usage, optional ChatGPT limits, proxy status, fast mode, fallbacks and per-model medians when `show_speed` is on. Claude Code's own usage tab is under `/status`. |
| `claude -p 'hi' --model local/qwen3` | Run a proxy model from the shell. Append `:fast` to a supported ID to request priority service once. |

For ChatGPT usage, install [claudex-swap](https://github.com/NamanJindal121/claudex-swap) v0.2.0 or newer and run `cswap codex add` once. The plugin runs `cswap codex list --json` when you open `/usage`, or `codex-profiles status --json` if that gives nothing. It displays the plan and limits, not the account email. If claudex-swap v0.3.0 or newer is also set up with your proxy (through [cpa-plugin-account-switch](https://github.com/Chaitanya-Keyal/cpa-plugin-account-switch)), `/usage` shows which account the proxy uses, and that account's limits if it isn't the one on this computer. The plugin does not install packages.

### Subagents on proxy models

Subagents usually run on the main session's model, so with a proxy model selected, they generally use it too. Claude Code can't pick a proxy model for a single subagent call: the Agent tool's `model` option accepts only `sonnet`, `opus`, `haiku` and `fable`.

To run a subagent on a specific proxy model, define it with that model. An agent's `model` field accepts any ID that `--model` accepts. For example, `~/.claude/agents/reviewer.md`:

```markdown
---
name: reviewer
description: Reviews changes on a second model. Use when asked for a second-model review.
model: gpt/big
tools: Read, Grep, Glob
---
Review the changes you are given and report problems, most severe first.
```

Ask Claude to use the `reviewer` subagent, or start a new session if it isn't listed yet. Its requests go through the proxy with the same changes as other proxy requests.

## Configure routing

`~/.config/ccp/config.toml` is optional. See [the example](examples/config.toml) for the complete settings. Start a new session after editing it.

```toml
on_limit = "deny"
fast = ["gpt/gpt-6"]
max_tools = { "gpt/" = 128 }
keep_mcp = ["docs"]
```

- **Claude:** unprefixed models go to Claude Code's normal destination. `on_limit = "deny"` leaves a subscription limit intact. Set it to a proxy ID to retry the affected request there immediately and use that model until reset. `"api-key"` uses the same model under `api_prefix` and can incur API charges. A fallback sends the conversation to the proxy.
- **Proxy:** ccp removes Claude credentials, account metadata and Anthropic-specific safety-review fields, adds the proxy key and preserves the session ID for prompt caching. Deferred tools become available when referenced. Tool limits favor built-ins, previously used tools and then `keep_mcp` servers. ccp also sets `CLAUDE_CODE_TETHER_LIVE=0` in user settings, for Claude models too: with message threads on, Claude Code sends only the newest messages, and a proxy model would lose the conversation. If you set that variable yourself, ccp keeps your value and refuses such requests to the proxy.
- **Auto mode:** with `proxy_reviews_auto_mode = true` (below), the proxy reviews proxy models' tool calls. Otherwise, with a subscription, Claude Code's own classifier checks actions on Claude as usual. While Claude is rate-limited, the plugin sends those checks to `auto_mode_model`, then `auto_mode_fallbacks`; without a backup they fail and Claude Code denies the action. Without a subscription, `auto_mode_model` is the checker and actions needing a check are denied if it is unset. The chat fallback is never a checker. Set these only to models you trust with tool decisions and conversation context. Claude Code decides the verdict. Use Manual mode if checks are unavailable.
- **Speed:** `show_speed = true` adds each model response's speed to the status line, dim: output tokens per second over the whole response, and the time to its first token (ttft), for Claude and proxy models alike. Output tokens include hidden thinking. A subagent on another model gets its own reading, marked `(agent)`, until the next prompt. `/usage` shows median tok/s, median ttft and response count for each model, including subagent responses. Readings stay in memory and start over on restart or plugin reload.
- **Picker:** `picker.sources`, `picker.tiers`, `picker.hide` and `picker.extra` control ordering, labels, model behavior and visibility. Unprefixed proxy IDs are skipped. Claude Code can hide IDs containing `claude-fable` on plans without Fable; give them a different alias on the proxy.

For [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI), set a prefix on each upstream and enable `routing.force-model-prefix`. `display_name` supplies the picker label. `speed: "fast"` requests OpenAI's priority tier, which can consume your plan faster.

### Ordered rate-limit fallbacks

To try more than one model or go from a proxy back to Claude, add a `[fallbacks]` table after the top-level settings:

```toml
[fallbacks]
"claude-*" = ["gpt/gpt-6", "local/qwen3"]
"gpt/*" = ["claude-opus-5-5", "local/qwen3"]
"local/*" = ["gpt/gpt-6", "claude-sonnet-5-5"]
```

Only the starting model's rule runs. An exact ID wins over the longest matching prefix. A matching rule replaces `on_limit`; an empty list disables fallback for that pattern. Without a subscription, Claude destinations are skipped. Auto-mode checks never use these lists.

A subscription rejection or a proxy HTTP 429 advances to the next destination. So does a temporary proxy error (HTTP 500, 502, 503, 504 or 529), but only for that request: it starts no cooldown. A proxy 429 pauses only that model, in every session. The pause lasts a minute, or less if `Retry-After` or a reset timestamp says so. Then the next request tries the model again and falls back if it is still limited, so it returns by itself after a reset or an account switch on the proxy. With no fallback, nothing is held back: you see the proxy's own error. All Claude models share the subscription's limit and wait for its reset. A pinned notice below the prompt names the selected model, the fallback and when the model is tried again. `/usage` shows chat and auto-mode routes separately, followed by the paused models. Your saved pick doesn't change.

To stay on the selected model, run `/fallback off`: from the next request on, subagents included, you see its own limit or error instead. This covers `[fallbacks]` and `on_limit`, not auto-mode checks. It applies to this session only and survives a resume; `/fallback on` or a new session, including after `/clear`, brings fallbacks back.

Every destination can receive the full conversation and can incur charges. Choose trusted providers. Other errors and failed streams do not trigger a switch.

### Auto-mode checker backups

Set `auto_mode_fallbacks` alongside `auto_mode_model`, before any TOML tables:

```toml
auto_mode_model = "gpt/checker"
auto_mode_fallbacks = ["local/checker"]
```

With a subscription, checks run on Claude first, then `gpt/checker`, then `local/checker`. Without one, they start at `auto_mode_model` and Claude entries are skipped. The plugin skips paused models and tries the next checker on a rate-limit response. A Claude throttle that doesn't exhaust the subscription pauses only the checker, not chat. Only the first model of each prefix is used. This list never applies to chat, and an invalid verdict does not trigger another attempt. Claude Code still decides whether to allow the action. Every listed checker may receive tool inputs and conversation context.

### Proxy-side auto-mode review

Claude subscription models use Anthropic's own review. For proxy models, enable this option **only after your proxy returns `safeguard_results`**. Claude Code's local classifier fallback ends February 16, 2027.

```toml
proxy_reviews_auto_mode = true
```

ccp forwards `safeguards` and its beta header to the proxy and, when available, identifies the session's scratchpad. This does not grant blanket access to `/tmp`. Without a subscription, ccp also stops disabling server-side review. `auto_mode_model` and its fallbacks apply only when Claude Code runs its own classifier.

#### Setting it up on CLIProxyAPI

The [Auto Mode Review plugin](https://github.com/lrussell887/cpa-plugin-auto-mode-review) asks a model served by CLIProxyAPI to review tool calls. The [ccp fork](https://github.com/Chaitanya-Keyal/cpa-plugin-auto-mode-review#review-policy) adds:

- A compact policy based on Claude Code's auto-mode defaults, not Anthropic's classifier. Omit `classifier_prompt` to use it.
- `classifier_fallback_models` for reviewer failures across models, beyond CLIProxyAPI's credential retries.
- `unreviewed_tools` to skip calls whose verdict Claude Code ignores. A read-only reply using just `Read` needs no reviewer request. Set `unreviewed_tools: []` to review every tool.
- One reviewer at a time, with 90 seconds in total for a review by default, and system notices in the conversation marked as not the user's words.

Choose a fast reviewer: shell commands, edits, web searches and subagents can wait for a verdict. **Every reviewer, including backups, may receive conversation history and tool inputs.**

1. Get the plugin as a shared library for your proxy's platform. For the fork features above, download a prebuilt file for Linux, macOS or Windows from the [fork's releases](https://github.com/Chaitanya-Keyal/cpa-plugin-auto-mode-review/releases), not an upstream binary. Or build it from the fork: `go build -buildmode=c-shared -o auto-mode-review.so .` (`make` does the same). Its `go.mod` pins the CLIProxyAPI SDK version, so pick the release or source that matches your proxy, and update it when you upgrade the proxy. A plugin runs inside the proxy with every upstream key, so read the source before loading it.
2. Put the file in a folder the proxy reads, and enable it in the proxy's `config.yaml`:

   ```yaml
   plugins:
     enabled: true
     dir: "/plugins"
     configs:
       auto-mode-review:
         enabled: true
         classifier_model: "gpt/checker"
         classifier_fallback_models: ["local/checker"]   # fork only
   ```

   Pick reviewers whose providers may see your conversations. Put backups on a different provider from `classifier_model`, so one rate limit doesn't stop both.
3. In Docker, mount the folder read-only (`./plugins:/plugins:ro`). CLIProxyAPI copies each plugin into `/tmp/cliproxy-pluginhost` and loads it from there. If `/tmp` is a `noexec` tmpfs, as in hardened Compose files, loading fails with `failed to map segment from shared object`. Give only that folder its own tmpfs, owned by the proxy's user, so `/tmp` stays `noexec`:

   ```yaml
   tmpfs: ["/tmp", "/tmp/cliproxy-pluginhost:exec,mode=0700,uid=<proxy uid>,gid=<proxy uid>,size=64m"]
   ```

4. Confirm `plugin registered plugin_id=auto-mode-review` in the proxy log. Then enable `proxy_reviews_auto_mode` in ccp and restart Claude Code. If required calls stall or fail, check the proxy log for `auto mode reviewer` errors and verify reviewer availability.

## Without a Claude subscription

Configure the plugin and create `~/.config/ccp/config.toml` with your own proxy model ID:

```toml
subscription = false
default_model = "local/qwen3"
# auto_mode_model = "local/checker"
```

If the first launch asks for a login, run `ANTHROPIC_AUTH_TOKEN=ccp-no-subscription claude -p /usage` once after configuring the plugin. This is a placeholder, not a credential. Restart `claude` to apply the plugin's startup settings. Only proxy rows appear; requests for built-in models, including background tasks, use `default_model`. A session that starts on a Claude model, or is switched onto one by you or a resume (not by Claude Code's own fallbacks), is moved to a proxy model with Claude Code's own `/model`: your saved proxy model, else `default_model`. The header and status line then name where requests go, and `/model` saves that model as your default. A plain `claude -p` run is left as is, so its output stays the reply. If the routing config is invalid or proxy credentials are missing, model requests in no-subscription mode fail locally.

Claude Code has announced the end of its built-in local safety checker by February 16, 2027. Actions that need a check may then require a person or be refused.

## Data and removal

Read [what the plugin sends and stores](plugin/README.md) before choosing a proxy. Organization-managed Claude Code installations, including Team and Enterprise, can prevent mods from seeing model requests. This is an independent plugin, not an Anthropic integration.

To remove the plugin, close other sessions first. From a checkout use `./install.sh --uninstall`, or run these commands in order while the plugin is still enabled:

```sh
CCP_UNINSTALL=1 claude -p /usage
claude plugin uninstall ccp@cc-with-proxy
claude plugin marketplace remove cc-with-proxy
```

Confirm the first command reports cleanup before continuing. It removes the generated picker if unchanged, a saved model from that picker and unchanged environment entries the plugin managed. The optional TOML file and local cache remain. If you previously used a different installation, copy only the options shown in the example. This installer does not remove other programs, stop services or import key files.

## Development

```sh
node --test tests/
claude plugin validate plugin
claude plugin validate .
python3 tests/e2e.py
```

The integration tests install the local marketplace into temporary profiles and exercise the real CLI against fake upstreams. Python and Node are test tools, not plugin runtime dependencies.

[MIT license](LICENSE)
