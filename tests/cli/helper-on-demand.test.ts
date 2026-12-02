// The merger starts the helper broker on the first helper request (#37): a live merger accepts helper
// requests, and its `take --helpers` reports a waiting helper request until a helper broker is alive.
import assert from 'node:assert/strict'
import { mkdirSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, writeJson } from './ported/helpers.ts'

class BrokerCase extends Case {
  readonly state: string

  constructor(t: TestContext) {
    super(t)
    const state = this.state = join(this.tmp, 'state')
    mkdirSync(state)
    writeJson(join(state, 'profile.json'), {
      repo: 'acme/widgets', root: '/nonexistent', base: 'main', branch: 'wf/{slug}',
      helpers: { lookup: { describe: 'one exact fact' } },
    })
    this.env.LW_STATE = state
    this.env.LW_POLL = '0.05'
  }
}

test('a live merger accepts helper requests and reports the first one until a helper broker runs', (t) => {
  const c = new BrokerCase(t)
  assert.ok(c.cli(['ask', '--run', 'r', '--from', 'a/impl', '--type', 'lookup', '--question', 'q', '--nowait']).error.includes('helper broker not running'))
  // Nothing waits: the merger's take times out as before.
  assert.equal(c.cli(['take', '--run', 'r', '--broker', 'merge', '--helpers', '--wait', '0']).timeout, true)
  const h = c.cli(['ask', '--run', 'r', '--from', 'a/impl', '--type', 'lookup', '--question', 'where is X?', '--nowait'])
  assert.equal(h.pending, true, 'the merger will start the helper broker')
  assert.equal(c.cli(['answer-wait', '--run', 'r', '--id', h.id, '--wait', '0']).pending, true)
  // Without --helpers the merger never sees helper requests.
  assert.equal(c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0']).timeout, true)
  assert.deepEqual(c.cli(['take', '--run', 'r', '--broker', 'merge', '--helpers', '--wait', '1']), { events: [], timeout: false, stop: false, helpers: true })
  // The request stays queued for the helper broker the merger starts.
  const got = c.cli(['take', '--run', 'r', '--broker', 'helper', '--requeue', '--wait', '0'])
  assert.deepEqual(got.events.map((e: any) => e.id), [h.id])
})

test('a live helper broker silences the merger\'s helper watch', (t) => {
  const c = new BrokerCase(t)
  c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0'])
  c.cli(['pause', '--secs', '0', '--run', 'r', '--broker', 'helper'])
  c.cli(['ask', '--run', 'r', '--from', 'a/impl', '--type', 'lookup', '--question', 'q', '--nowait'])
  const got = c.cli(['take', '--run', 'r', '--broker', 'merge', '--helpers', '--wait', '0'])
  assert.equal(got.timeout, true)
  assert.equal(got.helpers, undefined)
})

test('a helper request a gone helper broker took wakes the merger, whose new helper broker re-serves it', (t) => {
  const c = new BrokerCase(t)
  c.cli(['take', '--run', 'r', '--broker', 'merge', '--wait', '0'])
  const h = c.cli(['ask', '--run', 'r', '--from', 'a/impl', '--type', 'lookup', '--question', 'q', '--nowait'])
  assert.deepEqual(c.cli(['take', '--run', 'r', '--broker', 'helper', '--wait', '0']).events.map((e: any) => e.id), [h.id])
  // Its helper broker (inside a merger that died) polls no more.
  const old = Date.now() / 1000 - 11 * 60
  utimesSync(join(c.state, 'r', 'broker-helper.alive'), old, old)
  assert.equal(c.cli(['take', '--run', 'r', '--broker', 'merge', '--helpers', '--wait', '0']).helpers, true)
  c.cli(['answer', '--run', 'r', '--id', h.id, '--text', 'done'])
  assert.equal(c.cli(['take', '--run', 'r', '--broker', 'merge', '--helpers', '--wait', '0']).timeout, true, 'an answered request wakes nobody')
})
