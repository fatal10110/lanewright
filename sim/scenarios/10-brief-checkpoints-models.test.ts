// Scenario 10 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/10-brief-checkpoints-models.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LANE_BRIEF } from '../../src/shared/protocol.ts'
import { run, lane, count } from '../harness.ts'

test("10. Lane brief runs once before a fresh implementation agent (not on resume); checkpoints hand the lane to fresh agents without using the restart budget; per-lane models apply.", async () => {
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A', { implModel: 'model-b', implEffort: 'high' })] }] }
  const sa: any = { checkpoints: true, reviewRounds: 1 }
  const { res, w } = await run({ run: 'sim', track: 'A', plan: one, restarts: 0, models: { review: 'model-a', brief: 'model-b' } }, { a: sa })
  assert.equal(res[0].status, 'merged', JSON.stringify(res[0]))
  assert.ok(sa.prompts[1].includes(LANE_BRIEF) && sa.prompts[1].includes('already holds the issues'), 'a successor before the push gets the brief inline, and PHASE 1 starts from it')
  assert.ok(!sa.prompts[2].includes(LANE_BRIEF) && sa.prompts[2].includes('The lane brief is in'), 'an agent after the push gets a pointer, not the brief')
  assert.equal(count(w, 'watch:a'), 1, 'a checkpoint before the push does not wait out the watcher')
  assert.equal(count(w, 'brief:a'), 1, 'one brief per fresh lane')
  assert.ok(w.labels.indexOf('brief:a') < w.labels.indexOf('impl:a'), 'the brief runs before the implementation agent')
  assert.equal(count(w, 'impl:a'), 3, 'two checkpoints -> three implementation agents')
  assert.ok(res[0].history.filter((h: any) => /checkpoint/.test(h)).length === 2)
  const mo = Object.fromEntries(w.models.map(([l, m]) => [l.split('#')[0], m]))
  assert.equal(mo['impl:a'], 'model-b')
  assert.equal(w.models.find(([l]) => l === 'impl:a')![2], 'high', 'the lane effort reaches the implementation agent')
  assert.equal(mo['review:a'], 'model-a')
  assert.equal(mo['brief:a'], 'model-b')
  const s2: any = {}
  const r2 = await run({ run: 'sim', track: 'A', plan: one }, { $status: ['a|active|fix|100|1'], a: s2 })
  assert.equal(count(r2.w, 'brief:a'), 0, 'a resumed lane gets no new brief')
  assert.ok(s2.prompts[0].includes('The lane brief is in') && !s2.prompts[0].includes(LANE_BRIEF), 'a run restart points at the saved brief')
  const r3 = await run({ run: 'sim', track: 'A', plan: one, brief: false }, {})
  assert.equal(count(r3.w, 'brief:a'), 0, 'brief: false turns it off')
})
