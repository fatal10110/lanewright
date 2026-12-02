// Python behaviors the CLI's output and messages depend on: repr() in error messages, json.dumps
// formatting (agents look for `"stop": true`), truthiness, str.strip/split/splitlines, float()
// and int() parsing, sorted() order, and the --set value parser.
import { CliError } from './errors.ts'

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Map)

/** Python's truthiness: None, False, 0, '', [] and {} are false ([] and {} are true in JS). */
export function pyTruthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === '') return false
  if (typeof v === 'number' && Number.isNaN(v)) return true
  if (Array.isArray(v)) return v.length > 0
  if (v instanceof Map || v instanceof Set) return v.size > 0
  if (isObject(v)) return Object.keys(v).length > 0
  return true
}

/** dict.get(key, default): the default only when the key is missing (a null value is returned). */
export function pyGet(obj: unknown, key: string, dflt: unknown = null): unknown {
  return isObject(obj) && Object.hasOwn(obj, key) ? obj[key] : dflt
}

/** Python ==, for JSON values (True == 1, 1 == 1.0, deep lists and dicts). */
export function pyEq(a: unknown, b: unknown): boolean {
  const num = (v: unknown) => (typeof v === 'boolean' ? Number(v) : v)
  if ((typeof a === 'number' || typeof a === 'boolean') && (typeof b === 'number' || typeof b === 'boolean')) {
    return num(a) === num(b)
  }
  if (a === undefined) a = null
  if (b === undefined) b = null
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => pyEq(x, b[i]))
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a)
    return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && pyEq(a[k], b[k]))
  }
  return a === b
}

/** `x in seq` for a list. */
export function pyIn(x: unknown, seq: readonly unknown[]): boolean {
  return seq.some((y) => pyEq(x, y))
}

// Python's str.isspace() characters, for strip() and split().
const WS = ' \\t\\n\\r\\x0b\\x0c\\x1c-\\x1f\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000'
const STRIP_RE = new RegExp(`^[${WS}]+|[${WS}]+$`, 'g')
const SPLIT_RE = new RegExp(`[${WS}]+`)

/** str.strip() with no argument. */
export function pyStrip(s: string): string {
  return s.replace(STRIP_RE, '')
}

/** str.split() with no argument: runs of whitespace separate, no empty strings. */
export function pySplit(s: string): string[] {
  const t = pyStrip(s)
  return t ? t.split(SPLIT_RE) : []
}

/** str.splitlines(): every Python line boundary, no trailing empty line. */
export function pySplitlines(s: string): string[] {
  const parts = s.split(/\r\n|[\n\r\x0b\x0c\x1c\x1d\x1e\x85\u2028\u2029]/)
  if (parts.length && parts[parts.length - 1] === '') parts.pop()
  return parts
}

/** Code point order, the order Python's sorted() gives strings. */
export function cmpCodePoints(a: string, b: string): number {
  const x = [...a]
  const y = [...b]
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!
    if (d) return d
  }
  return x.length - y.length
}

export function pySorted(items: Iterable<string>): string[] {
  return [...items].sort(cmpCodePoints)
}

/** float(s): Python's spelling (whitespace, underscores between digits, inf, nan); null when it fails. */
export function pyFloat(s: string): number | null {
  const t = pyStrip(s).toLowerCase()
  const m = /^([+-]?)(inf|infinity|nan)$/.exec(t)
  if (m) return m[2] === 'nan' ? Number.NaN : m[1] === '-' ? -Infinity : Infinity
  const digits = '\\d(?:_?\\d)*'
  const re = new RegExp(`^[+-]?(?:${digits}(?:\\.(?:${digits})?)?|\\.${digits})(?:e[+-]?${digits})?$`)
  return re.test(t) ? Number(t.replaceAll('_', '')) : null
}

/** int(s): base 10, Python's spelling; null when it fails. */
export function pyInt(s: string): number | null {
  const t = pyStrip(s)
  return /^[+-]?\d(?:_?\d)*$/.test(t) ? Number(t.replaceAll('_', '')) : null
}

/** repr(float): the shortest round-trip digits, exponent outside [1e-4, 1e16). */
function floatRepr(n: number): string {
  if (Number.isNaN(n)) return 'nan'
  if (!Number.isFinite(n)) return n > 0 ? 'inf' : '-inf'
  if (Number.isInteger(n) && Math.abs(n) < 1e16) return `${n}.0`
  const [mant, expS] = n.toExponential().split('e') as [string, string]
  const exp = Number(expS)
  const neg = mant.startsWith('-')
  const digits = mant.replace('-', '').replace('.', '')
  let body: string
  if (exp >= -4 && exp < 16) {
    if (exp < 0) body = `0.${'0'.repeat(-exp - 1)}${digits}`
    else if (digits.length > exp + 1) body = `${digits.slice(0, exp + 1)}.${digits.slice(exp + 1)}`
    else body = `${digits}${'0'.repeat(exp + 1 - digits.length)}.0`
  } else {
    const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits
    body = `${m}e${exp < 0 ? '-' : '+'}${String(Math.abs(exp)).padStart(2, '0')}`
  }
  return neg ? `-${body}` : body
}

/**
 * A JSON number as Python prints it. JSON.parse loses 7 vs 7.0, so a safe integer prints as an int;
 * anything else (1.5, 1e300) as a float.
 */
function numRepr(n: number): string {
  return Number.isSafeInteger(n) ? String(n) : floatRepr(n)
}

