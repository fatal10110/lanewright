// Dependency-graph plans: validation, levels and conflicts, and workers claiming lanes.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, ROOT, sleep, writeJson } from './helpers.ts'
import type { Json } from './helpers.ts'

const lane = (slug: string, kw: Record<string, unknown> = {}) => ({ slug, issues: [1], ...kw })

class GraphCase extends Case {
  readonly state: string

  constructor(t: TestContext) {
    super(t)
    this.state = join(this.tmp, 'state')
    mkdirSync(join(this.state, 'r'), { recursive: true })
    writeJson(join(this.state, 'profile.json'), { repo: 'acme/widgets', root: '/nonexistent' })
    this.env.LW_STATE = this.state
    this.env.LW_POLL = '0.05'
  }

  plan(lanes: unknown[], kw: Record<string, unknown> = {}): string {
    const p = join(this.state, 'r', 'plan.json')
    writeJson(p, { lanes, ...kw })
    return p
  }

  claim(worker = 'w1', ...extra: string[]): Json {
    return this.cli(['claim', '--run', 'r', '--worker', worker, '--wait', '0', ...extra])
  }

  set(slug: string, status: string) {
    this.cli(['state', '--run', 'r', '--lane', slug, '--set', `status=${status}`])
  }

  status(slug: string): Json {
    return this.cli(['state', '--run', 'r', '--lane', slug]).status
  }
}

// ---- validation and the graph view ------------------------------------------

test('validate graph', (t) => {
  const c = new GraphCase(t)
  let p = c.plan([lane('a', { deps: ['c'] }), lane('b', { deps: ['a', 'zz'] }), lane('c', { deps: ['b'] }), lane('d', { deps: ['d'] }),
    lane('e', { touches: 'src/' })])
  const errs: string[] = c.cli(['validate', p], { check: false }).errors
  assert.ok(errs.includes('b: unknown dep zz'), JSON.stringify(errs))
  assert.ok(errs.includes('d: depends on itself'), JSON.stringify(errs))
  assert.ok(errs.includes('e: touches must be a list of strings'), JSON.stringify(errs))
  assert.ok(errs.some((e) => e.startsWith('dependency cycle: ') && e.includes('a') && e.includes('c')), JSON.stringify(errs))
  p = c.plan([lane('a')], { tracks: ['A'] })
  assert.ok(c.cli(['validate', p], { check: false }).errors.includes('a plan has either lanes (a dependency graph) or waves and tracks, not both'))
  p = c.plan([lane('a'), lane('b', { deps: ['a'] })])
  assert.equal(c.cli(['validate', p]).ok, true)
})

test('graph levels conflicts and mermaid', (t) => {
  const c = new GraphCase(t)
  const p = c.plan([lane('core', { touches: ['src/net/'] }), lane('retry', { deps: ['core'], touches: ['src/net/retry.go'] }),
    lane('docs', { tasks: ['write docs'], issues: [], deps: ['retry'] }), lane('ui', { hot: ['theme'] }),
    lane('icons', { hot: ['theme'] })])
  const g = c.cli(['graph', p])
  assert.deepEqual(g.levels, [['core', 'ui', 'icons'], ['retry'], ['docs']])
  assert.ok(g.conflicts.some((x: Json) => JSON.stringify(x) === JSON.stringify(['core', 'retry', 'touches src/net ~ src/net/retry.go'])), JSON.stringify(g.conflicts))
  assert.ok(g.conflicts.some((x: Json) => JSON.stringify(x) === JSON.stringify(['ui', 'icons', 'hot theme'])), JSON.stringify(g.conflicts))
  assert.ok(g.mermaid.includes('core --> retry'), g.mermaid)
  assert.ok(g.mermaid.includes('docs["docs<br/>1 task(s)"]'), g.mermaid)
})

// ---- claiming ---------------------------------------------------------------

test('claims follow deps and conflicts', (t) => {
  const c = new GraphCase(t)
  c.plan([lane('a', { touches: ['src/a'] }), lane('b', { deps: ['a'] }), lane('c', { touches: ['src/a/x.go'] }), lane('d')])
  assert.equal(c.claim('w1').lane, 'a')
  assert.equal(c.claim('w2').lane, 'd', "b waits for a; c overlaps a's touches")
  assert.deepEqual(c.claim('w3'), { wait: true })
  c.set('a', 'merged')
  const got = c.claim('w1', '--done', 'a=merged')
  assert.equal(got.lane, 'b')
  assert.equal(c.claim('w3').lane, 'c', 'a is done, so c no longer conflicts')
  assert.deepEqual(c.claim('w1', '--done', 'b=merged'), { wait: true }, 'c and d still run')
  c.claim('w2', '--done', 'd=no_change')
  const r = c.claim('w3', '--done', 'c=merged')
  assert.deepEqual([r.done, r.skipped, r.waiting_owner], [true, [], []])
  const st = c.cli(['state', '--run', 'r', '--lane', 'd'])
  assert.deepEqual([st.status, st.claim.done], ['no_change', true], '--done records engine-only outcomes')
})

