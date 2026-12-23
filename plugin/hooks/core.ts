// ccp's rules, free of Claude Code's mod API so they can be tested with plain Node. register.ts
// applies them to Claude Code's own model requests and settings.

export type PickerSource = { prefix: string; label: string; description?: string }
export type PickerTier = { pattern: string; behaves_as: string }
export type PickerExtra = { model: string; label: string; description?: string }
export type Picker = {
  sources: PickerSource[]
  tiers: PickerTier[]
  default_behaves_as: string
  extra: PickerExtra[]
  hide: string[]
}

/** The plugin's settings: the proxy from its options, the rest from ~/.config/ccp/config.toml (optional). */
export type Config = {
  proxy_url: string
  subscription: boolean
  default_model: string
  auto_mode_model: string
  auto_mode_fallbacks: string[]
  on_limit: string
  fallbacks: Record<string, string[]>
  api_prefix: string
  max_tools: Record<string, number>
  keep_mcp: string[]
  fast: string[]
  /** Add each model response's tokens per second and time to first token (ttft) to the status line. */
  show_speed: boolean
  /**
   * The proxy answers auto mode's review of proxy models' tool calls (a reviewer in front of
   * them, such as CLIProxyAPI's auto-mode-review plugin): requests to the proxy keep the review
   * request, and without a subscription Claude Code asks for it.
   */
  proxy_reviews_auto_mode: boolean
  picker: Picker
  /** Where ccp keeps its files (fast-mode and fallback markers, request logs): ~/.cache/ccp. */
  state_dir: string
}

/** Check model ccp gives auto mode when none is set: the mod refuses it, so checks fail closed. */
export const NO_CHECK_MODEL = 'ccp/no-auto-mode-model-set-auto_mode_model-in-config.toml'
export const FAST_SUFFIX = ':fast'

export function glob(pattern: string, s: string): boolean {
  return pattern.endsWith('*') ? s.startsWith(pattern.slice(0, -1)) : pattern === s
}

/** Stands for whichever Claude model Claude Code's own classifier picks. */
export const CLAUDE_CHECKER = 'Claude'

/**
 * The first auto-mode checker. With a subscription, Claude Code's own classifier on Claude
 * (backed by `auto_mode_model` and its fallbacks during a limit); without one, only an
 * explicitly selected proxy.
 */
export function checkModel(cfg: Config): string {
  if (cfg.subscription) return CLAUDE_CHECKER
  return cfg.auto_mode_model.includes('/') ? cfg.auto_mode_model : NO_CHECK_MODEL
}

/** Whether a request made while judging is the classifier's call to `checker`. */
export function isCheckerModel(checker: string, model: string | undefined): model is string {
  if (!checker || !model) return false
  return checker === CLAUDE_CHECKER ? provider(model) === 'Claude' : model === checker
}

/** Where a request goes: `null` for Anthropic, else the proxy model id. */
export function decide(cfg: Config, model: string | undefined, paused: boolean, judging = false): string | null {
  if (model && model.includes('/')) return model
  // A check that itself hits a limit must not be retried as ordinary chat. The
  // request class is redacted, so don't redirect unrelated concurrent calls either.
  if (model && judging && (!cfg.subscription || paused)) return NO_CHECK_MODEL
  if (!cfg.subscription && model) return cfg.default_model
  if (!model || !paused) return null
  if (cfg.on_limit === 'deny' || cfg.on_limit === '') return null
  if (cfg.on_limit === 'api-key') return cfg.api_prefix + model
  return cfg.on_limit
}

/** Who serves a model: its prefix, or Claude for the unprefixed subscription. */
export function provider(model: string): string {
  return model.includes('/') ? model.slice(0, model.indexOf('/') + 1) : 'Claude'
}

/** What a rate limit pauses: one proxy model (`:fast` is the same one), or the whole Claude subscription. */
export function quotaPool(model: string): string {
  if (provider(model) === 'Claude') return 'Claude'
  return model.endsWith(FAST_SUFFIX) ? model.slice(0, -FAST_SUFFIX.length) : model
}

/**
 * Without a subscription a session can't run on a Claude model: the proxy model to switch it to
 * (the saved pick when it's a proxy model, else default_model), or undefined when it's fine as is.
 */
export function proxySessionModel(cfg: Config, current: string | undefined, saved: unknown): string | undefined {
  if (cfg.subscription || !current || provider(current) !== 'Claude') return undefined
  return typeof saved === 'string' && provider(saved) !== 'Claude' ? saved : cfg.default_model
}

