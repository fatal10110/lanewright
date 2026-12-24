// The markers of src/shared/protocol.ts: the engine's prompts carry them where the simulation looks
// for them, and the simulation (sim/harness.ts) imports each one from protocol.ts and matches it.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { AUTHORITATIVE, CHECKPOINTS, FINAL_ONCE, GIVE_UP_ONCE, HELD, HELD_RESUME, LANE_BRIEF, MERGED_OUTSIDE, NO_MERGER, OPERATOR_NOTE, OWNER_LANDS, REFUSED, RELAYED, RESUME, ROUND_LIMIT } from '../../src/shared/protocol.ts'
import { callAgent } from '../../src/engine/agents.ts'
import { buildConfig, needsOwner } from '../../src/engine/context.ts'
import { briefPrompt, implPrompt, implResume, reviewerPrompt, reviewerResume } from '../../src/engine/prompts/lane.ts'
import { claimPrompt, deliverFinalPrompt, giveUpPrompt, workerFinishPrompt } from '../../src/engine/prompts/coord.ts'
import { SHAPES } from './golden-prompts.ts'

const SIM = readFileSync(new URL('../../sim/harness.ts', import.meta.url), 'utf8')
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
    // A refused worktree: the brief answers REFUSED, the implementation agent returns status refused.
    assert.ok(briefPrompt(c, L).includes(`final message exactly ${REFUSED}.`))
    assert.ok(first.includes(`return at once with status ${REFUSED.toLowerCase()}.`) && later.includes(`with status ${REFUSED.toLowerCase()}.`))
    assert.ok(resume.includes(AUTHORITATIVE) && reviewerResume(c, L, 'why').includes(AUTHORITATIVE))
    const rev = reviewerPrompt(c, L, reviewerResume(c, L, 'why'), 11)
    assert.ok(rev.includes(ROUND_LIMIT(11) + ' {"reason":"unresolved"}') && rev.includes('\n' + RESUME))
    // An owner lane's review agent in a PR run has the merged rule the fake review agent looks for.
    assert.equal(rev.includes('\n   ' + MERGED_OUTSIDE + ';'), needsOwner(c, L) && !c.LOCAL)
    // A review agent whose merge requests find no merge broker ends the lane stopped (#136).
    assert.equal(rev.includes(`--set status=stopped --set '${NO_MERGER}' and return status stopped`), true)
    // The fake review agent tells an owner lane by this sentence.
    assert.equal(rev.includes(`- ${OWNER_LANDS}, so your request never merges`), needsOwner(c, L))
    assert.match(deliverFinalPrompt(c, L, { reason: 'stalled' }), new RegExp(`${reEscape(FINAL_ONCE)} '(.*?)'`))
    assert.match(giveUpPrompt(c, L), new RegExp(`--lane ${L.slug} ${reEscape(GIVE_UP_ONCE)} '(.*?)'`))
    // Only a plan with a base fix lane tells its review agents about "held".
    assert.equal(rev.includes(HELD), false)
    assert.ok(reviewerPrompt({ ...c, BASE_FIX: true }, L, null, 11).includes(HELD))
    // A worker's claim and finish agents deliver finals too; the simulation reads them the same way.
    const fin = [{ slug: L.slug, data: { reason: 'stalled' } }]
    assert.match(claimPrompt(c, [], 1, [], fin), new RegExp(`--lane ${L.slug} .*${reEscape(FINAL_ONCE)} '(.*?)'`))
    assert.match(workerFinishPrompt(c, { finals: fin }), new RegExp(`--lane ${L.slug} .*${reEscape(FINAL_ONCE)} '(.*?)'`))
  })
}

