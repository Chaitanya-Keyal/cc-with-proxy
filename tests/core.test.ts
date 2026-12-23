// Unit tests for the mod's rules: node --test tests/
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  type Config,
  ConfigError,
  NO_CHECK_MODEL,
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
  managedEnv,
  continuesThread,
  modelsFrom,
  parseConfig,
  planSettings,
  removeSettings,
  updateSettings,
  decide,
  filterBeta,
  isFast,
  limitFrom,
  proxyAccount,
  proxyBody,
  proxyHeaders,
  proxyReset,
  proxyRetry,
  proxySessionModel,
  quotaPool,
  routeChain,
  until,
} from '../plugin/hooks/core.ts'
import { TomlError, parseToml } from '../plugin/hooks/toml.ts'

const base: Config = {
  proxy_url: 'http://proxy',
  subscription: true,
  default_model: '',
  on_limit: 'deny',
  fallbacks: {},
  api_prefix: 'api/',
  auto_mode_model: '',
  auto_mode_fallbacks: [],
  max_tools: {},
  keep_mcp: [],
  fast: [],
  show_speed: false,
  picker: { sources: [], tiers: [], default_behaves_as: 'claude-sonnet-5-5', extra: [], hide: [] },
  state_dir: '/tmp',
}
const cfg = (over: Partial<Config> = {}): Config => ({ ...base, ...over })

test('routes', () => {
  let c = cfg()
  assert.equal(decide(c, 'claude-opus-5-5', false), null)
  assert.equal(decide(c, 'local/qwen3', false), 'local/qwen3')
  assert.equal(decide(c, 'api/claude-opus-5-5', false), 'api/claude-opus-5-5')
  assert.equal(decide(c, undefined, true), null)
  // deny: the limit changes nothing
  assert.equal(decide(c, 'claude-opus-5-5', true), null)
  // api-key: the same model on the API key
  c = cfg({ on_limit: 'api-key' })
  assert.equal(decide(c, 'claude-haiku-5-5', true), 'api/claude-haiku-5-5')
  assert.equal(decide(c, 'claude-haiku-5-5', false), null)
  // a proxy model
  c = cfg({ on_limit: 'local/qwen3' })
  assert.equal(decide(c, 'claude-haiku-5-5', true), 'local/qwen3')
  // a prefixed model is never rerouted
  assert.equal(decide(c, 'gpt/gpt-6', true), 'gpt/gpt-6')
})

test('no subscription', () => {
  const c = cfg({ subscription: false, default_model: 'gpt/gpt-6' })
  assert.equal(decide(c, 'claude-haiku-5-5', false), 'gpt/gpt-6')
  assert.equal(decide(c, 'local/qwen3', false), 'local/qwen3')
  assert.equal(decide(c, undefined, false), null)
})

test('no subscription: a session on a Claude model moves to a proxy model', () => {
  const c = cfg({ subscription: false, default_model: 'gpt/gpt-6' })
  // the saved pick when it's a proxy model, else default_model
  assert.equal(proxySessionModel(c, 'claude-opus-5-5', 'local/qwen3'), 'local/qwen3')
  assert.equal(proxySessionModel(c, 'claude-opus-5-5', 'claude-opus-5-5'), 'gpt/gpt-6')
  assert.equal(proxySessionModel(c, 'opus', undefined), 'gpt/gpt-6')
  // already on a proxy model, nothing known, or a subscription: leave it
  assert.equal(proxySessionModel(c, 'local/qwen3', 'gpt/gpt-6'), undefined)
  assert.equal(proxySessionModel(c, undefined, 'gpt/gpt-6'), undefined)
  assert.equal(proxySessionModel(cfg({ default_model: 'gpt/gpt-6' }), 'claude-opus-5-5', 'gpt/gpt-6'), undefined)
})


test('ordered fallbacks: exact match before longest prefix, each proxy model and the Claude subscription once', () => {
  const c = config(`
on_limit = "default/id"
[fallbacks]
"gpt/*" = ["claude-opus-5-5", "other/x"]
"gpt/big*" = ["other/y"]
"gpt/big" = ["gpt/big", "gpt/small", "local/one", "local/two", "claude-sonnet-5-5"]
"local/*" = ["gpt/big", "extra/unused"]
"claude-haiku-*" = []`)
  assert.deepEqual(routeChain(c, 'gpt/big:fast'), ['gpt/big:fast', 'gpt/small', 'local/one', 'local/two', 'claude-sonnet-5-5'])
  assert.deepEqual(routeChain(c, 'gpt/bigger'), ['gpt/bigger', 'other/y'])
  assert.deepEqual(routeChain(c, 'gpt/small'), ['gpt/small', 'claude-opus-5-5', 'other/x'])
  assert.deepEqual(routeChain(c, 'claude-opus-5-5'), ['claude-opus-5-5', 'default/id'])
  assert.deepEqual(routeChain(c, 'claude-haiku-5-5'), ['claude-haiku-5-5'])
  assert.deepEqual(routeChain(c, NO_CHECK_MODEL), [NO_CHECK_MODEL])
  assert.deepEqual(routeChain({ ...c, subscription: false, default_model: 'gpt/small' }, 'claude-opus-5-5'), ['gpt/small', 'other/x'])
})

