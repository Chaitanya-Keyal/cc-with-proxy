// ccp's Claude Code mod, on in every session once its options (the proxy's URL and key) are set. It:
//   - keeps /model's list of proxy models (`modelPicker` in ~/.claude/settings.json) in step with
//     the proxy, at each session start
//   - sends each model request for a proxy model (<source>/<model>) to your model proxy, with the
//     proxy's key; Claude requests go to Anthropic untouched (Claude Code drops its own login from
//     any request sent elsewhere, so the proxy never sees it)
//   - switches Claude requests to `on_limit` once Anthropic says the subscription limit is reached
//   - answers /fast on proxy models (OpenAI's priority tier), /fallback (this session's fallbacks on
//     or off) and /usage (Claude, ChatGPT and proxy)
import type { EngineInterface, PluginOptions, Register } from 'claude-code'
import { atom, read, update } from 'claude-code'
import {
  type ChatgptLimits,
  type ClaudeLimits,
  type Config,
  type Limit,
  type ModelPicker,
  NO_CHECK_MODEL,
  NO_LOGIN_TOKEN,
  buildPicker,
  checkModel,
  checkerChain,
  sameModel,
  SessionSpeeds,
  withAgentSpeed,
  CLAUDE_CHECKER,
  isCheckerModel,
  claudeLimitsFrom,
  codexLimitsFrom,
  decide,
  errorResponse,
  glob,
  isFast,
  limitFrom,
  managedEnv,
  continuesThread,
  modelsFrom,
  parseConfig,
  planSettings,
  provider,
  proxyAccount,
  proxyBody,
  proxySessionModel,
  proxyHeaders,
  proxyReset,
  proxyRetry,
  quotaPool,
  routeChain,
  removeSettings,
  until,
} from './core'
import { parseToml } from './toml'

const PAUSED_KEY = 'paused_until'
const LIMITS_KEY = 'claude_limits'
/** The environment ccp last put in settings.json, so it can take back what it no longer needs. */
const ENV_KEY = 'settings_env'
const LOG_LINES = 300

// Per load of the module (a reload starts over, which is fine: everything here is re-read).
const st = {
  options: {} as PluginOptions,
  loading: undefined as Promise<Config | null> | undefined,
  syncing: undefined as Promise<string> | undefined,
  key: '',
  sessionId: '',
  settingsPath: '',
  loadError: '',
  proxyOnly: false,
  lines: [] as string[],
  routeLabel: undefined as string | undefined,
  /** The main conversation's last measured model and turn (show_speed). */
  speedModel: '',
  speedTurn: '',
  /** While ccp moves the session off a Claude model (no subscription). */
  leaving: false,
  speeds: new SessionSpeeds(),
  routeTimer: undefined as ReturnType<EngineInterface['clock']['every']> | undefined,
}

/** ccp's settings, read once. null: ccp isn't set up here, or its settings didn't load (loadError). */
function load($: EngineInterface): Promise<Config | null> {
  st.loading ??= readConfig($)
  return st.loading
}

async function readConfig($: EngineInterface): Promise<Config | null> {
  const url = typeof st.options.proxy_url === 'string' ? st.options.proxy_url.trim() : ''
  st.key = typeof st.options.proxy_key === 'string' ? st.options.proxy_key.trim() : ''
  const home = (await $.env.get('HOME')) ?? ''
  const configHome = (await $.env.get('XDG_CONFIG_HOME')) || `${home}/.config`
  const cacheHome = (await $.env.get('XDG_CACHE_HOME')) || `${home}/.cache`
  st.settingsPath = `${(await $.env.get('CLAUDE_CONFIG_DIR')) || `${home}/.claude`}/settings.json`
  st.proxyOnly = (await $.env.get('ANTHROPIC_AUTH_TOKEN')) === NO_LOGIN_TOKEN
  // Read the routing policy even if a required connection value was cleared.
  const path = (await $.env.get('CCP_CONFIG')) || `${configHome}/ccp/config.toml`
  try {
    const raw = (await $.fs.exists(path)) ? parseToml(await $.fs.read(path)) : {}
    st.proxyOnly ||= raw.subscription === false
    if (!url || !st.key) {
      if (st.proxyOnly) st.loadError = 'Configure the proxy URL and client key before using no-subscription mode'
      return null
    }
    const cfg = parseConfig(raw, url, `${cacheHome}/ccp`)
    st.sessionId = await $.session.id()
    return cfg
  } catch (err) {
    st.loadError = `${path}: ${err instanceof Error ? err.message : String(err)}`
    return null
  }
}

