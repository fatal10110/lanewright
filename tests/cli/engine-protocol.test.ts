// The markers of src/shared/protocol.ts: the engine's prompts carry them where the simulation looks
// for them, and the simulation (sim/lanes_sim.mjs, which still spells them out) matches each one.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { AUTHORITATIVE, CHECKPOINTS, FINAL_ONCE, LANE_BRIEF, RESUME, ROUND_LIMIT } from '../../src/shared/protocol.ts'
import { buildConfig } from '../../src/engine/context.ts'
import { briefPrompt, implPrompt, implResume, reviewerPrompt, reviewerResume } from '../../src/engine/prompts/lane.ts'
import { deliverFinalPrompt } from '../../src/engine/prompts/coord.ts'
import { SHAPES } from './golden-prompts.ts'

const SIM = readFileSync(new URL('../../sim/lanes_sim.mjs', import.meta.url), 'utf8')
const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

for (const shape of SHAPES) {
  test(`the prompts carry the protocol markers (${shape.name})`, () => {
    const c = buildConfig(shape.args, () => {})
    const L = shape.lane
    const resume = implResume(c, L, 'why')
    const first = implPrompt(c, L, null, 'the brief', true)
    assert.ok(first.includes(`\n${CHECKPOINTS}`) && first.includes(LANE_BRIEF) && !first.includes(RESUME))
    const later = implPrompt(c, L, resume, null, false)
    assert.ok(later.includes('\n' + RESUME + 'why') && !later.includes(CHECKPOINTS) && !later.includes(LANE_BRIEF))
    assert.ok(briefPrompt(c, L).includes(LANE_BRIEF))
    assert.ok(resume.includes(AUTHORITATIVE) && reviewerResume(c, L, 'why').includes(AUTHORITATIVE))
    const rev = reviewerPrompt(c, L, reviewerResume(c, L, 'why'), 11)
    assert.ok(rev.includes(ROUND_LIMIT(11) + ' {"reason":"unresolved"}') && rev.includes('\n' + RESUME))
    assert.match(deliverFinalPrompt(c, L, { reason: 'stalled' }), new RegExp(`${reEscape(FINAL_ONCE)} '(.*?)'`))
  })
}

test('the simulation matches every marker', () => {
  for (const m of [RESUME.trim(), CHECKPOINTS, LANE_BRIEF, AUTHORITATIVE, ROUND_LIMIT('(\\d+)'), FINAL_ONCE]) {
    assert.ok(SIM.includes(m) || SIM.includes(reEscape(m)), `sim/lanes_sim.mjs no longer matches ${JSON.stringify(m)}`)
  }
})