test('/fallback off keeps only the selected model, or default_model without a subscription', () => {
  const c = config('on_limit = "api-key"\n[fallbacks]\n"gpt/*" = ["other/x"]')
  assert.deepEqual(routeChain(c, 'gpt/a').length, 2)
  assert.deepEqual(routeChain(c, 'gpt/a', false), ['gpt/a'])
  assert.deepEqual(routeChain(c, 'claude-opus-5-5').length, 2)
  assert.deepEqual(routeChain(c, 'claude-opus-5-5', false), ['claude-opus-5-5'])
  assert.deepEqual(routeChain({ ...c, subscription: false, default_model: 'gpt/a' }, 'claude-opus-5-5', false), ['gpt/a'])
})

test('with a subscription Claude checks first, then auto_mode_model, then its fallbacks', () => {
  const c = config('auto_mode_model = "gpt/check"\nauto_mode_fallbacks = ["claude-sonnet-5-5", "local/check"]')
  assert.deepEqual(checkerChain(c, 'claude-sonnet-5[1m]'), ['claude-sonnet-5[1m]', 'gpt/check', 'local/check'])
  assert.deepEqual(checkerChain(config('auto_mode_fallbacks = ["local/check"]'), 'claude-sonnet-5'), ['claude-sonnet-5', 'local/check'])
  assert.deepEqual(checkerChain(config(''), 'claude-sonnet-5'), ['claude-sonnet-5'])
  assert.ok(isCheckerModel(CLAUDE_CHECKER, 'claude-sonnet-5[1m]'))
  assert.ok(!isCheckerModel(CLAUDE_CHECKER, 'gpt/check'))
  assert.ok(isCheckerModel('gpt/check', 'gpt/check'))
  assert.ok(!isCheckerModel('gpt/check', 'claude-sonnet-5'))
  assert.ok(!isCheckerModel('', undefined))
  assert.deepEqual(managedEnv(c), WHOLE)
})

test('checker fallbacks are separate from chat and skip Claude without a subscription', () => {
  const c = config('auto_mode_model = "gpt/check"\nauto_mode_fallbacks = ["gpt/other", "claude-sonnet-5-5", "local/check"]')
  assert.deepEqual(checkerChain(c, c.auto_mode_model), ['gpt/check', 'claude-sonnet-5-5', 'local/check'])
  assert.deepEqual(checkerChain({ ...c, subscription: false }, c.auto_mode_model), ['gpt/check', 'local/check'])
  assert.deepEqual(routeChain(c, c.auto_mode_model), ['gpt/check'])
  assert.throws(() => config('subscription = false\ndefault_model = "gpt/x"\nauto_mode_fallbacks = ["local/check"]'), ConfigError)
  assert.throws(() => config('auto_mode_model = "claude-sonnet-5-5"'), ConfigError)
  assert.throws(() => config('auto_mode_model = "gpt/check"\nauto_mode_fallbacks = [42]'), ConfigError)
})

test('proxy cooldown: seconds, HTTP dates, unix timestamps and bounded default', () => {
  assert.equal(proxyReset({ 'retry-after': '27' }, 1000), 1027)
  assert.equal(proxyReset({ 'retry-after': new Date(2000000).toUTCString() }, 1000), 2000)
  assert.equal(proxyReset({ 'x-ratelimit-reset': '3000' }, 1000), 3000)
  assert.equal(proxyReset({ 'retry-after': 'bad' }, 1000), 1060)
  assert.equal(proxyReset({ 'x-ratelimit-reset': '999' }, 1000), 1060)
})

test('a rate limit pauses one proxy model, for a minute at most', () => {
  assert.equal(quotaPool('gpt/a:fast'), quotaPool('gpt/a'))
  assert.notEqual(quotaPool('gpt/b'), quotaPool('gpt/a'))
  assert.equal(quotaPool('claude-opus-5-5'), quotaPool('claude-haiku-5-5'))
  assert.equal(proxyRetry({ 'retry-after': '604800' }, 1000), 1060)
  assert.equal(proxyRetry({ 'x-ratelimit-reset': '9000' }, 1000), 1060)
  assert.equal(proxyRetry({ 'retry-after': '27' }, 1000), 1027)
  assert.equal(proxyRetry({}, 1000), 1060)
})

