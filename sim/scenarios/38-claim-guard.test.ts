// Scenario 38 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/38-claim-guard.test.ts).
// A worker starts a lane only on lw claim's grant for its own worker and epoch (#70): a claim agent
// that adds a lane to a done answer, invents one, or copies another worker's grant starts nothing,
// and a merged lane never runs again.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { claimGrant } from '../../src/shared/names.ts'
import { world, engine, PROFILE, count, within } from '../harness.ts'

const args = (plan: any, extra: any = {}) => ({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan, profile: PROFILE, epoch: '2', ...extra })

async function go(scen: any, extra: any = {}, setup: (w: any) => void = () => {}) {
  const w = world(2, scen)
  setup(w)
  const logs: string[] = []
  const rs = await within(engine()(args(scen.$plan, extra), w.agent, w.parallel, (m: string) => { logs.push(m) }, () => {}),
    () => 'deadlock or hang: ' + w.labels.slice(-6).join(' > '))
  return { w, rs, logs }
}

test('38a. The claim answer {lane: X, done: true} after X merged starts nothing (the issue\'s case), also with X\'s grant copied in.', async () => {
  for (const withGrant of [false, true]) {
    const plan = { lanes: [{ slug: 'a', issues: [1] }] }
    // lw claim answers {done: true} once a merged; the claim agent adds the lane from its own --done a=merged.
    const scen = {
      $plan: plan,
      $claimTamper: async (n: number, prompt: string, fake: () => Promise<any>) => {
        const real = await fake()
        if (!real.done) return real
        assert.match(prompt, /--done a=merged/)
        return { ...real, lane: 'a', ...(withGrant ? { grant: claimGrant('sim', 'a', 'w1', '2') } : {}) }
      },
    }
    const { w, rs, logs } = await go(scen)
    assert.deepEqual(rs.map((r: any) => [r.slug, r.status]), [['a', 'merged']], 'one result, the first run')
    assert.equal(count(w, 'impl:a'), 1, 'the merged lane is not run again: ' + w.labels.join(' '))
    assert.equal(count(w, 'brief:a'), 1, 'no second brief: ' + w.labels.join(' '))
    assert.equal(w.state.a.status, 'merged')
    assert.ok(logs.some(l => /names lane a without its grant .*says it is done/.test(l)), logs.join('\n'))
  }
})

test('38b. A lane the claim agent invents (no grant) or copies with another worker\'s or epoch\'s grant never starts; the next claim goes on.', async () => {
  // The readable w1:2:b, which the claim agent could put together from its prompt, is no grant either.
  for (const grant of [undefined, 'w1:2:b', claimGrant('sim', 'b', 'w2', '2'), claimGrant('sim', 'b', 'w1', '1'), claimGrant('other', 'b', 'w1', '2')]) {
    const plan = { lanes: [{ slug: 'a', issues: [1] }, { slug: 'b', issues: [2], deps: ['a'] }] }
    // The first claim answer names b (its dep a has not landed) without b's grant for w1 in epoch 2.
    const scen = {
      $plan: plan,
      $claimTamper: (n: number, _p: string, fake: () => Promise<any>) =>
        n === 1 ? { lane: 'b', prev_line: '', retried: false, skipped: [], ...(grant ? { grant } : {}) } : fake(),
    }
    const { w, rs, logs } = await go(scen)
    assert.deepEqual(rs.map((r: any) => [r.slug, r.status]).sort(), [['a', 'merged'], ['b', 'merged']])
    assert.equal(count(w, 'impl:b'), 1, 'b runs once, when lw claim grants it: ' + w.labels.join(' '))
    assert.ok(w.labels.indexOf('impl:a') < w.labels.indexOf('impl:b'), 'b starts after its dep: ' + w.labels.join(' '))
    assert.ok(logs.some(l => /names lane b without its grant for this worker and epoch: not started/.test(l)), logs.join('\n'))
  }
})

test('38c. A granted lane whose saved status is merged is not run again, even marked retried.', async () => {
  const plan = { lanes: [{ slug: 'a', issues: [1] }] }
  const scen = {
    $plan: plan,
    $claimTamper: (n: number, _p: string, fake: () => Promise<any>) =>
      n === 1 ? { lane: 'a', grant: claimGrant('sim', 'a', 'w1', '2'), prev_line: 'a|merged||100|', retried: true, skipped: [] } : fake(),
  }
  const { w, rs } = await go(scen, {}, w => { w.state.a = { status: 'merged', pr: 100, merge_sha: 'abc123' } })
  assert.deepEqual(rs.map((r: any) => [r.slug, r.status, r.pr]), [['a', 'merged', 100]])
  assert.ok(!w.labels.some((l: string) => /^(brief|impl|review|drain):a/.test(l)), 'nothing runs for the merged lane: ' + w.labels.join(' '))
  assert.deepEqual(w.state.a, { status: 'merged', pr: 100, merge_sha: 'abc123' })
})

test('38d. A retried lane is set active before it starts, so lw worktree takes it (it refuses a finished lane).', async () => {
  const plan = { lanes: [{ slug: 'a', issues: [1] }] }
  const scen: any = { $plan: plan, $retry: ['a'] }
  const { rs } = await go(scen, { retry: ['a'] }, w => { w.state.a = { status: 'blocked' } })
  assert.equal(rs[0].status, 'merged')
  assert.equal(scen.$drainPrompts.length, 1)
  assert.match(scen.$drainPrompts[0], / state --run sim --lane a --set status=active/)
})

test('38e. A granted, not retried lane in a finished status whose worktree lw refuses ends with its saved status: no impl agent (brief on), no review agent (brief off), no final, no state change.', async () => {
  for (const brief of [true, false]) {
    const plan = { lanes: [{ slug: 'a', issues: [1] }] }
    const scen: any = {
      $plan: plan,
      $worktreeRefuses: ['a'],
      $claimTamper: (n: number, _p: string, fake: () => Promise<any>) =>
        n === 1 ? { lane: 'a', grant: claimGrant('sim', 'a', 'w1', '2'), prev_line: 'a|blocked||7|', retried: false, skipped: [] } : fake(),
    }
    const { w, rs, logs } = await go(scen, brief ? {} : { brief: false }, w => { w.state.a = { status: 'blocked', pr: 7 } })
    assert.deepEqual(rs.map((r: any) => [r.slug, r.status, r.pr, r.notes]), [['a', 'blocked', 7, 'lw worktree refused a finished lane']])
    if (brief) {
      assert.equal(count(w, 'brief:a'), 1)
      assert.equal(count(w, 'impl:a'), 0, 'the refused lane starts no implementation agent: ' + w.labels.join(' '))
    } else assert.equal(count(w, 'impl:a'), 1)
    assert.ok(!w.labels.some((l: string) => /^(review|final|drain):a/.test(l)), 'nothing else runs: ' + w.labels.join(' '))
    assert.deepEqual(w.state.a, { status: 'blocked', pr: 7 }, 'the state is unchanged')
    assert.ok(logs.some(l => /a: lw worktree refused the lane \((brief|impl)\).*ended as blocked/.test(l)), logs.join('\n'))
  }
})