/**
 * Resolve only the starting model's rule. Never recursively expand a fallback's own rules.
 * With `fallbacks` false (/fallback off) the starting model is the whole chain.
 */
export function routeChain(cfg: Config, model: string, fallbacks = true): string[] {
  const primary = decide(cfg, model, false) ?? model
  if (primary === NO_CHECK_MODEL || !fallbacks) return [primary]
  const id = primary.endsWith(FAST_SUFFIX) ? primary.slice(0, -FAST_SUFFIX.length) : primary
  const pattern = Object.keys(cfg.fallbacks).filter(k => glob(k, id))
    .sort((a, b) => Number(b === id) - Number(a === id) || b.length - a.length)[0]
  const legacy = provider(primary) === 'Claude' ? decide(cfg, primary, true) : null
  const targets = pattern ? cfg.fallbacks[pattern] ?? [] : legacy ? [legacy] : []
  const chain = [primary]
  const seen = new Set([quotaPool(primary)])
  for (const target of targets) {
    const pool = quotaPool(target)
    if (seen.has(pool) || (!cfg.subscription && pool === 'Claude')) continue
    seen.add(pool)
    chain.push(target)
  }
  return chain
}

/**
 * Independent checker chain; never re-use a chat route or an unavailable subscription.
 * A Claude first checker is backed by `auto_mode_model`, then `auto_mode_fallbacks`.
 */
export function checkerChain(cfg: Config, primary: string): string[] {
  const seen = new Set<string>()
  return [primary, cfg.auto_mode_model, ...cfg.auto_mode_fallbacks].filter(id => {
    if (!id || id === NO_CHECK_MODEL) return false
    const pool = provider(id)
    if ((!cfg.subscription && pool === 'Claude') || seen.has(pool)) return false
    seen.add(pool)
    return true
  })
}

/** A proxy 429 may carry Retry-After in seconds or as an HTTP date. */
export function proxyReset(headers: Record<string, string>, now: number): number {
  const after = headers['retry-after']?.trim() ?? ''
  const retry = /^\d+(\.\d+)?$/.test(after) ? now + Number(after) : Date.parse(after) / 1000
  if (Number.isFinite(retry) && retry > now) return Math.ceil(retry)
  const reset = Number(headers['x-ratelimit-reset'] ?? headers['anthropic-ratelimit-unified-reset'])
  if (Number.isFinite(reset) && reset > now && reset < 1e11) return Math.ceil(reset)
  return now + 60
}

/** When to try a rate-limited proxy model again: within a minute, as the proxy may switch accounts long before the reset. */
export function proxyRetry(headers: Record<string, string>, now: number): number {
  return Math.min(proxyReset(headers, now), now + 60)
}

/** Whether Fast mode applies to a proxy model id: a `:fast` id always; a listed one when the session has it on. */
export function isFast(cfg: Config, target: string, sessionFast: boolean): boolean {
  if (target.endsWith(FAST_SUFFIX)) return true
  return sessionFast && cfg.fast.some(f => glob(f, target))
}

/**
 * anthropic-beta values that only make sense on Anthropic with a claude.ai login are dropped, and
 * auto mode's review beta unless the proxy answers the review (`review`).
 */
export function filterBeta(v: string, review = false): string {
  return v
    .split(',')
    .map(s => s.trim())
    .filter(b => b && !b.startsWith('oauth-') && (review || !b.startsWith('dangerous-tool-use')))
    .join(',')
}

const DROP_HEADERS = new Set(['authorization', 'x-api-key', 'cookie', 'anthropic-beta', 'content-length', 'host'])

/**
 * Headers for the proxy: Claude Code's, without its credentials, with the proxy's key and the
 * session id (CLIProxyAPI keys ChatGPT's prompt cache on it; Claude Code only sends it to gateways).
 */
export function proxyHeaders(headers: Record<string, string>, key: string, sessionId = '', review = false): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    const name = k.toLowerCase()
    if (name === 'anthropic-beta') {
      const kept = filterBeta(v, review)
      if (kept) out[name] = kept
    } else if (!DROP_HEADERS.has(name)) {
      out[k] = v
    }
  }
  out['x-api-key'] = key
  if (sessionId && !Object.keys(out).some(k => k.toLowerCase() === 'x-claude-code-session-id')) out['x-claude-code-session-id'] = sessionId
  return out
}