test('beta filter', () => {
  assert.equal(filterBeta('oauth-2025-04-20, dangerous-tool-use-2026-09-03,context-1m-2025-08-07'), 'context-1m-2025-08-07')
  assert.equal(filterBeta('oauth-2025-04-20'), '')
  // kept when the proxy answers auto mode's review
  assert.equal(filterBeta('oauth-2025-04-20,dangerous-tool-use-2026-09-03', true), 'dangerous-tool-use-2026-09-03')
  assert.equal(proxyHeaders({ 'anthropic-beta': 'dangerous-tool-use-2026-09-03' }, 'k', '', true)['anthropic-beta'], 'dangerous-tool-use-2026-09-03')
  assert.equal('anthropic-beta' in proxyHeaders({ 'anthropic-beta': 'dangerous-tool-use-2026-09-03' }, 'k'), false)
})

test('proxy headers: no Claude credentials, the proxy key, filtered betas', () => {
  const h = proxyHeaders(
    {
      authorization: '[redacted]',
      'X-Api-Key': 'x',
      cookie: 'c',
      'content-length': '9',
      'anthropic-beta': 'oauth-2025-04-20,context-1m-2025-08-07',
      'anthropic-version': '2023-06-01',
    },
    'proxy-key',
  )
  assert.deepEqual(h, {
    'anthropic-beta': 'context-1m-2025-08-07',
    'anthropic-version': '2023-06-01',
    'x-api-key': 'proxy-key',
  })
  assert.equal('anthropic-beta' in proxyHeaders({ 'anthropic-beta': 'oauth-2025-04-20' }, 'k'), false)
  // the session id, for the proxy's prompt cache
  assert.equal(proxyHeaders({}, 'k', 's1')['x-claude-code-session-id'], 's1')
  assert.equal(proxyHeaders({ 'X-Claude-Code-Session-Id': 's0' }, 'k', 's1')['X-Claude-Code-Session-Id'], 's0')
})

test('only proxy review gets the current engine scratchpad; retries keep the original context', () => {
  const mode = { environment: ['existing'], hard_deny: ['keep'] }
  const context = { auto_mode: mode, trusted_directories: { additional: [] } }
  const check = { type: 'dangerous_tool_use', classifier_context: context }
  const other = { type: 'other', classifier_context: context }
  const body = { safeguards: [check, other], messages: [{ role: 'user', content: '/tmp/another/scratchpad' }] }
  const original = structuredClone(body)
  const c = { ...cfg(), proxy_reviews_auto_mode: true }
  const rewrite = (dir: string) => proxyBody(body, 'local/qwen3', c, false, undefined, dir).safeguards
  for (const id of ['123', '456']) {
    const dir = `/tmp/claude-1000/s/${id}/scratchpad`
    const [review, unchanged] = rewrite(dir)
    const [first, note, ...extra] = review.classifier_context.auto_mode.environment
    assert.equal(first, 'existing')
    assert.ok(note.includes(JSON.stringify(dir)))
    assert.ok(!note.includes('another'))
    assert.deepEqual(extra, [])
    assert.deepEqual(review.classifier_context, { ...context, auto_mode: { ...mode, environment: [first, note] } })
    assert.deepEqual(unchanged, original.safeguards[1])
    assert.deepEqual(body, original)
    assert.equal(proxyBody(body, 'local/qwen3', cfg(), false, undefined, dir).safeguards, undefined)
  }
})

test('body rewrite', () => {
  const out = proxyBody({
    model: 'claude-x', safeguards: { a: 1 }, metadata: { user_id: 'u' }, thread: { id: 't1' },
    diagnostics: { previous_message_id: 'm1' }, messages: [],
  }, 'local/qwen3', cfg(), false)
  assert.equal(out.model, 'local/qwen3')
  assert.equal('safeguards' in out, false)
  assert.equal('metadata' in out, false)
  assert.equal('thread' in out, false)
  assert.equal('diagnostics' in out, false)
  assert.deepEqual(out.messages, [])
  // the review request stays when the proxy answers it; account metadata never does
  const sg = [{ type: 'dangerous_tool_use', classifier_context: { v: 1 } }]
  const kept = proxyBody({ model: 'claude-x', safeguards: sg, metadata: { user_id: 'u' }, messages: [] },
    'local/qwen3', { ...cfg(), proxy_reviews_auto_mode: true }, false)
  assert.deepEqual(kept.safeguards, sg)
  assert.equal('metadata' in kept, false)
})

