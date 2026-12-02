// Scenario 34 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/34-lane-models.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { run, lane, by } from '../harness.ts'

test('34. Profile laneModels rules: a matching lane runs on the first matching rule\'s model and effort, a lane\'s own field wins, a lane no rule matches stays on the default; the commit trailer follows the chosen model.', async () => {
  const profile = {
    laneModels: [
      { when: { labels: '^(quest|tests)$' }, implModel: 'model-r', implEffort: 'high' },
      { when: { labels: '^quest$' }, implModel: 'model-x', reviewModel: 'model-x' },
      { when: { slug: '^never$' }, reviewEffort: 'max' }],
    commitTrailer: 'Trailer: default',
    commitTrailers: { 'model-r': 'Trailer: rule', 'model-own': 'Trailer: own' },
  }
  const lanes = [
    lane('quest', 'A', { labels: ['quest'] }),
    lane('own', 'A', { labels: ['tests'], implModel: 'model-own' }),
    lane('plain', 'A', { labels: ['infra'] })]
  const plan = { tracks: ['A'], waves: [{ name: '1', lanes }] }
  const sc: any = { quest: {}, own: {}, plain: {} }
  const { res, w } = await run({ run: 'sim', track: 'A', plan, profile, brief: false, models: { impl: 'model-d', review: 'model-v' } }, sc)
  const r = by(res)
  for (const s of ['quest', 'own', 'plain']) assert.equal(r[s].status, 'merged', JSON.stringify(r[s]))
  const opt = Object.fromEntries(w.models.map(([l, m, e]) => [l.split('#')[0], { m, e }]))
  // (a) the first matching rule picks model and effort; a later matching rule is ignored.
  assert.deepEqual(opt['impl:quest'], { m: 'model-r', e: 'high' })
  assert.deepEqual(opt['review:quest'], { m: 'model-v', e: null }, 'the first rule sets no review fields: models.review stays')
  // (b) the lane's own implModel wins; the fields it leaves unset still come from the rule.
  assert.deepEqual(opt['impl:own'], { m: 'model-own', e: 'high' })
  // (c) no rule matches: models.impl / models.review, no effort.
  assert.deepEqual(opt['impl:plain'], { m: 'model-d', e: null })
  assert.deepEqual(opt['review:plain'], { m: 'model-v', e: null })
  // commitTrailers picks the trailer of the model the lane runs on.
  assert.ok(sc.quest.prompts[0].includes('- Your commit trailer: Trailer: rule'))
  assert.ok(sc.own.prompts[0].includes('- Your commit trailer: Trailer: own'))
  assert.ok(sc.plain.prompts[0].includes('- Your commit trailer: Trailer: default'))

  // No models anywhere: a lane no rule matches passes no model (its agent type's own).
  const s2: any = {}
  const r2 = await run({ run: 'sim', track: 'A', plan: { tracks: ['A'], waves: [{ name: '1', lanes: [lane('plain', 'A', { labels: ['infra'] })] }] }, profile, brief: false }, { plain: s2 })
  assert.equal(r2.res[0].status, 'merged')
  assert.equal(r2.w.models.find(([l]) => l === 'impl:plain')![1], null)
})
