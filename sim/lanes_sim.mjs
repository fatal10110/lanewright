// Offline simulation of engine/lanes.js: fake agents talking through an in-memory mailbox, under the
// workflow concurrency cap. Run after editing the engine: node sim/lanes_sim.mjs
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const SRC = readFileSync(fileURLToPath(new URL('../engine/lanes.js', import.meta.url)), 'utf8')
  .replace('export const meta =', 'const meta =')
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
const tick = (ms = 2) => new Promise(r => setTimeout(r, ms))

function world(cap, scen) {
  // scripts/capture-golden.mjs sets this hook to record every prompt with the scenario that made it.
  const capture = globalThis.__LW_CAPTURE, site = capture && new Error().stack
  const boxes = {}
  const state = {}
  const labels = []
  const types = [] // [label, agentType] per call, and the calls refused for a missing type
  const refused = []
  const rev = {} // per-lane review memory that survives a reviewer restart (the review files)
  let active = 0
  let peak = 0
  const q = []
  const lane = slug => (boxes[slug] ||= { impl: [], review: [], wake: {} })
  const post = (slug, b, kind, data) => {
    lane(slug)[b].push({ kind, data })
    const w = lane(slug).wake[b]
    if (w) { lane(slug).wake[b] = null; w() }
  }
  const recv = async (slug, b) => {
    while (!lane(slug)[b].length) await new Promise(r => { lane(slug).wake[b] = r })
    return lane(slug)[b].shift()
  }
  const set = (slug, kv) => Object.assign((state[slug] ||= {}), kv)

  async function fakeImpl(slug, prompt) {
    const sc = scen[slug] || {}
    if (scen.$stop) return { status: 'stopped', summary: 'saw STOP before pushing' }
    if (sc.implDies && !sc.implDied) { sc.implDied = true; return null }
    if (sc.implExitsAfterPush && !sc.implExited) {
      sc.implExited = true
      post(slug, 'review', 'ready', { reason: 'initial', pr: 100, head: 'h1' })
      return { status: 'idle_exit', summary: 'exited right after the push' }
    }
    if (sc.implNoChange) { post(slug, 'review', 'no_change', { summary: 'already fixed' }); return { status: 'no_change', summary: 'x' } }
    const resume = /RESUME:/.test(prompt)
    sc.prompts = (sc.prompts || []).concat(prompt)
    // Implements for a long time: the first push comes only after this many watcher timeouts.
    while (sc.slowWatches && (scen.$watches || 0) < sc.slowWatches) {
      if (lane(slug).impl.some(m => m.kind === 'final')) return { status: lane(slug).impl.find(m => m.kind === 'final').data.reason, summary: 'told to stop' }
      await tick(1)
    }
    if (sc.checkpoints) {
      // Checkpoint once before the first push, once right after it, then serve the rounds.
      sc.n = (sc.n || 0) + 1
      if (sc.n === 1) return { status: 'checkpoint', summary: 'long context before the push' }
      if (sc.n === 2) { post(slug, 'review', 'ready', { reason: 'initial', pr: 100, head: 'h1' }); return { status: 'checkpoint', pr_number: 100, summary: 'pushed' } }
    }
    // An agent that checkpoints even after its prompt says none are left.
    if (sc.ckptAlways) return { status: 'checkpoint', summary: 'checkpoint regardless' }
    // Checkpoint whenever the prompt still allows it (the first agent pushes first).
    if (sc.ckptWhenAllowed && /\nCHECKPOINTS \(/.test(prompt)) {
      if (!resume) post(slug, 'review', 'ready', { reason: 'initial', pr: 100, head: 'h1' })
      return { status: 'checkpoint', summary: 'checkpoint while allowed' }
    }
    // A fresh agent pushes its first head; a resumed one finishes the saved stage and pushes again;
    // an agent taking over after a checkpoint past the push only serves rounds.
    if (!resume) post(slug, 'review', 'ready', { reason: 'initial', pr: sc.pr || 100, head: 'h1' })
    else if (!sc.checkpoints && !sc.ckptWhenAllowed) post(slug, 'review', 'ready', { reason: 'review-fix', head: 'hr' })
    let head = 1
    for (;;) {
      const m = await recv(slug, 'impl')
      head++
      if (m.kind === 'review') post(slug, 'review', 'ready', { reason: 'review-fix', head: 'h' + head })
      if (m.kind === 'ci') post(slug, 'review', 'ready', { reason: 'ci-fix', head: 'h' + head })
      if (m.kind === 'conflict') post(slug, 'review', 'ready', { reason: 'conflict', head: 'h' + head, semantic: false })
      if (m.kind === 'final') return { status: m.data.reason, summary: 'done ' + slug }
    }
  }

  async function fakeReviewer(slug, prompt) {
    const sc = scen[slug] || {}
    const r = (rev[slug] ||= { round: 0, merges: 0, starts: 0 })
    r.starts++
    const maxRounds = Number((prompt.match(/N >= (\d+): send final/) || [])[1])
    r.prompts = (r.prompts || []).concat(prompt)
    const merge = () => {
      const seq = sc.merges || ['merged']
      return seq[Math.min(++r.merges, seq.length) - 1]
    }
    for (;;) {
      if (sc.reviewerDiesAfter && r.round === sc.reviewerDiesAfter && r.starts === 1) return null
      const m = await recv(slug, 'review')
      if (m.kind !== 'ready') continue
      if (m.data.reason !== 'conflict') {
        r.round++
        set(slug, { round: r.round })
        if (r.round <= (sc.reviewRounds || 0)) {
          if (r.round >= maxRounds) { post(slug, 'impl', 'final', { reason: 'unresolved' }); set(slug, { status: 'unresolved' }); return { status: 'unresolved', rounds: r.round, summary: '' } }
          post(slug, 'impl', 'review', { round: r.round }); set(slug, { stage: 'fix' })
          continue
        }
      }
      const out = merge()
      if (out === 'merged') { post(slug, 'impl', 'final', { reason: 'merged' }); set(slug, { status: 'merged' }); return { status: 'merged', pr_number: sc.pr || 100, rounds: r.round, merge_sha: 'sha-' + slug, summary: '' } }
      if (out === 'awaiting_owner' || out === 'ready') {
        // An owner lane's clean gate check (ready) becomes a request to the owner.
        const st = out === 'ready' && /lands only on the owner's explicit approval/.test(prompt) ? 'awaiting_owner' : out
        post(slug, 'impl', 'final', { reason: st }); set(slug, { status: st }); return { status: st, pr_number: sc.pr || 100, rounds: r.round, summary: '' }
      }
      if (out === 'ci_failed') post(slug, 'impl', 'ci', { file: 'c1' })
      if (out === 'conflict') post(slug, 'impl', 'conflict', { notes: 'x' })
    }
  }

  async function body(prompt, opts) {
    const label = opts.label || ''
    labels.push(label)
    const [kind, rest] = label.split(':')
    const slug = (rest || '').split('#')[0]
    if (kind === 'status') return { lines: scen.$status || [] }
    if (kind === 'probe') return 'OK'
    if (kind === 'stop') {
      if (scen.$stopFails > 0) { scen.$stopFails--; throw new Error('stop crashed') }
      scen.$runStopped = true; return { lines: [], stop: true }
    }
    if (kind === 'release' || kind === 'finish') { (scen.$coord ||= []).push(kind + ' ' + (prompt.match(/--worker (\S+)|--track (\S+)/) || []).slice(1).join('')); return { lines: [] } }
    if (kind === 'claim') return fakeClaim(prompt)
    if (kind === 'drain') {
      scen.$drainPrompts = (scen.$drainPrompts || []).concat(prompt)
      lane(slug).impl = lane(slug).impl.filter(m => m.kind !== 'final')
      lane(slug).review = lane(slug).review.filter(m => m.kind !== 'no_change' && m.kind !== 'blocked')
      return { lines: [] }
    }
    if (kind === 'brief' && scen.$stopBrief) return 'STOP'
    if (kind === 'impl') return fakeImpl(slug, prompt)
    if (kind === 'review') return fakeReviewer(slug, prompt)
    if (kind === 'watch') {
      scen.$watches = (scen.$watches || 0) + 1
      scen.$watchPrompts = (scen.$watchPrompts || []).concat(prompt)
      if (scen.$stop) return { messages: [], timeout: false, stop: true }
      if (/ drain /.test(prompt)) lane(slug).review = lane(slug).review.filter(m => m.kind !== 'no_change' && m.kind !== 'blocked')
      for (let i = 0; i < 20 && !lane(slug).review.length; i++) await tick()
      const msgs = lane(slug).review.map((m, i) => ({ seq: i + 1, kind: m.kind, data: JSON.stringify(m.data) }))
      return { messages: msgs, timeout: msgs.length === 0 }
    }
    if (kind === 'final') {
      assert.ok(/--kind final --once --data/.test(prompt), 'the engine never sends a second final behind the reviewer')
      const m = prompt.match(/--kind final --once --data '(.*?)'/)
      post(slug, 'impl', 'final', JSON.parse(m[1]))
      return 'ok'
    }
    if (kind === 'barrier') return { passed: !scen.$stop, stop: !!scen.$stop, lines: Object.entries(state).map(([k, v]) => `${k}|${v.status || 'active'}|${v.stage || ''}|${v.pr || ''}|${v.round || ''}`) }
    if (kind === 'take') {
      takes.push(prompt)
      if (label === 'take' && scen.$takeFails > 0) { scen.$takeFails--; throw new Error('take crashed') }
      const evs = scen.$take.shift()
      if (evs && evs.$reply) return evs.$reply
      return evs ? { events: evs, stop: false } : { events: [], stop: true }
    }
    if (kind === 'merge') { (scen.$mergePrompts ||= []).push(prompt); return { status: 'merged', answered: !/lane "nope"/.test(prompt), notes: '' } }
    if (kind === 'deliver') {
      if (scen.$deliverUnwritten > 0) { scen.$deliverUnwritten--; return { written: false } }
      const ui = (scen.$unwrittenFor || []).indexOf(label)
      if (ui >= 0) { scen.$unwrittenFor.splice(ui, 1); return { written: false } }
      ;(scen.$delivered ||= []).push(prompt); return { written: true }
    }
    return 'answer for ' + label
  }
  const models = []
  const nullOpts = [] // labels of calls that passed an option as null (e.g. a model the profile left unset)
  const takes = []
  // A stand-in for lw claim over the world's lane state: deps merged, no hot conflict with a
  // running lane, dead deps skip, nothing left -> done.
  const claimed = {}
  async function fakeClaim(prompt) {
    if (scen.$claimDown && !/--record-only/.test(prompt)) return null
    const done = prompt.match(/--done (\S+)/)
    if (done) for (const it of done[1].split(',')) {
      const [sl, st] = it.split('=')
      if (!['merged', 'no_change'].includes((state[sl] || {}).status)) set(sl, { status: st })
      claimed[sl] = 'done'
    }
    if (/--record-only/.test(prompt)) return { recorded: true }
    if (scen.$stop) return { stop: true }
    const lanes = scen.$plan.lanes
    const st = s => (state[s] || {}).status || ''
    const running = lanes.filter(l => claimed[l.slug] === 'run' && !['merged', 'no_change', 'unresolved', 'failed', 'stopped', 'awaiting_owner'].includes(st(l.slug)))
    const skipped = []
    for (const l of lanes) {
      if (claimed[l.slug] || ['merged', 'no_change', 'skipped', 'unresolved', 'failed', 'awaiting_owner'].includes(st(l.slug)) && !(scen.$retry || []).includes(l.slug)) continue
      const deps = l.deps || []
      if (deps.some(d => ['unresolved', 'failed', 'skipped'].includes(st(d)))) { set(l.slug, { status: 'skipped' }); skipped.push(l.slug); continue }
      if (!deps.every(d => ['merged', 'no_change'].includes(st(d)))) continue
      if (running.some(r => (r.hot || []).some(h => (l.hot || []).includes(h)))) continue
      claimed[l.slug] = 'run'
      const prev = state[l.slug]
      return { lane: l.slug, prev_line: prev ? `${l.slug}|${prev.status || 'active'}|${prev.stage || ''}|${prev.pr || ''}|${prev.round || ''}` : '', retried: (scen.$retry || []).includes(l.slug), skipped }
    }
    if (!running.length && !lanes.some(l => !claimed[l.slug] && !st(l.slug))) return { done: true, skipped }
    await tick(3)
    return { wait: true, skipped }
  }
  async function agent(prompt, opts = {}) {
    if (capture) capture(site, prompt, opts)
    models.push([opts.label || '', opts.model || null, opts.effort || null])
    if (Object.entries(opts).some(([, v]) => v === null || v === undefined)) nullOpts.push(opts.label || '')
    if ((scen.$throwOnce || []).includes(opts.label)) {
      scen.$throwOnce.splice(scen.$throwOnce.indexOf(opts.label), 1)
      throw new Error('agent crashed: ' + opts.label)
    }
    if (opts.agentType && ((scen.$missingTypes && /^(lanewright:)?lw-/.test(opts.agentType)) || (scen.$missing || []).includes(opts.agentType))) {
      refused.push(opts.agentType)
      throw new Error(`agent({agentType}): agent type '${opts.agentType}' not found. Available agents: claude`)
    }
    types.push([opts.label || '', opts.agentType || null])
    if (active >= cap) await new Promise(r => q.push(r))
    else active++
    peak = Math.max(peak, active)
    try { await tick(1); return await body(prompt, opts) } finally {
      const nx = q.shift()
      if (nx) nx(); else active--
    }
  }
  const parallel = thunks => Promise.all(thunks.map(t => t().catch(() => null)))
  return { agent, parallel, labels, types, refused, state, rev, models, nullOpts, takes, peak: () => peak, preload: (slug, b, kind) => post(slug, b, kind, {}) }
}

const PROFILE = {
  repo: 'acme/widgets', root: '/repo', worktrees: '/repo-worktrees', state: '/repo-worktrees/.lanewright', cli: '/plugin/cli/lw.mjs', base: 'main', branch: 'wf/{slug}',
  helpers: {
    lookup: { describe: 'one exact fact.' },
    researcher: { describe: 'one batched investigation.', perLane: 1 },
    scout: { describe: 'locate code (read-only).', role: 'scout' },
    runner: { describe: 'run scoped commands.', role: 'runner' },
  },
}

async function run(args, scen, cap = 2) {
  const w = world(cap, scen)
  for (const [slug, kind] of scen.$preload || []) w.preload(slug, 'review', kind)
  const fn = new AsyncFunction('args', 'agent', 'parallel', 'log', 'phase', SRC)
  const res = await Promise.race([
    fn(Object.assign({}, args, { profile: Object.assign({}, PROFILE, args.profile || {}) }), w.agent, w.parallel, () => {}, () => {}),
    new Promise((_, rej) => setTimeout(() => rej(new Error('deadlock or hang: ' + w.labels.slice(-6).join(' > '))), 5000)),
  ])
  return { res, w }
}

const lane = (slug, track, extra) => Object.assign({ slug, track, issues: [1], milestone: 'M14 - x' }, extra)
const plan = {
  tracks: ['A'],
  waves: [
    { name: '1', lanes: [lane('a', 'A'), lane('b', 'A', { deps: ['a'] }), lane('n', 'A')] },
    { name: '2', lanes: [lane('c', 'A', { deps: ['a'] }), lane('d', 'A', { deps: ['n'] })] },
  ],
}
const by = res => Object.fromEntries(res.map(r => [r.slug, r]))
const count = (w, prefix) => w.labels.filter(l => l === prefix || l.startsWith(prefix + '#')).length

// 1. One implementation agent and ONE review agent per PR for every review, CI and conflict round,
//    on a 2-slot cap; deps gate later lanes.
{
  const { res, w } = await run({ run: 'sim', track: 'A', plan }, {
    a: { reviewRounds: 2, merges: ['ci_failed', 'conflict', 'merged'] },
    n: { implNoChange: true },
  })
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

// 2. Unresolved after maxRounds; the dependents are skipped.
{
  const { res } = await run({ run: 'sim', track: 'A', plan, maxRounds: 2 }, { a: { reviewRounds: 9 } })
  const r = by(res)
  assert.equal(r.a.status, 'unresolved')
  assert.equal(r.b.status, 'skipped')
  assert.equal(r.c.status, 'skipped')
  assert.equal(r.d.status, 'merged')
}

// 3. Resume: finished lanes start nothing; a lane saved past impl starts both agents at once.
{
  const { res, w } = await run({ run: 'sim', track: 'A', plan }, {
    $status: ['a|merged||100|2', 'b|active|fix|101|1', 'n|no_change|||'], b: { pr: 101 },
  })
  const r = by(res)
  assert.equal(r.a.resumed, true)
  assert.equal(count(w, 'impl:a'), 0)
  assert.equal(r.b.status, 'merged')
  assert.ok(!w.labels.includes('watch:b'), 'a resumed review lane skips the first-push watch')
  assert.equal(count(w, 'review:b'), 1)
}

// 4. A dying implementation agent (before the first push) and a dying review agent are each replaced once.
{
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const { res, w } = await run({ run: 'sim', track: 'A', plan: one }, { a: { implDies: true, reviewRounds: 2, reviewerDiesAfter: 1 } })
  assert.equal(res[0].status, 'merged')
  assert.equal(count(w, 'impl:a'), 2)
  assert.equal(count(w, 'review:a'), 2)
}

// 4b. An implementation agent that exits right after its first push is replaced, and the
//     review loop still runs (its exit happens before the loop starts waiting).
{
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const { res, w } = await run({ run: 'sim', track: 'A', plan: one }, { a: { implExitsAfterPush: true, reviewRounds: 1 } })
  assert.equal(res[0].status, 'merged')
  assert.equal(count(w, 'impl:a'), 2)
  assert.equal(count(w, 'review:a'), 1)
}

// 4c. Retry: a stale no_change message from the earlier run is drained, and an unresolved lane
//     gets a fresh round budget on top of the rounds it used.
{
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('n', 'A'), lane('u', 'A')] }] }
  const { res, w } = await run({ run: 'sim', track: 'A', plan: one, retry: ['n', 'u'] }, {
    $status: ['n|no_change|impl||', 'u|unresolved|fix|100|8'], $preload: [['n', 'no_change']], u: { reviewRounds: 1 },
  })
  const r = by(res)
  assert.equal(r.n.status, 'merged')
  assert.equal(r.u.status, 'merged')
  assert.ok(w.rev.u.prompts[0].includes('N >= 16'), 'retry budget = used rounds + maxRounds')
  assert.ok(w.rev.u.prompts[0].includes('is authoritative'), 'the resumed reviewer reads the current state')
}

