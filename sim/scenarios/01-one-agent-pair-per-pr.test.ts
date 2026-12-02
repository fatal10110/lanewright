// Scenario 1 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/01-one-agent-pair-per-pr.test.ts). It runs twice: on the
// engine's modules like every scenario, and on the built engine/lanes.js the way the Workflow tool
// runs it, so the bundle is exercised too.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, plan, by, count } from '../harness.ts'

const TITLE = '1. One implementation agent and ONE review agent per PR for every review, CI and conflict round, on a 2-slot cap; deps gate later lanes.'

async function scenario(built: boolean) {
  const { res, w } = await run({ run: 'sim', track: 'A', plan }, {
    a: { reviewRounds: 2, merges: ['ci_failed', 'conflict', 'merged'] },
    n: { implNoChange: true },
  }, 2, { built })
  const r = by(res)
  assert.equal(r.a.status, 'merged')
  assert.equal(r.a.rounds, 4) // R1, R2 with findings, R3 clean, R4 after the CI fix; the conflict skips review
  assert.equal(count(w, 'impl:a'), 1, 'one implementation agent for the whole PR')
  assert.equal(count(w, 'review:a'), 1, 'one review agent for the whole PR')
  assert.equal(r.b.status, 'merged')
  assert.equal(r.n.status, 'no_change')
  assert.equal(count(w, 'review:n'), 0, 'no review agent without a PR')
  assert.equal(r.c.status, 'merged')
  assert.equal(r.d.status, 'merged', 'no_change satisfies a dep')
  assert.ok(w.peak() <= 2)
}

test(TITLE, () => scenario(false))
test(TITLE + ' (built engine/lanes.js)', () => scenario(true))