type Obj = Record<string, any>

// Only use the engine's path. Paths in a prompt, tool call or transcript are not authoritative.
// Keep this descriptive: the reviewer still checks the entire call, including other effects.
function withScratchpad(safeguards: unknown[], path: string) {
  return safeguards.map((entry: any) => {
    if (entry?.type !== 'dangerous_tool_use') return entry
    const context = entry.classifier_context
    const mode = context?.auto_mode ?? {}
    const environment = mode.environment ?? []
    if (!context || typeof context !== 'object' || Array.isArray(context) ||
        typeof mode !== 'object' || Array.isArray(mode) || !Array.isArray(environment)) return entry
    const note = `Claude Code's private scratchpad for this session is ${JSON.stringify(path)}. ` +
      `Routine temporary file reads and writes confined to this directory are in scope, even outside the project. ` +
      `This does not cover paths escaping it, other sessions, or any other effects of the command.`
    return { ...entry, classifier_context: { ...context, auto_mode: { ...mode, environment: [...environment, note] } } }
  })
}

/** Whether a request holds only the messages since the last one, the rest being in a thread at Anthropic. */
export const continuesThread = (body: any): boolean =>
  body?.thread?.type === 'continue' || typeof body?.thread?.previous_message_id === 'string'

/**
 * Body for the proxy: the proxy model, no safety-review request (unless the proxy answers it), no account metadata, no
 * Anthropic-only continuation fields (`thread`, `diagnostics`), deferred tools resolved the way
 * Anthropic's server would, and the tool list cut to a provider's limit. `speed: "fast"` goes
 * out only when `fast` says so, never because Claude Code sent it.
 */
export function proxyBody(body: Obj, target: string, cfg: Config, fast: boolean, log?: (s: string) => void, scratchpadDir?: string): Obj {
  const o: Obj = { ...body }
  if (!cfg.proxy_reviews_auto_mode) delete o.safeguards
  else if (scratchpadDir && Array.isArray(o.safeguards)) o.safeguards = withScratchpad(o.safeguards, scratchpadDir)
  delete o.metadata
  delete o.thread
  delete o.diagnostics
  delete o.speed
  const model = target.endsWith(FAST_SUFFIX) ? target.slice(0, -FAST_SUFFIX.length) : target
  if (fast) o.speed = 'fast'
  o.model = model
  const used = resolveDeferredTools(o)
  const limits = Object.entries(cfg.max_tools).filter(([p]) => model.startsWith(p)).map(([, n]) => n)
  if (limits.length) trimTools(o, Math.min(...limits), used, cfg.keep_mcp, log)
  return o
}

/**
 * Claude Code sends most MCP tools with `defer_loading: true`; the model finds them with its
 * ToolSearch tool, and Anthropic's server expands the `tool_reference` blocks in the result. Other
 * providers know neither (and OpenAI-style APIs take at most 128 tools), so: drop the deferred tools
 * nobody has asked for yet, keep the ones a `tool_reference` or earlier `tool_use` names (without
 * the flag), and turn each `tool_reference` into a short text block. Returns the tool names in use.
 */
export function resolveDeferredTools(o: Obj): Set<string> {
  const wanted = new Set<string>()
  if (Array.isArray(o.messages)) {
    o.messages = o.messages.map((m: Obj) => {
      if (!m || !Array.isArray(m.content)) return m
      const content = m.content.map((block: Obj) => {
        if (block?.type === 'tool_use' && typeof block.name === 'string') wanted.add(block.name)
        if (!block || !Array.isArray(block.content)) return block
        const inner = block.content.map((c: Obj) => {
          if (c?.type !== 'tool_reference') return c
          const name = typeof c.tool_name === 'string' ? c.tool_name : ''
          wanted.add(name)
          return { type: 'text', text: `Tool ${name} is now available.` }
        })
        return { ...block, content: inner }
      })
      return { ...m, content }
    })
  }
  if (Array.isArray(o.tools)) {
    o.tools = o.tools
      .filter((t: Obj) => t?.defer_loading !== true || wanted.has(t.name))
      .map((t: Obj) => {
        if (t?.defer_loading !== true) return t
        const { defer_loading, ...rest } = t
        return rest
      })
  }
  return wanted
}