// 5. Merger: merges run one at a time; an unanswered request gets a retry answer.
{
  const { res, w } = await run({ run: 'sim', role: 'merger', plan }, {
    $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }, { id: 'm2', type: 'merge', from: 'nope/review' }]],
  })
  assert.equal(res.handled.length, 2)
  assert.deepEqual(w.labels.filter(l => l.startsWith('deliver:')), ['deliver:m2'])
}

// 6. Helper broker: a helper's perLane limit is enforced and every request gets an answer.
{
  const { res, w } = await run({ run: 'sim', role: 'helper', plan: { tracks: ['A', 'B'], waves: [] } }, {
    $take: [[{ id: 'x1', type: 'lookup', from: 'a/impl' }, { id: 'x2', type: 'researcher', from: 'a/impl' }],
      [{ id: 'x3', type: 'researcher', from: 'a/review' }, { id: 'x4', type: 'runner', from: 'b/impl' }]],
  })
  assert.equal(res.served.length, 3)
  assert.equal(w.labels.filter(l => l.startsWith('deliver:')).length, 4)
}

// 7. The example plan runs on both tracks.
{
  const ex = JSON.parse(readFileSync(fileURLToPath(new URL('../examples/plan.example.json', import.meta.url)), 'utf8'))
  for (const track of ex.tracks) {
    const { res } = await run({ run: 'sim', track, plan: ex }, {})
    assert.ok(res.length > 0 && res.every(r => r.status === 'merged'), track + ': ' + JSON.stringify(res.map(r => r.status)))
  }
}

