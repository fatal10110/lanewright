// Every command line the engine's builders (src/engine/lw.ts) produce parses with the CLI's own
// argument table: the right command, every option known, values of the right type. Placeholder
// values (`<head>`, `--data '<json object>'`) appear only in prompts and are covered by the goldens;
// here every builder runs with concrete values.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { COMMANDS, parseCli } from '../../src/cli/args.ts'
import { jsonArg, lw } from '../../src/engine/lw.ts'

const C = { MB: 'node /plugin/cli/lw.mjs --state /repo-worktrees/.lanewright', RUN: 'r1' }

/** A POSIX-shell word split for the quoting the builders' callers use: single and double quotes. */
function shellWords(line: string): string[] {
  const words: string[] = []
  let cur: string | null = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (ch === "'" || ch === '"') {
      const end = line.indexOf(ch, i + 1)
      assert.ok(end > i, `unbalanced ${ch} in ${line}`)
      cur = (cur ?? '') + line.slice(i + 1, end)
      i = end
    } else if (/\s/.test(ch)) {
      if (cur !== null) words.push(cur)
      cur = null
    } else {
      cur = (cur ?? '') + ch
    }
  }
  if (cur !== null) words.push(cur)
  return words
}

/** The parsed arguments of a built command line, after `node <cli>`. */
function parse(line: string): Record<string, unknown> {
  const argv = shellWords(line)
  assert.deepEqual(argv.slice(0, 2), ['node', '/plugin/cli/lw.mjs'], line)
  const r = parseCli(argv.slice(2), COMMANDS, null)
  assert.ok('args' in r, line)
  assert.equal(r.args.state, '/repo-worktrees/.lanewright')
  return r.args
}