/**
 * Cut the tool list to `max` for providers with a limit. Order of preference: Claude Code's own
 * tools, tools already used in this conversation, MCP servers listed in `keep_mcp` (in that order),
 * then the rest as Claude Code sent them.
 */
export function trimTools(o: Obj, max: number, used: Set<string>, keepMcp: string[], log?: (s: string) => void): void {
  if (!Array.isArray(o.tools) || o.tools.length <= max) return
  const rank = (t: Obj): [number, number] => {
    const name: string = typeof t?.name === 'string' ? t.name : ''
    if (!name.startsWith('mcp__')) return [0, 0]
    if (used.has(name)) return [1, 0]
    const server = name.slice('mcp__'.length).split('__')[0] ?? ''
    const i = keepMcp.indexOf(server)
    return i >= 0 ? [2, i] : [3, 0]
  }
  const total = o.tools.length
  const indexed = o.tools.map((t: Obj, i: number) => ({ t, i, r: rank(t) }))
  indexed.sort((a: any, b: any) => a.r[0] - b.r[0] || a.r[1] - b.r[1] || a.i - b.i)
  const kept = indexed.slice(0, max).sort((a: any, b: any) => a.i - b.i)
  o.tools = kept.map((x: any) => x.t)
  log?.(`sent ${max} of ${total} tools (provider limit); built-in tools kept first`)
}

/**
 * Read Anthropic's answer for the subscription limit. Returns the unix time it resets when the
 * limit was just reached, `0` when the answer shows the subscription works, `null` otherwise.
 */
export function limitFrom(status: number, headers: Record<string, string>, now: number): number | null {
  const h = (n: string) => headers[n] ?? headers[n.toLowerCase()]
  if (status === 429 && h('anthropic-ratelimit-unified-status') === 'rejected') {
    const reset = parseInt(h('anthropic-ratelimit-unified-reset') ?? '', 10)
    return Number.isFinite(reset) && reset > now ? reset : now + 15 * 60
  }
  return status >= 200 && status < 300 ? 0 : null
}

/** An Anthropic-style error answer, for requests the mod refuses itself. */
export function errorResponse(status: number, message: string) {
  return {
    status,
    ok: false,
    headers: { 'content-type': 'application/json' },
    text: JSON.stringify({ type: 'error', error: { type: 'api_error', message: `ccp: ${message}` } }),
  }
}

/** "4h44m", "6d7h", "12m" until a unix time. */
export function until(resetUnix: number, nowUnix: number): string {
  const m = Math.max(0, Math.round((resetUnix - nowUnix) / 60))
  if (m >= 1440) return `${Math.floor(m / 1440)}d${Math.floor((m % 1440) / 60)}h`
  if (m >= 60) return `${Math.floor(m / 60)}h${m % 60}m`
  return `${m}m`
}

export type ClaudeLimits = { at: number; five_hour?: { used: number; reset: number }; seven_day?: { used: number; reset: number } }

/** The subscription's 5-hour and weekly use, from the headers on any Anthropic reply; null when absent. */
export function claudeLimitsFrom(headers: Record<string, string>, now: number): ClaudeLimits | null {
  const window = (w: string) => {
    const used = parseFloat(headers[`anthropic-ratelimit-unified-${w}-utilization`] ?? '')
    const reset = parseInt(headers[`anthropic-ratelimit-unified-${w}-reset`] ?? '', 10)
    return Number.isFinite(used) && Number.isFinite(reset) ? { used: used * 100, reset } : undefined
  }
  const five_hour = window('5h')
  const seven_day = window('7d')
  return five_hour || seven_day ? { at: now, five_hour, seven_day } : null
}

export type Limit = { name: string; used: number; reset?: number }
export type ChatgptLimits = { plan?: string; signIn?: string; limits?: Limit[]; note?: string }

/**
 * An account row of `cswap codex list --json`. Older versions report only `usage.state` and
 * `usage.windows`; everything else is optional. `note` says why numbers are old or missing.
 */