// 8. Slim agent types: each role runs as its plugin type (lanewright:lw-*); a type missing from the
//    session's registry is refused once per candidate, and then the workflow stops: it never runs a
//    role on the default subagent (every tool) unless the profile opts in with agentTypes.<role> = [].
{
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const { res, w } = await run({ run: 'sim', track: 'A', plan: one }, { a: { reviewRounds: 1 } })
  assert.equal(res[0].status, 'merged')
  const t = Object.fromEntries(w.types.map(([l, ty]) => [l.split(':')[0], ty]))
  assert.equal(t.impl, 'lanewright:lw-impl')
  assert.equal(t.review, 'lanewright:lw-review')
  assert.equal(t.watch, 'lanewright:lw-coord')
  const m = await run({ run: 'sim', role: 'merger', plan }, { $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] })
  assert.deepEqual(m.w.types.filter(([l]) => l.startsWith('probe:')).map(([l, ty]) => l + '=' + ty),
    ['probe:coord=lanewright:lw-coord', 'probe:merge=lanewright:lw-merge', 'probe:deliver=lanewright:lw-deliver'], 'the merger checks its types first')
  assert.deepEqual(m.w.types.filter(([l]) => !l.startsWith('probe:')).map(([l, ty]) => ty), ['lanewright:lw-coord', 'lanewright:lw-merge', 'lanewright:lw-coord', 'lanewright:lw-coord'])

  await assert.rejects(run({ run: 'sim', role: 'helper', plan: { tracks: ['A'], waves: [] } }, {
    $missingTypes: true, $take: [[{ id: 'x1', type: 'runner', from: 'a/impl' }]],
  }), /no agent type for the coord role is installed.*lw agents --install/, 'a missing slim type stops the workflow')
  const optin = { agentTypes: { coord: [], deliver: [], runner: [] }, helpers: { runner: { describe: 'z', role: 'runner' } } }
  const miss = await run({ run: 'sim', role: 'helper', plan: { tracks: ['A'], waves: [] }, profile: optin }, {
    $missingTypes: true,
    $take: [[{ id: 'x1', type: 'runner', from: 'a/impl' }], [{ id: 'x2', type: 'runner', from: 'a/impl' }]],
  })
  assert.equal(miss.res.served.length, 2)
  assert.deepEqual(miss.w.refused, [], 'an opted-in role does not even ask for its slim type')
  assert.ok(miss.w.types.every(([, ty]) => ty === null), 'opted-in roles run on the default subagent')
  const bare = await run({ run: 'sim', role: 'merger', plan, profile: { models: {} } }, { $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] })
  assert.ok(bare.w.labels.length > 2)
  assert.deepEqual(bare.w.nullOpts, [], 'a model the profile leaves unset is not passed as null: the agent type\'s own model applies')
}

// 9. STOP mid-wave: the lane that sees it stops, the track starts no further lane, and the
//    next wave never starts.
{
  const four = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A'), lane('b', 'A'), lane('n', 'A')] }, { name: '2', lanes: [lane('c', 'A')] }] }
  const { res, w } = await run({ run: 'sim', track: 'A', plan: four }, { $stop: true })
  const r = by(res)
  assert.ok(Object.values(r).every(x => x.status === 'stopped'), JSON.stringify(res.map(x => x.status)))
  assert.equal(w.labels.filter(l => l.startsWith('impl:')).length, 1, 'only the lane already running starts an implementation agent')
  assert.ok(!r.c, 'wave 2 never starts')
}

