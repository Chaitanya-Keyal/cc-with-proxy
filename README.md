# cc-with-proxy

`ccp` is Claude Code with every model you have in `/model`: your Claude subscription, plus anything a
model proxy such as [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) serves (a ChatGPT
plan, Azure, an Anthropic API key, OpenAI-compatible gateways, local models). Switch between them in
the middle of a conversation.

```
Claude Code ──> ccp-router (localhost) ──┬─ claude-* ids ──> api.anthropic.com   (your own login, unchanged)
                                         └─ <source>/<id> ─> your model proxy    (proxy key only)
```

- **Subscription Claude passes through untouched.** Requests for plain Claude ids go to Anthropic
  with the same path, headers and body bytes Claude Code sent; only `Host` and hop-by-hop headers
  differ. That is the LLM-gateway flow Anthropic documents for Claude Code. The router stores nothing.
- **Everything else goes to your proxy.** For prefixed ids like `gpt/gpt-6` the router removes your
  Claude token, Anthropic's safety-review request (`safeguards` and its beta) and `metadata`, and
  adds the proxy's client key.
- **The picker is built from the proxy.** `ccp` asks the proxy for its model list on every start and
  writes Claude Code's `modelPicker` setting, grouped and labelled by source. Anthropic's own rows
  stay first. Add or remove a model on the proxy and it shows up in `/model` next time.

## What it handles

| | |
|---|---|
| Subscription limit | `on_limit`: `deny` (default, nothing changes), `api-key` (same model as `api/claude-…` on the proxy), or any proxy model. Switches back at the reset time Anthropic sends. |
| Long tool lists | Claude Code sends every MCP tool to models it doesn't know (often hundreds). OpenAI-style APIs take at most 128, so `max_tools` trims per prefix: Claude Code's own tools first, then tools already used, then the MCP servers in `keep_mcp`. |
| Fast mode | Claude Code's `/fast` is Anthropic-only, so ccp's plugin (which `ccp` loads) adds `/fast-gpt`: it runs locally, not through the model, and switches Fast mode on or off for the current session. In that session, models listed in `fast` go out with `speed: "fast"`, which CLIProxyAPI turns into OpenAI's priority tier (Codex's Fast mode). For one scripted run, add `:fast` to the model id: `ccp -p … --model gpt/gpt-6:fast`. |
| Deferred tools | Tools sent with `defer_loading` are dropped until the model finds them; `tool_reference` blocks become plain text, since only Anthropic expands them. |
| Your default model | `/model` + Enter saves the pick for plain `claude` too. `ccp` puts the old default back on exit if a proxy model was saved. Press `s` in the picker to switch for the session only. |
| Terminals and resuming | `ccp` hands its process over to `claude`, so tmux and similar tools see `claude` running. Sessions get `CCP=1` in their environment, so a tool that resumes them later can use `ccp --resume`, not `claude --resume`. |
| Auto mode | Claude turns get Anthropic's server-side check. Other models fall back to Claude Code's own check (a Sonnet call on your subscription) while Anthropic still offers it; after that, risky actions ask first. |
| No Claude subscription | `subscription = false`: Anthropic's own models leave `/model` and Claude Code runs with no login. See below. |

## Without a Claude subscription

Set `subscription = false` in `router.toml` (the installer asks). Then:

- `/model` shows only your proxy's models, and Claude Code starts without a Claude login.
- `default_model` is the proxy model Claude Code uses wherever it would pick a Claude model itself:
  the model a new session starts on, background tasks such as titles, and subagents.
- `auto_mode_model` is the proxy model that runs auto mode's safety check, which decides whether an
  action can run without asking you. Pick a capable model: a weak one lets through actions Claude's
  check would block. Without one, auto mode denies each action it checks instead of running it; use
  Manual or Accept edits mode.
- Anthropic's server-side review is off (it needs a Claude login). Claude Code warns that its own
  check, the one `auto_mode_model` runs, is going away:

  > Auto mode's built-in safety check ends by February 16, 2027. After that,
  > CLAUDE_CODE_AUTO_MODE_SERVER=0 won't work, and the server's check will judge each action that
  > needs a check. To avoid that check for most actions, use Manual or Accept edits mode. If that
  > check isn't available here, actions that need a check won't run.

## Rules it keeps

- Your Claude login only ever goes to Anthropic, unchanged, from your own unmodified Claude Code.
  Don't put a Claude subscription login inside a proxy: storing or relaying claude.ai tokens is
  what Anthropic's terms forbid.
- No faked safety review: other models' output is never sent to Anthropic as if it were Claude's.
- Anthropic doesn't support non-Claude models behind a gateway. If a Claude Code update breaks that
  part, plain `claude` still works.

## Install

Linux (x86_64 or ARM). Needs Claude Code, `curl` and `python3`.

```sh
curl -fsSL https://raw.githubusercontent.com/Chaitanya-Keyal/cc-with-proxy/main/install.sh | bash
```

It downloads the latest release (checksum-verified), installs `ccp` and `ccp-router` to
`~/.local/bin`, asks for your proxy's URL and client key (the key is stored in
`~/.config/ccp/proxy-key`, mode 600), sets up a systemd user service where there is one, and checks
the proxy answers. Without systemd, `ccp` starts the router itself. Then:

```sh
ccp            # any claude arguments work: ccp -p "hi" --model gpt/gpt-6
```

Options: `--from-source` (build with cargo), `--version vX.Y.Z`, `--no-service`, `--uninstall`
(keeps `~/.config/ccp`). From a clone, `./install.sh` builds that checkout.

`~/.config/ccp/router.example.toml` explains every setting. With no picker settings, every prefixed
model shows under its prefix and behaves like Sonnet in Claude Code (Claude ids behave as themselves).

## The proxy side

Any proxy that speaks Anthropic's Messages API (`/v1/messages`, and `/v1/models` with
`display_name`) works. With CLIProxyAPI:

- give every upstream a `prefix` and set `routing.force-model-prefix: true`, so ids are
  `<source>/<model>` and never clash (for an OAuth login such as a ChatGPT plan, put `"prefix"` in
  its saved login file);
- set `upstream.claude.disable-cloaking-model-list: true` (plain ids in the model list) and
  `disable-claude-cloak-mode: true` (API-key Claude goes out as normal API calls);
- `display-name` on each model becomes the picker label;
- per-model `thinking.levels` clamps effort for upstreams that reject some levels;
- `oauth.excluded-models` hides a login's older models.

## Gotchas

- **Claude Code hides Fable rows on plans without Fable**, matching any id containing
  `claude-fable`, whatever `behavesAs` says. Give API-key Fable another alias on the proxy (for
  example `api/fable-5-2`); `ccp-router picker` warns when it sees one.
- **Ids without a prefix are left out of the picker**: the router would send them to Anthropic.
- **Other clients of the same proxy** (OpenCode's openai-compatible provider, agents with a fixed
  model list) don't read `/v1/models` themselves. Sync their lists from the proxy when it changes.

## Tests

```sh
cargo test                                     # routing, body rewrites, tool trimming, picker
python3 tests/e2e.py target/release/ccp-router # against fake upstreams: byte-identical passthrough,
                                               # no Claude token on the proxy route, on_limit
```

## Licence

MIT
