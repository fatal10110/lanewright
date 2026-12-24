// Scenario 72 of the simulation (run alone with
// node --import tsx --test sim/scenarios/72-base-fix-slot.test.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { world, engine, PROFILE } from '../harness.ts'

const args = (plan: any) => ({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan, profile: PROFILE, epoch: '1' })

// The base turns red once lane a's review agent runs, so a's merge is held in the only slot.
async function redWhileRunning(plan: any, s: any) {
  const w = world(3, s)
  const order: string[] = []
  const agent = async (prompt: string, opts: any = {}) => {
    if (opts.label === 'review:a') s.$baseRed = true
    if (opts.label === 'claim' && / --base-fix /.test(prompt)) order.push('claim:base-fix')
    if (/^(impl|review):/.test(opts.label)) order.push(opts.label)
    const res = await w.agent(prompt, opts)
    // The fix's own review turns the base green: it landed.
    if (opts.label === 'review:fix') s.$baseRed = false
    return res
  }
  const rs = await engine()(args(plan), agent, w.parallel, () => {}, () => {})
  return { rs, order, w }
}

test('72. One worker, its lane held for a red base: the base fix is claimed beyond the slot, and the held lane merges after it.', async () => {
  const plan = { lanes: [{ slug: 'a', issues: [1] }, { slug: 'fix', issues: [2], fixesBase: true }] }
  const s: any = { $plan: plan, a: { merges: ['base_red', 'merged'] }, fix: {} }
  const { rs, order } = await redWhileRunning(plan, s)
  assert.deepEqual(rs.map((r: any) => [r.slug, r.status, r.rounds]).sort(), [['a', 'merged', 1], ['fix', 'merged', 1]])
  const at = (l: string) => { const i = order.indexOf(l); assert.ok(i >= 0, `${l} in ${order.join(' ')}`); return i }
  assert.ok(at('review:a') < at('claim:base-fix') && at('claim:base-fix') < at('impl:fix'), order.join(' '))
  assert.ok(at('review:fix') < at('review:a#2'), 'the held lane gets its new review agent once the fix ended: ' + order.join(' '))
})
