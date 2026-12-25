// The offline simulation's world: fake agents talking through an in-memory mailbox, under the
// workflow concurrency cap. Each scenario under sim/scenarios/ builds a fresh world per run, so
// nothing leaks between scenarios. The fakes recognize what an agent was asked by the markers of
// src/shared/protocol.ts; the golden prompts (tests/golden/) guard the text around them.
// Run one scenario: node --import tsx --test sim/scenarios/<file>.test.ts
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { main } from '../src/engine/main.ts'
import type { Agent, Runtime } from '../src/engine/runtime.ts'
import { CHECKPOINTS, FINAL_ONCE, GIVE_UP_ONCE, MERGED_OUTSIDE, NO_MERGER, OPERATOR_NOTE, OWNER_LANDS, REFUSED, RELAYED, RESUME, ROUND_LIMIT, HELD, HELD_RESUME } from '../src/shared/protocol.ts'
import { claimGrant, laneDigest } from '../src/shared/names.ts'

export const tick = (ms = 2) => new Promise<void>(r => setTimeout(r, ms))
const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const ROUND_LIMIT_RE = new RegExp(ROUND_LIMIT('(\\d+)'))
const FINAL_DATA_RE = new RegExp(`${reEscape(FINAL_ONCE)} '(.*?)'`)
const GIVE_UP_DATA_RE = new RegExp(`${reEscape(GIVE_UP_ONCE)} '(.*?)'`)

type Msg = { kind: string, data: any }
type Box = 'impl' | 'review'
type Mailbox = { impl: Msg[], review: Msg[], wake: Partial<Record<Box, (() => void) | null>> }
export type World = ReturnType<typeof world>

