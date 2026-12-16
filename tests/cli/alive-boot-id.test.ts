// A take records the boot id in the broker's alive marker; with no readable boot id the marker is still touched.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Case, writeJson } from './ported/helpers.ts'

function markers(dir: string): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...markers(p))
    else if (e.name === 'broker-merge.alive') out.push(p)
  }
  return out
}

test('take writes the boot id into the alive marker; an unreadable boot id leaves an empty marker', (t) => {
  const c = new Case(t)
  const state = join(c.tmp, 'state')
  mkdirSync(state)
  writeJson(join(state, 'profile.json'), { repo: 'acme/widgets', root: '/nonexistent', base: 'main', branch: 'wf/{slug}' })
  c.env.LW_STATE = state
  c.env.LW_POLL = '0.05'
  const bootFile = join(c.tmp, 'boot_id')
  writeFileSync(bootFile, 'boot-now\n')
  c.env.LW_BOOT_ID_FILE = bootFile
  c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0'])
  const [marker] = markers(state)
  assert.ok(marker)
  assert.equal(readFileSync(marker, 'utf8'), 'boot-now')
  c.env.LW_BOOT_ID_FILE = join(c.tmp, 'missing')
  c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0'])
  assert.equal(readFileSync(marker, 'utf8'), 'boot-now')
  writeFileSync(marker, '')
  c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0'])
  assert.equal(readFileSync(marker, 'utf8'), '')
})
