// Scenario 66 of the simulation (one file per scenario; run alone with
// node --import tsx --test sim/scenarios/66-long-commands.test.ts).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { run, lane, by } from '../harness.ts'

const CLI = join(import.meta.dirname, '..', '..', 'cli', 'lw.mjs')

test('66. An implementation and a review prompt run long commands with lw job; an implementation agent that follows its prompt waits for a job over several calls.', async (t) => {
  // A real state dir and lane worktree for the command lines the prompt hands out.
  const tmp = mkdtempSync(join(tmpdir(), 'lw-sim-job-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const proj = join(tmp, 'proj')
  mkdirSync(join(proj, '.lanewright'), { recursive: true })
  const env = { ...process.env, LW_POLL: '0.1', LW_WAIT_GAP: '0', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }
  const sh = (cmd: string, args: string[], cwd = proj) => execFileSync(cmd, args, { cwd, env, encoding: 'utf8' })
  sh('git', ['init', '-q', '--bare', '-b', 'main', join(tmp, 'origin.git')], tmp)
  sh('git', ['init', '-q', '-b', 'main'])
  sh('git', ['remote', 'add', 'origin', join(tmp, 'origin.git')])
  writeFileSync(join(proj, 'README.md'), 'x\n')
  sh('git', ['add', 'README.md'])
  sh('git', ['commit', '-q', '-m', 'init'])
  sh('git', ['push', '-q', 'origin', 'main'])
  writeFileSync(join(proj, '.lanewright', 'profile.json'), JSON.stringify({ repo: 'acme/widgets' }))
  const state = JSON.parse(sh(process.execPath, [CLI, 'profile', '--write'])).state
  const lw = (args: string) => JSON.parse(sh('bash', ['-c', `'${process.execPath}' '${CLI}' --state '${state}' ${args}`]))
  lw('worktree --run sim --lane a-one')

  const answers: any[] = []
  const sc: any = {
    'a-one': {
      // The fake implementation agent's check: the command lines of its prompt, run for real.
      work: (prompt: string) => {
        const start = /(job start --run sim --lane a-one -- )'<command>'/.exec(prompt)![1]!
        const wait = /job wait --run sim --id <id> --wait \d+/.exec(prompt)![0]
        const { id } = lw(`${start}'sleep 2.5; echo checked'`)
        do answers.push(lw(wait.replace('<id>', id).replace(/--wait \d+/, '--wait 1')))
        while (!answers.at(-1).done)
      },
    },
  }
  const plan = { tracks: ['A'], waves: [{ name: '1', lanes: [lane('a-one', 'A')] }] }
  // The project's own checks text replaces the default rule, not the long-command one.
  const profile = { text: { checks: 'Run `make all` before every push.' } }
  const { res, w } = await run({ run: 'sim', track: 'A', plan, profile, restarts: 0 }, sc)
  assert.equal(by(res)['a-one'].status, 'merged')

  // At least one pending answer before the done one. How many depends on how fast each lw call starts
  // (a slow runner fits the 2.5 s job into two 1-second waits), so the count is not fixed.
  assert.ok(answers.length >= 2, JSON.stringify(answers))
  assert.ok(answers.slice(0, -1).every((a) => a.pending === true))
  assert.deepEqual([answers.at(-1).ok, answers.at(-1).tail], [true, 'checked'])

  const impl: string = sc['a-one'].prompts[0]
  const rev: string = w.rev['a-one'].prompts[0]
  for (const p of [impl, rev]) {
    assert.ok(p.includes('Run `make all` before every push.') && p.includes('Never shorten or skip a check to fit.'))
    assert.ok(p.includes('5-minute prompt cache') && p.includes('One wait per response'))
  }
  assert.ok(impl.includes('job start --run sim --lane a-one -- ') && !impl.includes('--review --'))
  assert.ok(rev.includes('job start --run sim --lane a-one --review -- '))
})