// The scenario object `scen` holds the knobs ($take, $status, $stop, ...; per slug reviewRounds,
// merges (merged, conflict, ci_failed, no_merger, ...), implDies, ...) and collects what the fakes saw ($delivered, $coord, $watches, ...).
export function world(cap: number, scen: any) {
  const boxes: Record<string, Mailbox> = {}
  const state: Record<string, any> = {}
  const labels: string[] = []
  const types: Array<[string, string | null]> = [] // [label, agentType] per call
  const unframed: string[] = [] // labels of agents whose task does not open with RELAYED
  const refused: string[] = [] // the calls refused for a missing type
  const rev: Record<string, any> = {} // per-lane review memory that survives a reviewer restart (the review files)
  let active = 0
  let peak = 0
  const q: Array<() => void> = []
  const lane = (slug: string) => (boxes[slug] ||= { impl: [], review: [], wake: {} })
  const post = (slug: string, b: Box, kind: string, data: any) => {
    lane(slug)[b].push({ kind, data })
    const w = lane(slug).wake[b]
    if (w) { lane(slug).wake[b] = null; w() }
  }
  const recv = async (slug: string, b: Box): Promise<Msg> => {
    while (!lane(slug)[b].length) await new Promise<void>(r => { lane(slug).wake[b] = r })
    return lane(slug)[b].shift()!
  }
  const peeked = (slug: string, b: Box) => lane(slug)[b].filter(m => m.kind !== 'note' || m.data.wake)
  const set = (slug: string, kv: any) => Object.assign((state[slug] ||= {}), kv)

  // lw note: the message both boxes get; --wake marks the implementation box's copy.
  const note = (slug: string, text: string, wake = false) => { for (const b of ['impl', 'review'] as const) post(slug, b, 'note', { text, ...(wake && b === 'impl' ? { wake } : {}) }) }
  // The implementation agent's side of a note: it records what it did, in order with its readys. A note
  // that names something on its prompt's `Never touch` line is declined: not acted on, and reported.
  const takeNote = (slug: string, prompt: string, data: any) => {
    assert.ok(prompt.includes(OPERATOR_NOTE), 'the implementation prompt says what a note is')
    const sc = (scen[slug] ||= {})
    const excluded = prompt.match(/^- Never touch \(other sessions \/ owner decisions\): (.+)$/m)?.[1]
    if (excluded && data.text.includes(excluded)) {
      ;(sc.declined ||= []).push(data.text)
      ;(sc.log ||= []).push('declined: ' + data.text)
    } else (sc.log ||= []).push('note: ' + data.text)
  }
  // lw send ... ready: held while notes wait in the implementation box, which the agent handles first.
  const ready = (slug: string, prompt: string, data: any) => {
    const box = lane(slug).impl
    for (let i = box.findIndex(m => m.kind === 'note'); i >= 0; i = box.findIndex(m => m.kind === 'note')) takeNote(slug, prompt, box.splice(i, 1)[0]!.data)
    ;((scen[slug] ||= {}).log ||= []).push('ready: ' + data.reason)
    post(slug, 'review', 'ready', data)
  }

  async function fakeImpl(slug: string, prompt: string) {
    const sc = scen[slug] || {}
    if (scen.$stop) return { status: 'stopped', summary: 'saw STOP before pushing' }
    if ((scen.$worktreeRefuses || []).includes(slug)) return { status: REFUSED.toLowerCase(), summary: 'lw worktree refused the lane' }
    if (sc.implDies && !sc.implDied) { sc.implDied = true; return null }
    if (sc.implExitsAfterPush && !sc.implExited) {
      sc.implExited = true
      post(slug, 'review', 'ready', { reason: 'initial', pr: 100, head: 'h1' })
      return { status: 'idle_exit', summary: 'exited right after the push' }
    }
    // implGivesUp: the first run pushes and exits; every later run exits at once, so the agent gives up after the push.
    if (sc.implGivesUp) {
      sc.implRuns = (sc.implRuns || 0) + 1
      if (sc.implRuns === 1) post(slug, 'review', 'ready', { reason: 'initial', pr: 100, head: 'h1' })
      return { status: 'idle_exit', summary: 'exited' }
    }
    // The lanes' statuses when this lane's implementation started (who ran before it).
    sc.saw ||= Object.fromEntries(Object.entries(state).map(([k, v]) => [k, v.status]))
    if (sc.implNoChange) { post(slug, 'review', 'no_change', { summary: 'already fixed' }); return { status: 'no_change', summary: 'x' } }
    const resume = prompt.includes(RESUME.trim())
    sc.prompts = (sc.prompts || []).concat(prompt)
    // work: what the agent does with its prompt before its first push (a scenario's own commands).
    if (sc.work && !resume) await sc.work(prompt, (text: string) => note(slug, text))
    // Implements for a long time: the first push comes only after this many watcher timeouts.
    while (sc.slowWatches && (scen.$watches || 0) < sc.slowWatches) {
      const fin = lane(slug).impl.find(m => m.kind === 'final')
      if (fin) return { status: fin.data.reason, summary: 'told to stop' }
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
    if (sc.ckptWhenAllowed && prompt.includes('\n' + CHECKPOINTS)) {
      if (!resume) post(slug, 'review', 'ready', { reason: 'initial', pr: 100, head: 'h1' })
      // The worklog update after the push takes a while: the watcher reports the ready first.
      if (!resume && !sc.ckptFast) await tick(3)
      return { status: 'checkpoint', ...(resume ? {} : { pr_number: 100 }), summary: 'checkpoint while allowed' }
    }
    // A fresh agent pushes its first head; a resumed one finishes the saved stage and pushes again;
    // an agent taking over after a checkpoint past the push only serves rounds.
    if (!resume) ready(slug, prompt, { reason: 'initial', pr: sc.pr || 100, head: 'h1' })
    else if (!sc.checkpoints && !sc.ckptWhenAllowed) ready(slug, prompt, { reason: 'review-fix', head: 'hr' })
    let head = 1
    for (;;) {
      const m = await recv(slug, 'impl')
      if (m.kind === 'note') { takeNote(slug, prompt, m.data); continue }
      head++
      if (m.kind === 'review') sc.fixing?.((text: string) => note(slug, text))
      if (m.kind === 'review') ready(slug, prompt, { reason: 'review-fix', head: 'h' + head })
      if (m.kind === 'ci') ready(slug, prompt, { reason: 'ci-fix', head: 'h' + head })
      if (m.kind === 'conflict') ready(slug, prompt, { reason: 'conflict', head: 'h' + head, semantic: false })
      if (m.kind === 'final') {
        const declined = (scen[slug]?.declined || []).map((t: string) => `; declined operator note (excluded): ${t}`).join('')
        return { status: m.data.reason, summary: 'done ' + slug + declined }
      }
    }
  }

  async function fakeReviewer(slug: string, prompt: string) {
    const sc = scen[slug] || {}
    const r = (rev[slug] ||= { round: 0, merges: 0, starts: 0 })
    r.starts++
    const maxRounds = Number((prompt.match(ROUND_LIMIT_RE) || [])[1])
    r.prompts = (r.prompts || []).concat(prompt)
    // The agent that takes over a held lane waits on the open merge request: no ready comes.
    let takeover = prompt.includes(HELD_RESUME)
    const merge = () => {
      const seq = sc.merges || ['merged']
      return seq[Math.min(++r.merges, seq.length) - 1]
    }
    for (;;) {
      if (sc.reviewerDiesAfter && r.round === sc.reviewerDiesAfter && r.starts === 1) return null
      const m = takeover ? { kind: 'ready', data: { reason: 'conflict' } } : await recv(slug, 'review')
      takeover = false
      // blocked: the engine's notice that the implementation agent gave up (no fix will come).
      if (m.kind === 'blocked') { (scen.$blocked ||= []).push({ slug, ...m.data }); return { status: 'blocked', summary: m.data.reason } }
      if (m.kind === 'note') {
        assert.ok(prompt.includes(OPERATOR_NOTE), 'the review prompt says what a note is')
        ;(r.notes ||= []).push(m.data.text); (sc.reviewNotes ||= []).push(m.data.text)
        continue
      }
      if (m.kind !== 'ready') continue
      for (let i = 0; i < (sc.reviewDelay || 0); i++) await tick() // a review takes longer than the push's worklog update
      if (m.data.reason !== 'conflict') {
        r.round++
        set(slug, { round: r.round })
        if (r.round <= (sc.reviewRounds || 0)) {
          if (r.round >= maxRounds) { post(slug, 'impl', 'final', { reason: 'unresolved' }); set(slug, { status: 'unresolved' }); return { status: 'unresolved', rounds: r.round, summary: '' } }
          post(slug, 'impl', 'review', { round: r.round }); set(slug, { stage: 'fix' })
          continue
        }
      }
      let out = merge()
      // base_red: the merger holds the request (no answer, no new round) until the base is green. A
      // prompt that says so hears "held": true once, while the plan's base fix is unclaimed.
      if (out === 'base_red' && prompt.includes(HELD) && !r.held && (scen.$plan.lanes || []).some((l: any) => l.fixesBase && !claimed[l.slug])) {
        r.held = true
        return { status: 'held', rounds: r.round, summary: 'held for a red base' }
      }
      while (out === 'base_red') {
        while (scen.$baseRed) await tick()
        out = merge()
      }
      // reviewNoFinal: the review agent merges but its final never reaches the impl box; the engine's does.
      // An owner lane's review agent knows merged only from its prompt's rule for it (a PR merged outside the run).
      if (out === 'merged' && prompt.includes(OWNER_LANDS) && !prompt.includes(MERGED_OUTSIDE)) {
        set(slug, { status: 'failed' }); return { status: 'failed', pr_number: sc.pr || 100, rounds: r.round, summary: 'no rule for a merged answer' }
      }
      if (out === 'merged') { if (!sc.reviewNoFinal) post(slug, 'impl', 'final', { reason: 'merged' }); set(slug, { status: 'merged' }); return { status: 'merged', pr_number: sc.pr || 100, rounds: r.round, merge_sha: 'sha-' + slug, summary: '' } }
      if (out === 'awaiting_owner' || out === 'ready' || out === 'merge_blocked') {
        // An owner lane's clean gate check (ready) becomes a request to the owner. The PR stays open.
        const st = out === 'ready' && prompt.includes(OWNER_LANDS) ? 'awaiting_owner' : out
        post(slug, 'impl', 'final', { reason: st }); set(slug, { status: st, pr: sc.pr || 100 }); return { status: st, pr_number: sc.pr || 100, rounds: r.round, summary: '' }
      }
      // no_merger: every merge request found no merge broker; the review agent does what its prompt says.
      if (out === 'no_merger') {
        const st = prompt.includes(`--set status=stopped --set '${NO_MERGER}'`) ? 'stopped' : 'failed'
        post(slug, 'impl', 'final', { reason: st }); set(slug, { status: st, ...(st === 'stopped' ? { notes: NO_MERGER.slice('notes='.length) } : {}) })
        // The summary its prompt names, which tells the engine only this lane waits for a relaunch.
        const summary = st === 'stopped' ? (prompt.match(/return status stopped with summary "([^"]*)"/) || [])[1] || '' : ''
        return { status: st, pr_number: sc.pr || 100, rounds: r.round, summary }
      }
      if (out === 'ci_failed') post(slug, 'impl', 'ci', { file: 'c1' })
      if (out === 'conflict') post(slug, 'impl', 'conflict', { notes: 'x' })
      if (out === 'threads_open') post(slug, 'impl', 'review', { round: r.round })
    }
  }

  async function body(prompt: string, opts: any): Promise<any> {
    const label: string = opts.label || ''
    if (scen.$allPrompts) scen.$allPrompts.push(prompt)
    labels.push(label)
    const [kind, rest] = label.split(':')
    const slug = (rest || '').split('#')[0]
    if (kind === 'status') return { lines: scen.$status || [] }
    if (kind === 'probe') return 'OK'
    if (kind === 'stop') {
      if (scen.$stopFails > 0) { scen.$stopFails--; throw new Error('stop crashed') }
      // $stopRefuses (a count): an agent that refuses its command runs nothing and answers with empty lines.
      if (scen.$stopRefuses > 0) { scen.$stopRefuses--; return { lines: [] } }
      scen.$runStopped = true; return { lines: [], stop: true }
    }
    if (kind === 'release') {
      ;(scen.$releasePrompts ||= []).push(prompt)
      // $releaseRefuses (a count): an agent that refuses its command (#124) runs nothing and answers with empty lines.
      if (scen.$releaseRefuses > 0) { scen.$releaseRefuses--; return { lines: [] } }
      const wk = prompt.match(/--worker (\S+)/)![1]; (scen.$coord ||= []).push('release ' + wk); releaseWorker(wk)
      return { lines: [], released: [] } // like a real agent: the list release-worker printed
    }
    if (kind === 'finish') {
      // The worker's last agent: finals, then claim --record-only, release-worker, finish-track.
      ;(scen.$finishPrompts ||= []).push(prompt)
      // $finishRefuses (a count): an agent that refuses its commands (#123) runs none and answers with empty lines.
      if (scen.$finishRefuses > 0) { scen.$finishRefuses--; return { lines: [] } }
      postFinals(prompt)
      let finished: string | undefined
      if (/--record-only/.test(prompt)) await fakeClaim(prompt)
      for (const ln of prompt.split('\n')) {
        const m = ln.match(/ release-worker .*--worker (\S+)| finish-track .*--track (\S+)/)
        if (m) (scen.$coord ||= []).push(m[1] ? 'release ' + m[1] : 'finish ' + m[2])
        if (m && m[1]) releaseWorker(m[1])
        if (m && m[2]) finished = m[2]
      }
      // Like a real agent: the JSON finish-track printed.
      return { lines: [], finished }
    }
    if (kind === 'report') {
      // The short agent of a lane that ended during a long claim: its finals, then claim --record-only.
      ;(scen.$reportPrompts ||= []).push(prompt)
      if (scen.$reportFails > 0) { scen.$reportFails--; return null } // a report agent that fails runs nothing
      // $reportRefuses (a count): an agent that refuses its commands (#124) runs none and answers with empty lines.
      if (scen.$reportRefuses > 0) { scen.$reportRefuses--; return { lines: [] } }
      postFinals(prompt)
      // Like a real agent: the JSON claim --record-only printed.
      if (/--record-only/.test(prompt)) return { lines: [], recorded: ((await fakeClaim(prompt)) as any).recorded }
      return { lines: [] }
    }
    if (kind === 'claim') {
      ;(scen.$claimPrompts ||= []).push(prompt)
      // A claim agent that fails runs nothing; one that answers delivers its finals before claiming.
      if (scen.$claimDown || (scen.$claimDownAfter !== undefined && ++claims > scen.$claimDownAfter)) return null
      postFinals(prompt)
      // $claimTamper(n, prompt, fake): what a claim agent that miscopies lw claim's output (fake runs it) returns instead.
      return scen.$claimTamper ? scen.$claimTamper(++tampered, prompt, () => fakeClaim(prompt)) : fakeClaim(prompt)
    }
    if (kind === 'drain') {
      scen.$drainPrompts = (scen.$drainPrompts || []).concat(prompt)
      // $drainRefuses (a count): an agent that refuses its commands (#124) runs none and answers with empty lines.
      if (scen.$drainRefuses > 0) { scen.$drainRefuses--; return { lines: [] } }
      lane(slug).impl = lane(slug).impl.filter(m => m.kind !== 'final')
      lane(slug).review = lane(slug).review.filter(m => m.kind !== 'no_change' && m.kind !== 'blocked')
      return { lines: [], status: 'active' } // like a real agent: the lane state lw state printed
    }
    if (kind === 'retire') {
      (scen.$retired ||= []).push(prompt)
      // $retireRefuses (a count): an agent that refuses its command runs nothing.
      if (scen.$retireRefuses > 0) { scen.$retireRefuses--; return { lines: [] } }
      return { lines: [], retired: prompt.match(/--broker (\S+)/)![1] }
    }
    if (kind === 'lane-def') {
      ;(scen.$laneDefPrompts ||= []).push(prompt)
      // $laneDefFails (a count): an agent that runs nothing. $laneDefTamper(def): the entry as the agent
      // miscopies it, under the digest of the one lw lane-def printed.
      if (scen.$laneDefFails > 0) { scen.$laneDefFails--; return { lines: [] } }
      const def = scen.$plan.lanes.find((l: any) => l.slug === prompt.match(/ lane-def .*--lane (\S+)/)![1])
      return { lines: def ? [JSON.stringify({ def: scen.$laneDefTamper ? scen.$laneDefTamper(def) : def, digest: laneDigest(def) })] : [] }
    }
    if (kind === 'brief' && scen.$stopBrief) return 'STOP'
    // $worktreeRefuses: lanes lw worktree refuses (finished, not retried); brief and impl see "refused": true.
    if (kind === 'brief' && (scen.$worktreeRefuses || []).includes(slug)) return REFUSED
    if (kind === 'impl') return fakeImpl(slug, prompt)
    if (kind === 'review') return fakeReviewer(slug, prompt)
    if (kind === 'watch') {
      scen.$watches = (scen.$watches || 0) + 1
      scen.$watchPrompts = (scen.$watchPrompts || []).concat(prompt)
      if (scen.$stop) return { messages: [], timeout: false, stop: true }
      // $watchTamper(prompt, answer): what a watch agent that adds fields to lw recv's answer returns instead.
      if (scen.$watchTamper) { const r = await scen.$watchTamper(prompt, async () => realWatch()); return r }
      return realWatch()
      async function realWatch() {
      if (/ drain /.test(prompt)) lane(slug).review = lane(slug).review.filter(m => m.kind !== 'no_change' && m.kind !== 'blocked')
      for (let i = 0; i < 20 && !peeked(slug, 'review').length; i++) await tick()
      const msgs = peeked(slug, 'review').map((m, i) => ({ seq: i + 1, kind: m.kind, data: JSON.stringify(m.data) }))
      return { messages: msgs, timeout: msgs.length === 0 }
      }
    }
    // The implementation-box watcher: reads the box without consuming it (recv --peek).
    if (kind === 'implwatch') {
      scen.$implWatches = (scen.$implWatches || 0) + 1
      assert.ok(/ recv .*--box impl .*--peek/.test(prompt), 'the implementation-box watcher peeks')
      // held: what the operator does once, while only a watcher holds the lane.
      const sc = scen[slug] || {}
      if (sc.held && !sc.heldDone) { sc.heldDone = true; sc.held((text: string, wake?: boolean) => note(slug, text, wake)) }
      if (scen.$stop) return { messages: [], timeout: false, stop: true }
      for (let i = 0; i < 20 && !peeked(slug, 'impl').length; i++) await tick()
      const msgs = peeked(slug, 'impl').map((m, i) => ({ seq: i + 1, kind: m.kind, data: JSON.stringify(m.data) }))
      const ans = { messages: msgs, timeout: msgs.length === 0 }
      // $implWatchTamper(answer): what an implementation-box watcher that adds fields to lw recv's answer returns instead.
      return scen.$implWatchTamper ? scen.$implWatchTamper(ans) : ans
    }
    // A lane ended with no implementation agent running: the final (once) and, when merged, the worktree removal.
    if (kind === 'laneend') {
      assert.ok(prompt.includes(FINAL_ONCE), 'the lane-end coordinator sends the final once')
      ;(scen.$laneEnds ||= []).push(prompt)
      // $laneEndRefuses (a count): an agent that refuses its commands runs none.
      if (scen.$laneEndRefuses > 0) { scen.$laneEndRefuses--; return { lines: [] } }
      assert.equal(postFinals(prompt), 1, 'the lane-end coordinator\'s final carries its data')
      // Like a real agent: the JSON of its last command (lw worktree --remove for a merged lane, else lw send).
      return / worktree .* --remove/.test(prompt) ? { lines: [], removed: `/wt/${slug}` } : { lines: [], seq: 1 }
    }
    if (kind === 'giveup') {
      assert.ok(prompt.includes(GIVE_UP_ONCE), 'the give-up notice is a blocked send to the review box, sent once')
      ;(scen.$giveups ||= []).push(prompt)
      // $giveupRefuses (a count): an agent that refuses its command runs nothing.
      if (scen.$giveupRefuses > 0) { scen.$giveupRefuses--; return { lines: [] } }
      const m = prompt.match(GIVE_UP_DATA_RE)
      assert.ok(m, 'the give-up notice carries its reason')
      post(prompt.match(/ --lane (\S+)/)![1], 'review', 'blocked', JSON.parse(m[1]))
      return { lines: [], seq: 1 }
    }
    if (kind === 'final') {
      assert.ok(prompt.includes(FINAL_ONCE), 'the engine never sends a second final behind the reviewer')
      ;(scen.$finalPrompts ||= []).push(prompt)
      // $finalRefuses (a count): an agent that refuses its command (#124) runs nothing and answers with empty lines.
      if (scen.$finalRefuses > 0) { scen.$finalRefuses--; return { lines: [] } }
      assert.equal(postFinals(prompt), 1, 'the engine\'s final carries its data')
      return { lines: [], seq: 1 } // like a real agent: the JSON lw send printed
    }
    if (kind === 'barrier') {
      // The outcomes the engine decided alone ride in the barrier prompt as lw state calls; lw state
      // keeps a merged lane as it is (kept_merged), like fakeClaim's --done.
      for (const m of prompt.matchAll(/ state --run \S+ --lane (\S+) --set status=(\S+) --set 'notes=((?:[^']|'\\'')*)'/g)) {
        if (!['merged', 'no_change'].includes((state[m[1]] || {}).status)) set(m[1], { status: m[2], notes: m[3].replace(/'\\''/g, "'") })
      }
    }
    if (kind === 'barrier') {
      ;(scen.$barrierPrompts ||= []).push(prompt)
      const lines = Object.entries(state).map(([k, v]) => `${k}|${v.status || 'active'}|${v.stage || ''}|${v.pr || ''}|${v.round || ''}`)
      // $barrierRefuses (a count): an agent that passes the barrier but refuses finish-track (#124): it runs and echoes nothing of it.
      if (scen.$barrierRefuses > 0 && / finish-track /.test(prompt) && !scen.$stop) { scen.$barrierRefuses--; return { passed: true, stop: false, lines } }
      // Like a real agent: the JSON finish-track printed (recorded in $finished, not in $coord).
      const m = prompt.match(/ finish-track .*--track (\S+)/)
      if (m && !scen.$stop) (scen.$finished ||= []).push(m[1])
      return { passed: !scen.$stop, stop: !!scen.$stop, lines, finished: m && !scen.$stop ? m[1] : undefined }
    }
    if (kind === 'take') {
      takes.push(prompt)
      if (label === 'take' && scen.$takeFails > 0) { scen.$takeFails--; throw new Error('take crashed') }
      // $helperTake (optional): the helper broker's takes, when the merger runs one beside its own.
      const evs = (scen.$helperTake && /--broker helper/.test(prompt) ? scen.$helperTake : scen.$take).shift()
      // $holdTakeUntil (a label): a take with nothing to hand out blocks until that agent has started, like
      // a real take that polls for up to an hour (bounded: a deadlock shows as the take returning).
      if (!evs && label === 'take' && scen.$holdTakeUntil) for (let i = 0; i < 100 && !labels.includes(scen.$holdTakeUntil); i++) await tick()
      if (evs && evs.$reply) return evs.$reply
      return evs ? { events: evs, stop: false } : { events: [], stop: true }
    }
    if (kind === 'merge') { (scen.$mergePrompts ||= []).push(prompt); if (typeof scen.$mergeResult === 'function') return scen.$mergeResult(prompt); if (scen.$mergeResult) return scen.$mergeResult; return { status: 'merged', answered: true, notes: '' } }
    if (kind === 'deliver') {
      if (scen.$deliverUnwritten > 0) { scen.$deliverUnwritten--; return { written: false } }
      const ui = (scen.$unwrittenFor || []).indexOf(label)
      if (ui >= 0) { scen.$unwrittenFor.splice(ui, 1); return { written: false } }
      ;(scen.$delivered ||= []).push(prompt); return { written: true }
    }
    return 'answer for ' + label
  }
  const models: Array<[string, string | null, string | null]> = []
  const nullOpts: string[] = [] // labels of calls that passed an option as null (e.g. a model the profile left unset)
  const takes: string[] = []
  // A stand-in for lw claim over the world's lane state: deps merged, no hot or touches conflict
  // with a running lane or an unmerged lane holding a PR, dead deps skip, a skipped lane runs once no dep of it is dead (a dep retried or
  // landed by hand), nothing left -> done.
  const claimed: Record<string, string> = {}
  const claimedBy: Record<string, string> = {} // lane -> the worker whose lw claim granted it
  // lw release-worker: the lanes the worker holds and has not recorded done are claimable again.
  function releaseWorker(worker: string) {
    for (const sl of Object.keys(claimed)) if (claimed[sl] === 'run' && claimedBy[sl] === worker) delete claimed[sl]
  }
  let claims = 0
  let tampered = 0
  // Posts every final a coordinator prompt sends (lw send --lane <slug> ... final --once): the count.
  function postFinals(prompt: string) {
    let n = 0
    for (const ln of prompt.split('\n').filter(l => l.includes(FINAL_ONCE))) {
      const m = ln.match(FINAL_DATA_RE)
      assert.ok(m, 'the engine\'s final carries its data')
      post(ln.match(/ --lane (\S+)/)![1], 'impl', 'final', JSON.parse(m[1]))
      n++
    }
    return n
  }
  async function fakeClaim(prompt: string) {
    const done = prompt.match(/--done (\S+)/)
    if (done) for (const it of done[1].split(',')) {
      const [sl, st] = it.split('=')
      if (!['merged', 'no_change'].includes((state[sl] || {}).status)) set(sl, { status: st })
      claimed[sl] = 'done'
    }
    if (/--record-only/.test(prompt)) return { recorded: true }
    if (scen.$stop) return { stop: true }
    const baseFix = / --base-fix /.test(prompt)
    if (baseFix && !scen.$baseRed) return { done: true, skipped: [] }
    const lanes: any[] = scen.$plan.lanes
    const st = (s: string) => (state[s] || {}).status || ''
    const running = lanes.filter(l => claimed[l.slug] === 'run' && !['merged', 'no_change', 'unresolved', 'failed', 'stopped', 'awaiting_owner', 'ready', 'merge_blocked'].includes(st(l.slug)))
    const skipped: string[] = []
    const dead = (d: string) => ['unresolved', 'failed', 'skipped'].includes(st(d))
    // Touches are the declared ones plus the paths the lane's state recorded (lw touched).
    const paths = (l: any): string[] => [...(l.touches || []), ...((state[l.slug] || {}).touched || [])]
    const overlap = (a: any, b: any) => (a.hot || []).some((h: string) => (b.hot || []).includes(h))
      || paths(a).some(x => paths(b).some(y => x === y || x.startsWith(y + '/') || y.startsWith(x + '/')))
    // An unmerged lane with a PR holds its touches whether it runs or not (two holders: plan order).
    const holds = (l: any) => !['merged', 'no_change'].includes(st(l.slug)) && !running.includes(l) && !!((state[l.slug] || {}).pr || (state[l.slug] || {}).head)
    const waits: string[] = []
    const waiting = new Set<string>() // lanes pending on an overlap, or on deps that wait on one
    const depPending: any[] = []
    // A red base (scen.$baseRed, or from the grant number scen.$redAfter on): no new lane but the base
    // fix, which goes first; it turns green after scen.$redClaims claims that saw it red.
    if (scen.$redAfter !== undefined && Object.keys(claimed).length >= scen.$redAfter) { scen.$baseRed = true; delete scen.$redAfter }
    let heldByBase = 0
    for (const l of scen.$baseRed ? [...lanes].sort((x, y) => Number(!!y.fixesBase) - Number(!!x.fixesBase)) : lanes) {
      const deps: string[] = l.deps || []
      if (baseFix && !l.fixesBase) continue
      const recovered = st(l.slug) === 'skipped' && !deps.some(dead)
      if (claimed[l.slug] || ['merged', 'no_change', 'skipped', 'unresolved', 'failed', 'awaiting_owner', 'ready', 'merge_blocked'].includes(st(l.slug)) && !(scen.$retry || []).includes(l.slug) && !recovered) continue
      if (deps.some(dead)) { set(l.slug, { status: 'skipped' }); skipped.push(l.slug); continue }
      if (!deps.every(d => ['merged', 'no_change'].includes(st(d)))) { depPending.push(l); continue }
      const blocker = [...running, ...lanes.filter(h => h !== l && holds(h) && !(holds(l) && lanes.indexOf(l) < lanes.indexOf(h)))].find(r => overlap(l, r))
      if (blocker) { waits.push(`${l.slug} waits on ${blocker.slug}`); waiting.add(l.slug); continue }
      if (scen.$baseRed && !l.fixesBase) { heldByBase++; continue }
      claimed[l.slug] = 'run'
      claimedBy[l.slug] = prompt.match(/ --worker (\S+)/)![1]
      const prev = state[l.slug]
      const grant = claimGrant(prompt.match(/ --run (\S+)/)![1], l.slug, prompt.match(/ --worker (\S+)/)![1], prompt.match(/ --epoch (\S+)/)![1])
      return { lane: l.slug, grant, prev_line: prev ? `${l.slug}|${prev.status || 'active'}|${prev.stage || ''}|${prev.pr || ''}|${prev.round || ''}` : '', retried: (scen.$retry || []).includes(l.slug), skipped }
    }
    if (baseFix) return depPending.length || waits.length ? { wait: true, skipped } : { done: true, skipped }
    // Nothing runs: a lane that waits only on an open PR's overlap waits for a later epoch.
    // A lane pending on deps that (transitively) wait on an overlap waits with them (plan order is dep order).
    for (const l of depPending) {
      const open = (l.deps || []).filter((d: string) => !['merged', 'no_change'].includes(st(d)))
      // A dep that ended stopped in this epoch (claimed, done) is resumed only by a relaunch (#136).
      if (open.every((d: string) => waiting.has(d) || (st(d) === 'stopped' && claimed[d] === 'done'))) { waiting.add(l.slug); waits.push(`${l.slug} waits on ${open.join(', ')} (dep)`) }
    }
    if (heldByBase && scen.$redClaims !== undefined && --scen.$redClaims <= 0) scen.$baseRed = false
    if (!heldByBase && !running.length && lanes.filter(l => !claimed[l.slug] && !st(l.slug)).length <= waits.length) return { done: true, skipped, ...(waits.length ? { waiting_on: waits } : {}) }
    await tick(3)
    return { wait: true, skipped }
  }
  const agent: Agent = async (prompt, opts: any = {}) => {
    if (!prompt.startsWith(RELAYED)) unframed.push(opts.label || '')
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
    if (active >= cap) await new Promise<void>(r => q.push(r))
    else active++
    peak = Math.max(peak, active)
    try { await tick(1); return await body(prompt, opts) } finally {
      const nx = q.shift()
      if (nx) nx(); else active--
    }
  }
  const parallel: Runtime['parallel'] = thunks => Promise.all(thunks.map(t => t().catch(() => null)))
  return { agent, parallel, labels, types, unframed, refused, state, rev, models, nullOpts, takes, peak: () => peak, preload: (slug: string, b: Box, kind: string) => post(slug, b, kind, {}) }
}

// The engine as the Workflow tool calls it: (args, agent, parallel, log, phase). By default the
// modules of src/engine; with built, the generated engine/lanes.js run the way the Workflow tool
// runs it (its source as an async function body).
export type Engine = (args: any, agent: Agent, parallel: Runtime['parallel'], log: Runtime['log'], phase: Runtime['phase']) => Promise<any>
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
export function engine(opts: { built?: boolean, file?: string } = {}): Engine {
  if (!opts.built && !opts.file) return (args, agent, parallel, log, phase) => main({ agent, parallel, log, phase }, args)
  const src = readFileSync(opts.file ?? new URL('../engine/lanes.js', import.meta.url), 'utf8').replace('export const meta =', 'const meta =')
  return new AsyncFunction('args', 'agent', 'parallel', 'log', 'phase', src)
}

// Fails with the message instead of waiting forever when the engine deadlocks or hangs.
export async function within<T>(p: Promise<T>, message: () => string, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(message())), ms) })])
  } finally {
    clearTimeout(timer)
  }
}

