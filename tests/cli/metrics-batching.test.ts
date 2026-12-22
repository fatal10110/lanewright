// `lw metrics` (#110): the back-to-back read-only single-call turns, `batchable` in every row.
//
// The classifier (`readOnlyCall`) is tested on lists of commands: what counts and what never does.
//
// The fixture, run r1, weights input 1, output 5, cache 0 (every response has only input tokens, so a
// turn's weighted tokens are its input). Agent A (impl, lane alpha), each turn one response:
//   t1 Read (1)  t2 rg (2, counted)  t3 git diff, its tool_use in the second record of the response (4, counted)
//   t4 Edit (8)  t5 Read (16, follows a write)  t6 two read-only calls (32)  t7 Read (64, follows two calls)
//   t8 Read (128, counted)  t9 text only (256)  t10 Read (512)  t11 git push (1024)  t12 cd && sed -n (2048, follows a push)
//   t13 Read (4096, counted)
//   -> 4 turns, 2 + 4 + 128 + 4096 = 4230.
// Agent B (review, lane alpha): Read (3), Read (5, counted) -> 1 turn, 5. A chain does not cross agents.
// Total 5 turns, 4235; the output has `batchable` for each role, lane and the total. Every Read is of `f`, so the
// same_file turns are t8 (128) and B's second Read (5); the bare `f` of the shell commands is no path.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { readOnlyCall } from '../../src/cli/metrics-report.ts'
import { Case } from './ported/helpers.ts'
import type { Json } from './ported/helpers.ts'

const bash = (command: string) => readOnlyCall('Bash', command)

test('read-only tools and commands count', () => {
  for (const t of ['Read', 'Grep', 'Glob']) assert.equal(readOnlyCall(t, null), true, t)
  for (const c of [
    'cd w && sed -n 1,5p f',
    "rg -m 5 'a|b' src | head -60",
    'git diff --stat',
    'git -C /w log --oneline -5',
    'git status',
    'rg x src 2>&1 | tail -40',
    'cat f 2>/dev/null',
    'ls -la src && wc -l f',
    "rg '->' src",
    'find src -name "*.ts"',
    'gh api repos/o/r/issues/1',
    'gh api -X GET search/issues -f q=x'.replace(' -f q=x', ''),
    'gh api repos/o/r/pulls/1 --jq .state',
    'sed -n 1,5p f\nhead f',
    "sed -n '/error/p' src/write.ts",
    "sed -n '10,20p;/where/,/end/p' f",
    "sed 's/a/b/g' f",
    'git grep -n pat -- src',
  ]) assert.equal(bash(c), true, c)
})

test('a command that writes, commits, pushes or posts never counts', () => {
  for (const t of ['Edit', 'Write', 'NotebookEdit', 'Task', 'Agent', 'WebFetch', '']) assert.equal(readOnlyCall(t, null), false, t)
  assert.equal(readOnlyCall('Bash', null), false)
  for (const c of [
    'git commit -m x',
    'git add -A && git commit -m x',
    'git push',
    'git push -u origin wf/x',
    'cd w && git push',
    'git -C w push',
    'git -c core.pager=x log',
    'git checkout main',
    'git diff --output=f',
    'git status && git push',
    'gh api -X POST repos/o/r/issues/1/comments',
    'gh api --method=PATCH repos/o/r/pulls/1',
    'gh api repos/o/r/issues/1/comments -f body=x',
    'gh api repos/o/r/pulls -F body=@f',
    'gh api repos/o/r/pulls --input f',
    'gh api graphql',
    'gh pr create',
    'gh issue comment 1 -b x',
    'echo x > f',
    'cat a >> b',
    'cat a | tee b',
    'cat a | tee',
    'sed -i s/a/b/ f',
    'sed -n 1p f && sed -i.bak s/a/b/ f',
    'sed -n "w out" f',
    "sed -n 'w out' f",
    "sed 's/a/b/w out' f",
    "sed 'W out' f",
    "sed '1e rm -rf x' f",
    "sed 's/a/b/e' f",
    "sed -n -e '/a/w out' f",
    "sed --expression='1w out' f",
    'sed -f script.sed f',
    'sed --file=script.sed f',
    'git grep -O x',
    'git grep -Oless pat',
    'git grep -nO pat',
    'git grep --open-files-in-pager=less pat',
    'git grep --open-files-in-pager pat',
    'find . -delete',
    'find . -exec rm {} +',
    'cat <<EOF\nx\nEOF',
    'cat $(echo f)',
    'cat `echo f`',
    'rg --pre ./x a',
    'npm ci',
    'npm run check',
    'node cli/lw.mjs recv',
    'lw send',
    'rm -rf x',
    'mkdir x',
    'cat f; rm f',
    'cat f || rm f',
    'cat f &',
    'cat f &>out',
    "cat 'unclosed",
    '',
  ]) assert.equal(bash(c), false, c)
})

