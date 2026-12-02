import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { after, test } from 'node:test'
import { globSorted, listSorted, readJson, readStdin, resolvePath, touch, writeAtomic } from '../../src/cli/fsx.ts'

const tmp = mkdtempSync(join(tmpdir(), 'lw-fsx-'))
after(() => rmSync(tmp, { recursive: true, force: true }))
const real = realpathSync(tmp)

test('resolvePath follows symlinks along the longest existing prefix', () => {
  mkdirSync(join(tmp, 'target', 'sub'), { recursive: true })
  symlinkSync(join(tmp, 'target'), join(tmp, 'link'))
  // The tail does not exist: the existing prefix is resolved, the rest kept (Path.resolve()).
  assert.equal(resolvePath(join(tmp, 'link', 'sub', 'missing', 'x.json')), join(real, 'target', 'sub', 'missing', 'x.json'))
  assert.equal(resolvePath('sub/../x', join(tmp, 'link')), join(real, 'target', 'x'))
  assert.equal(resolvePath(join(tmp, 'link', 'missing', '..', 'sub')), join(real, 'target', 'sub'))
  assert.equal(resolvePath('.', tmp), real)
})

/** True when the file system under dir folds case (APFS and HFS+ by default): 'B' and 'b' collide. */
function foldsCase(dir: string): boolean {
  const probe = join(dir, 'case-probe')
  writeFileSync(probe, '')
  try {
    return existsSync(join(dir, 'CASE-PROBE'))
  } finally {
    rmSync(probe)
  }
}

test('directory listings and globs come back sorted', () => {
  const d = join(tmp, 'runs')
  mkdirSync(d)
  // Code-point order puts 'B' before 'a'; where 'B' and 'b' would be one directory, 'b' is left out.
  const names = foldsCase(d) ? ['a', '10', '9', 'B'] : ['b', 'a', '10', '9', 'B']
  const sorted = ['10', '9', 'B', 'a', 'b'].filter((r) => names.includes(r))
  for (const r of names) {
    mkdirSync(join(d, r, 'lanes', 'x'), { recursive: true })
    writeFileSync(join(d, r, 'STOP'), '')
    writeFileSync(join(d, r, 'lanes', 'x', 'state.json'), '{}')
  }
  mkdirSync(join(d, 'nostop'))
  assert.deepEqual(listSorted(d), [...sorted, 'nostop'])
  assert.deepEqual(globSorted(d, '*/STOP'), sorted.map((r) => join(d, r, 'STOP')))
  assert.deepEqual(globSorted(join(d, 'a'), 'lanes/*/state.json'), [join(d, 'a', 'lanes', 'x', 'state.json')])
  assert.deepEqual(listSorted(join(d, 'missing')), [])
})

test('touch creates a file, then moves its mtime forward (utimes, not an append)', () => {
  const p = join(tmp, 'broker-helper.alive')
  touch(p)
  assert.equal(readFileSync(p, 'utf8'), '')
  const old = new Date(Date.now() - 3600_000)
  utimesSync(p, old, old)
  touch(p)
  assert.ok(statSync(p).mtimeMs > old.getTime() + 3000_000)
  assert.equal(readFileSync(p, 'utf8'), '')
})

test('writeAtomic replaces the file and leaves no temp file', () => {
  const d = join(tmp, 'atomic', 'deep')
  writeAtomic(join(d, 'state.json'), '{"a": 1}')
  writeAtomic(join(d, 'state.json'), '{"a": 2}')
  assert.equal(readFileSync(join(d, 'state.json'), 'utf8'), '{"a": 2}')
  assert.deepEqual(readdirSync(d), ['state.json'])
})

test('readJson returns the default for a missing file or bad JSON', () => {
  assert.equal(readJson(join(tmp, 'none.json'), 'dflt'), 'dflt')
  writeFileSync(join(tmp, 'bad.json'), '{"a": NaN')
  assert.deepEqual(readJson(join(tmp, 'bad.json'), {}), {})
  writeFileSync(join(tmp, 'good.json'), '{"a": [1]}')
  assert.deepEqual(readJson(join(tmp, 'good.json'), {}), { a: [1] })
})

test('readStdin reads the whole stream, in chunks as they arrive', async () => {
  assert.equal(await readStdin(Readable.from([Buffer.from('{"a"'), Buffer.from(': "é"}')])), '{"a": "é"}')
  assert.equal(await readStdin(Readable.from([])), '')
})