// 10. Lane brief runs once before a fresh implementation agent (not on resume); checkpoints hand
//     the lane to fresh agents without using the restart budget; per-lane models apply.
{
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A', { implModel: 'model-b', implEffort: 'high' })] }] }
  const sa = { checkpoints: true, reviewRounds: 1 }
  const { res, w } = await run({ run: 'sim', track: 'A', plan: one, restarts: 0, models: { review: 'model-a', brief: 'model-b' } }, { a: sa })
  assert.equal(res[0].status, 'merged', JSON.stringify(res[0]))
  assert.ok(sa.prompts[1].includes('LANE BRIEF') && sa.prompts[1].includes('already holds the issues'), 'a successor before the push gets the brief inline, and PHASE 1 starts from it')
  assert.ok(!sa.prompts[2].includes('LANE BRIEF') && sa.prompts[2].includes('The lane brief is in'), 'an agent after the push gets a pointer, not the brief')
  assert.equal(count(w, 'watch:a'), 1, 'a checkpoint before the push does not wait out the watcher')
  assert.equal(count(w, 'brief:a'), 1, 'one brief per fresh lane')
  assert.ok(w.labels.indexOf('brief:a') < w.labels.indexOf('impl:a'), 'the brief runs before the implementation agent')
  assert.equal(count(w, 'impl:a'), 3, 'two checkpoints -> three implementation agents')
  assert.ok(res[0].history.filter(h => /checkpoint/.test(h)).length === 2)
  const mo = Object.fromEntries(w.models.map(([l, m]) => [l.split('#')[0], m]))
  assert.equal(mo['impl:a'], 'model-b')
  assert.equal(w.models.find(([l]) => l === 'impl:a')[2], 'high', 'the lane effort reaches the implementation agent')
  assert.equal(mo['review:a'], 'model-a')
  assert.equal(mo['brief:a'], 'model-b')
  const s2 = {}
  const r2 = await run({ run: 'sim', track: 'A', plan: one }, { $status: ['a|active|fix|100|1'], a: s2 })
  assert.equal(count(r2.w, 'brief:a'), 0, 'a resumed lane gets no new brief')
  assert.ok(s2.prompts[0].includes('The lane brief is in') && !s2.prompts[0].includes('LANE BRIEF'), 'a run restart points at the saved brief')
  const r3 = await run({ run: 'sim', track: 'A', plan: one, brief: false }, {})
  assert.equal(count(r3.w, 'brief:a'), 0, 'brief: false turns it off')
}

// 11. Once the checkpoint budget is spent, the next agent is told none are left, so it finishes
//     the lane instead of burning the restart budget.
{
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const sa = { ckptWhenAllowed: true, reviewRounds: 1 }
  const { res, w } = await run({ run: 'sim', track: 'A', plan: one, restarts: 0, maxCheckpoints: 1 }, { a: sa })
  assert.equal(res[0].status, 'merged', JSON.stringify(res[0]))
  assert.equal(count(w, 'impl:a'), 2, 'one checkpoint -> two implementation agents')
  assert.ok(sa.prompts[1].includes('CHECKPOINTS: none are left'))
  const s0 = { ckptWhenAllowed: true }
  const r0 = await run({ run: 'sim', track: 'A', plan: one, restarts: 0, maxCheckpoints: 0 }, { a: s0 })
  assert.equal(r0.res[0].status, 'merged', JSON.stringify(r0.res[0]))
  assert.equal(count(r0.w, 'impl:a'), 1, 'maxCheckpoints: 0 never hands over')
  const ra = await run({ run: 'sim', track: 'A', plan: one, restarts: 0, maxCheckpoints: 1 }, { a: { ckptAlways: true } })
  assert.equal(ra.res[0].status, 'failed', 'a checkpoint past the budget counts as an early exit')
  assert.equal(count(ra.w, 'impl:a'), 2)
}

// 12. A brief agent that sees STOP (or DRAIN) ends the lane before any implementation agent, and
//     the track starts no further lane.
{
  const two = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A'), lane('b', 'A')] }] }
  const { res, w } = await run({ run: 'sim', track: 'A', plan: two }, { $stopBrief: true })
  assert.ok(res.every(x => x.status === 'stopped'), JSON.stringify(res.map(x => x.status)))
  assert.equal(w.labels.filter(l => l.startsWith('impl:')).length, 0)
  assert.equal(count(w, 'brief:b'), 0, 'the next lane never starts')
}

// 13. An implementation agent that exits (or dies) right after its first push, on the last allowed
//     exit, still leaves the lane to the review side, even when its exit beats the watcher.
{
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const p1 = await run({ run: 'sim', track: 'A', plan: one, restarts: 0 }, { a: { implExitsAfterPush: true } })
  assert.equal(p1.res[0].status, 'merged', JSON.stringify(p1.res[0]))
  assert.equal(count(p1.w, 'review:a'), 1)
  const p2 = await run({ run: 'sim', track: 'A', plan: one, restarts: 1 }, { a: { implDies: true, implExitsAfterPush: true } })
  assert.equal(p2.res[0].status, 'merged', JSON.stringify(p2.res[0]))
}

// 14. Delivery acknowledgement: every take after the first names the ids of the last take that
//     returned events, so a take whose poller lost its events gets them served again.
{
  const { w } = await run({ run: 'sim', role: 'merger', plan }, {
    $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }], { $reply: { events: [], timeout: true, stop: false } }, [{ id: 'm2', type: 'merge', from: 'b/review' }]],
  })
  assert.ok(/ --requeue/.test(w.takes[0]) && !/--ack/.test(w.takes[0]), 'the first take re-serves orphans and acknowledges nothing')
  assert.ok(w.takes[1].includes('--ack m1 '), 'the next take acknowledges m1')
  assert.ok(w.takes[2].includes('--ack m1 '), 'a take without events leaves the acknowledgement as it was')
  assert.ok(w.takes[3].includes('--ack m2 '))
}

// 15. A poller that reports stop with no events is checked once; an unconfirmed stop keeps serving.
{
  const { res, w } = await run({ run: 'sim', role: 'merger', plan }, {
    $take: [{ $reply: { events: [], stop: true } }, { $reply: { events: [], timeout: true, stop: false } }, [{ id: 'm1', type: 'merge', from: 'a/review' }]],
  })
  assert.equal(res.handled.length, 1, 'the merge after an unconfirmed stop is still served')
  assert.equal(w.labels.filter(l => l === 'take:confirm-stop').length, 2, 'one check per stop report (the final stop is confirmed too)')
}

