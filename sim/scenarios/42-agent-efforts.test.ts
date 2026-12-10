// Scenario 42 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/42-agent-efforts.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, plan, lane } from '../harness.ts'

const effortOf = (w: { models: any[][] }, label: string) => w.models.find(([l]) => l === label)![2]
// Every agent call but implementation and review carries an effort: none inherits the session's.
const unset = (w: { models: any[][] }) => w.models.filter(([l, , e]) => !/^(impl|review):/.test(l) && !e).map(([l]) => l)

test("42. Agent efforts: every agent but impl and review runs at a default effort (low) that the profile's efforts.<role> overrides; a helper's own effort wins; impl and review keep the lane's.", async () => {
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const t = await run({ run: 'sim', track: 'A', plan: one }, { a: { reviewRounds: 1 } })
  assert.equal(t.res[0].status, 'merged')
  assert.equal(effortOf(t.w, 'brief:a'), 'low', 'the brief agent no longer inherits the session\'s effort')
  assert.deepEqual(unset(t.w), [], 'a track run')
  assert.equal(effortOf(t.w, 'impl:a'), null, 'impl keeps the lane\'s effort, else the session\'s')

  const m = await run({ run: 'sim', role: 'merger', plan }, { $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] })
  assert.equal(effortOf(m.w, 'merge:a'), 'low')
  assert.deepEqual(unset(m.w), [], 'a merger run')

  const helpers = {
    'java-lookup': { describe: 'x', agentType: 'java-lookup' },
    deep: { describe: 'w', agentType: 'java-lookup', effort: 'high' },
    researcher: { describe: 'y' },
    runner: { describe: 'z', role: 'runner' },
    own: { describe: 'v', role: 'runner', effort: 'max' },
  }
  const take = () => [[
    { id: 'h1', type: 'java-lookup', from: 'a/impl' }, { id: 'h2', type: 'runner', from: 'a/impl' }, { id: 'h3', type: 'researcher', from: 'a/impl' },
    { id: 'h4', type: 'deep', from: 'a/impl' }, { id: 'h5', type: 'own', from: 'a/impl' },
  ]]
  const h = await run({ run: 'sim', role: 'helper', plan: { tracks: ['A'], waves: [] }, profile: { helpers } }, { $take: take() })
  assert.equal(h.res.served.length, 5)
  assert.deepEqual(unset(h.w), [], 'a helper run')
  assert.ok(h.w.models.some(([l, , e]) => l.startsWith('deliver:') && e === 'low'), 'deliver agents default to low')
  assert.deepEqual(['java-lookup:a/impl', 'runner:a/impl', 'researcher:a/impl', 'deep:a/impl', 'own:a/impl'].map(l => effortOf(h.w, l)),
    ['low', 'low', 'low', 'high', 'max'], 'the default reaches the project-agent path and the slim path; a helper\'s own effort wins')

  const o = await run({ run: 'sim', role: 'helper', plan: { tracks: ['A'], waves: [] }, profile: { helpers, efforts: { scout: 'medium', runner: 'high', deliver: 'xhigh' } } }, { $take: take() })
  assert.deepEqual(['java-lookup:a/impl', 'runner:a/impl', 'researcher:a/impl', 'deep:a/impl', 'own:a/impl'].map(l => effortOf(o.w, l)),
    ['medium', 'high', 'medium', 'high', 'max'], 'efforts.<role> overrides the default, a helper\'s own effort still wins')
  assert.ok(o.w.models.filter(([l]) => l.startsWith('deliver:')).every(([, , e]) => e === 'xhigh'))

  const e = await run({ run: 'sim', track: 'A', plan: one, profile: { efforts: { brief: 'medium', coord: 'medium' } } }, { a: { reviewRounds: 1 } })
  assert.equal(effortOf(e.w, 'brief:a'), 'medium')
  assert.equal(effortOf(e.w, 'watch:a'), 'medium')
  const mm = await run({ run: 'sim', role: 'merger', plan, profile: { efforts: { merge: 'high' } } }, { $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] })
  assert.equal(effortOf(mm.w, 'merge:a'), 'high')
})