/** One line per request, kept in ~/.cache/ccp/log/<session>.log (the last LOG_LINES) and the debug log. */
function log($: EngineInterface, cfg: Config, line: string): void {
  st.lines.push(`${new Date().toISOString().slice(11, 19)} ${line}`)
  if (st.lines.length > LOG_LINES) st.lines.splice(0, st.lines.length - LOG_LINES)
  $.ui.log(line, { to: 'debug' })
  if (st.sessionId) $.fs.write(`${cfg.state_dir}/log/${st.sessionId}.log`, st.lines.join('\n') + '\n').catch(() => {})
}

/**
 * Change settings.json: `change` gets what's there and answers the new settings, or null for no
 * change. The new file is written beside it and moved into place in one step, so Claude Code never
 * reads it half written; if the file changed meanwhile, it starts over. A link is followed.
 */
async function editSettings($: EngineInterface, change: (s: Record<string, any>) => Record<string, any> | null): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    let path = st.settingsPath
    let before: { version?: number; mtimeMs: number } = { version: 0, mtimeMs: 0 }
    let current: Record<string, any> = {}
    if (await $.fs.exists(path)) {
      const info = await $.fs.stat(path)
      if (info.isLink && info.realPath) path = info.realPath
      before = await $.fs.stat(path)
      const text = await $.fs.read(path)
      current = text.trim() ? JSON.parse(text) : {}
    }
    const next = change(current)
    if (!next) return false
    const tmp = `${path}.ccp-${st.sessionId || 'new'}`
    await $.fs.write(tmp, JSON.stringify(next, null, 2) + '\n')
    const now = (await $.fs.exists(path)) ? await $.fs.stat(path) : { version: 0, mtimeMs: 0 }
    if (now.version === before.version && now.mtimeMs === before.mtimeMs) {
      await $.fs.rename(tmp, path)
      return true
    }
    await $.fs.remove(tmp).catch(() => {})
  }
  throw new Error(`${st.settingsPath} kept changing; ccp will try again next session`)
}

/**
 * Bring ccp's parts of settings.json up to date: /model's list from the proxy (kept as it was when
 * the proxy doesn't answer) and the environment Claude Code needs. Answers a line for /usage.
 */
async function syncSettings($: EngineInterface, cfg: Config): Promise<string> {
  let picker: ModelPicker | undefined
  let note: string
  try {
    const r = await $.http.fetch(cfg.proxy_url.replace(/\/+$/, '') + '/v1/models', {
      headers: { 'x-api-key': st.key, 'anthropic-version': '2023-06-01' },
      timeoutMs: 10000,
      redirect: 'manual',
    })
    if (!r.ok) throw new Error(`it answered ${r.status}`)
    const models = modelsFrom(r.text)
    picker = buildPicker(cfg, models)
    note = `${picker.options.length} ${picker.options.length === 1 ? 'model' : 'models'} in /model`
    for (const [id] of models) {
      if (id.includes('claude-fable')) {
        $.ui.log(`ccp: ${id}: Claude Code hides ids containing "claude-fable" on plans without Fable; give it another name on the proxy (e.g. fable-5-2)`)
      }
    }
  } catch (err) {
    note = `not answering (${err instanceof Error ? err.message : String(err)}); /model keeps its last list`
    $.ui.log(`ccp: couldn't refresh /model from ${cfg.proxy_url}: ${note}`)
  }
  try {
    const env = managedEnv(cfg)
    const last = ((await $.store.get(ENV_KEY)) ?? {}) as Record<string, string>
    const previous = await $.store.get('settings_picker') as ModelPicker | undefined
    let plan: ReturnType<typeof planSettings> | undefined
    await editSettings($, s => {
      plan = planSettings(s, picker, env, last, previous)
      return plan.settings
    })
    if (plan) {
      if (plan.ownedPicker) await $.store.set('settings_picker', plan.ownedPicker)
      else if (previous) await $.store.delete('settings_picker')
      await $.store.set(ENV_KEY, plan.ownedEnv)
    }
  } catch (err) {
    note += `; couldn't update ${st.settingsPath}: ${err instanceof Error ? err.message : String(err)}`
    $.ui.log(`ccp: couldn't update ${st.settingsPath} (${err instanceof Error ? err.message : String(err)})`)
  }
  return note
}

/** Share in-flight requests; a later /usage retries a failed startup sync. */
function refresh($: EngineInterface, cfg: Config): Promise<string> {
  st.syncing ??= syncSettings($, cfg).finally(() => { st.syncing = undefined })
  return st.syncing
}

/** Take ccp's parts back out of settings.json (install.sh --uninstall). */
async function removeFromSettings($: EngineInterface): Promise<string> {
  const last = ((await $.store.get(ENV_KEY)) ?? {}) as Record<string, string>
  const picker = await $.store.get('settings_picker') as ModelPicker | undefined
  const changed = await editSettings($, s => removeSettings(s, last, picker))
  await $.store.delete('settings_picker')
  await $.store.delete(ENV_KEY)
  return changed ? `Removed ccp's /model list and settings from ${st.settingsPath}` : `Nothing of ccp's in ${st.settingsPath}`
}