// 16. Profile text reaches the prompts: checks, env, lane-matched text, tasks, skills, commit
//     trailer, helpers and placeholders; a lane of tasks without issues runs like any other.
{
  const profile = {
    text: {
      checks: '- Run `make test-one PKG=<pkg>` in {{worktree}}.',
      env: '- Path map: core code in src/core/ of {{repo}}; references in {{ref}}.',
      brief: '3. Find the handler for each command.',
      lanes: [{ when: { milestone: '^M9\\b' }, text: 'ENGINE RULES for {{slug}}.' }],
      stopTools: 'look.py prints ### STOP.',
    },
    skills: { dir: '/repo/.claude/skills', implement: 'impl-skill', review: 'review-skill' },
    commitTrailer: 'Co-Authored-By: Bot <bot@example.com>',
    paths: { ref: '/refs' },
    models: { merge: 'cheap', coord: 'cheap' },
  }
  const two = { tracks: ['A'], waves: [{ name: '1', lanes: [
    { slug: 'eng', track: 'A', issues: [7], milestone: 'M9 - engine' },
    { slug: 'tsk', track: 'A', tasks: ['add retries to the uploader', 'document the retry policy'] }] }] }
  const sa = {}
  const sb = {}
  const { res, w } = await run({ run: 'sim', track: 'A', plan: two, profile, brief: false }, { eng: sa, tsk: sb })
  assert.ok(res.every(r => r.status === 'merged'), JSON.stringify(res))
  const ip = sa.prompts[0]
  assert.ok(ip.includes('make test-one PKG=<pkg>` in /repo-worktrees/wf-eng'), 'checks text, lane placeholders filled')
  assert.ok(ip.includes('core code in src/core/ of acme/widgets; references in /refs.'), 'env text and profile paths')
  assert.ok(ip.includes('ENGINE RULES for eng.'), 'lane text whose when matches')
  assert.ok(!sb.prompts[0].includes('ENGINE RULES'), 'lane text whose when does not match')
  assert.ok(ip.includes('/repo/.claude/skills/impl-skill/SKILL.md'), 'implement skill')
  assert.ok(w.rev.eng.prompts[0].includes('/repo/.claude/skills/review-skill/SKILL.md'), 'review skill')
  assert.ok(ip.includes('Your commit trailer: Co-Authored-By: Bot <bot@example.com>'))
  assert.ok(ip.includes('look.py prints ### STOP.'))
  assert.ok(ip.includes('- researcher: one batched investigation. At most 1 per lane'), 'helper list')
  assert.ok(ip.includes('--state /repo-worktrees/.lanewright'), 'tool commands carry the state dir')
  assert.ok(sb.prompts[0].includes('TASKS') && sb.prompts[0].includes('2. document the retry policy'), 'tasks block')
  for (const pr of [ip, sb.prompts[0], w.rev.eng.prompts[0]]) assert.ok(!/\{\{\w+\}\}/.test(pr), 'no placeholder left unfilled')
  assert.equal(w.models.find(([l]) => l.startsWith('watch:'))[1], 'cheap', 'profile models apply')
  assert.equal(w.models.find(([l]) => l.startsWith('impl:'))[1], null, 'roles the profile does not name run on the session model')
}

// 17. Helper routing: agentType helpers run as that type, role helpers as lw-<role>, perLane counts per type.
{
  const profile = { helpers: {
    'java-lookup': { describe: 'x', agentType: 'java-lookup', model: 'cheap' },
    researcher: { describe: 'y', perLane: 1 },
    runner: { describe: 'z', role: 'runner' } } }
  const { res, w } = await run({ run: 'sim', role: 'helper', plan: { tracks: ['A'], waves: [] }, profile }, {
    $take: [[{ id: 'h1', type: 'java-lookup', from: 'a/impl' }, { id: 'h2', type: 'runner', from: 'a/impl' }, { id: 'h3', type: 'researcher', from: 'a/impl' }, { id: 'h4', type: 'researcher', from: 'b/impl' }, { id: 'h5', type: 'researcher', from: 'a/review' }]],
  })
  assert.equal(res.served.length, 4, 'a second researcher request from lane a is denied')
  const t = Object.fromEntries(w.types.map(([l, ty]) => [l, ty]))
  assert.equal(t['java-lookup:a/impl'], 'java-lookup')
  assert.equal(t['runner:a/impl'], 'lanewright:lw-runner')
  assert.equal(t['researcher:a/impl'], 'lanewright:lw-scout', 'a helper with no type or role runs read-only, never on the default subagent')
  assert.equal(w.models.find(([l]) => l === 'java-lookup:a/impl')[1], 'cheap')
}

// 18. Gates per lane: a gate applies when it has no `when`, its `when` matches, or the lane names it;
//     an owner-approval lane never asks for a merge and ends awaiting_owner, its dependents wait.
{
  const profile = { gates: ['ci', { kind: 'local', name: 'verify', run: 'make verify', when: { labels: '^ui$' } },
    { kind: 'owner-approval', name: 'owner', when: { labels: '^safety$' } }] }
  const lanes = [
    { slug: 'plain', track: 'A', issues: [1] },
    { slug: 'ui', track: 'A', issues: [2], labels: ['ui'] },
    { slug: 'named', track: 'A', issues: [3], gates: ['verify'] },
    { slug: 'dose', track: 'A', issues: [4], labels: ['safety'] },
    { slug: 'after', track: 'A', issues: [5], deps: ['dose'] }]
  const plan = { tracks: ['A'], waves: [{ name: '1', lanes }] }
  const sc = { dose: { merges: ['ready'] } }
  const { res, w } = await run({ run: 'sim', track: 'A', plan, profile, brief: false }, sc)
  const r = by(res)
  assert.equal(r.dose.status, 'awaiting_owner')
  assert.equal(r.after.status, 'skipped', 'a lane waiting for its owner does not satisfy a dependency')
  const rp = w.rev.dose.prompts[0]
  assert.ok(rp.includes('your request never merges') && rp.includes('--type merge'), 'the owner lane asks for a gate check, not a merge')
  assert.ok(rp.includes('ready (every gate but the owner') && rp.includes('send final {"reason":"awaiting_owner"}'))
  assert.ok(rp.includes('"status":"ready|conflict|ci_failed|threads_open|awaiting_owner|head_moved|merge_blocked|retry"'), 'answers listed for the lane')
  assert.ok(w.rev.plain.prompts[0].includes('--type merge'))
  assert.ok(sc.dose.prompts[0].includes('"Needs owner approval"'))

  // The merger: the gate list follows the lane; an owner lane's reviewer request runs every gate but
  // the owner's and never merges; the owner's own request runs them all and records what is left.
  const mscen = { $take: [[
    { id: 'm1', type: 'merge', from: 'plain/review' }, { id: 'm2', type: 'merge', from: 'ui/review' },
    { id: 'm3', type: 'merge', from: 'named/review' }, { id: 'm4', type: 'merge', from: 'dose/review' },
    { id: 'm5', type: 'merge', from: 'dose/owner' }]] }
  const m = await run({ run: 'sim', role: 'merger', plan, profile }, mscen)
  const mp = Object.fromEntries(mscen.$mergePrompts.map(x => [x.match(/lane "([a-z-]+)"/)[1], x]))
  assert.ok(mp.plain.includes('--gates ci --broker'), 'no when: every lane')
  assert.ok(mp.ui.includes('--gates ci,verify --broker'), 'when matches')
  assert.ok(mp.named.includes('--gates ci,verify --broker'), 'named by the lane')
  const dose = mscen.$mergePrompts.filter(x => x.includes('lane "dose"'))
  assert.equal(dose.length, 2)
  assert.ok(dose[0].includes('--gates ci --broker') && dose[0].includes('never merge') && !dose[0].includes('merge_method=squash'), 'gate check only')
  assert.ok(dose[1].includes('--gates ci,owner --broker') && dose[1].includes('merge_method=squash') && dose[1].includes('no lane agent waits on your answer'))
  assert.ok(mp.plain.includes(' head-check --run sim --lane plain --approved <requested head>'), 'the head check goes through lw head-check')
  assert.ok(mp.plain.includes('field "kind"'))
  assert.equal(m.res.handled.length, 5)
}

// 19. pr-only: the merge agent gates the PR and never merges; the lane ends ready.
{
  const one = { tracks: ['A'], integrate: 'pr-only', waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const { res, w } = await run({ run: 'sim', track: 'A', plan: one, brief: false }, { a: { merges: ['ready'] } })
  assert.equal(res[0].status, 'ready')
  assert.ok(w.rev.a.prompts[0].includes('ready (this run leaves PRs open)'))
  const mscen = { $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] }
  await run({ run: 'sim', role: 'merger', plan: one }, mscen)
  const mp = mscen.$mergePrompts[0]
  assert.ok(mp.includes('never merge') && mp.includes('Answer ready') && !mp.includes('merge_method=squash'))
}