type Case = [keyof typeof lw, string, Record<string, unknown>]
const data = { reason: 'merged', merge_sha: "it's a sha" }
const CASES: Case[] = [
  ['stop', lw.stop(C), { cmd: 'stop', run: 'r1', drain: false }],
  ['status', lw.status(C), { cmd: 'status', run: 'r1' }],
  ['state', lw.state(C, { lane: 'alpha' }), { cmd: 'state', lane: 'alpha', set: null }],
  ['retire', lw.retire(C, { broker: 'merge', reason: 'reached the agent limit' }), { cmd: 'retire', broker: 'merge', reason: 'reached the agent limit' }],
  ['state', lw.state(C, { lane: 'alpha', set: ['status=awaiting_owner', '"notes=ci_failed: a b"'] }), { set: ['status=awaiting_owner', 'notes=ci_failed: a b'] }],
  ['send', lw.send(C, { lane: 'alpha', box: 'impl', kind: 'final', once: true, data, set: ['status=merged'] }),
    { cmd: 'send', lane: 'alpha', box: 'impl', kind: 'final', once: true, data: JSON.stringify(data).replace(/'/g, '\\u0027'), set: ['status=merged'] }],
  ['send', lw.send(C, { lane: 'alpha', box: 'review', kind: 'ready', data: { pr: 7 } }), { once: false, set: null }],
  ['state', lw.state(C, { lane: 'alpha', set: ['round=<N>', 'stage=merge'] }), { cmd: 'state', set: ['round=<N>', 'stage=merge'] }],
  ['send', lw.send(C, { lane: 'alpha', box: 'impl', kind: 'review', data: "'{\"round\":<N>}'", set: ['round=<N>', 'stage=fix'] }), { cmd: 'send', kind: 'review', data: '{"round":<N>}', set: ['round=<N>', 'stage=fix'] }],
  ['recv', lw.recv(C, { lane: 'alpha', box: 'review', peek: true, wait: 570 }), { cmd: 'recv', peek: true, wait: 570 }],
  ['recv', lw.recv(C, { lane: 'alpha', box: 'impl', wait: 570 }), { peek: false, box: 'impl' }],
  ['drain', lw.drain(C, { lane: 'alpha', box: 'impl', kinds: ['final'], history: true }), { cmd: 'drain', kinds: 'final', history: true }],
  ['drain', lw.drain(C, { lane: 'alpha', box: 'review', kinds: ['no_change', 'blocked'] }), { kinds: 'no_change,blocked', history: false }],
  ['ask', lw.ask(C, { from: 'alpha/impl', type: 'scout', worktree: '/wt', question: '-' }), { cmd: 'ask', sender: 'alpha/impl', type: 'scout', worktree: '/wt', question: '-' }],
  ['ask', lw.ask(C, { from: 'alpha/review', type: 'merge', question: `'{"pr":7,"head":"abc"}'`, wait: 570 }), { question: '{"pr":7,"head":"abc"}', wait: 570 }],
  ['answerWait', lw.answerWait(C, { id: 'alpha-review-1', wait: 570 }), { cmd: 'answer-wait', id: 'alpha-review-1', wait: 570 }],
  ['answer', lw.answer(C, { id: 'q1', text: `'{"status":"merged"}'` }), { cmd: 'answer', id: 'q1', text: '{"status":"merged"}' }],
  ['take', lw.take(C, { broker: 'merge', epoch: '2', tracks: ['t1', 't2'], wait: 570 }), { cmd: 'take', broker: 'merge', epoch: '2', tracks: 't1,t2', ack: null, requeue: false }],
  ['take', lw.take(C, { broker: 'helper', epoch: '2', tracks: ['w1'], ack: '7,8', requeueIds: ['5', '6'], wait: 5 }), { ack: '7,8', requeue_ids: '5,6', wait: 5 }],
  ['barrier', lw.barrier(C, { epoch: '2', wave: 0, track: 't1', tracks: ['t1', 't2'], wait: 570 }), { cmd: 'barrier', wave: '0', track: 't1', tracks: 't1,t2' }],
  ['finishTrack', lw.finishTrack(C, { epoch: '2', track: 't1' }), { cmd: 'finish-track', epoch: '2', track: 't1' }],
  ['claim', lw.claim(C, { worker: 'w1', epoch: '1', retry: ['beta'], holding: '-', done: ['alpha=merged', 'gamma=failed'], wait: 570 }),
    { cmd: 'claim', worker: 'w1', retry: 'beta', holding: '-', done: 'alpha=merged,gamma=failed', record_only: false }],
  ['claim', lw.claim(C, { worker: 'w1', epoch: '1', holding: 'beta', baseFix: true, wait: 570 }), { cmd: 'claim', holding: 'beta', base_fix: true }],
  ['claim', lw.claim(C, { worker: 'w1', epoch: '1', done: ['alpha=merged'], recordOnly: true, wait: 0 }), { record_only: true, holding: null, wait: 0 }],
  ['laneDef', lw.laneDef(C, { lane: 'alpha' }), { cmd: 'lane-def', lane: 'alpha' }],
  ['releaseWorker', lw.releaseWorker(C, { worker: 'w1', epoch: '1' }), { cmd: 'release-worker', worker: 'w1' }],
  ['worktree', lw.worktree(C, { lane: 'alpha', branch: 'wf/alpha' }), { cmd: 'worktree', branch: 'wf/alpha', review: false, remove: false }],
  ['worktree', lw.worktree(C, { lane: 'alpha', review: true }), { review: true, branch: null }],
  ['worktree', lw.worktree(C, { lane: 'alpha', remove: true }), { remove: true }],
  ['gate', lw.gate(C, { lane: 'alpha', pr: 7, head: 'abc', gates: ['ci', 'unit'], broker: 'merge', wait: 570 }), { cmd: 'gate', pr: 7, head: 'abc', gates: 'ci,unit', broker: 'merge' }],
  ['gate', lw.gate(C, { lane: 'alpha', head: 'abc', gates: ['unit'], broker: 'merge', wait: 570 }), { pr: null }],
  ['exec', lw.exec(C, { lane: 'alpha', executor: 'ext', mode: 'write', taskFile: '/d/exec-task.md' }), { cmd: 'exec', lane: 'alpha', executor: 'ext', mode: 'write', task_file: '/d/exec-task.md' }],
  ['jobStart', lw.jobStart(C, { lane: 'alpha', command: `'npm ci && npm run check'` }), { cmd: 'job', action: 'start', lane: 'alpha', review: false, command: ['npm ci && npm run check'] }],
  ['jobStart', lw.jobStart(C, { lane: 'alpha', review: true, command: 'make test' }), { review: true, command: ['make', 'test'] }],
  ['jobWait', lw.jobWait(C, { id: 'alpha.1', wait: 270 }), { cmd: 'job', action: 'wait', id: 'alpha.1', wait: 270, command: [] }],
  ['touched', lw.touched(C, { lane: 'alpha', head: '<sha>' }), { cmd: 'touched', lane: 'alpha', head: '<sha>' }],
  ['headCheck', lw.headCheck(C, { lane: 'alpha', approved: 'abc', pr: 7 }), { cmd: 'head-check', approved: 'abc', pr: 7 }],
  ['localMerge', lw.localMerge(C, { lane: 'alpha', head: 'abc', message: `'Add the parser (lane alpha)'` }), { cmd: 'local-merge', message: 'Add the parser (lane alpha)' }],
  ['prState', lw.prState(C, { pr: 7 }), { cmd: 'pr-state', pr: 7 }],
  ['pause', lw.pause(C, { secs: 20 }), { cmd: 'pause', secs: 20, run: null }],
]

test('every builder is exercised', () => {
  assert.deepEqual([...new Set(CASES.map(([b]) => b))].sort(), Object.keys(lw).sort())
})

for (const [i, [builder, line, want]] of CASES.entries()) {
  test(`lw.${builder} #${i}: ${line.slice(C.MB.length + 1)}`, () => {
    const args = parse(line)
    for (const [k, v] of Object.entries(want)) assert.deepEqual(args[k], v, `${k} of ${line}`)
    if (!['pr-state', 'pause'].includes(String(args.cmd))) assert.equal(args.run, 'r1')
  })
}

test('jsonArg: the data reaches the CLI as JSON that parses back to the object', () => {
  const obj = { reason: 'failed', notes: "it's \"quoted\"" }
  const args = parse(lw.send(C, { lane: 'alpha', box: 'impl', kind: 'final', data: obj }))
  assert.deepEqual(JSON.parse(String(args.data)), obj)
  assert.ok(!jsonArg(obj).slice(1, -1).includes("'"))
})
