// Filesystem helpers with Python's semantics: Path.resolve() on paths that may not exist,
// write-then-rename, read_json's silent default, Path.touch() (mtime), sorted listings, stdin.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, utimesSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, isAbsolute, join, sep } from 'node:path'
import type { Readable } from 'node:stream'
import { cmpCodePoints } from './pycompat.ts'

const errCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code

/**
 * Path(p).resolve() / os.path.realpath(p): absolute, symlinks followed component by component as
 * far as the path exists (macOS: /var -> /private/var), the missing rest kept as written.
 */
export function resolvePath(p: string, cwd: string = process.cwd()): string {
  const abs = isAbsolute(p) ? p : `${cwd}${sep}${p}`
  let cur: string = sep
  for (const part of abs.split(sep)) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      cur = dirname(cur)
      continue
    }
    const cand = join(cur, part)
    let exists = true
    try {
      lstatSync(cand)
    } catch {
      exists = false
    }
    if (!exists) {
      cur = cand
      continue
    }
    try {
      cur = realpathSync(cand)
    } catch {
      cur = cand // a dangling or looping link: kept as written, like realpath(strict=False)
    }
  }
  return cur
}

/** Path.exists(): follows symlinks, so a dangling link does not exist. */
export function exists(p: string): boolean {
  return existsSync(p)
}

/** Write a file whole or not at all: a temp file next to it, then rename. */
export function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = join(dirname(path), `.${basename(path)}.${randomUUID().replaceAll('-', '')}.tmp`)
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, path)
}

/** JSON from a file, or `dflt` when the file is missing or not JSON (the old Python CLI: read_json). */
export function readJson<T = unknown>(path: string, dflt: T): unknown | T {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (e) {
    if (errCode(e) === 'ENOENT') return dflt
    throw e
  }
  try {
    return JSON.parse(text)
  } catch {
    return dflt
  }
}

/** Path.touch(): create the file if missing, else set its mtime (and atime) to now. */
export function touch(path: string): void {
  const now = new Date()
  try {
    utimesSync(path, now, now)
  } catch (e) {
    if (errCode(e) !== 'ENOENT') throw e
    writeFileSync(path, '', { flag: 'a' })
  }
}

/** The machine boot id (Linux), or null where none can be read. LW_BOOT_ID_FILE overrides the path (tests). */
export function bootId(): string | null {
  try {
    return readFileSync(process.env.LW_BOOT_ID_FILE ?? '/proc/sys/kernel/random/boot_id', 'utf8').trim() || null
  } catch {
    return null
  }
}

/** Touch a broker's alive marker and record the boot id in it (the one writer every alive marker goes through). */
export function touchAlive(path: string): void {
  const id = bootId()
  if (id === null) touch(path)
  else writeFileSync(path, id)
}

/** Whether a marker was written under another boot than this one: its broker is dead whatever its age. Unknown ids (none readable, or an empty marker) are never "another boot". */
export function otherBoot(path: string): boolean {
  const now = bootId()
  if (now === null) return false
  try {
    const was = readFileSync(path, 'utf8').trim()
    return was !== '' && was !== now
  } catch {
    return false
  }
}

/** A directory's entry names in code point order; [] when it does not exist. */
export function listSorted(dir: string): string[] {
  try {
    return readdirSync(dir).sort(cmpCodePoints)
  } catch (e) {
    if (errCode(e) === 'ENOENT' || errCode(e) === 'ENOTDIR') return []
    throw e
  }
}

function segmentRe(seg: string): RegExp {
  const src = seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.')
  return new RegExp(`^${src}$`, 's')
}

/**
 * Path(dir).glob(pattern) for `/`-separated patterns whose segments may hold `*` and `?`, sorted:
 * each level is listed in code point order, so the result is in sorted path order. Like pathlib,
 * `*` also matches names that start with a dot.
 */
export function globSorted(dir: string, pattern: string): string[] {
  let found = [dir]
  for (const seg of pattern.split('/')) {
    const next: string[] = []
    const wild = /[*?]/.test(seg)
    const re = segmentRe(seg)
    for (const d of found) {
      if (!wild) {
        if (exists(join(d, seg))) next.push(join(d, seg))
        continue
      }
      for (const name of listSorted(d)) {
        if (re.test(name)) next.push(join(d, name))
      }
    }
    found = next
  }
  return found
}

/**
 * All of stdin as text (`-` arguments). Read as a stream, so a TTY reads until end of input and a
 * non-blocking descriptor waits for data instead of failing with EAGAIN.
 */
export async function readStdin(stream: Readable = process.stdin): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}