test('dead deps skip and owner waits', (t) => {
  const c = new GraphCase(t)
  c.plan([lane('a'), lane('b', { deps: ['a'] }), lane('c', { deps: ['b'] }), lane('s'), lane('t', { deps: ['s'] })])
  assert.equal(c.claim('w1').lane, 'a')
  assert.equal(c.claim('w2').lane, 's')
  assert.deepEqual(c.claim('w1', '--done', 'a=failed'), { wait: true }, 's still runs')
  for (const slug of ['b', 'c']) assert.equal(c.status(slug), 'skipped', 'skips spread down the graph')
  c.set('s', 'awaiting_owner')
  const r = c.claim('w2', '--done', 's=awaiting_owner')
  assert.deepEqual([r.done, r.skipped, r.waiting_owner], [true, [], ['t']])
  assert.equal(c.status('t') ?? null, null, 't stays pending for a relaunch')
  // The owner approved and s merged: a relaunch (new epoch) runs t.
  c.set('s', 'merged')
  assert.equal(c.claim('w1', '--epoch', '2').lane, 't')
})

test('lanes further behind a waiting lane do not hold the run open', (t) => {
  const c = new GraphCase(t)
  c.plan([lane('a'), lane('s', { deps: ['a'] }), lane('t', { deps: ['s'] }), lane('u', { deps: ['t'] })])
  assert.equal(c.claim('w1').lane, 'a')
  c.set('a', 'awaiting_owner')
  const r = c.claim('w1', '--done', 'a=awaiting_owner')
  assert.deepEqual([r.done, r.skipped, r.waiting_owner], [true, [], ['s', 't', 'u']])
  c.set('a', 'merged')
  assert.equal(c.claim('w1', '--epoch', '2').lane, 's', 'a relaunch after the approval runs them')
})

test('retrying a lane whose dep is still dead ends the run', (t) => {
  const c = new GraphCase(t)
  c.plan([lane('a'), lane('d', { deps: ['a'] }), lane('s', { deps: ['d'] })])
  assert.equal(c.claim('w1').lane, 'a')
  let r = c.claim('w1', '--done', 'a=failed')
  assert.deepEqual([r.done, r.skipped], [true, ['d', 's']])
  r = c.claim('w1', '--epoch', '2', '--retry', 'd')
  assert.equal(r.done, true, 'd cannot run while a is dead, so s cannot either: ' + JSON.stringify(r))
  assert.deepEqual(r.skipped, ['d'], 'd is skipped again; s stays skipped')
  assert.equal(c.status('s'), 'skipped')
  // Its dep waiting on the owner instead: d and s wait, the run still ends.
  c.set('a', 'awaiting_owner')
  r = c.claim('w1', '--epoch', '3', '--retry', 'd')
  assert.deepEqual([r.done, r.waiting_owner], [true, ['d', 's']])
})

test('validate and graph report malformed plans instead of crashing', (t) => {
  const c = new GraphCase(t)
  const bad = [{ tracks: ['A'], waves: [{ lanes: ['oops', { slug: 'a', track: 'A', issues: [1], deps: 5, hot: 7 }] }, 'x'] },
    { lanes: ['oops', { slug: 'a', issues: [1], deps: 5 }] },
    { tracks: ['A'], waves: 5 }, { lanes: 5 }, { tracks: 5, waves: [] }, []]
  for (const plan of bad) {
    const p = join(c.tmp, 'bad.json')
    writeJson(p, plan)
    for (const cmd of ['validate', 'graph']) {
      const r = c.raw([cmd, p])
      assert.ok(!r.stderr.includes('Traceback'), cmd)
      const got = JSON.parse(r.stdout)
      assert.equal(got.ok, false)
      assert.ok(got.errors.length, JSON.stringify(got))
    }
  }
})

test('a merged lane is never retried', (t) => {
  const c = new GraphCase(t)
  c.plan([lane('a')])
  c.set('a', 'merged')
  assert.equal(c.claim('w1', '--epoch', '2', '--retry', 'a').done, true)
})

