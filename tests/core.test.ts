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
  claudeLimitsFrom,
  managedEnv,
  modelsFrom,
  parseConfig,
  planRestriction,
  planSettings,
  proxyModelList,
  removeSettings,
  updateSettings,
  decide,
  filterBeta,
  isFast,
  limitFrom,
  proxyBody,
  proxyHeaders,
  proxyReset,
  routeChain,
  until,
} from '../plugin/hooks/core.ts'
import { TomlError, parseToml } from '../plugin/hooks/toml.ts'

const base: Config = {
  proxy_url: 'http://proxy',
  subscription: true,
  restrict_to_proxy_models: false,
  default_model: '',
  on_limit: 'deny',
  fallbacks: {},
  api_prefix: 'api/',
  auto_mode_model: '',
  auto_mode_fallbacks: [],
  max_tools: {},
  keep_mcp: [],
  fast: [],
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


test('ordered fallbacks: exact match before longest prefix, one hop per quota pool', () => {
  const c = config(`
on_limit = "default/id"
[fallbacks]
"gpt/*" = ["claude-opus-5-5", "other/x"]
"gpt/big*" = ["other/y"]
"gpt/big" = ["gpt/small", "local/one", "local/two", "claude-sonnet-5-5"]
"local/*" = ["gpt/big", "extra/unused"]
"claude-haiku-*" = []`)
  assert.deepEqual(routeChain(c, 'gpt/big:fast'), ['gpt/big:fast', 'local/one', 'claude-sonnet-5-5'])
  assert.deepEqual(routeChain(c, 'gpt/bigger'), ['gpt/bigger', 'other/y'])
  assert.deepEqual(routeChain(c, 'gpt/small'), ['gpt/small', 'claude-opus-5-5', 'other/x'])
  assert.deepEqual(routeChain(c, 'claude-opus-5-5'), ['claude-opus-5-5', 'default/id'])
  assert.deepEqual(routeChain(c, 'claude-haiku-5-5'), ['claude-haiku-5-5'])
  assert.deepEqual(routeChain(c, NO_CHECK_MODEL), [NO_CHECK_MODEL])
  assert.deepEqual(routeChain({ ...c, subscription: false, default_model: 'gpt/small' }, 'claude-opus-5-5'), ['gpt/small', 'other/x'])
})

test('checker fallbacks are separate from chat and skip Claude without a subscription', () => {
  const c = config('auto_mode_model = "gpt/check"\nauto_mode_fallbacks = ["gpt/other", "claude-sonnet-5-5", "local/check"]')
  assert.deepEqual(checkerChain(c, c.auto_mode_model), ['gpt/check', 'claude-sonnet-5-5', 'local/check'])
  assert.deepEqual(checkerChain({ ...c, subscription: false }, c.auto_mode_model), ['gpt/check', 'local/check'])
  assert.deepEqual(routeChain(c, c.auto_mode_model), ['gpt/check'])
  assert.throws(() => config('auto_mode_fallbacks = ["local/check"]'), ConfigError)
  assert.throws(() => config('auto_mode_model = "gpt/check"\nauto_mode_fallbacks = [42]'), ConfigError)
})

test('proxy cooldown: seconds, HTTP dates, unix timestamps and bounded default', () => {
  assert.equal(proxyReset({ 'retry-after': '27' }, 1000), 1027)
  assert.equal(proxyReset({ 'retry-after': new Date(2000000).toUTCString() }, 1000), 2000)
  assert.equal(proxyReset({ 'x-ratelimit-reset': '3000' }, 1000), 3000)
  assert.equal(proxyReset({ 'retry-after': 'bad' }, 1000), 1060)
  assert.equal(proxyReset({ 'x-ratelimit-reset': '999' }, 1000), 1060)
})

test('beta filter', () => {
  assert.equal(filterBeta('oauth-2025-04-20, dangerous-tool-use-2026-09-03,context-1m-2025-08-07'), 'context-1m-2025-08-07')
  assert.equal(filterBeta('oauth-2025-04-20'), '')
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

test('body rewrite', () => {
  const out = proxyBody({ model: 'claude-x', safeguards: { a: 1 }, metadata: { user_id: 'u' }, messages: [] }, 'local/qwen3', cfg(), false)
  assert.equal(out.model, 'local/qwen3')
  assert.equal('safeguards' in out, false)
  assert.equal('metadata' in out, false)
  assert.deepEqual(out.messages, [])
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

// ---------------------------------------------------------------- config.toml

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
  assert.equal(checkModel(c, false), null)
  assert.equal(checkModel(c, true), NO_CHECK_MODEL)
  assert.equal(checkModel({ ...c, subscription: false }, false), NO_CHECK_MODEL)
  assert.equal(checkModel({ ...c, auto_mode_model: 'local/check' }, true), 'local/check')
  assert.equal(decide(c, 'claude-sonnet-5-5', true), 'local/chat')
  assert.equal(decide(c, 'claude-sonnet-5-5', true, true), NO_CHECK_MODEL)
  assert.equal(decide(c, 'local/check', true, true), 'local/check')
  assert.equal(decide(c, 'claude-sonnet-5-5', false, true), null)
  assert.deepEqual(managedEnv(c), {})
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

test('environment Claude Code needs', () => {
  assert.deepEqual(managedEnv(config('')), {})
  assert.deepEqual(managedEnv(config('auto_mode_model = "gpt/x"')), { CLAUDE_CODE_AUTO_MODE_MODEL: 'gpt/x' })
  const env = managedEnv(config('subscription = false\ndefault_model = "gpt/gpt-6"'))
  assert.ok(env.ANTHROPIC_AUTH_TOKEN)
  assert.equal(env.CLAUDE_CODE_AUTO_MODE_SERVER, '0')
  assert.equal(env.ANTHROPIC_DEFAULT_MODEL, 'gpt/gpt-6')
  assert.equal(env.CLAUDE_CODE_AUTO_MODE_MODEL, NO_CHECK_MODEL)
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

test('proxy-only model restriction: opt-in config', () => {
  const off = config('subscription = false\ndefault_model = "gpt/a"')
  assert.equal(off.restrict_to_proxy_models, false)
  assert.equal(proxyModelList(off, [['gpt/a', 'A']]), undefined)
  const on = config('subscription = false\ndefault_model = "gpt/a"\nrestrict_to_proxy_models = true\n'
    + 'auto_mode_model = "gpt/check"\nauto_mode_fallbacks = ["local/checker", "claude-sonnet-5-5"]\n')
  assert.equal(on.restrict_to_proxy_models, true)
  // restricted mode needs a valid proxy default and checker
  assert.throws(() => config('subscription = false\ndefault_model = "not-prefixed"\nrestrict_to_proxy_models = true'), ConfigError)
  assert.throws(() => config('subscription = false\ndefault_model = "gpt/"\nrestrict_to_proxy_models = true'), ConfigError)
  assert.throws(() => config('subscription = false\ndefault_model = "gpt/a"\nrestrict_to_proxy_models = "yes"'), ConfigError)
  // the list only applies to proxy-only mode
  assert.equal(proxyModelList({ ...on, subscription: true }, [['gpt/a', 'A']]), undefined)
})

test('proxy-only model list includes hidden and extra models and the checker', () => {
  const c = cfg({
    subscription: false, restrict_to_proxy_models: true, default_model: 'gpt/a', auto_mode_model: 'gpt/check',
    auto_mode_fallbacks: ['local/checker', 'claude-sonnet-5-5'],
    picker: { ...base.picker, extra: [{ model: 'local/extra', label: 'Extra' }], hide: ['gpt/*'] },
  })
  const catalog: [string, string][] = [['gpt/a', 'A'], ['gpt/b', 'B'], ['local/extra', 'Extra'], ['unprefixed', 'U']]
  assert.deepEqual(proxyModelList(c, catalog), ['gpt/a', 'gpt/b', 'gpt/check', 'local/checker', 'local/extra'])
  // proxy unavailable, last list known: keep it and add a newly configured checker
  assert.deepEqual(proxyModelList({ ...c, default_model: 'gpt/new' }, undefined, ['gpt/a', 'local/extra']),
    ['gpt/a', 'gpt/check', 'gpt/new', 'local/checker', 'local/extra'])
  // no catalog and nothing remembered: leave the setting untouched
  assert.equal(proxyModelList(c, []), undefined)
  assert.equal(proxyModelList(c, [], undefined), undefined)
})

test('proxy-only list rejects empty, incomplete and malformed catalogs', () => {
  const ok = JSON.stringify({ data: [{ id: 'gpt/a' }, { id: 'local/b' }] })
  assert.deepEqual(modelsFrom(ok, true), [['gpt/a', 'gpt/a'], ['local/b', 'local/b']])
  for (const bad of [
    JSON.stringify({ data: [] }),
    JSON.stringify({ data: [{ id: 'unprefixed' }] }),
    JSON.stringify({ data: [{ id: 'gpt/a' }, { id: 'gpt/b c' }] }),
    JSON.stringify({ data: [{ id: 'gpt/a' }, {}] }),
    JSON.stringify({ data: [{ id: 'gpt/a' }], has_more: true }),
    JSON.stringify({ data: [{ id: 'gpt/a' }], next_page_token: 'next' }),
  ]) {
    assert.throws(() => modelsFrom(bad, true), /incomplete|no model list/, bad)
  }
  assert.deepEqual(modelsFrom(JSON.stringify({ data: [{ id: 'unprefixed' }] })), [['unprefixed', 'unprefixed']])
})

test('proxy-only list owns only its own availableModels', () => {
  const wanted = ['gpt/a', 'gpt/check']
  const set = planRestriction({ theme: 'dark' }, wanted)
  assert.deepEqual(set.settings, { theme: 'dark', availableModels: wanted })
  assert.deepEqual(set.owned, wanted)
  assert.equal(set.conflict, false)
  // nothing to change once it matches
  assert.equal(planRestriction(set.settings!, wanted, wanted).settings, null)
  // a user-managed list (or one edited since) is never touched
  const foreign = { availableModels: ['gpt/other'] }
  assert.deepEqual(planRestriction(foreign, wanted), { settings: null, owned: undefined, conflict: true })
  assert.equal(planRestriction(foreign, undefined, undefined).settings, null)
  assert.equal(planRestriction({ availableModels: wanted }, wanted).settings, null)
  // removal only restores when the list is still ours
  assert.deepEqual(planRestriction(set.settings!, undefined, wanted).settings, { theme: 'dark' })
  assert.equal(planRestriction({ availableModels: ['edited'] }, undefined, wanted).settings, null)
  // opt-out with nothing to remove is a no-op
  assert.equal(planRestriction({ theme: 'dark' }, undefined, undefined).settings, null)
})