// 19b. pr-only with an owner-approval lane: the owner's approved head ends the lane ready (its PR
//      open), not awaiting_owner again; a reviewer's request is only a gate check.
{
  const profile = { gates: ['ci', { kind: 'owner-approval', name: 'owner', when: { labels: '^safety$' } }] }
  const one = { tracks: ['A'], integrate: 'pr-only', waves: [{ name: '1', lanes: [{ slug: 'dose', track: 'A', issues: [4], labels: ['safety'] }] }] }
  const mscen = { $take: [[{ id: 'm1', type: 'merge', from: 'dose/review' }, { id: 'm2', type: 'merge', from: 'dose/owner' }]] }
  await run({ run: 'sim', role: 'merger', plan: one, profile }, mscen)
  const [gate, owner] = mscen.$mergePrompts
  assert.ok(gate.includes('--gates ci --broker') && !gate.includes('--set status=ready'))
  assert.ok(owner.includes('--gates ci,owner --broker') && !owner.includes('merge_method=squash'))
  assert.ok(/If you answer ready, also run [^:]*? state --run sim --lane dose --set status=ready/.test(owner), 'the approved lane is recorded as finished')
  assert.ok(owner.includes('If you answer anything but ready, also run'), 'ready is not sent back to the owner')
}

// 20. local: no push, no PR, no GitHub review; the merge agent squashes with lw local-merge, and
//     the run's base (an integration branch) is what lanes branch from.
{
  const one = { tracks: ['A'], integrate: 'local', base: 'lanes/r1', waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const sa = {}
  const { res, w } = await run({ run: 'sim', track: 'A', plan: one, brief: false }, { a: sa })
  assert.equal(res[0].status, 'merged')
  const ip = sa.prompts[0]
  assert.ok(ip.includes('Never push') && ip.includes('no push and no PR') && !ip.includes('open ONE PR'))
  assert.ok(ip.includes('from lanes/r1,') && !ip.includes('origin/lanes/r1'), 'local lanes branch from the local base')
  assert.ok(ip.includes('"pr":0'))
  assert.ok(ip.includes('write nothing to GitHub') && !ip.includes('close it, leave it out of "Closes"'), 'a local run writes nothing to GitHub')
  for (const gh of ['comment the question on the issue', 'commenting the blocker on the issue', 'section of the PR body', '"Closes #n"']) assert.ok(!ip.includes(gh), 'local run told: ' + gh)
  assert.ok(ip.includes('"Decisions" section of the lane worklog') && ip.includes('send blocked with the question in its reason'))
  assert.ok(ip.includes('Report the checks you ran and their results in the lane worklog'), 'local default checks text')
  const rp = w.rev.a.prompts[0]
  assert.ok(rp.includes('the review lives only in the round file') && !rp.includes('post one GitHub review'))
  const mscen = { $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] }
  await run({ run: 'sim', role: 'merger', plan: one }, mscen)
  const mp = mscen.$mergePrompts[0]
  assert.ok(mp.includes(' local-merge --run sim --lane a --head <head>') && !mp.includes('pr-state'))
  assert.ok(mp.includes('Gates: this lane has none'), 'local mode has no default CI gate')
}

// 21. Dependency graph: two workers claim lanes from one plan; deps gate, hot lanes never overlap,
//     a lane behind a dep that will not land is skipped, and every worker finishes its track.
{
  const plan = { lanes: [
    { slug: 'a', issues: [1] }, { slug: 'b', issues: [2], deps: ['a'] },
    { slug: 'c', issues: [3], hot: ['theme'] }, { slug: 'd', issues: [4], hot: ['theme'] },
    { slug: 'f', issues: [5] }, { slug: 'e', tasks: ['after f'], deps: ['f'] }] }
  const scen = { $plan: plan, f: { reviewRounds: 9 } }
  const w = world(8, scen)
  const AF = Object.getPrototypeOf(async function () {}).constructor
  const fn = new AF('args', 'agent', 'parallel', 'log', 'phase', SRC)
  const go = worker => fn({ run: 'sim', role: 'worker', worker, workers: ['w1', 'w2'], plan, profile: PROFILE, brief: false, maxRounds: 2 }, w.agent, w.parallel, () => {}, () => {})
  const [r1, r2] = await Promise.race([Promise.all([go('w1'), go('w2')]),
    new Promise((_, rej) => setTimeout(() => rej(new Error('graph hang: ' + w.labels.slice(-8).join(' > '))), 5000))])
  const all = by([...r1, ...r2])
  for (const s of ['a', 'b', 'c', 'd']) assert.equal(all[s].status, 'merged', s)
  assert.equal(all.f.status, 'unresolved')
  assert.equal(w.state.e.status, 'skipped', 'e waits on f, which will not land')
  assert.ok(!all.e, 'a skipped lane never starts')
  assert.ok(r1.length && r2.length, 'both workers ran lanes')
  assert.ok(w.labels.indexOf('impl:b') > w.labels.indexOf('review:a'), 'b starts after a was reviewed and merged')
  assert.deepEqual(scen.$coord.filter(x => x.startsWith('finish')).sort(), ['finish w1', 'finish w2'])
  assert.ok(!w.labels.some(l => l.startsWith('barrier')), 'no wave barrier in graph mode')
}

// 22. Graph resume: a claimed lane's saved state reaches its lifecycle (no new brief, both agents).
{
  const plan = { lanes: [{ slug: 'a', issues: [1] }] }
  const scen = { $plan: plan, a: {} }
  const { res, w } = await run({ run: 'sim', role: 'worker', worker: 'w1', plan }, scen)
  assert.equal(res[0].status, 'merged')
  const scen2 = { $plan: plan, a: { pr: 100 } }
  const w2 = world(2, scen2)
  w2.state.a = { status: 'active', stage: 'fix', pr: 100, round: 1 }
  const AF = Object.getPrototypeOf(async function () {}).constructor
  const r2 = await new AF('args', 'agent', 'parallel', 'log', 'phase', SRC)({ run: 'sim', role: 'worker', worker: 'w1', plan, profile: PROFILE }, w2.agent, w2.parallel, () => {}, () => {})
  assert.equal(r2[0].status, 'merged')
  assert.ok(!w2.labels.includes('brief:a') && !w2.labels.includes('watch:a'), 'a resumed lane skips the brief and the first-push watch')
  assert.ok(w2.rev.a.prompts[0].includes('RESUME:'))
  assert.ok(w2.rev.a.prompts[0].includes('node /plugin/cli/lw.mjs --state /repo-worktrees/.lanewright') && !w2.rev.a.prompts[0].includes('python3 /plugin'), 'agents run the CLI on Node')
  // A graph plan refuses the track role, and a waves plan the worker role.
  await assert.rejects(run({ run: 'sim', role: 'track', track: 'A', plan }, {}), /dependency graph/)
  await assert.rejects(run({ run: 'sim', role: 'worker', worker: 'w1', plan: { tracks: ['A'], waves: [] } }, {}), /needs a dependency-graph plan/)
  // A profile saved before the switch to Node (cli ends in .py) is refused with the rerun hint, before any agent runs.
  const pyw = { $take: [] }
  await assert.rejects(run({ run: 'sim', role: 'worker', worker: 'w1', plan, profile: { cli: '/plugin/cli/lw.py' } }, pyw), /profile\.cli \/plugin\/cli\/lw\.py is the Python CLI.*lw profile --write/)
}

// 23. The example graph plan runs to the end on two workers.
{
  const plan = JSON.parse(readFileSync(fileURLToPath(new URL('../examples/plan.graph.json', import.meta.url)), 'utf8'))
  const scen = { $plan: plan }
  const w = world(8, scen)
  const AF = Object.getPrototypeOf(async function () {}).constructor
  const fn = new AF('args', 'agent', 'parallel', 'log', 'phase', SRC)
  const go = worker => fn({ run: 'sim', role: 'worker', worker, workers: ['w1', 'w2'], plan, profile: PROFILE }, w.agent, w.parallel, () => {}, () => {})
  const rs = (await Promise.all([go('w1'), go('w2')])).flat()
  assert.deepEqual(rs.map(r => r.status).sort(), Array(plan.lanes.length).fill('merged'), JSON.stringify(rs.map(r => [r.slug, r.status])))
  assert.ok(w.labels.filter(l => l.startsWith('impl:')).every(l => /impl:[a-z-]+$/.test(l)))
  const impl = w.labels.indexOf('impl:retry-metrics')
  assert.ok(impl > w.labels.indexOf('review:retry-client') && impl > w.labels.indexOf('review:metrics'), 'a lane starts after all its deps')
}