test('resume and retry', (t) => {
  const c = new GraphCase(t)
  c.plan([lane('a'), lane('b'), lane('c', { deps: ['b'] })])
  assert.equal(c.claim('w1').lane, 'a')
  c.cli(['state', '--run', 'r', '--lane', 'a', '--set', 'stage=fix', '--set', 'pr=9'])
  c.set('b', 'unresolved')
  // The run restarts with a new epoch: a resumes from its saved state; b ended unresolved.
  let got = c.claim('w1', '--epoch', '2')
  assert.deepEqual([got.lane, got.prev.stage, got.prev.pr, got.retried], ['a', 'fix', 9, false])
  assert.equal(got.prev_line, 'a|active|fix|9|')
  assert.deepEqual(c.claim('w2', '--epoch', '2'), { wait: true }, 'a still runs')
  assert.equal(c.status('c'), 'skipped', 'b will not land')
  // Retrying b and c: b runs again with a fresh budget, and c waits for it instead of skipping.
  c.set('a', 'merged')
  got = c.claim('w1', '--epoch', '3', '--retry', 'b,c')
  assert.deepEqual([got.lane, got.retried], ['b', true])
  assert.deepEqual(c.claim('w2', '--epoch', '3', '--retry', 'b,c'), { wait: true })
  c.set('b', 'merged')
  got = c.claim('w2', '--epoch', '3', '--retry', 'b,c')
  assert.deepEqual([got.lane, got.retried], ['c', true])
  assert.deepEqual(c.claim('w1', '--epoch', '3', '--retry', 'b,c', '--done', 'b=merged'), { wait: true },
    'a retried lane is claimed once per epoch')
})

test('stopped lanes resume on relaunch', (t) => {
  const c = new GraphCase(t)
  c.plan([lane('a'), lane('b', { deps: ['a'] })])
  c.claim('w1')
  c.claim('w1', '--done', 'a=stopped')
  assert.equal(c.status('a'), 'stopped')
  assert.equal(c.claim('w1', '--epoch', '2').lane, 'a', 'a stopped lane is not finished')
})

test('worker restart releases its claims', (t) => {
  const c = new GraphCase(t)
  c.plan([lane('a'), lane('b')])
  assert.equal(c.claim('w1').lane, 'a')
  assert.equal(c.claim('w2').lane, 'b')
  assert.deepEqual(c.claim('w3'), { wait: true })
  assert.deepEqual(c.cli(['release-worker', '--run', 'r', '--worker', 'w1']).released, ['a'])
  assert.equal(c.claim('w1').lane, 'a', 'the restarted worker resumes its lane')
})

test('claim waits for a lane to finish', async (t) => {
  const c = new GraphCase(t)
  c.plan([lane('a'), lane('b', { deps: ['a'] })])
  c.claim('w1')
  const finish = sleep(0.4).then(() => c.cliAsync(['state', '--run', 'r', '--lane', 'a', '--set', 'status=merged']))
  const got = await c.cliAsync(['claim', '--run', 'r', '--worker', 'w2', '--wait', '5'])
  await finish
  assert.equal(got.lane, 'b')
})

test('stop and drain', (t) => {
  const c = new GraphCase(t)
  c.plan([lane('a'), lane('b'), lane('c')])
  c.claim('w1')
  c.cli(['stop', '--run', 'r', '--drain'])
  let r = c.claim('w2')
  assert.deepEqual(r, { wait: true }, 'draining: nothing new starts while a runs')
  r = c.claim('w1', '--done', 'a=merged')
  assert.deepEqual([r.done, r.drain, r.pending], [true, true, ['b', 'c']])
  c.cli(['stop', '--run', 'r'])
  assert.deepEqual(c.claim('w1'), { stop: true })
})

test('record only claims nothing', (t) => {
  const c = new GraphCase(t)
  c.plan([lane('a'), lane('b')])
  c.claim('w1')
  assert.deepEqual(c.claim('w1', '--done', 'a=failed', '--record-only'), { recorded: true })
  assert.equal(c.status('a'), 'failed')
  assert.equal(c.cli(['state', '--run', 'r', '--lane', 'b']).claim ?? null, null)
})

test('example graph plan', (t) => {
  const c = new GraphCase(t)
  const plan = join(ROOT, 'examples', 'plan.graph.json')
  assert.equal(c.cli(['validate', plan]).ok, true)
  const g = c.cli(['graph', plan])
  assert.deepEqual(g.levels, [['retry-policy', 'metrics'], ['retry-client'], ['retry-metrics', 'retry-docs']])
  assert.ok(g.conflicts.some((x: Json) => JSON.stringify(x) === JSON.stringify(['retry-client', 'retry-metrics', 'touches src/net/client.go ~ src/net/client.go'])),
    JSON.stringify(g.conflicts))
})

// ---- review fixes -----------------------------------------------------------