/** Old request logs, fast-mode and fallback markers go. */
async function prune($: EngineInterface, dir: string, days: number): Promise<void> {
  try {
    for (const f of await $.fs.list(dir)) {
      if (f.kind === 'file' && f.mtimeMs < Date.now() - days * 86400_000) await $.fs.remove(`${dir}/${f.name}`)
    }
  } catch {}
}

/** Fast mode is on for a session while this file exists (status lines read it too). */
function fastFile(cfg: Config): string {
  return `${cfg.state_dir}/fast/${st.sessionId}`
}

async function fastOn($: EngineInterface, cfg: Config): Promise<boolean> {
  return !!st.sessionId && (await $.fs.exists(fastFile(cfg)))
}

/**
 * Fallbacks are off for a session while this file exists. The id is asked for each time: /clear and
 * /resume change it without a new session.start.
 */
async function noFallbackFile($: EngineInterface, cfg: Config): Promise<string> {
  return `${cfg.state_dir}/no-fallback/${await $.session.id()}`
}

async function fallbacksOn($: EngineInterface, cfg: Config): Promise<boolean> {
  return !(await $.fs.exists(await noFallbackFile($, cfg)))
}

const PROXY_PAUSE = 'model_pause:'
const CLAUDE_CHECK_PAUSE = 'claude_checker_paused_until'
function pauseKey(pool: string): string {
  return pool === 'Claude' ? PAUSED_KEY : PROXY_PAUSE + pool
}

/** When a paused proxy model or the Claude subscription is tried again, shared across sessions. */
async function pausedUntil($: EngineInterface, pool = 'Claude', checker = false): Promise<number> {
  const v = await $.store.get(pauseKey(pool))
  const shared = typeof v === 'number' ? v : 0
  if (!checker || pool !== 'Claude') return shared
  const local = await $.store.get(CLAUDE_CHECK_PAUSE)
  return typeof local === 'number' ? Math.max(shared, local) : shared
}

/** A proxy model's pause is too short for a countdown. */
function retryIn(pool: string, at: number, now: number): string {
  return pool === 'Claude' ? `in ${until(at, now)}` : 'within a minute'
}

/** Describe the next request's route, not a model's past response or verdict. */
async function describeRoute($: EngineInterface, name: string, chain: string[], now: number, checker = false, none = 'no fallback available'): Promise<string | undefined> {
  const [primary, ...backups] = chain
  if (!primary) return
  const pool = quotaPool(primary)
  const paused = await pausedUntil($, pool, checker)
  if (paused <= now) return
  for (const id of backups) {
    if ((await pausedUntil($, quotaPool(id), checker)) <= now) return `${name} fallback: ${primary} → ${id}, trying ${primary} again ${retryIn(pool, paused, now)}`
  }
  return `${name}: ${primary} rate-limited; ${none}`
}

async function routeNotices($: EngineInterface, cfg: Config, now: number, model?: string): Promise<string[]> {
  const fallbacks = await fallbacksOn($, cfg)
  const chat = routeChain(cfg, model ?? await $.session.model(), fallbacks)
  const checker = checkModel(cfg)
  const local = cfg.subscription || checker === await $.env.get('CLAUDE_CODE_AUTO_MODE_MODEL')
  const checks = local && checker !== NO_CHECK_MODEL ? checkerChain(cfg, checker) : []
  const routes = await Promise.all([
    describeRoute($, 'Chat', chat, now, false, fallbacks ? undefined : 'fallbacks are off (/fallback on)'),
    describeRoute($, 'Auto mode', checks, now, true),
  ])
  return routes.filter((line): line is string => line !== undefined)
}

/** When Claude's limit resets and each paused proxy model is tried again. */
async function routingStatus($: EngineInterface, cfg: Config, now: number): Promise<string[]> {
  const pools = ['Claude', ...(await $.store.keys()).filter(k => k.startsWith(PROXY_PAUSE)).map(k => k.slice(PROXY_PAUSE.length))]
  const rows: string[] = []
  for (const pool of pools) {
    const reset = await pausedUntil($, pool)
    if (reset <= now || (pool === 'Claude' && !cfg.subscription)) continue
    rows.push(`  ${pool} limit reached, ${pool === 'Claude' ? 'resets' : 'trying again'} ${retryIn(pool, reset, now)}`)
  }
  const checkerReset = await $.store.get(CLAUDE_CHECK_PAUSE)
  if (cfg.subscription && typeof checkerReset === 'number' && checkerReset > now) {
    rows.push(`  Claude checker limit reached, resets in ${until(checkerReset, now)}`)
  }
  return rows.length ? ['', 'Rate limits', ...rows] : []
}

