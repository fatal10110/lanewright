import assert from 'node:assert/strict'
import { test } from 'node:test'
import { filterSqliteWarning, isSqliteWarning, versionError } from '../../src/cli/nodecheck.ts'

test('Node 22.13 or later passes; anything older gets a clear message', () => {
  for (const v of ['22.13.0', '22.20.1', '23.0.0', '24.1.0', 'v22.13.0']) assert.equal(versionError(v), null, v)
  for (const v of ['22.12.0', '20.18.0', '18.0.0', '8.9.4']) {
    const msg = versionError(v)
    assert.ok(msg && msg.includes('22.13 or later') && msg.includes(v), v)
  }
})

test('only the SQLite ExperimentalWarning is dropped', () => {
  const printed: unknown[] = []
  const proc = { emitWarning: (w: string | Error, ...rest: unknown[]) => { printed.push([w, ...rest]) } }
  filterSqliteWarning(proc)
  proc.emitWarning('SQLite is an experimental feature and might change at any time', 'ExperimentalWarning')
  proc.emitWarning('SQLite is an experimental feature', { type: 'ExperimentalWarning' })
  proc.emitWarning('The fetch API is an experimental feature', 'ExperimentalWarning')
  proc.emitWarning('SQLite went away', 'DeprecationWarning')
  proc.emitWarning('plain warning')
  assert.equal(printed.length, 3)
  const err = Object.assign(new Error('SQLite is an experimental feature'), { name: 'ExperimentalWarning' })
  assert.ok(isSqliteWarning(err))
})

test('the built entry point checks the version before it loads the main bundle', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../../cli/lw.mjs', import.meta.url), 'utf8')
  assert.ok(src.startsWith('#!/usr/bin/env node\n'))
  assert.ok(src.indexOf('versionError(process.versions.node)') < src.indexOf('lw-main.mjs'))
  assert.ok(!/\bprocess\.exit\(/.test(src))
})