test('fast mode', () => {
  const c = cfg({ fast: ['gpt/gpt-6'] })
  const speed = (target: string, session: boolean) => {
    const out = proxyBody({ model: 'claude-x', speed: 'fast', messages: [] }, target, c, isFast(c, target, session))
    return [out.model, out.speed]
  }
  // a :fast id, session or not
  assert.deepEqual(speed('gpt/gpt-5:fast', false), ['gpt/gpt-5', 'fast'])
  // session on: only listed models
  assert.deepEqual(speed('gpt/gpt-6', true), ['gpt/gpt-6', 'fast'])
  assert.deepEqual(speed('gpt/gpt-5', true), ['gpt/gpt-5', undefined])
  // session off: never, even though Claude Code sent speed
  assert.deepEqual(speed('gpt/gpt-6', false), ['gpt/gpt-6', undefined])
  // patterns
  assert.equal(isFast(cfg({ fast: ['gpt/*'] }), 'gpt/gpt-6', true), true)
})

test('deferred tools', () => {
  const out = proxyBody(
    {
      model: 'x',
      tools: [
        { name: 'Bash' },
        { name: 'mcp__a__b', defer_loading: true },
        { name: 'mcp__a__c', defer_loading: true },
        { name: 'mcp__a__d', defer_loading: true },
      ],
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: '1', name: 'mcp__a__d', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: '1', content: [{ type: 'tool_reference', tool_name: 'mcp__a__b' }] }] },
      ],
    },
    'local/x',
    cfg(),
    false,
  )
  assert.deepEqual(out.tools.map((t: any) => t.name), ['Bash', 'mcp__a__b', 'mcp__a__d'])
  assert.equal('defer_loading' in out.tools[1], false)
  assert.equal(out.messages[1].content[0].content[0].type, 'text')
})

test('tool limit', () => {
  const tools: any[] = [{ name: 'Bash' }, { name: 'Read' }]
  for (let i = 0; i < 200; i++) tools.push({ name: `mcp__big__t${i}` })
  tools.push({ name: 'mcp__fav__x' }, { name: 'mcp__used__y' })
  const body = { model: 'm', tools, messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: '1', name: 'mcp__used__y', input: {} }] }] }
  const c = cfg({ keep_mcp: ['fav'], max_tools: { 'gpt/': 128 } })
  const names = proxyBody(body, 'gpt/gpt-6', c, false).tools.map((t: any) => t.name)
  assert.equal(names.length, 128)
  for (const n of ['Bash', 'mcp__fav__x', 'mcp__used__y']) assert.ok(names.includes(n), n)
  // the original order is kept
  assert.deepEqual(names.slice(0, 3), ['Bash', 'Read', 'mcp__big__t0'])
  // no limit for other prefixes
  assert.equal(proxyBody(body, 'local/qwen', c, false).tools.length, 204)
})

