// A small TOML reader for ccp's config.toml: tables, arrays of tables, inline tables, arrays,
// strings, numbers and booleans. Dates and times aren't supported (ccp has none).

export class TomlError extends Error {}

type Table = Record<string, unknown>

const isTable = (v: unknown): v is Table => typeof v === 'object' && v !== null && !Array.isArray(v)

export function parseToml(src: string): Table {
  const root: Table = {}
  let cur: Table = root
  let i = 0
  let line = 1
  // Tables made by a [header] or [[header]], which a second [header] may not redefine.
  const defined = new Set<Table>()

  const fail = (msg: string): never => {
    throw new TomlError(`line ${line}: ${msg}`)
  }
  const ws = () => {
    while (src[i] === ' ' || src[i] === '\t') i++
  }
  const comment = () => {
    if (src[i] === '#') while (i < src.length && src[i] !== '\n') i++
  }
  const newline = (): boolean => {
    if (src[i] === '\n') {
      i++
      line++
      return true
    }
    if (src[i] === '\r' && src[i + 1] === '\n') {
      i += 2
      line++
      return true
    }
    return false
  }
  const blank = () => {
    for (;;) {
      ws()
      comment()
      if (!newline()) return
    }
  }
  const expect = (s: string) => {
    if (!src.startsWith(s, i)) fail(`expected ${JSON.stringify(s)}`)
    i += s.length
  }

  const escape = (): string => {
    const c = src[i++]
    const simple: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' }
    if (c !== undefined && c in simple) return simple[c] as string
    if (c === 'u' || c === 'U') {
      const n = c === 'u' ? 4 : 8
      const hex = src.slice(i, i + n)
      if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== n) fail('bad unicode escape')
      i += n
      return String.fromCodePoint(parseInt(hex, 16))
    }
    return fail(`bad escape \\${c ?? ''}`)
  }

  const basic = (): string => {
    if (src.startsWith('"""', i)) {
      i += 3
      newline()
      let out = ''
      for (;;) {
        if (i >= src.length) fail('unterminated string')
        if (src.startsWith('"""', i)) {
          i += 3
          return out
        }
        if (src[i] === '\\') {
          i++
          if (src[i] === '\n' || src[i] === '\r' || src[i] === ' ' || src[i] === '\t') {
            // a line-ending backslash: drop it and the whitespace that follows
            for (;;) {
              ws()
              if (!newline()) break
            }
          } else {
            out += escape()
          }
        } else if (newline()) {
          out += '\n'
        } else {
          out += src[i++]
        }
      }
    }
    i++
    let out = ''
    for (;;) {
      const c = src[i]
      if (c === undefined || c === '\n') fail('unterminated string')
      if (c === '"') {
        i++
        return out
      }
      if (c === '\\') {
        i++
        out += escape()
      } else {
        out += c
        i++
      }
    }
  }

  const literal = (): string => {
    if (src.startsWith("'''", i)) {
      i += 3
      newline()
      const end = src.indexOf("'''", i)
      if (end < 0) fail('unterminated string')
      const s = src.slice(i, end)
      line += s.split('\n').length - 1
      i = end + 3
      return s
    }
    i++
    const end = src.indexOf("'", i)
    const nl = src.indexOf('\n', i)
    if (end < 0 || (nl >= 0 && nl < end)) fail('unterminated string')
    const s = src.slice(i, end)
    i = end + 1
    return s
  }

  const keyPart = (): string => {
    if (src[i] === '"') return basic()
    if (src[i] === "'") return literal()
    const m = /^[A-Za-z0-9_-]+/.exec(src.slice(i, i + 256))
    if (!m) fail('expected a key')
    i += (m as RegExpExecArray)[0].length
    return (m as RegExpExecArray)[0]
  }

  const key = (): string[] => {
    const parts: string[] = []
    for (;;) {
      ws()
      const part = keyPart()
      if (part === '__proto__' || part === 'constructor' || part === 'prototype') fail('reserved key')
      parts.push(part)
      ws()
      if (src[i] !== '.') return parts
      i++
    }
  }

  const value = (): unknown => {
    const c = src[i]
    if (c === '"') return basic()
    if (c === "'") return literal()
    if (c === '[') {
      i++
      const arr: unknown[] = []
      for (;;) {
        blank()
        if (src[i] === ']') {
          i++
          return arr
        }
        arr.push(value())
        blank()
        if (src[i] === ',') {
          i++
          continue
        }
        blank()
        expect(']')
        return arr
      }
    }
    if (c === '{') {
      i++
      const t: Table = {}
      ws()
      if (src[i] === '}') {
        i++
        return t
      }
      for (;;) {
        const k = key()
        expect('=')
        ws()
        put(t, k, value())
        ws()
        if (src[i] === ',') {
          i++
          ws()
          continue
        }
        expect('}')
        return t
      }
    }
    if (src.startsWith('true', i)) {
      i += 4
      return true
    }
    if (src.startsWith('false', i)) {
      i += 5
      return false
    }
    const m = /^[+-]?(?:0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?|inf|nan)/.exec(src.slice(i, i + 64))
    if (!m) return fail('expected a value')
    const text = (m as RegExpExecArray)[0]
    if (/^[+-]?\d{4}-/.test(src.slice(i, i + 8))) fail('dates are not supported')
    i += text.length
    const t = text.replace(/_/g, '')
    if (/inf$/.test(t)) return t.startsWith('-') ? -Infinity : Infinity
    if (/nan$/.test(t)) return NaN
    if (/^[+-]?0[xob]/.test(t)) {
      const sign = t.startsWith('-') ? -1 : 1
      return sign * Number(t.replace(/^[+-]/, ''))
    }
    return Number(t)
  }

  // Walk to the table a dotted key names, making tables on the way; an array of tables
  // stands for its last element.
  const walk = (from: Table, path: string[]): Table => {
    let t = from
    for (const p of path) {
      let next = t[p]
      if (next === undefined) {
        next = {}
        t[p] = next
      }
      if (Array.isArray(next)) next = next[next.length - 1]
      if (!isTable(next)) fail(`${path.join('.')} is not a table`)
      t = next as Table
    }
    return t
  }

  const put = (t: Table, k: string[], v: unknown) => {
    const parent = walk(t, k.slice(0, -1))
    const last = k[k.length - 1] as string
    if (last in parent) fail(`${k.join('.')} is set twice`)
    parent[last] = v
  }

  for (;;) {
    blank()
    if (i >= src.length) return root
    if (src.startsWith('[[', i)) {
      i += 2
      const path = key()
      expect(']]')
      const parent = walk(root, path.slice(0, -1))
      const last = path[path.length - 1] as string
      const existing = parent[last]
      if (existing !== undefined && !Array.isArray(existing)) fail(`${path.join('.')} is not an array of tables`)
      const arr = (existing as Table[] | undefined) ?? []
      parent[last] = arr
      const t: Table = {}
      arr.push(t)
      defined.add(t)
      cur = t
    } else if (src[i] === '[') {
      i++
      const path = key()
      expect(']')
      const t = walk(root, path)
      if (defined.has(t)) fail(`[${path.join('.')}] is defined twice`)
      defined.add(t)
      cur = t
    } else {
      const k = key()
      expect('=')
      ws()
      put(cur, k, value())
    }
    ws()
    comment()
    if (i < src.length && !newline()) fail('expected the end of the line')
  }
}