export function codexLimitsFrom(account: any, now: number): ChatgptLimits {
  const { state } = account.usage
  const ok = state === 'ok'
  const reading = ok ? account.usage : account.lastGoodUsage
  const failure = state === 'unavailable' ? account.usageError ?? state : state
  // Codex renews only the login in use here; cswap renews the others itself.
  const other = account.active === false
  const advice: string | undefined = {
    'login expired': other ? undefined : 'login expired: use Codex once to renew it',
    'sign in again': `sign in again: run ${other ? `cswap codex login ${account.number}` : 'codex login'}`,
  }[state as string]
  if (!reading) return { note: advice ?? `no limits: ${failure}` }

  const window = (seconds: number) => ({ 18000: '5-hour', 604800: 'week' })[seconds] ?? until(seconds, 0)
  // An old reading's window can have reset since: then its reset time says nothing.
  const limit = (name: string, w: any): Limit => ({ name, used: w.usedPercent, reset: ok || w.resetAt > now ? w.resetAt ?? undefined : undefined })
  const limits = [
    ...[18000, 604800].flatMap(s => reading.windows?.find((w: any) => w.seconds === s) ?? []).map(w => limit(window(w.seconds), w)),
    // Padded like the plain names, so one limit's windows line up.
    ...(reading.scoped ?? []).map((w: any) => limit(`${w.name} ${window(w.seconds).padEnd(8)}`, w)),
  ]
  const plan = account.plan?.label
  if (ok) return { plan, limits }
  const age = `as of ${until(account.lastGoodAgeSeconds, 0)} ago`
  if (state === 'sign in again') return { plan, signIn: advice, limits, note: `(${age})` }
  return { plan, limits, note: `(${age}; ${advice ?? `last check failed: ${failure}`})` }
}

/**
 * The account the model proxy uses, from `cswap codex list --json`, or a note when that isn't known.
 * undefined: cswap has no proxy set up, or is too old to say.
 */
export function proxyAccount(list: any): { account?: any; note?: string } | undefined {
  const proxy = list?.proxy
  if (!proxy) return undefined
  if (proxy.state === 'refused') return { note: "proxy account unknown: the proxy refused cswap's key" }
  if (proxy.state !== 'ok') return { note: "proxy account unknown: cswap can't reach the proxy" }
  const account = list.accounts?.find((a: any) => a.number === proxy.selected)
  if (account) return { account }
  return { note: proxy.selectedOnlyOnProxy ? "the proxy uses an account that isn't in cswap" : 'no account chosen on the proxy' }
}

// ---------------------------------------------------------------- response speed

function median(values: number[]): number {
  values.sort((a, b) => a - b)
  const mid = Math.floor(values.length / 2)
  // A model enters the map with its first sample, so the middle always exists.
  return values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2
}

function formatSpeed(tps: number, ttftMs: number): string {
  return `${Math.round(tps)} tok/s · ttft ${(ttftMs / 1000).toFixed(1)}s`
}

const baseModel = (id: string) => id.replace(/\[[^\]]*\]$/, '')

/** Keep unrounded readings in memory; only sort when the user opens /usage. */
export class SessionSpeeds {
  private readonly samples = new Map<string, { tps: number; ttftMs: number }[]>()

  /** Return the status-line label. Include the whole request: hidden reasoning may not stream. */
  record(model: string, outputTokens: number, startedMs: number, firstMs: number, endMs: number, agent = false): string | undefined {
    if (!(outputTokens > 0) || !(endMs > startedMs)) return undefined
    const ttftMs = firstMs > startedMs && firstMs <= endMs ? firstMs - startedMs : 0
    const tps = outputTokens * 1000 / (endMs - startedMs)
    const id = baseModel(model)
    const readings = this.samples.get(id) ?? []
    readings.push({ tps, ttftMs })
    this.samples.set(id, readings)
    return `${model}${agent ? ' (agent)' : ''} · ${formatSpeed(tps, ttftMs)}`
  }

  rows(): string[] {
    const rows: string[] = []
    for (const [model, readings] of this.samples) {
      const speed = formatSpeed(median(readings.map(r => r.tps)), median(readings.map(r => r.ttftMs)))
      const count = readings.length
      rows.push(`  ${model} · ${speed} · ${count} response${count === 1 ? '' : 's'}`)
    }
    return rows
  }
}

/** Whether two model ids name the same model, ignoring a context-size suffix such as [1m]. */
export function sameModel(a: string, b: string): boolean {
  return !!a && !!b && baseModel(a) === baseModel(b)
}

/** Subagents' readings after a new one for `model`: its earlier one replaced, three at most. */
export function withAgentSpeed(list: readonly string[], model: string, label: string): string[] {
  const tag = `${model} (agent) · `
  return [...list.filter(l => !l.startsWith(tag)), label].slice(-3)
}

// ---------------------------------------------------------------- settings (config.toml)