test('subscription limit from Anthropic headers', () => {
  const now = 1000
  assert.equal(limitFrom(429, { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-reset': '5000' }, now), 5000)
  // a reset in the past or missing: 15 minutes
  assert.equal(limitFrom(429, { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-reset': '10' }, now), now + 900)
  // a 429 that isn't the subscription limit
  assert.equal(limitFrom(429, {}, now), null)
  assert.equal(limitFrom(200, {}, now), 0)
  assert.equal(limitFrom(500, {}, now), null)
})

test('durations', () => {
  assert.equal(until(1000 + 12 * 60, 1000), '12m')
  assert.equal(until(1000 + 4 * 3600 + 44 * 60, 1000), '4h44m')
  assert.equal(until(1000 + 6 * 86400 + 7 * 3600, 1000), '6d7h')
  assert.equal(until(0, 1000), '0m')
})

test('Claude limits from reply headers', () => {
  const h = {
    'anthropic-ratelimit-unified-5h-utilization': '0.64',
    'anthropic-ratelimit-unified-5h-reset': '1797138000',
    'anthropic-ratelimit-unified-7d-utilization': '0.42',
    'anthropic-ratelimit-unified-7d-reset': '1797379200',
  }
  assert.deepEqual(claudeLimitsFrom(h, 5), { at: 5, five_hour: { used: 64, reset: 1797138000 }, seven_day: { used: 42, reset: 1797379200 } })
  assert.equal(claudeLimitsFrom({}, 5), null)
})

test('ChatGPT limits from cswap: old and new versions, failed checks, extra limits', () => {
  const windows = [{ usedPercent: 61, seconds: 604800, resetAt: 9000 }, { usedPercent: 42, seconds: 18000, resetAt: 2000 }]
  const limits = [{ name: '5-hour', used: 42, reset: 2000 }, { name: 'week', used: 61, reset: 9000 }]
  const from = (state: string, row = {}, usage = {}) => codexLimitsFrom({ usage: { state, ...usage }, ...row }, 1000)

  // Before cswap had the plan and the last good numbers.
  assert.deepEqual(from('ok', {}, { windows }), { plan: undefined, limits })
  assert.deepEqual(from('rate limited'), { note: 'no limits: rate limited' })
  assert.deepEqual(from('login expired'), { note: 'login expired: use Codex once to renew it' })
  assert.deepEqual(from('sign in again'), { note: 'sign in again: run codex login' })

  const plan = { label: 'Plus' }
  const scoped = [{ name: 'Extra', usedPercent: 3, seconds: 18000, resetAt: null }, { name: 'Extra', usedPercent: 1, seconds: 86400, resetAt: 5000 }]
  assert.deepEqual(from('ok', { plan }, { windows: [], scoped }), {
    plan: 'Plus',
    limits: [{ name: 'Extra 5-hour  ', used: 3, reset: undefined }, { name: 'Extra 1d0h    ', used: 1, reset: 5000 }],
  })

  const old = { plan, lastGoodUsage: { windows }, lastGoodAgeSeconds: 720.1 }
  assert.deepEqual(from('unavailable', { ...old, usageError: 'timeout' }), { plan: 'Plus', limits, note: '(as of 12m ago; last check failed: timeout)' })
  assert.deepEqual(from('sign in again', old), { plan: 'Plus', signIn: 'sign in again: run codex login', limits, note: '(as of 12m ago)' })
  // The 5-hour window has reset since the reading.
  assert.equal(codexLimitsFrom({ usage: { state: 'rate limited' }, ...old }, 3000).limits?.[0]?.reset, undefined)
  // An account that isn't the login in use here.
  assert.deepEqual(from('sign in again', { active: false, number: '2' }), { note: 'sign in again: run cswap codex login 2' })
  assert.deepEqual(from('login expired', { active: false, number: '2' }), { note: 'no limits: login expired' })
})

test('the account the proxy uses', () => {
  const accounts = [{ number: '1', active: true }, { number: '2', active: false }]
  const from = (proxy?: object) => proxyAccount({ accounts, proxy })
  assert.equal(from(), undefined)
  assert.equal(proxyAccount(undefined), undefined)
  assert.deepEqual(from({ state: 'ok', selected: '2', selectedOnlyOnProxy: false }), { account: accounts[1] })
  assert.match(from({ state: 'ok', selected: null, selectedOnlyOnProxy: false })?.note ?? '', /no account chosen/)
  assert.match(from({ state: 'ok', selected: null, selectedOnlyOnProxy: true })?.note ?? '', /isn't in cswap/)
  assert.match(from({ state: 'unreachable', selected: null, selectedOnlyOnProxy: false })?.note ?? '', /can't reach/)
  assert.match(from({ state: 'refused', selected: null, selectedOnlyOnProxy: false })?.note ?? '', /refused/)
})

// ---------------------------------------------------------------- config.toml

// Every session sends whole conversations, whichever model it starts on.
const WHOLE = { CLAUDE_CODE_TETHER_LIVE: '0' }
const config = (text: string) => parseConfig(parseToml(text), 'http://proxy:8317/', '/home/me/.cache/ccp')

test('toml', () => {
  const t = parseToml(`
# comment
a = "x" # trailing
b = 'lit\\eral'
c = [1, 2_000, -3.5,
  true]   # spans lines
d = { "gpt/" = 128, e.f = false }
[t.u]
v = """
two
lines"""
[[arr]]
n = 1
[[arr]]
n = 2
`)
  assert.deepEqual(t, {
    a: 'x',
    b: 'lit\\eral',
    c: [1, 2000, -3.5, true],
    d: { 'gpt/': 128, e: { f: false } },
    t: { u: { v: 'two\nlines' } },
    arr: [{ n: 1 }, { n: 2 }],
  })
  assert.equal(parseToml('s = "tab\\tq\\"u\\u00e9"').s, 'tab\tq"u\u00e9')
  for (const bad of ['a = ', 'a = "x', 'a = 1\na = 2', '[t]\n[t]', 'a = 1 b', '__proto__.x = 1', 'd = 1979-05-27']) {
    assert.throws(() => parseToml(bad), TomlError, bad)
  }
})

test('settings: defaults, and the example file', async () => {
  const c = config('')
  assert.equal(c.subscription, true)
  assert.equal(c.proxy_url, 'http://proxy:8317')
  assert.equal(c.picker.default_behaves_as, 'claude-sonnet-5-5')
  assert.equal(c.state_dir, '/home/me/.cache/ccp')
  const { readFileSync } = await import('node:fs')
  const example = config(readFileSync(new URL('../examples/config.toml', import.meta.url), 'utf8'))
  assert.deepEqual(example.max_tools, { 'gpt/': 128 })
  assert.equal(example.picker.sources.length, 3)
})

test('auto mode: a temporary pause does not change login settings or the chat fallback', () => {
  const c = cfg({ on_limit: 'local/chat' })
  assert.equal(checkModel(c), CLAUDE_CHECKER)
  assert.equal(checkModel({ ...c, auto_mode_model: 'local/check' }), CLAUDE_CHECKER)
  assert.equal(checkModel({ ...c, subscription: false }), NO_CHECK_MODEL)
  assert.equal(checkModel({ ...c, subscription: false, auto_mode_model: 'local/check' }), 'local/check')
  assert.equal(decide(c, 'claude-sonnet-5-5', true), 'local/chat')
  assert.equal(decide(c, 'claude-sonnet-5-5', true, true), NO_CHECK_MODEL)
  assert.equal(decide(c, 'local/check', true, true), 'local/check')
  assert.equal(decide(c, 'claude-sonnet-5-5', false, true), null)
  assert.deepEqual(managedEnv(c), WHOLE)
})

test('settings: refuses', () => {
  for (const bad of [
    'nope = 1',
    'proxy_url = "https://other.invalid"',
    'fast = [1]',
    '[fallbacks]\n"gpt/*" = "local/one"',
    '[fallbacks]\n"gpt/*" = ["not-a-model"]',
    '[fallbacks]\n"gpt/*" = ["local/*"]',
    '[fallbacks]\n"gpt/*" = [42]',
    'max_tools = { a = -1 }',
    'subscription = false',
    'subscription = false\ndefault_model = "claude-x"',
    'subscription = false\ndefault_model = "gpt/x"\nauto_mode_model = "claude-sonnet-5"',
    'fast = "gpt/x"',
    'subscription = "no"',
    '[picker]\nnope = 1',
    '[[picker.sources]]\nprefix = "a/"',
  ]) {
    assert.throws(() => config(bad), ConfigError, bad)
  }
})

// ---------------------------------------------------------------- settings.json

test('a thread continuation is recognised; a new thread and a plain request hold everything', () => {
  assert.ok(continuesThread({ thread: { type: 'continue', previous_message_id: 'm1' } }))
  assert.ok(continuesThread({ thread: { type: 'continue' } }))
  assert.ok(continuesThread({ thread: { previous_message_id: 'm1' } }))
  assert.ok(!continuesThread({ thread: { type: 'create' } }))
  assert.ok(!continuesThread({ diagnostics: { previous_message_id: 'm1' } }))
  assert.ok(!continuesThread(undefined))
})

test('environment Claude Code needs', () => {
  assert.deepEqual(managedEnv(config('')), WHOLE)
  assert.deepEqual(managedEnv(config('auto_mode_model = "gpt/x"')), WHOLE)
  assert.equal(managedEnv(config('subscription = false\ndefault_model = "gpt/gpt-6"\nauto_mode_model = "gpt/x"')).CLAUDE_CODE_AUTO_MODE_MODEL, 'gpt/x')
  const env = managedEnv(config('subscription = false\ndefault_model = "gpt/gpt-6"'))
  assert.ok(env.ANTHROPIC_AUTH_TOKEN)
  assert.equal(env.CLAUDE_CODE_AUTO_MODE_SERVER, '0')
  assert.equal(env.ANTHROPIC_DEFAULT_MODEL, 'gpt/gpt-6')
  assert.equal(env.CLAUDE_CODE_AUTO_MODE_MODEL, NO_CHECK_MODEL)
  // a proxy that answers the review: Claude Code keeps asking for it without a login
  const reviewed = managedEnv(config('subscription = false\ndefault_model = "gpt/gpt-6"\nproxy_reviews_auto_mode = true'))
  assert.equal('CLAUDE_CODE_AUTO_MODE_SERVER' in reviewed, false)
  assert.equal(reviewed.ANTHROPIC_DEFAULT_MODEL, 'gpt/gpt-6')
  assert.deepEqual(managedEnv(config('proxy_reviews_auto_mode = true')), WHOLE)
  assert.throws(() => config('proxy_reviews_auto_mode = "yes"'), /proxy_reviews_auto_mode should be a true or false/)
})

test('/model rows', () => {
  const c = config(`
[[picker.sources]]
prefix = "api/"
label = "API"
description = "API credit"
[[picker.tiers]]
pattern = "gpt/*"
behaves_as = "claude-opus-5-5"
[[picker.extra]]
model = "gpt/big(high)"
label = "GPT · Big (high)"
`)
  const models = modelsFrom(JSON.stringify({ data: [
    { id: 'local/qwen', display_name: 'Qwen' }, { id: 'api/claude-opus-5-5', display_name: 'Opus 5.5' },
    { id: 'gpt/big', display_name: 'Big' }, { id: 'unprefixed' }, { nope: 1 },
  ] }))
  const p = buildPicker(c, models)
  assert.deepEqual(p.options.map(r => r.label), ['API · Opus 5.5', 'gpt · Big', 'GPT · Big (high)', 'local · Qwen'])
  assert.equal(p.options[0]?.description, 'API credit')
  assert.deepEqual(p.options.map(r => r.behavesAs), ['claude-opus-5-5', 'claude-opus-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5'])
  assert.equal(p.replaceBuiltInOptions, false)
  assert.equal(buildPicker(config('subscription = false\ndefault_model = "gpt/gpt-6"'), []).replaceBuiltInOptions, true)
  assert.deepEqual(buildPicker(config('[picker]\nhide = ["local/*"]'), [['local/a', 'A'], ['gpt/b', 'B']]).options.map(r => r.model), ['gpt/b'])
  assert.throws(() => modelsFrom('{"error": "nope"}'))
})

test('settings.json: ccp updates only its parts', () => {
  const picker = { replaceBuiltInOptions: false, options: [{ model: 'gpt/b', label: 'B', description: '', behavesAs: 'x' }] }
  const mine = { theme: 'dark', env: { MINE: '1' }, model: 'opus' }
  const s1 = updateSettings(mine, picker, { CLAUDE_CODE_AUTO_MODE_MODEL: 'gpt/x' }, {})
  assert.deepEqual(s1, { ...mine, modelPicker: picker, env: { MINE: '1', CLAUDE_CODE_AUTO_MODE_MODEL: 'gpt/x' } })
  // the same again: nothing to write
  assert.equal(updateSettings(s1!, picker, { CLAUDE_CODE_AUTO_MODE_MODEL: 'gpt/x' }, { CLAUDE_CODE_AUTO_MODE_MODEL: 'gpt/x' }), null)
  // proxy down: the last list stays
  assert.equal(updateSettings(s1!, undefined, { CLAUDE_CODE_AUTO_MODE_MODEL: 'gpt/x' }, { CLAUDE_CODE_AUTO_MODE_MODEL: 'gpt/x' }), null)
  // no longer needed: taken back, unless someone changed it since
  assert.deepEqual(updateSettings(s1!, picker, {}, { CLAUDE_CODE_AUTO_MODE_MODEL: 'gpt/x' })?.env, { MINE: '1' })
  assert.equal(updateSettings({ env: { CLAUDE_CODE_AUTO_MODE_MODEL: 'theirs' }, modelPicker: picker }, picker, {}, { CLAUDE_CODE_AUTO_MODE_MODEL: 'gpt/x' }), null)
  // an env that ends up empty goes
  assert.deepEqual(updateSettings({ env: { A: '1' } }, undefined, {}, { A: '1' }), {})
})

test('picker ownership ignores saved key order but respects manual edits', () => {
  const picker = buildPicker(cfg(), [['local/a', 'A']])
  const saved = { modelPicker: { options: picker.options, replaceBuiltInOptions: false } }
  const newer = buildPicker(cfg(), [['local/b', 'B']])
  assert.equal(updateSettings(saved, picker, {}, {}), null)
  assert.throws(() => updateSettings(saved, newer, {}, {}), ConfigError)
  assert.deepEqual(updateSettings(saved, newer, {}, {}, picker), { modelPicker: newer })
  assert.deepEqual(removeSettings(saved, {}, picker), {})
})

test('settings.json: uninstall takes ccp back out', () => {
  const picker = buildPicker(cfg(), [['chatgpt/gpt-6', 'GPT']])
  const s = { theme: 'dark', model: 'chatgpt/gpt-6', modelPicker: picker, env: { MINE: '1', ANTHROPIC_AUTH_TOKEN: 'ccp-no-subscription' } }
  assert.deepEqual(removeSettings(s, { ANTHROPIC_AUTH_TOKEN: 'ccp-no-subscription' }, picker), { theme: 'dark', env: { MINE: '1' } })
  assert.equal(removeSettings(s, {}, buildPicker(cfg(), [])), null)
  assert.throws(() => updateSettings({ env: { A: 'mine' } }, undefined, { A: 'changed' }, {}), ConfigError)
  assert.deepEqual(removeSettings({ model: 'opus' }, {}), null)
})


test('settings sync claims only settings it actually manages', () => {
  const picker = buildPicker(cfg(), [['local/a', 'A']])
  const myEnv = { CLAUDE_CODE_AUTO_MODE_MODEL: 'local/check' }
  const user = { modelPicker: picker, env: myEnv }
  const plan = planSettings(user, picker, { ...myEnv, ANTHROPIC_DEFAULT_MODEL: 'local/a' }, {})
  assert.equal(plan.ownedPicker, undefined)
  assert.deepEqual(plan.ownedEnv, { ANTHROPIC_DEFAULT_MODEL: 'local/a' })
  assert.deepEqual(removeSettings(plan.settings!, plan.ownedEnv, plan.ownedPicker), user)
  const created = planSettings({}, picker, myEnv, {})
  const unchanged = planSettings(created.settings!, picker, myEnv, created.ownedEnv, created.ownedPicker)
  assert.equal(unchanged.settings, null)
  assert.deepEqual(unchanged.ownedPicker, picker)
  assert.deepEqual(unchanged.ownedEnv, myEnv)
})

test('message threads: ccp turns them off, but keeps a value the user set', () => {
  const picker = buildPicker(cfg(), [['local/a', 'A']])
  const off = managedEnv(config(''))
  const plan = planSettings({}, picker, off, {})
  assert.deepEqual(plan.settings!.env, off)
  assert.deepEqual(removeSettings(plan.settings!, plan.ownedEnv, plan.ownedPicker), {})
  for (const mine of ['0', '1', 'false']) {
    const user = { env: { CLAUDE_CODE_TETHER_LIVE: mine } }
    // set before ccp managed it, or changed since
    for (const last of [{}, mine === '0' ? {} : off]) {
      const kept = planSettings(user, picker, off, last)
      assert.deepEqual(kept.settings, { ...user, modelPicker: picker })
      assert.deepEqual(kept.ownedEnv, {})
      assert.deepEqual(removeSettings(kept.settings!, kept.ownedEnv, kept.ownedPicker), user)
    }
  }
})

test('response speed', () => {
  const speeds = new SessionSpeeds()
  // 350 tokens in 3.5 s, the first after 1.5 s (hidden reasoning counts against the whole time).
  assert.equal(speeds.record('gpt/x', 350, 1000, 2500, 4500), 'gpt/x · 100 tok/s · ttft 1.5s')
  assert.equal(speeds.record('gpt/x', 50, 0, 990, 1000), 'gpt/x · 50 tok/s · ttft 1.0s')
  // No first chunk seen: timed from the start.
  assert.equal(speeds.record('gpt/x', 30, 0, 0, 3000), 'gpt/x · 10 tok/s · ttft 0.0s')
  assert.equal(speeds.record('gpt/x', 0, 0, 10, 1000), undefined)
  assert.equal(speeds.record('gpt/x', 10, 1000, 1000, 1000), undefined)
  assert.equal(config('').show_speed, false)
  assert.equal(config('show_speed = true').show_speed, true)
  assert.throws(() => config('show_speed = "yes"'), ConfigError)
})

test('/usage shows per-model session medians including agents, without rounding samples first', () => {
  const speeds = new SessionSpeeds()
  speeds.record('empty', 0, 0, 5, 500)
  assert.deepEqual(speeds.rows(), [])
  speeds.record('local/a[1m]', 104, 0, 600, 10000)
  speeds.record('local/a', 125, 0, 200, 10000, true)
  assert.equal(speeds.record('local/b', 50, 0, 300, 1000, true), 'local/b (agent) · 50 tok/s · ttft 0.3s')
  assert.deepEqual(speeds.rows(), [
    '  local/a · 11 tok/s · ttft 0.4s · 2 responses',
    '  local/b · 50 tok/s · ttft 0.3s · 1 response',
  ])
  speeds.record('local/a', 9000, 0, 100, 1000)
  assert.equal(speeds.rows()[0], '  local/a · 13 tok/s · ttft 0.2s · 3 responses')
  assert.deepEqual(new SessionSpeeds().rows(), [])
})

test('subagent speeds', () => {
  assert.ok(sameModel('claude-opus-5-5[1m]', 'claude-opus-5-5'))
  assert.ok(!sameModel('tff/kimi-k3.1-pro', 'claude-opus-5-5'))
  assert.ok(!sameModel('', ''))
  const kimi = 'tff/kimi (agent) · 70 tok/s · ttft 3.4s'
  let list = withAgentSpeed([], 'tff/kimi', kimi)
  list = withAgentSpeed(list, 'gpt/x', 'gpt/x (agent) · 40 tok/s · ttft 9.0s')
  list = withAgentSpeed(list, 'tff/kimi', 'tff/kimi (agent) · 80 tok/s · ttft 2.0s')
  assert.deepEqual(list, ['gpt/x (agent) · 40 tok/s · ttft 9.0s', 'tff/kimi (agent) · 80 tok/s · ttft 2.0s'])
  for (const m of ['a/1', 'a/2', 'a/3']) list = withAgentSpeed(list, m, `${m} (agent) · 1 tok/s · ttft 0.0s`)
  assert.equal(list.length, 3)
})