/** Where the current model's requests go: a proxy id, or null for Anthropic. */
async function target($: EngineInterface, cfg: Config): Promise<string | null> {
  return decide(cfg, await $.session.model(), false)
}

async function noteRoute($: EngineInterface, cfg: Config, model?: string): Promise<void> {
  const label = (await routeNotices($, cfg, Math.floor(Date.now() / 1000), model)).join('  |  ') || undefined
  if (st.routeLabel === label) return
  st.routeLabel = label
  $.ui.status(label)
}

/** The main conversation's last response speed (show_speed), drawn dim on the status line. */
const SPEED = atom({ plugin: 'ccp', key: 'speed' } as const, '')
/** This turn's subagents on other models: each model's last response speed, drawn after it. */
const AGENT_SPEEDS = atom({ plugin: 'ccp', key: 'agents' } as const, [] as string[])

function parseRequestBody(raw: unknown) {
  try {
    return typeof raw === 'string' ? JSON.parse(raw) : undefined
  } catch {
    return undefined
  }
}

/**
 * Without a subscription a session can't run on a Claude model: its requests go to default_model.
 * A session that starts on one (a saved default, --model) or is switched to one (by the person, or
 * restored by a resume) is moved to a proxy model with Claude Code's own /model, so the header,
 * /model and the status line say where its requests go. Not in a plain -p run, whose output stays
 * the reply alone. One move at a time, after any settings.json sync of ccp's in flight (/model also
 * writes that file).
 */
async function leaveClaude($: EngineInterface, cfg: Config, current?: string): Promise<void> {
  if (cfg.subscription || st.leaving) return
  st.leaving = true
  try {
    if (!(await $.session.surfaces()).length) return
    await st.syncing?.catch(() => {})
    const to = proxySessionModel(cfg, current ?? await $.session.model(), await $.settings.read({ key: 'model' }).catch(() => undefined))
    if (to) await $.command.run({ command: 'model', args: to })
  } finally {
    st.leaving = false
  }
}

function leaveClaudeLater($: EngineInterface, cfg: Config, current?: string): void {
  void leaveClaude($, cfg, current).catch(err => $.ui.log(`ccp: couldn't switch off a Claude model: ${err}`, { to: 'debug' }))
}

function modelEndpoint(url: string): boolean {
  return /\/v1\/messages(?:\/count_tokens)?\/?(?:\?|$)/.test(url)
}

function runJson($: EngineInterface, cmd: string[]): Promise<any> {
  return $.process.run(cmd, { timeoutMs: 15000 }).then(r => JSON.parse(r.stdout)).catch(() => undefined)
}

/** The Codex login's limits, from claudex-swap's `cswap` or else codex-profiles, or else cswap's last good ones. */
async function chatgptLimits($: EngineInterface, now: number, list: any): Promise<ChatgptLimits> {
  const account = list?.accounts?.find((a: any) => a.active)
  const cswap = account?.usage && codexLimitsFrom(account, now)
  if (account?.usage?.state === 'ok') return cswap
  const profiles = await runJson($, ['codex-profiles', 'status', '--json'])
  const b = profiles?.usage?.state === 'ok' && profiles.usage.buckets?.find((x: any) => x.id === 'codex')
  if (b) {
    const limit = (name: string, w: any): Limit[] => (w ? [{ name, used: 100 - w.left_percent, reset: w.reset_at }] : [])
    return { plan: profiles.plan, limits: [...limit('5-hour', b.five_hour), ...limit('week', b.weekly)] }
  }
  if (cswap) return cswap
  return { note: profiles ? 'no limits available' : 'add your Codex login to claudex-swap (cswap codex add) to see its limits here' }
}