export const PROFILE = {
  repo: 'acme/widgets', root: '/repo', worktrees: '/repo-worktrees', state: '/repo-worktrees/.lanewright', cli: '/plugin/cli/lw.mjs', base: 'main', branch: 'wf/{slug}',
  helpers: {
    lookup: { describe: 'one exact fact.' },
    researcher: { describe: 'one batched investigation.', perLane: 1 },
    scout: { describe: 'locate code (read-only).', role: 'scout' },
    runner: { describe: 'run scoped commands.', role: 'runner' },
  },
}

// One run of the engine on a fresh world: args get PROFILE under their own profile fields.
export async function run(args: any, scen: any, cap = 2, opts: { built?: boolean } = {}): Promise<{ res: any, w: World }> {
  const w = world(cap, scen)
  for (const [slug, kind] of scen.$preload || []) w.preload(slug, 'review', kind)
  const fn = engine(opts)
  const res = await within(
    fn(Object.assign({}, args, { profile: Object.assign({}, PROFILE, args.profile || {}) }), w.agent, w.parallel, () => {}, () => {}),
    () => 'deadlock or hang: ' + w.labels.slice(-6).join(' > '),
  )
  // Every agent's task opens with RELAYED, whatever the scenario (#132).
  assert.deepEqual(w.unframed, [], 'agents whose task does not open with RELAYED')
  return { res, w }
}

// A plan file under examples/.
export const example = (name: string) => JSON.parse(readFileSync(new URL(`../examples/${name}`, import.meta.url), 'utf8'))

export const lane = (slug: string, track: string, extra?: any) => Object.assign({ slug, track, issues: [1], milestone: 'M14 - x' }, extra)
// Waves 1 and 2 on track A: a, b (after a), n; then c (after a), d (after n).
export const plan = {
  tracks: ['A'],
  waves: [
    { name: '1', lanes: [lane('a', 'A'), lane('b', 'A', { deps: ['a'] }), lane('n', 'A')] },
    { name: '2', lanes: [lane('c', 'A', { deps: ['a'] }), lane('d', 'A', { deps: ['n'] })] },
  ],
}
export const by = (res: any[]): Record<string, any> => Object.fromEntries(res.map(r => [r.slug, r]))
export const count = (w: World, prefix: string) => w.labels.filter(l => l === prefix || l.startsWith(prefix + '#')).length