type Call = [string, Json]
interface Turn { id: string, calls: Call[], input: number, late?: boolean }

const rd = (): Call => ['Read', { file_path: 'f' }]
const sh = (command: string): Call => ['Bash', { command }]

function agent(dir: string, id: string, agentType: string, description: string, turns: Turn[]): void {
  mkdirSync(dir, { recursive: true })
  const recs: Json[] = [{ type: 'user', timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'lw --state /s --run r1 --lane alpha' } }]
  turns.forEach((t, i) => {
    const usage = { input_tokens: t.input, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 }
    const blocks = t.calls.map(([name, input], k) => ({ type: 'tool_use', id: `tu_${t.id}_${k}`, name, input }))
    const rec = (content: Json[], n: number) => ({
      type: 'assistant', timestamp: new Date(Date.parse('2026-01-01T00:01:00.000Z') + (i * 10 + n) * 1000).toISOString(), requestId: `req_${t.id}`,
      message: { id: t.id, model: 'model-a', role: 'assistant', content, usage },
    })
    // a response is one record per content block: the tool_use blocks go to the second record for `late`
    recs.push(rec(t.late ? [{ type: 'thinking' }] : [{ type: 'text', text: 'x' }, ...blocks], 0))
    if (t.late) recs.push(rec(blocks, 1))
    recs.push({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } })
  })
  writeFileSync(join(dir, `agent-${id}.jsonl`), `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`)
  writeFileSync(join(dir, `agent-${id}.meta.json`), JSON.stringify({ agentType, description }))
}

function fixture(tmp: string): string {
  const session = join(tmp, 'session')
  const wf = join(session, 'subagents', 'workflows', 'wf_1')
  agent(wf, 'a1', 'lanewright:lw-impl', 'impl:alpha#1', [
    { id: 't1', calls: [rd()], input: 1 },
    { id: 't2', calls: [sh('rg -n x src | head -20')], input: 2 },
    { id: 't3', calls: [sh('git diff --stat')], input: 4, late: true },
    { id: 't4', calls: [['Edit', { file_path: 'f' }]], input: 8 },
    { id: 't5', calls: [rd()], input: 16 },
    { id: 't6', calls: [rd(), rd()], input: 32 },
    { id: 't7', calls: [rd()], input: 64 },
    { id: 't8', calls: [rd()], input: 128 },
    { id: 't9', calls: [], input: 256 },
    { id: 't10', calls: [rd()], input: 512 },
    { id: 't11', calls: [sh('git push')], input: 1024 },
    { id: 't12', calls: [sh('cd w && sed -n 1,5p f')], input: 2048 },
    { id: 't13', calls: [rd()], input: 4096 },
  ])
  agent(wf, 'b1', 'lanewright:lw-review', 'review:alpha', [
    { id: 'b1', calls: [rd()], input: 3 },
    { id: 'b2', calls: [rd()], input: 5 },
  ])
  return session
}

test('the back-to-back read-only single-call turns are counted per role, lane and in total', (t) => {
  const c = new Case(t)
  delete c.env.LW_STATE
  const r = c.cli(['metrics', '--run', 'r1', '--transcripts', fixture(c.tmp)])
  assert.equal(r.total.turns, 15)
  assert.deepEqual(r.total.batchable, { turns: 5, weighted: 4235, same_file: { turns: 2, weighted: 133 } })
  const by = (rows: Json[], key: string, name: string) => rows.find((x) => x[key] === name)
  assert.deepEqual(by(r.roles, 'role', 'impl').batchable, { turns: 4, weighted: 4230, same_file: { turns: 1, weighted: 128 } })
  assert.deepEqual(by(r.roles, 'role', 'review').batchable, { turns: 1, weighted: 5, same_file: { turns: 1, weighted: 5 } })
  assert.deepEqual(by(r.lanes, 'lane', 'alpha').batchable, { turns: 5, weighted: 4235, same_file: { turns: 2, weighted: 133 } })
})