export const register: Register = (on, options) => {
  st.options = options
  on('session.start', async ($, e, next) => {
    const cfg = await load($)
    if ((await $.env.get('CCP_UNINSTALL')) === '1') {
      st.syncing = removeFromSettings($)
    } else if (cfg) {
      void refresh($, cfg)
      prune($, `${cfg.state_dir}/log`, 7)
      prune($, `${cfg.state_dir}/fast`, 30)
      prune($, `${cfg.state_dir}/no-fallback`, 30)
      await $.command.register({
        name: 'fallback',
        description: 'Turn model fallbacks on or off for this session',
        argumentHint: '[on | off]',
        immediate: true,
      }).catch(err => $.ui.log(`ccp: no /fallback: ${err}`))
      await noteRoute($, cfg).catch(() => {})
      // Cooldowns are shared and can expire while this session is idle.
      st.routeTimer ??= $.clock.every(15_000, () => { void noteRoute($, cfg).catch(() => {}) })
      // Not awaited: the command runs once the session's start is done.
      leaveClaudeLater($, cfg)
    }
    if (st.loadError) $.ui.log(`ccp: ${st.loadError}; proxy models won't work until it's fixed`)
    return next(e)
  })

  // Leave the verdict to Claude Code. Never substitute the chat fallback for
  // the classifier, even if the classifier is the first call to get a 429.
  let checksInFlight = 0
  let checkerInFlight = ''
  on('tool.judge', async ($, e, next) => {
    const cfg = await load($)
    if (!cfg) return st.loadError ? { decision: 'deny', reason: st.loadError } : next(e)
    // With a subscription, Claude Code's own classifier checks on Claude; its requests fall
    // back to auto_mode_model and auto_mode_fallbacks on a Claude limit.
    const checker = checkModel(cfg)
    // A proxy that answers the review gives the verdict itself. Without it, Claude Code's own
    // classifier still falls back to the checker route below, which refuses NO_CHECK_MODEL.
    if (!cfg.proxy_reviews_auto_mode) {
      if (checker === NO_CHECK_MODEL || (checker !== CLAUDE_CHECKER && checker !== await $.env.get('CLAUDE_CODE_AUTO_MODE_MODEL'))) {
        return { decision: 'deny', reason: 'No active proxy safety checker. Set auto_mode_model in config.toml and restart Claude Code, or use Manual mode.' }
      }
      if (checker === CLAUDE_CHECKER && checkerChain(cfg, checker).length === 1
        && (await pausedUntil($, 'Claude', true)) > Date.now() / 1000) {
        return { decision: 'deny', reason: 'No active proxy safety checker while Claude is rate-limited. Set auto_mode_model in config.toml, or use Manual mode.' }
      }
    }
    checkerInFlight = checker
    checksInFlight++
    try {
      return await next(e)
    } finally {
      if (--checksInFlight === 0) checkerInFlight = ''
    }
  }).catch(() => ({ decision: 'deny', reason: 'Could not verify the auto-mode checker.' }))

  // ------------------------------------------------------------ model requests

  on('http.fetch', async ($, e, next) => {
    if (next.origin.plugin !== 'engine') return next(e)
    const cfg = await load($)
    const init = e.init ?? {}
    const body = parseRequestBody(init.body)
    const model = typeof body?.model === 'string' ? body.model : undefined
    const isModelTraffic = !!model || modelEndpoint(e.url)
    if (!cfg) {
      // An invalid routing policy must never send conversation data to the original upstream.
      return isModelTraffic && st.loadError ? { value: errorResponse(400, st.loadError) } : next(e)
    }
    if (!model) {
      return isModelTraffic && st.proxyOnly
        ? { value: errorResponse(400, 'Cannot route a model request without a model id in no-subscription mode') }
        : next(e)
    }
    const headers: Record<string, string> = init.headers ?? {}
    const path = e.url.replace(/^https?:\/\/[^/]+/, '')
    const method = init.method ?? 'GET'
    const started = Date.now()
    const now = () => Math.floor(Date.now() / 1000)
    const judging = checksInFlight > 0 && body.stream !== true
    // The request-class header is redacted. Only extend the explicitly configured
    // checker request while Claude Code is judging; never redirect a chat stream.
    const isChecker = judging && isCheckerModel(checkerInFlight, model) && method === 'POST'
      && path.split('?')[0] === '/v1/messages' && body.stream !== true && !body.tools?.length
    const chain = isChecker ? checkerChain(cfg, model) : judging
      ? [decide(cfg, model, (await pausedUntil($)) > now(), true) ?? model]
      : routeChain(cfg, model, await fallbacksOn($, cfg))

    const send = async (to: string) => {
      if (to === NO_CHECK_MODEL) {
        log($, cfg, `${method} ${path} model=${model ?? '-'} -> refused (no auto_mode_model)`)
        return {
          value: errorResponse(400, 'auto mode has no safety-check model: set auto_mode_model in ~/.config/ccp/config.toml, or use Manual mode'),
        }
      }
      // Every attempt starts from the engine's original request. Only change the
      // model on the way back to Claude: no proxy key, speed or tool trimming.
      if (provider(to) === 'Claude') {
        if (st.proxyOnly) return { value: errorResponse(400, 'Restart Claude Code to activate subscription routing') }
        return next(to === model ? e : {
          ...e, init: { ...init, body: JSON.stringify({ ...body, model: to }), compress: undefined },
        })
      }
      if (continuesThread(body)) {
        log($, cfg, `${method} ${path} model=${model} -> refused (thread continuation)`)
        return {
          value: errorResponse(400, `${to} would only see your last message, not the conversation. Restart with claude --resume (if you set CLAUDE_CODE_TETHER_LIVE yourself, make it 0)`),
        }
      }
      const fast = !judging && isFast(cfg, to, await fastOn($, cfg))
      const isObject = body && typeof body === 'object' && !Array.isArray(body)
      const scratchpad = cfg.proxy_reviews_auto_mode && Array.isArray(body?.safeguards)
        ? await $.session.info().then(info => info.scratchpadDir).catch(() => undefined)
        : undefined
      const out = isObject ? JSON.stringify(proxyBody(body, to, cfg, fast, s => log($, cfg, s), scratchpad)) : init.body
      const r = await next({
        ...e,
        url: cfg.proxy_url.replace(/\/+$/, '') + path,
        init: { ...init, headers: proxyHeaders(headers, st.key, st.sessionId, cfg.proxy_reviews_auto_mode), body: out, compress: undefined },
      })
      log($, cfg, `${method} ${path} model=${model ?? '-'} -> proxy ${to}${fast ? ' (fast)' : ''} ${r?.value?.status ?? '?'} ${Date.now() - started}ms`)
      return r
    }

    let last
    for (const to of chain) {
      const pool = quotaPool(to)
      const paused = await pausedUntil($, pool, isChecker)
      // With no alternative, let the provider return its own response. In particular,
      // never route a classifier request to a chat fallback.
      if (chain.length > 1 && paused > now()) continue
      if (next.signal.aborted) break
      const r = await send(to)
      const res = r?.value
      if (!res) return r
      const h = res.headers ?? {}
      if (pool === 'Claude') {
        log($, cfg, `${method} ${path} model=${model} -> anthropic ${to} ${res.status} ${Date.now() - started}ms`)
        const limits = claudeLimitsFrom(h, now())
        if (limits) $.store.set(LIMITS_KEY, limits).catch(() => {})
      }
      // An engine response can have isStreaming even for a 429. Inspect only
      // its initial status and headers. Never retry a successful stream.
      // A proxy's temporary error moves this chat request on. No cooldown: it can pass
      // in seconds, so the next request tries this provider again.
      if (!isChecker && pool !== 'Claude' && [500, 502, 503, 504, 529].includes(res.status)) {
        last = r
        continue
      }
      if (res.status !== 429) {
        // Counting tokens works during a limit, so it doesn't show that the limit is over.
        if (res.ok && paused > now() && !path.includes('/count_tokens')) {
          await $.store.delete(pauseKey(pool)).catch(() => {})
          await noteRoute($, cfg).catch(() => {})
        }
        return r
      }
      const subscriptionReset = pool === 'Claude' ? limitFrom(res.status, h, now()) : null
      // A plain Claude 429 can throttle the classifier without exhausting the
      // plan. Keep that cooldown separate so chat isn't sent elsewhere.
      const checkerThrottle = pool === 'Claude' && !subscriptionReset && isChecker
      const reset = pool !== 'Claude' ? proxyRetry(h, now()) : checkerThrottle ? proxyReset(h, now()) : subscriptionReset
      if (reset === null) return r
      if (reset > now()) {
        await $.store.set(checkerThrottle ? CLAUDE_CHECK_PAUSE : pauseKey(pool), reset).catch(() => {})
        log($, cfg, `${pool}${checkerThrottle ? ' checker' : ''} limit reached, next try in ${until(reset, now())}`)
        await noteRoute($, cfg).catch(() => {})
      }
      last = r
    }
    return last ?? { value: errorResponse(429, `${model} and its fallbacks are rate limited; see /usage`) }
  }).catch(async ($, e, next) => {
    // The hook above failed. Past its send, keep what came back; before it, a request for a proxy
    // model is refused here rather than sent on to Anthropic as it stands.
    if (next.called || next.origin.plugin !== 'engine') return next(e)
    const model = parseRequestBody(e.init?.body)?.model
    const isModelTraffic = typeof model === 'string' || modelEndpoint(e.url)
    const proxyModel = typeof model === 'string' && model.includes('/')
    const proxyOnly = st.proxyOnly || (isModelTraffic && await $.env.get('ANTHROPIC_AUTH_TOKEN') === NO_LOGIN_TOKEN)
    if (!proxyModel && !(isModelTraffic && (proxyOnly || st.loadError))) return next(e)
    return { value: errorResponse(502, `ccp's mod failed (${next.error?.kind ?? 'error'}), so this request wasn't sent; see claude --debug`) }
  })

  // ------------------------------------------------------------ response speed (show_speed)

  // Time each model response as it streams by, unchanged: its output tokens over its whole time,
  // and the wait for its first chunk. The main conversation's is shown first; a subagent's only
  // when it runs on another model, until the next prompt's first response.
  on('turn.step', async function* ($, e, next) {
    const cfg = await load($).catch(() => null)
    if (!cfg?.show_speed) return yield* next(e)
    const started = Date.now()
    let first = 0
    const stream = next(e)
    for await (const chunk of stream) {
      if (!first && chunk.kind !== 'engine') first = Date.now()
      yield chunk
    }
    const result = await stream.result
    try {
      const usage = result.usage
      const model = usage?.model || e.model
      const end = Date.now()
      if (!usage) return result
      const label = st.speeds.record(model, usage.output_tokens, started, first, end, !!e.agentId)
      if (!label) return result
      if (!e.agentId) {
        if (e.turnId !== st.speedTurn) {
          st.speedTurn = e.turnId
          await update($, AGENT_SPEEDS, () => [])
        }
        st.speedModel = model
        await update($, SPEED, () => label)
        $.ui.log(`ccp speed: ${label}`, { to: 'debug' })
      } else if (!sameModel(model, st.speedModel || (await $.session.model()) || '')) {
        await update($, AGENT_SPEEDS, list => withAgentSpeed(list, model, label))
        $.ui.log(`ccp speed: ${label}`, { to: 'debug' })
      }
    } catch {
      // A speed reading is never worth failing the response over.
    }
    return result
  })

  // Draw it as one more dim row of the status line, or at the end of its last row where no row is
  // to spare. Fallback notices stay in ccp's pinned status, where they stand out.
  on('ui.render', { component: 'StatusLine' }, async ($, e, next) => {
    const speed = [await read($, SPEED), ...(await read($, AGENT_SPEEDS))].filter(Boolean).join('  |  ')
    const { text, maxRows } = e.props
    if (!speed || maxRows < 1) return next(e)
    const own = text ? text.replace(/\n+$/, '') : ''
    const rows = own ? own.split('\n').length : 0
    const drawn = !own ? speed : rows < maxRows ? `${own}\n${speed}` : `${own}  ·  ${speed}`
    return next({ ...e, props: { ...e.props, text: drawn } })
  })

  // ------------------------------------------------------------ /fast

  on('command.run', { command: 'fast' }, async ($, e, next) => {
    const cfg = await load($)
    if (!cfg) return next(e)
    const to = await target($, cfg)
    if (to === null) return next(e) // a Claude model: Claude Code's own fast mode
    const show = (text: string) => ({ text, isTextDisplayOnly: true as const })
    if (!cfg.fast.length) return show('Fast mode: no models listed under `fast` in ~/.config/ccp/config.toml')
    const arg = e.args.trim().toLowerCase()
    if (arg && arg !== 'on' && arg !== 'off') return show('Usage: /fast [on | off]')
    const wasOn = await fastOn($, cfg)
    const turnOn = arg === 'on' ? true : arg === 'off' ? false : !wasOn
    if (turnOn) await $.fs.write(fastFile(cfg), JSON.stringify(cfg.fast) + '\n')
    else if (wasOn) await $.fs.remove(fastFile(cfg))
    if (!turnOn) return show('Fast mode off')
    const here = cfg.fast.some(f => glob(f, to)) ? '' : ` (not ${to}: add it to \`fast\` in ~/.config/ccp/config.toml)`
    return show(`Fast mode on: ${cfg.fast.join(', ')} use OpenAI's priority tier (faster, uses more of your plan)${here}`)
  }).catch(($, e, next) =>
    next.called ? next(e) : { text: `ccp's /fast failed (${next.error?.kind ?? 'error'}); see claude --debug`, isTextDisplayOnly: true },
  )

  on('command.describe', { command: 'fast' }, async ($, e, next) => {
    const cfg = await load($)
    if (!cfg) return next(e)
    const to = await target($, cfg)
    if (to === null) return next(e)
    const ok = cfg.fast.some(f => glob(f, to))
    return next({ ...e, description: ok ? `Toggle fast mode (${to}: OpenAI priority tier)` : `Fast mode isn't set up for ${to}` })
  })

  // The /fast hint follows the model.
  on('classic.PostModelSwitch', async ($, e, next) => {
    $.ui.invalidate('command.describe')
    const cfg = await load($)
    if (cfg) await noteRoute($, cfg, e.to_model).catch(() => {})
    // The person's switch, or a resume restoring a model; not Claude Code's own (a fallback, opusplan).
    if (cfg && ['command', 'picker', 'resume'].includes(e.source)) leaveClaudeLater($, cfg, e.to_model)
    return next(e)
  }).catch(($, e, next) => next(e))

  // ------------------------------------------------------------ /fallback

  on('command.run', { command: 'fallback' }, async ($, e, next) => {
    const cfg = await load($)
    if (!cfg) return next(e)
    const show = (text: string) => ({ text, isTextDisplayOnly: true as const })
    const arg = e.args.trim().toLowerCase()
    if (arg && arg !== 'on' && arg !== 'off') return show('Usage: /fallback [on | off]')
    const file = await noFallbackFile($, cfg)
    const wasOn = !(await $.fs.exists(file))
    const turnOn = arg ? arg === 'on' : !wasOn
    if (!turnOn) await $.fs.write(file, '')
    else if (!wasOn) await $.fs.remove(file)
    await noteRoute($, cfg).catch(() => {})
    return show(turnOn ? 'Fallbacks on for this session'
      : 'Fallbacks off for this session: requests stay on the selected model. Auto-mode safety checks keep their backups.')
  }).catch(($, e, next) =>
    next.called ? next(e) : { text: `ccp's /fallback failed (${next.error?.kind ?? 'error'}); see claude --debug`, isTextDisplayOnly: true },
  )

  // ------------------------------------------------------------ /usage

  on('command.describe', { command: 'usage' }, async ($, e, next) => {
    if (!(await load($))) return next(e)
    return next({ ...e, description: "Claude, ChatGPT and proxy limits (Claude Code's own page: /status, Usage tab)" })
  })

  on('command.run', { command: 'usage' }, async ($, e, next) => {
    const cfg = await load($)
    if ((await $.env.get('CCP_UNINSTALL')) === '1') {
      return { text: await (st.syncing ?? removeFromSettings($)), isTextDisplayOnly: true }
    }
    if (!cfg) {
      if (!st.loadError) return next(e)
      return { text: `ccp's settings didn't load: ${st.loadError}\n\nClaude Code's own usage page: /status, Usage tab`, isTextDisplayOnly: true }
    }
    const synced = refresh($, cfg)
    const now = Math.floor(Date.now() / 1000)
    const out: string[] = []
    const row = (name: string, pct: number, reset?: number) =>
      `  ${name.padEnd(8)}${`${Math.round(pct)}%`.padStart(4)} used${reset ? ` · resets in ${until(reset, now)}` : ''}`

    const cswap = runJson($, ['cswap', 'codex', 'list', '--json'])
    const [usage, codex, proxy] = await Promise.all([
      cfg.subscription ? $.session.usage().catch(() => undefined) : undefined,
      cswap.then(list => chatgptLimits($, now, list)),
      synced,
    ])

    if (cfg.subscription) {
      out.push('Claude subscription')
      // Claude Code's own numbers for this session, else the last ones any ccp session saw.
      const names: Record<string, string> = { five_hour: '5-hour', seven_day: 'week' }
      const own = (usage?.rateLimits ?? []).filter(l => names[l.kind])
      const saved = (await $.store.get(LIMITS_KEY)) as ClaudeLimits | undefined
      if (own.length) {
        for (const l of own) out.push(row(names[l.kind] ?? l.kind, l.percentUsed, l.resetsAt ? Date.parse(l.resetsAt) / 1000 : undefined))
      } else if (saved && (saved.five_hour || saved.seven_day)) {
        if (saved.five_hour) out.push(row('5-hour', saved.five_hour.used, saved.five_hour.reset))
        if (saved.seven_day) out.push(row('week', saved.seven_day.used, saved.seven_day.reset))
        if (now - saved.at > 60) out.push(`  (as of ${until(now, saved.at)} ago)`)
      } else {
        out.push('  no numbers yet: they come with the first Claude reply')
      }
    }
    const routes = await routeNotices($, cfg, now)
    if (routes.length) out.unshift('Routing', ...routes.map(line => `  ${line}`), '')
    out.push(...await routingStatus($, cfg, now))

    const chatgpt = (codex: ChatgptLimits, where = '') => {
      out.push('', `ChatGPT plan${codex.plan ? ` (${codex.plan})` : ''}${where}`)
      if (codex.signIn) out.push(`  ${codex.signIn}`)
      for (const l of codex.limits ?? []) out.push(row(l.name, l.used, l.reset))
      if (codex.note) out.push(`  ${codex.note}`)
    }
    // Which account the proxy's ChatGPT models use: the login here, or another one with its own limits.
    const { account: used, note } = proxyAccount(await cswap) ?? {}
    chatgpt(codex, used ? `, this computer${used.active ? ' and the proxy' : ''}` : '')
    if (used && !used.active) chatgpt(codexLimitsFrom(used, now), `, the proxy: ${used.alias ?? `account ${used.number}`}`)
    if (note) out.push(`  ${note}`)

    const speeds = st.speeds.rows()
    if (speeds.length) out.push('', 'Session speed (medians)', ...speeds)

    out.push('', 'Proxy')
    out.push(`  ${cfg.proxy_url} · ${proxy}`)
    out.push(`  fast mode ${(await fastOn($, cfg)) ? `on (${cfg.fast.join(', ')})` : 'off'} for this session`)
    out.push(`  fallbacks ${(await fallbacksOn($, cfg)) ? 'on' : 'off'} for this session`)

    out.push('', "Claude Code's own usage page: /status, Usage tab")
    return { text: out.join('\n'), isTextDisplayOnly: true }
  }).catch(($, e, next) =>
    next.called ? next(e) : { text: `ccp's /usage failed (${next.error?.kind ?? 'error'}); Claude Code's own page: /status, Usage tab`, isTextDisplayOnly: true },
  )
}
