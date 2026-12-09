// A broker that ends on its own (the agent limit of its Workflow) leaves `lw retire`'s marker:
// lw status lists it, and the relaunched broker's first take (--requeue) clears it.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Case, writeJson } from './ported/helpers.ts'

test('retire marks the broker, lw status shows it, the relaunched take clears it', (t) => {
  const c = new Case(t)
  const state = join(c.tmp, 'state')
  mkdirSync(state)
  writeJson(join(state, 'profile.json'), { repo: 'acme/widgets', root: '/nonexistent', base: 'main', branch: 'wf/{slug}' })
  c.env.LW_STATE = state
  c.env.LW_POLL = '0.05'
  assert.equal(c.cli(['status', '--run', 'r']).retired_brokers, undefined)
  const r = c.cli(['retire', '--run', 'r', '--broker', 'merge', '--reason', 'the merger reached the agent limit'])
  assert.deepEqual(r, { retired: 'merge', reason: 'the merger reached the agent limit' })
  assert.deepEqual(c.cli(['status', '--run', 'r']).retired_brokers, { merge: 'the merger reached the agent limit' })
  // Another broker's take does not clear it; a take without --requeue is not a relaunch.
  c.cli(['take', '--run', 'r', '--broker', 'helper', '--requeue', '--wait', '0'])
  c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0'])
  assert.deepEqual(c.cli(['status', '--run', 'r']).retired_brokers, { merge: 'the merger reached the agent limit' })
  c.cli(['take', '--run', 'r', '--broker', 'merge', '--requeue', '--wait', '0'])
  assert.equal(c.cli(['status', '--run', 'r']).retired_brokers, undefined)
})