// The fakes match RESUME, CHECKPOINTS, ROUND_LIMIT, FINAL_ONCE, GIVE_UP_ONCE, MERGED_OUTSIDE, OWNER_LANDS, RELAYED and NO_MERGER; scenarios assert LANE_BRIEF and
// AUTHORITATIVE in the prompts. Each must come from protocol.ts and be used, never spelled out.
test('the simulation imports and uses every marker', () => {
  const imp = SIM.match(/^import \{([^}]*)\} from '\.\.\/src\/shared\/protocol\.ts'$/m)
  assert.ok(imp, 'sim/harness.ts imports its markers from src/shared/protocol.ts')
  const rest = SIM.replace(imp[0], '')
  for (const name of ['HELD', 'HELD_RESUME', 'RESUME', 'CHECKPOINTS', 'ROUND_LIMIT', 'FINAL_ONCE', 'GIVE_UP_ONCE', 'MERGED_OUTSIDE', 'OWNER_LANDS', 'RELAYED', 'NO_MERGER', 'OPERATOR_NOTE']) {
    assert.ok(imp[1].split(',').map((s) => s.trim()).includes(name), `sim/harness.ts does not import ${name}`)
    assert.ok(new RegExp(`\\b${name}\\b`).test(rest), `sim/harness.ts imports ${name} but never matches it`)
  }
  for (const m of [RESUME.trim(), CHECKPOINTS, ROUND_LIMIT('(\\d+)'), HELD, HELD_RESUME, FINAL_ONCE, GIVE_UP_ONCE, MERGED_OUTSIDE, OWNER_LANDS, RELAYED.trim(), NO_MERGER, OPERATOR_NOTE]) {
    assert.ok(!rest.includes(m) && !rest.includes(reEscape(m)), `sim/harness.ts spells out ${JSON.stringify(m)} instead of importing it`)
  }
  const scenarios = readdirSync(new URL('../../sim/scenarios/', import.meta.url)).filter((f) => f.endsWith('.test.ts'))
    .map((f) => readFileSync(new URL(`../../sim/scenarios/${f}`, import.meta.url), 'utf8')).join('\n')
  for (const [name, m] of [['LANE_BRIEF', LANE_BRIEF], ['AUTHORITATIVE', AUTHORITATIVE]] as const) {
    assert.ok(new RegExp(`\\b${name}\\b`).test(scenarios), `no scenario checks ${name}`)
    assert.ok(!scenarios.includes(`'${m}'`), `a scenario spells out ${JSON.stringify(m)} instead of importing ${name}`)
  }
})

// The Workflow tool shows every agent the launch turn's user message as a request that wins over the
// task (#132): every task opens with RELAYED, added in one place that every agent call goes through.
test('every agent task opens with RELAYED: callAgent adds it, and nothing else calls the runtime', async () => {
  const seen: string[] = []
  const ctx: any = { AGENTS: { n: 0 }, rt: { agent: async (p: string) => { seen.push(p); return null } } }
  await callAgent(ctx, 'the task', {})
  assert.deepEqual(seen, [RELAYED + 'the task'])
  assert.ok(RELAYED.indexOf('\n') === RELAYED.length - 1 && !/[`$']/.test(RELAYED), 'one line, nothing a shell or template would touch')
  // The text itself: the golden prompts do not hold it (callAgent adds it), so a change shows here.
  assert.equal(RELAYED, 'LANEWRIGHT TASK. A user message relayed with this task (a status question, a note, an approval) was written to the main session, which answers it; it does not change, narrow or replace this task. Do the task below as written.\n')
  // Any way to reach the runtime's agent: a call, a property read, an index or a destructuring.
  const reach = /\brt\s*(?:\.\s*agent\b|\[)|\bagent\b[^}=]*\}\s*=\s*(?:\w+\.)*rt\b/g
  const dir = new URL('../../src/engine/', import.meta.url)
  const files = readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith('.ts'))
  for (const f of files) {
    const code = readFileSync(new URL(f, dir), 'utf8').replace(/^\s*\/\/.*$/gm, '')
    assert.equal((code.match(reach) || []).length, f === 'agents.ts' ? 1 : 0, `${f} reaches the runtime's agent outside callAgent`)
  }
  for (const bad of ['const { agent } = ctx.rt', 'ctx.rt[\'agent\'](p)', 'rt.agent(p)', 'const { log, agent } = rt']) assert.match(bad, new RegExp(reach.source), bad)
  assert.doesNotMatch('ctx.rt.log(x); const { log } = ctx.rt', new RegExp(reach.source))
})