// 24. Retrying an unresolved lane: the stale final of the earlier run is drained before any agent
//     starts, and the lane resumes at stage fix with a fresh round budget.
{
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('u', 'A')] }] }
  const r1 = await run({ run: 'sim', track: 'A', plan: one, maxRounds: 2, brief: false }, { u: { reviewRounds: 9 } })
  assert.equal(r1.res[0].status, 'unresolved')
  assert.ok(r1.w.rev.u.prompts[0].includes('--set status=unresolved --set stage=fix'), 'the round limit leaves a stage a retry can act on')
  const sc = { u: { reviewRounds: 1 }, $status: ['u|unresolved|fix|100|2'] }
  const w = world(2, sc)
  w.preload('u', 'impl', 'final')
  w.preload('u', 'impl', 'final')
  const AF = Object.getPrototypeOf(async function () {}).constructor
  const res = await new AF('args', 'agent', 'parallel', 'log', 'phase', SRC)({ run: 'sim', track: 'A', plan: one, retry: ['u'], profile: PROFILE }, w.agent, w.parallel, () => {}, () => {})
  assert.equal(res[0].status, 'merged', JSON.stringify(res[0]))
  assert.ok(w.labels.indexOf('drain:u') >= 0 && w.labels.indexOf('drain:u') < w.labels.indexOf('impl:u'), 'drained before the agents start')
  assert.ok(sc.$drainPrompts[0].includes('--box impl --kinds final --history'), 'finals already read are retired too, so send --once does not skip the next one')
}

// 18b. A merged lane is never retried, even when a resume keeps it in the retry list.
{
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('m', 'A')] }] }
  const { res, w } = await run({ run: 'sim', track: 'A', plan: one, retry: ['m'], brief: false }, { $status: ['m|merged|merge|100|1'] })
  assert.equal(res[0].status, 'merged')
  assert.equal(res[0].resumed, true)
  assert.ok(!w.labels.some(l => /^(impl|review|drain):m/.test(l)), 'no agent runs for a merged lane: ' + w.labels.join(' '))
}

// 25. Before the first push the implementation agent is working: no stall until maxImplMin,
//     even after many watcher timeouts.
{
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const ok = await run({ run: 'sim', track: 'A', plan: one, brief: false, maxIdleMin: 60 }, { a: { slowWatches: 8 } })
  assert.equal(ok.res[0].status, 'merged', 'eight watcher timeouts (76 min) under maxIdleMin 60 are not a stall')
  const stall = await run({ run: 'sim', track: 'A', plan: one, brief: false, maxImplMin: 100 }, { a: { slowWatches: 50 } })
  assert.equal(stall.res[0].status, 'stalled', 'maxImplMin still bounds it')
}

// 26. A helper whose agent type is missing never runs on the default subagent: the lane gets an
//     error answer and does the lookup itself.
{
  const profile = { helpers: { lookup: { describe: 'x', agentType: 'java-lookup' } } }
  const scen = { $missing: ['java-lookup'], $take: [[{ id: 'h1', type: 'lookup', from: 'a/impl' }]] }
  const { res, w } = await run({ run: 'sim', role: 'helper', plan: { tracks: ['A'], waves: [] }, profile }, scen)
  assert.equal(res.served.length, 1)
  assert.ok(w.refused.includes('java-lookup'))
  assert.ok(!w.types.some(([l, ty]) => l === 'lookup:a/impl' && ty === null), 'no default-subagent rerun')
  assert.ok(scen.$delivered.some(d => d.includes('ERROR: the lookup helper') && d.includes('not installed')), 'the lane is told')
}

// 27. Lane placeholders are filled in every profile text, and every {slug} of a branch template.
{
  const profile = {
    branch: 'lanes/{slug}/{slug}',
    commitTrailer: 'Lane: {{slug}}', prFooter: 'from {{branch}}',
    text: { pr: 'Title "{{slug}}: …".', implOverrides: '- worklog {{lane_dir}}', reviewOverrides: '- review in {{review_worktree}}', stopTools: 'tool in {{worktree}} stops.' },
  }
  const one = { tracks: ['A'], env: '- env for {{slug}}', exclusions: 'nothing of {{slug}}', waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const sa = {}
  const { w } = await run({ run: 'sim', track: 'A', plan: one, profile, brief: false }, { a: sa })
  for (const pr of [sa.prompts[0], w.rev.a.prompts[0]]) assert.ok(!/\{\{\w+\}\}/.test(pr), 'no placeholder left: ' + (pr.match(/\{\{\w+\}\}/) || [])[0])
  assert.ok(sa.prompts[0].includes('Your commit trailer: Lane: a') && sa.prompts[0].includes('from lanes/a/a'))
  assert.ok(sa.prompts[0].includes('Title "a: …".') && sa.prompts[0].includes('env for a') && sa.prompts[0].includes('nothing of a'))
  assert.ok(sa.prompts[0].includes('--branch lanes/a/a'), 'every {slug} of the template')
}

// 28. A worker running two lanes at once: a lane that ends while a claim call is in flight is still
//     reported (engine-only outcomes reach the state only through --done).
{
  const plan = { lanes: [{ slug: 'slow', issues: [1] }, { slug: 'dies', issues: [2] }, { slug: 'after', issues: [3], deps: ['slow'] }] }
  const scen = { $plan: plan, dies: { implDies: true, implDied: false }, slow: { slowWatches: 6 } }
  scen.dies.implDies = true
  const w = world(6, scen)
  const AF = Object.getPrototypeOf(async function () {}).constructor
  const fn = new AF('args', 'agent', 'parallel', 'log', 'phase', SRC)
  const rs = await Promise.race([fn({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan, profile: PROFILE, slots: 4, restarts: 0, brief: false }, w.agent, w.parallel, () => {}, () => {}),
    new Promise((_, rej) => setTimeout(() => rej(new Error('hang: ' + w.labels.slice(-6).join(' > '))), 5000))])
  const r = by(rs)
  assert.equal(r.dies.status, 'failed')
  assert.equal(w.state.dies.status, 'failed', 'the failed lane reached the state through --done')
  assert.equal(r.after.status, 'merged')
}

// 29. A retried graph lane resumes from its saved state as active (no new brief, no watcher).
{
  const plan = { lanes: [{ slug: 'b', issues: [1] }] }
  const scen = { $plan: plan, $retry: ['b'], b: { pr: 100 } }
  const w = world(2, scen)
  w.state.b = { status: 'failed', stage: 'fix', pr: 100, round: 3 }
  const AF = Object.getPrototypeOf(async function () {}).constructor
  const rs = await new AF('args', 'agent', 'parallel', 'log', 'phase', SRC)({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan, profile: PROFILE, retry: ['b'] }, w.agent, w.parallel, () => {}, () => {})
  assert.equal(rs[0].status, 'merged')
  assert.ok(!w.labels.includes('brief:b') && !w.labels.includes('watch:b'), 'resumed, not restarted')
  assert.ok(w.rev.b.prompts[0].includes('RESUME:') && w.rev.b.prompts[0].includes('N >= 11'), 'the retried lane gets a fresh round budget on top of its rounds')
  await assert.rejects(run({ run: 'sim', role: 'merger', plan }, { $take: [] }), /needs args.workers/)
}

// 30. A worker whose claim step keeps failing gives up, and releases the claims it may hold (an
//     answer lost on the way) before it finishes, so other workers are not held on them.
{
  const plan = { lanes: [{ slug: 'a', issues: [1] }] }
  const { res, w } = await run({ run: 'sim', role: 'worker', worker: 'w1', workers: ['w1'], plan }, { $plan: plan, $claimDown: true })
  assert.deepEqual(res, [])
  assert.equal(w.labels.filter(l => l === 'claim').length, 4)
  const coord = w.labels.filter(l => /^(release|finish)/.test(l))
  assert.deepEqual(coord, ['release', 'release:end', 'finish'], 'released before finishing')
}

// 31. Preflight: a workflow checks every slim type it uses before any work. One missing type stops
//     the whole run (lw stop) with a message naming what it tried; no lane starts, no broker dies
//     while lanes wait on it.
{
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A'), lane('b', 'A')] }] }
  const sc = { $missing: ['lanewright:lw-impl', 'lw-impl'] }
  const w = world(2, sc)
  const AF = Object.getPrototypeOf(async function () {}).constructor
  await assert.rejects(new AF('args', 'agent', 'parallel', 'log', 'phase', SRC)({ run: 'sim', track: 'A', plan: one, profile: PROFILE }, w.agent, w.parallel, () => {}, () => {}),
    /no agent type for the impl role is installed in this session \(tried lanewright:lw-impl, lw-impl\)/)
  assert.ok(sc.$runStopped, 'the run is stopped so the other workflows wind down')
  assert.ok(!w.labels.some(l => /^(brief|impl|review|watch):/.test(l)), 'no lane starts: ' + w.labels.join(' '))
  // A project type the profile names is the one the message points at.
  const sc2 = { $missing: ['my-review'] }
  const w2 = world(2, sc2)
  await assert.rejects(new AF('args', 'agent', 'parallel', 'log', 'phase', SRC)({ run: 'sim', track: 'A', plan: one, profile: Object.assign({}, PROFILE, { agentTypes: { review: 'my-review' } }) }, w2.agent, w2.parallel, () => {}, () => {}),
    /tried my-review\)\. Install that project agent/)
  // The merger checks merge and deliver before it takes a request.
  const ms = { $missing: ['lanewright:lw-merge', 'lw-merge'], $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] }
  await assert.rejects(run({ run: 'sim', role: 'merger', plan: one }, ms), /merge role/)
  assert.ok(ms.$runStopped && !(ms.$mergePrompts || []).length)
  // Without coord nothing can run the stop: the workflow just fails at once.
  const cs = { $missingTypes: true }
  await assert.rejects(run({ run: 'sim', track: 'A', plan: one }, cs), /coord role/)
  assert.ok(!cs.$runStopped)
}