const NONPRINT = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u

function strRepr(s: string): string {
  const q = s.includes("'") && !s.includes('"') ? '"' : "'"
  let r = q
  for (const ch of s) {
    const c = ch.codePointAt(0)!
    if (ch === q || ch === '\\') r += `\\${ch}`
    else if (ch === '\t') r += '\\t'
    else if (ch === '\n') r += '\\n'
    else if (ch === '\r') r += '\\r'
    else if (c < 0x20 || c === 0x7f) r += `\\x${c.toString(16).padStart(2, '0')}`
    else if (c >= 0x80 && ch !== ' ' && NONPRINT.test(ch)) {
      r += c < 0x100 ? `\\x${c.toString(16).padStart(2, '0')}`
        : c < 0x10000 ? `\\u${c.toString(16).padStart(4, '0')}` : `\\U${c.toString(16).padStart(8, '0')}`
    } else r += ch
  }
  return r + q
}

/** repr() of a JSON value, as the Python CLI's error messages print it. */
export function pyRepr(v: unknown): string {
  if (v === null || v === undefined) return 'None'
  if (v === true) return 'True'
  if (v === false) return 'False'
  if (typeof v === 'number') return numRepr(v)
  if (typeof v === 'string') return strRepr(v)
  if (Array.isArray(v)) return `[${v.map(pyRepr).join(', ')}]`
  if (v instanceof Map) return `{${[...v].map(([k, x]) => `${pyRepr(k)}: ${pyRepr(x)}`).join(', ')}}`
  if (typeof v === 'object') return `{${Object.entries(v).map(([k, x]) => `${strRepr(k)}: ${pyRepr(x)}`).join(', ')}}`
  return String(v)
}

/** str() in an f-string: a string as it is, anything else as repr(). */
export function pyStr(v: unknown): string {
  return typeof v === 'string' ? v : pyRepr(v)
}

/**
 * json.dumps(v, ensure_ascii=False[, indent]): Python's separators (`, ` and `: `; `,` with an
 * indent), NaN and Infinity as Python writes them, a Map in its own order.
 */
export function pyJson(v: unknown, indent?: number): string {
  const nl = (d: number) => (indent === undefined ? '' : `\n${' '.repeat(indent * d)}`)
  const sep = indent === undefined ? ', ' : ','
  const enc = (x: unknown, d: number): string => {
    if (x === null || x === undefined) return 'null'
    if (x === true) return 'true'
    if (x === false) return 'false'
    if (typeof x === 'number') {
      if (Number.isNaN(x)) return 'NaN'
      if (!Number.isFinite(x)) return x > 0 ? 'Infinity' : '-Infinity'
      return numRepr(x)
    }
    if (typeof x === 'string') return JSON.stringify(x)
    const entries: [string, unknown][] | null = x instanceof Map ? [...x].map(([k, y]) => [String(k), y])
      : Array.isArray(x) ? null : Object.entries(x as object)
    if (entries === null) {
      const a = x as unknown[]
      if (!a.length) return '[]'
      return `[${a.map((y) => nl(d + 1) + enc(y, d + 1)).join(sep)}${nl(d)}]`
    }
    const kept = entries.filter(([, y]) => y !== undefined)
    if (!kept.length) return '{}'
    return `{${kept.map(([k, y]) => `${nl(d + 1)}${JSON.stringify(k)}: ${enc(y, d + 1)}`).join(sep)}${nl(d)}}`
  }
  return enc(v, 0)
}

/**
 * json.dumps(..., sort_keys=True): every object, nested ones too, as a Map in code point order of
 * its keys, for pyJson to print in that order (a plain object would list integer-like keys first).
 */
export function pySortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(pySortKeys)
  if (v === null || typeof v !== 'object' || v instanceof Map) return v
  const keys = Object.keys(v).sort(cmpCodePoints)
  return new Map(keys.map((k) => [k, pySortKeys((v as Record<string, unknown>)[k])]))
}

/**
 * A --set value: JSON when it parses, else the raw string. `NaN`, `Infinity` and `-Infinity` are
 * not JSON here, so they stay strings (Python stored them as floats that read_json then dropped).
 */
export function parseValue(v: string): unknown {
  try {
    return JSON.parse(v)
  } catch {
    return v
  }
}

/**
 * --set key=value pairs into an object, in order (a later key wins). Keys are defined as own data
 * properties, so `__proto__=...` stores a key named `__proto__` (as Python's dict does) instead of
 * setting the object's prototype.
 */
export function parseSets(pairs: readonly string[] | null | undefined): Record<string, unknown> {
  const res: Record<string, unknown> = {}
  for (const p of pairs ?? []) {
    const i = p.indexOf('=')
    if (i < 0) throw new CliError(`--set wants key=value, got ${pyRepr(p)}`)
    Object.defineProperty(res, p.slice(0, i), { value: parseValue(p.slice(i + 1)), enumerable: true, writable: true, configurable: true })
  }
  return res
}

/** --data: a JSON object, `-` for stdin (read by `readStdin`), none for {}. */
export async function parseData(raw: string | null | undefined, readStdin: () => Promise<string>): Promise<Record<string, unknown>> {
  if (raw === null || raw === undefined) return {}
  const text = raw === '-' ? await readStdin() : raw
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch (e) {
    throw new CliError(`--data is not JSON: ${(e as Error).message}`)
  }
  if (!isObject(data)) throw new CliError('--data must be a JSON object')
  return data
}