export class ConfigError extends Error {}

const DEFAULTS = {
  subscription: true,
  default_model: '',
  auto_mode_model: '',
  auto_mode_fallbacks: [] as string[],
  on_limit: 'deny',
  fallbacks: {} as Record<string, string[]>,
  api_prefix: 'api/',
  max_tools: {} as Record<string, number>,
  keep_mcp: [] as string[],
  fast: [] as string[],
  show_speed: false,
  proxy_reviews_auto_mode: false,
  picker: {} as Record<string, unknown>,
}
const PICKER_DEFAULTS: Picker = { sources: [], tiers: [], default_behaves_as: 'claude-sonnet-5-5', extra: [], hide: [] }
const kind = (v: unknown) => (Array.isArray(v) ? 'list' : v === null ? 'null' : typeof v === 'object' ? 'table' : typeof v)

/** Check config.toml and fill in defaults. Only the plugin options can choose the proxy. */
export function parseConfig(raw: Record<string, unknown>, proxyUrl: string, stateDir: string): Config {
  if (!/^https?:\/\/[^\s/?#@]+(?:\/[^\s?#]*)?$/i.test(proxyUrl)) throw new ConfigError('Invalid proxy URL')
  const unknown = Object.keys(raw).filter(k => !Object.hasOwn(DEFAULTS, k))
  if (raw.picker && kind(raw.picker) === 'table') {
    for (const k of Object.keys(raw.picker)) if (!Object.hasOwn(PICKER_DEFAULTS, k)) unknown.push(`picker.${k}`)
  }
  if (unknown.length) throw new ConfigError(`unknown setting(s): ${unknown.sort().join(', ')}`)
  const out: Record<string, unknown> = { ...DEFAULTS, ...raw }
  for (const [k, v] of Object.entries(DEFAULTS)) {
    if (kind(out[k]) !== kind(v)) throw new ConfigError(`${k} should be a ${kind(v) === 'boolean' ? 'true or false' : kind(v)}`)
  }
  const picker = { ...PICKER_DEFAULTS, ...(out.picker as object) } as Picker
  for (const [k, v] of Object.entries(PICKER_DEFAULTS)) {
    if (kind((picker as any)[k]) !== kind(v)) throw new ConfigError(`picker.${k} should be a ${kind(v)}`)
  }
  for (const [list, fields] of [['sources', ['prefix', 'label']], ['tiers', ['pattern', 'behaves_as']], ['extra', ['model', 'label']]] as const) {
    for (const [i, row] of (picker[list] as unknown[]).entries()) {
      if (kind(row) !== 'table' || fields.some(f => typeof (row as any)[f] !== 'string')) {
        throw new ConfigError(`picker.${list} entry ${i + 1} needs ${fields.join(' and ')}`)
      }
    }
  }
  const cfg = { ...out, picker, proxy_url: proxyUrl.replace(/\/+$/, ''), state_dir: stateDir } as Config
  const isProxy = (id: string) => /^[^/\s*]+\/[^\s*]+$/.test(id) && id !== NO_CHECK_MODEL
  if (cfg.on_limit && !['deny', 'api-key'].includes(cfg.on_limit) && !isProxy(cfg.on_limit)) {
    throw new ConfigError('on_limit should be deny, api-key or a proxy model id')
  }
  if (cfg.on_limit === 'api-key' && !isProxy(cfg.api_prefix + 'claude')) throw new ConfigError('api_prefix needs a provider prefix')
  for (const [pattern, targets] of Object.entries(cfg.fallbacks)) {
    if (!/^[^*\s]+\*?$|^\*$/.test(pattern) || !Array.isArray(targets) || targets.some(id =>
      typeof id !== 'string' || !(isProxy(id) || /^claude-[\w.-]+$/.test(id)))) {
      throw new ConfigError(`fallbacks.${pattern} needs a model pattern and a list of proxy or claude- model ids`)
    }
  }
  if (!cfg.subscription && !cfg.default_model.includes('/')) {
    throw new ConfigError('without a subscription, set default_model to a proxy model id (e.g. gpt/gpt-6)')
  }
  if (!cfg.subscription && cfg.auto_mode_fallbacks.length && !isProxy(cfg.auto_mode_model)) {
    throw new ConfigError('without a subscription, auto_mode_fallbacks requires auto_mode_model to name a proxy model')
  }
  if (cfg.subscription && cfg.auto_mode_model && !isProxy(cfg.auto_mode_model)) {
    throw new ConfigError('with a subscription, Claude already checks first: auto_mode_model must be a proxy model id')
  }
  if (cfg.auto_mode_fallbacks.some(id => typeof id !== 'string' || !(isProxy(id) || /^claude-[\w.-]+$/.test(id)))) {
    throw new ConfigError('auto_mode_fallbacks needs a list of proxy or claude- model ids')
  }
  if (!cfg.subscription && cfg.auto_mode_model && !cfg.auto_mode_model.includes('/')) {
    throw new ConfigError('without a subscription, auto_mode_model must be a proxy model id')
  }
  if ([...cfg.fast, ...cfg.keep_mcp, ...picker.hide].some(v => typeof v !== 'string')) {
    throw new ConfigError('fast, keep_mcp and picker.hide must contain only strings')
  }
  if (Object.values(cfg.max_tools).some(n => !Number.isSafeInteger(n) || n < 0)) {
    throw new ConfigError('max_tools limits must be non-negative integers')
  }
  return cfg
}

// ---------------------------------------------------------------- what ccp keeps in settings.json

/** Stops the login prompt without a subscription; never reaches a real service. */
export const NO_LOGIN_TOKEN = 'ccp-no-subscription'

/** Whether Claude Code may send only the newest messages, continuing a thread kept at Anthropic. */
const THREADS = 'CLAUDE_CODE_TETHER_LIVE'

/** The environment Claude Code needs from settings.json: whole conversations, no login without a subscription, auto mode's check model. */
export function managedEnv(cfg: Config): Record<string, string> {
  // Any session can reach the proxy (/model, a fallback), and the proxy has no thread to continue.
  const env: Record<string, string> = { [THREADS]: '0' }
  if (!cfg.subscription) {
    env.ANTHROPIC_AUTH_TOKEN = NO_LOGIN_TOKEN
    // Anthropic's server-side review needs a Claude login; a proxy that answers it needs none.
    if (!cfg.proxy_reviews_auto_mode) env.CLAUDE_CODE_AUTO_MODE_SERVER = '0'
    env.ANTHROPIC_DEFAULT_MODEL = cfg.default_model
  }
  // With a subscription Claude Code keeps its own Claude classifier; the plugin moves those
  // requests to auto_mode_model and its fallbacks only while Claude is rate-limited.
  if (!cfg.subscription) env.CLAUDE_CODE_AUTO_MODE_MODEL = cfg.auto_mode_model || NO_CHECK_MODEL
  return env
}

export type PickerRow = { model: string; label: string; description: string; behavesAs: string }
export type ModelPicker = { replaceBuiltInOptions: boolean; options: PickerRow[] }

/** Claude Code's modelPicker setting from the proxy's models ([id, display name]), grouped by source. */
export function buildPicker(cfg: Config, models: [string, string][]): ModelPicker {
  const p = cfg.picker
  const bare = (i: string) => (i.includes('/') ? i.slice(i.indexOf('/') + 1) : i)
  const behaves = (i: string) => {
    const t = p.tiers.find(t => glob(t.pattern, i))
    if (t) return t.behaves_as === 'self' ? bare(i) : t.behaves_as
    return bare(i).startsWith('claude-') ? bare(i) : p.default_behaves_as
  }
  const group = (i: string): [number, string, string, string] => {
    const prefix = i.includes('/') ? i.slice(0, i.indexOf('/') + 1) : ''
    const n = p.sources.findIndex(s => i.startsWith(s.prefix))
    const s = p.sources[n]
    return s ? [n, prefix, s.label, s.description ?? ''] : [p.sources.length, prefix, prefix.replace(/\/$/, ''), '']
  }
  const rows: { key: [number, string, string]; row: PickerRow }[] = []
  for (const [i, name] of models) {
    // Ids without a prefix would go to Anthropic, not the proxy: leave them out.
    if (!i.includes('/') || p.hide.some(h => glob(h, i))) continue
    const [n, prefix, label, desc] = group(i)
    rows.push({ key: [n, prefix, name.toLowerCase()], row: { model: i, label: `${label} · ${name}`, description: desc, behavesAs: behaves(i) } })
  }
  for (const e of p.extra) {
    const [n, prefix, , desc] = group(e.model)
    const row = { model: e.model, label: e.label, description: e.description ?? desc, behavesAs: behaves(e.model.split('(')[0] ?? e.model) }
    rows.push({ key: [n, prefix, e.label.toLowerCase()], row })
  }
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  rows.sort((a, b) => a.key[0] - b.key[0] || cmp(a.key[1], b.key[1]) || cmp(a.key[2], b.key[2]))
  // Without a subscription Claude Code's own rows (Opus, Sonnet, ...) would only be default_model.
  return { replaceBuiltInOptions: !cfg.subscription, options: rows.map(r => r.row) }
}

/** The proxy's /v1/models answer as [id, display name]; throws when it isn't a model list. */
export function modelsFrom(text: string): [string, string][] {
  const data = JSON.parse(text)?.data
  if (!Array.isArray(data)) throw new Error("the proxy's answer has no model list")
  return data
    .filter((m: any) => m && typeof m.id === 'string')
    .map((m: any) => [m.id, typeof m.display_name === 'string' && m.display_name ? m.display_name : m.id])
}

type Settings = Record<string, any>

// Claude Code can reorder object keys on save. Only the order of the rows matters.
function pickerJSON(value: unknown): string | undefined {
  return JSON.stringify(value, (_, v) => kind(v) === 'table'
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v)
}

/**
 * settings.json with ccp's parts brought up to date: the /model list (left as it is when
 * `picker` is undefined, as when the proxy didn't answer) and the managed environment. `lastEnv`
 * is what ccp set before: a variable ccp no longer needs is removed if it still has ccp's value.
 * Returns null when nothing changes.
 */
export function updateSettings(s: Settings, picker: ModelPicker | undefined, env: Record<string, string>, lastEnv: Record<string, string>, lastPicker?: ModelPicker): Settings | null {
  const out: Settings = { ...s }
  if (picker && pickerJSON(s.modelPicker) !== pickerJSON(picker)) {
    if (s.modelPicker && pickerJSON(s.modelPicker) !== pickerJSON(lastPicker)) {
      throw new ConfigError('Existing modelPicker is not managed by ccp; back it up and remove it to enable sync')
    }
    out.modelPicker = picker
  }
  const e: Record<string, string> = { ...(kind(s.env) === 'table' ? s.env : {}) }
  for (const [k, v] of Object.entries(lastEnv)) if (!(k in env) && e[k] === v) delete e[k]
  for (const [key, value] of Object.entries(env)) {
    if (key in e && e[key] !== lastEnv[key] && e[key] !== value) {
      throw new ConfigError(`Won't overwrite your existing ${key} setting`)
    }
    e[key] = value
  }
  if (Object.keys(e).length) out.env = e
  else if (s.env && Object.keys(s.env).length) delete out.env
  return JSON.stringify(out) === JSON.stringify(s) ? null : out
}

/** Only claim settings we write or already own, not matching user-supplied values. */
export function planSettings(s: Settings, picker: ModelPicker | undefined, env: Record<string, string>, lastEnv: Record<string, string>, lastPicker?: ModelPicker) {
  // The user's own choice about threads stands, and must not stop the rest from syncing. The proxy
  // route refuses a continuation either way.
  const threads = s.env?.[THREADS]
  if (threads !== undefined && threads !== lastEnv[THREADS]) {
    env = { ...env }
    delete env[THREADS]
  }
  const settings = updateSettings(s, picker, env, lastEnv, lastPicker)
  const ownedEnv = Object.fromEntries(Object.entries(env).filter(([key, value]) =>
    s.env?.[key] !== value || lastEnv[key] === value,
  ))
  const currentPicker = pickerJSON(s.modelPicker)
  const ownedPicker = picker && currentPicker !== pickerJSON(picker) ? picker
    : lastPicker && currentPicker === pickerJSON(lastPicker) ? lastPicker : undefined
  return { settings, ownedEnv, ownedPicker }
}

/** settings.json without ccp's parts, for uninstalling. Returns null when nothing changes. */
export function removeSettings(s: Settings, lastEnv: Record<string, string>, lastPicker?: ModelPicker): Settings | null {
  const out = updateSettings(s, undefined, {}, lastEnv) ?? { ...s }
  if (lastPicker && pickerJSON(s.modelPicker) === pickerJSON(lastPicker)) {
    delete out.modelPicker
    if (lastPicker.options.some(row => row.model === out.model)) delete out.model
  }
  return JSON.stringify(out) === JSON.stringify(s) ? null : out
}