// 32. An agent that fails mid-run never strands its lane or kills a broker: a crashed implementation
//     agent is replaced, a crashed merge agent gets the lane a retry answer.
{
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const { res } = await run({ run: 'sim', track: 'A', plan: one, brief: false }, { $throwOnce: ['impl:a'] })
  assert.equal(res[0].status, 'merged', JSON.stringify(res[0]))
  const ms = { $throwOnce: ['merge:a'], $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }], [{ id: 'm2', type: 'merge', from: 'a/review' }]] }
  const m = await run({ run: 'sim', role: 'merger', plan: one }, ms)
  assert.equal(m.res.handled.length, 2, 'the broker served on after the crash')
  assert.ok(ms.$delivered.some(d => d.includes('"status":"retry"') && d.includes('merge agent failed')))
  // Polls per coordination agent stay under lw-coord's turn cap whatever the run args say.
  const bs = {}
  await run({ run: 'sim', track: 'A', plan: one, brief: false, waitCalls: 500, takeCalls: 500 }, bs)
  assert.ok(bs.$watchPrompts[0].includes('at most 30 recv runs'), 'waitCalls is capped at 30')
  const ts = { $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] }
  await run({ run: 'sim', role: 'merger', plan: one, takeCalls: 500 }, ts)
}

// 33. A request whose answer cannot be written (both deliver attempts fail) is taken again by the
//     next take (--requeue-ids) and served again; a short take outage is ridden out; a long one
//     stops the run so lanes end stopped, not failed on a dead broker.
{
  const one = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a', 'A')] }] }
  const ms = { $throwOnce: ['merge:a', 'deliver:m1', 'deliver:m1'], $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }], [{ id: 'm1', type: 'merge', from: 'a/review' }]] }
  const m = await run({ run: 'sim', role: 'merger', plan: one }, ms)
  assert.ok(m.w.takes[1].includes('--requeue-ids m1'), 'the next take puts the unanswered request back')
  assert.ok(!m.w.takes[2].includes('--requeue-ids'), 'only once it was taken again')
  assert.equal(m.res.handled.length, 2, 'served again')
  const hs = { $throwOnce: ['deliver:h1', 'deliver:h1'], $take: [[{ id: 'h1', type: 'lookup', from: 'a/impl' }], [], [{ id: 'h2', type: 'lookup', from: 'a/impl' }]] }
  hs.$take[1].$reply = { events: [], timeout: true }
  const h = await run({ run: 'sim', role: 'helper', plan: one }, hs)
  assert.ok(h.w.takes.slice(1).some(t => t.includes('--requeue-ids h1')), 'a helper answer that could not be written is served again')
  const short = { $takeFails: 5, $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] }
  const sm = await run({ run: 'sim', role: 'merger', plan: one }, short)
  assert.equal(sm.res.handled.length, 1, 'five failed takes in a row are ridden out')
  assert.ok(!short.$runStopped)
  const long = { $takeFails: 99, $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] }
  const lm = await run({ run: 'sim', role: 'merger', plan: one }, long)
  assert.ok(long.$runStopped, 'a long outage stops the run (resumable)')
  assert.equal(lm.res.handled.length, 0)
  // The broker leaves only on a confirmed stop: a stop agent that fails in the same outage is retried.
  const still = { $takeFails: 70, $stopFails: 1, $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }]] }
  await run({ run: 'sim', role: 'merger', plan: one }, still)
  assert.ok(still.$runStopped, 'the second stop attempt, 30 failures later, stops the run')
  // A deliver agent that did not write the answer (turn cap, failed mv) counts as failed too.
  const uw = { $throwOnce: ['merge:a'], $deliverUnwritten: 2, $take: [[{ id: 'm1', type: 'merge', from: 'a/review' }], [{ id: 'm1', type: 'merge', from: 'a/review' }]] }
  const um = await run({ run: 'sim', role: 'merger', plan: one }, uw)
  assert.ok(um.w.takes[1].includes('--requeue-ids m1'))
  // A re-served helper request counts once against its perLane limit.
  const pl = { $deliverUnwritten: 2, $take: [[{ id: 'h1', type: 'res', from: 'a/impl' }], [{ id: 'h1', type: 'res', from: 'a/impl' }]] }
  await run({ run: 'sim', role: 'helper', plan: one, profile: { helpers: { res: { describe: 'r', perLane: 1 } } } }, pl)
  assert.ok(!(pl.$delivered || []).some(d => d.includes('DENIED')), 'the second serve of the same request is not denied')
  assert.ok((pl.$delivered || []).some(d => d.includes('answer for res:a/impl')))
  // A denied request whose denial could not be written is denied again, never served.
  const dn = { $unwrittenFor: ['deliver:h2', 'deliver:h2'], $take: [[{ id: 'h1', type: 'res', from: 'a/impl' }, { id: 'h2', type: 'res', from: 'a/impl' }], [{ id: 'h2', type: 'res', from: 'a/impl' }]] }
  const dr = await run({ run: 'sim', role: 'helper', plan: one, profile: { helpers: { res: { describe: 'r', perLane: 1 } } } }, dn)
  assert.equal(dr.w.labels.filter(l => l === 'res:a/impl').length, 1, 'the helper ran once: for h1 only')
  assert.ok(dn.$delivered.some(d => d.includes('h2') && d.includes('DENIED')), 'h2 is denied again')
  const cs = { $throwOnce: ['take:confirm-stop'], $take: [[], [{ id: 'm1', type: 'merge', from: 'a/review' }]] }
  cs.$take[0].$reply = { events: [], stop: true }
  const cm = await run({ run: 'sim', role: 'merger', plan: one }, cs)
  assert.equal(cm.res.handled.length, 1, 'a failed stop check does not end the broker')
}

console.log('lanes_sim: all scenarios passed')