test('a retried dep that fails again ends the run', (t) => {
  const c = new GraphCase(t)
  c.plan([lane('b'), lane('c', { deps: ['b'] })])
  c.set('b', 'failed')
  c.cli(['state', '--run', 'r', '--lane', 'c', '--set', 'status=skipped'])
  const got = c.claim('w1', '--epoch', '2', '--retry', 'b,c')
  assert.deepEqual([got.lane, got.retried], ['b', true])
  assert.equal(got.prev_line.split('|')[1], 'failed', 'prev_line keeps the saved status (the engine resumes it as active)')
  assert.equal(c.status('b'), 'active', 'the claim sets a retried lane active')
  const again = c.claim('w1', '--epoch', '2', '--retry', 'b,c', '--holding', '-')
  assert.deepEqual([again.lane, again.reclaimed, again.retried, again.prev_line.split('|')[1]], ['b', true, true, 'failed'],
    'a reclaimed retried lane still shows the status it was retried from')
  assert.deepEqual(c.claim('w2', '--epoch', '2', '--retry', 'b,c'), { wait: true }, 'c waits for the retried b')
  const r = c.claim('w1', '--epoch', '2', '--retry', 'b,c', '--done', 'b=failed')
  assert.deepEqual([r.done, r.skipped], [true, ['c']], 'b failed again: c is skipped, the run ends')
})

test('done is recorded even when stopping', (t) => {
  const c = new GraphCase(t)
  c.plan([lane('a'), lane('b')])
  c.claim('w1')
  c.cli(['stop', '--run', 'r'])
  assert.deepEqual(c.claim('w1', '--done', 'a=failed'), { stop: true })
  assert.equal(c.status('a'), 'failed')
  const r = c.claim('w2', '--done', 'b=stalled', '--record-only')
  assert.deepEqual([r.recorded, r.stop], [true, true], 'every output of a stopping run says so')
  assert.equal(c.status('b'), 'stalled')
})

test('a lost claim is offered again', (t) => {
  const c = new GraphCase(t)
  c.plan([lane('a'), lane('b'), lane('c')])
  assert.equal(c.claim('w1', '--holding', '-').lane, 'a')
  assert.equal(c.claim('w1', '--holding', 'a').lane, 'b', 'a runs: the next lane')
  // The answer for b never reached the workflow: it holds only a, so b comes back.
  const got = c.claim('w1', '--holding', 'a')
  assert.deepEqual([got.lane, got.reclaimed], ['b', true])
  assert.equal(c.claim('w2', '--holding', '-').lane, 'c', 'other workers never get it')
})

test('release worker keeps done claims', (t) => {
  const c = new GraphCase(t)
  c.plan([lane('a'), lane('b')])
  c.set('a', 'failed')
  assert.equal(c.claim('w1', '--epoch', '2', '--retry', 'a').lane, 'a')
  c.claim('w1', '--epoch', '2', '--retry', 'a', '--done', 'a=failed', '--record-only')
  assert.deepEqual(c.cli(['release-worker', '--run', 'r', '--worker', 'w1', '--epoch', '2']).released, [])
  assert.equal(c.claim('w1', '--epoch', '2', '--retry', 'a').lane, 'b', 'a retried lane runs once per epoch')
})

test('a skipped lane recovers when its dep lands', (t) => {
  const c = new GraphCase(t)
  c.plan([lane('a'), lane('b', { deps: ['a'] })])
  c.set('a', 'unresolved')
  assert.deepEqual(c.claim('w1').skipped, ['b'])
  c.set('a', 'merged') // merged by hand
  const got = c.claim('w1', '--epoch', '2')
  assert.equal(got.lane, 'b')
  assert.equal(c.status('b'), 'active')
})

test('lanes must be objects and touches plain paths', (t) => {
  const c = new GraphCase(t)
  let p = c.plan(['a', lane('b', { touches: ['src/*.go', '../x', '/abs'] })])
  const errs: string[] = c.cli(['validate', p], { check: false }).errors
  assert.ok(errs.includes("a lane must be an object, not 'a'"), JSON.stringify(errs))
  assert.equal(errs.filter((e) => e.includes('must be a repo-relative file or directory path')).length, 3)
  p = c.plan([lane('a', { touches: ['./src/net/'] }), lane('b', { touches: ['src//net/x.go'] })])
  assert.deepEqual(c.cli(['graph', p]).conflicts, [['a', 'b', 'touches src/net ~ src/net/x.go']])
})

test('claim needs a graph plan', (t) => {
  const c = new GraphCase(t)
  writeJson(join(c.state, 'r', 'plan.json'), { tracks: ['A'], waves: [] })
  const r = c.raw(['claim', '--run', 'r', '--worker', 'w1', '--wait', '0'])
  assert.ok(r.stderr.includes('not a dependency-graph plan'), r.stderr)
})
