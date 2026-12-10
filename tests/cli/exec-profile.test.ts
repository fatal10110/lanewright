// The profile's `executors` and the `implExecutor` / `reviewExecutor` rule fields: validation at
// `lw profile`, the shared resolver, and what `lw graph` shows.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { executorsErrors, laneModelsErrors, resolveProfile } from '../../src/cli/profile.ts'
import { laneExecutors } from '../../src/shared/models.ts'
import { Case, writeJson } from './ported/helpers.ts'

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lw-execprof-')))
after(() => rmSync(tmp, { recursive: true, force: true }))

function project(name: string, prof: unknown): string {
  const proj = join(tmp, name)
  mkdirSync(join(proj, '.git'), { recursive: true })
  mkdirSync(join(proj, '.lanewright'), { recursive: true })
  writeFileSync(join(proj, '.lanewright', 'profile.json'), JSON.stringify(prof))
  return proj
}

const profile = (name: string, extra: unknown) => resolveProfile('.lanewright/profile.json', '/cli', project(name, { repo: 'acme/app', ...(extra as object) }))

test('lw profile accepts executors and keeps them; no executors adds nothing', () => {
  const executors = { ext: { describe: 'a tool', run: 'tool {{mode}} {{task_file}}', modes: ['write', 'read'], perLane: 3, timeoutMin: 9, env: ['EXT_KEY'] }, min: { run: 'x' } }
  const [prof, errs] = profile('ok', { executors, laneModels: [{ when: { slug: '^core-' }, reviewExecutor: 'ext' }, { implExecutor: 'min' }] })
  assert.deepEqual(errs, [])
  assert.deepEqual(prof.executors, executors)
  const [bare, bareErrs] = profile('bare', {})
  assert.deepEqual(bareErrs, [])
  assert.equal(Object.hasOwn(bare, 'executors'), false)
})

test('lw profile checks each executor field', () => {
  const cases: [unknown, string][] = [
    [{ describe: 'x' }, 'executor e: needs a run command'],
    [{ run: ' ' }, 'executor e: needs a run command'],
    [{ run: 'x', describe: 3 }, 'executor e: describe must be a string'],
    [{ run: 'x', modes: [] }, 'executor e: modes must be a list of distinct simple names (a mode is filled into the command as {{mode}})'],
    [{ run: 'x', modes: ['a b'] }, 'executor e: modes must be a list of distinct simple names (a mode is filled into the command as {{mode}})'],
    [{ run: 'x', modes: ['a', 'a'] }, 'executor e: modes must be a list of distinct simple names (a mode is filled into the command as {{mode}})'],
    [{ run: 'x', perLane: 0 }, 'executor e: perLane must be a whole number of at least 1'],
    [{ run: 'x', perLane: 1.5 }, 'executor e: perLane must be a whole number of at least 1'],
    [{ run: 'x', timeoutMin: 0 }, "executor e: timeoutMin must be a number of minutes above 0 and at most 9 (an agent's Bash call ends at 10)"],
    [{ run: 'x', timeoutMin: 10 }, "executor e: timeoutMin must be a number of minutes above 0 and at most 9 (an agent's Bash call ends at 10)"],
    [{ run: 'x', env: ['A=b'] }, 'executor e: env must be a list of environment variable names (names only: a key never goes into the profile)'],
    [{ run: 'x', env: 'KEY' }, 'executor e: env must be a list of environment variable names (names only: a key never goes into the profile)'],
    [{ run: 'x', timeout: 3 }, "executor e: unknown field 'timeout'"],
    ['x', 'executor e: needs {run, ...}'],
  ]
  for (const [e, want] of cases) assert.deepEqual(executorsErrors({ e }), [want], JSON.stringify(e))
  assert.deepEqual(executorsErrors({ 'bad name': { run: 'x' } }), ["bad executor name 'bad name'"])
  assert.deepEqual(executorsErrors([]), ['executors must map an executor name to {describe, run, modes, perLane, timeoutMin, env}'])
  assert.deepEqual(executorsErrors({ e: { run: 'x', timeoutMin: 0.5 } }), [])
  assert.deepEqual(profile('bad-ex', { executors: { e: { describe: 'x' } } })[1], ['executor e: needs a run command'])
})

test('implExecutor and reviewExecutor name an executor, and may stand alone', () => {
  const executors = { ext: { run: 'x' } }
  assert.deepEqual(laneModelsErrors([{ implExecutor: 'ext' }, { reviewExecutor: 'ext', implModel: 'm' }], executors), [], 'implExecutor needs no implModel')
  assert.deepEqual(laneModelsErrors([{ implExecutor: 'nope' }], executors),
    ["laneModels[0]: implExecutor must name an executor of the profile's executors (ext)"])
  assert.deepEqual(laneModelsErrors([{ reviewExecutor: 'ext' }]), ["laneModels[0]: reviewExecutor must name an executor of the profile's executors (it has none)"])
  assert.deepEqual(laneModelsErrors([{ reviewExecutor: 3 }], executors), ["laneModels[0]: reviewExecutor must name an executor of the profile's executors (ext)"])
  assert.deepEqual(laneModelsErrors([{ implExecutor: 'toString' }], executors), ["laneModels[0]: implExecutor must name an executor of the profile's executors (ext)"])
  assert.deepEqual(profile('rule-bad', { laneModels: [{ implExecutor: 'ext' }] })[1],
    ["laneModels[0]: implExecutor must name an executor of the profile's executors (it has none)"])
})

test('lw profile resolves {{paths.<name>}} in a run template and refuses an unknown one', () => {
  const [prof, errs] = profile('paths', { paths: { ext: 'tools/ext' }, executors: { e: { run: '{{paths.ext}} {{mode}} {{ext}}' } } })
  assert.deepEqual(errs, [])
  const proj = join(tmp, 'paths')
  assert.deepEqual((prof.executors as any).e.run, `${proj}/tools/ext {{mode}} {{ext}}`, 'a bare {{name}} is filled when the executor runs')
  assert.deepEqual(profile('paths-bad', { executors: { e: { run: '{{paths.nope}}' } } })[1], ["executor e: run uses {{paths.nope}}, but paths has no 'nope'"])
})

test('laneExecutors: the first matching rule, as for models', () => {
  const rules = [{ when: { labels: '^art$' }, implExecutor: 'a' }, { when: { slug: '^core-' }, reviewExecutor: 'b' }, { implExecutor: 'c', reviewExecutor: 'c' }]
  assert.deepEqual(laneExecutors({ slug: 'x', labels: ['art'] }, rules), { implExecutor: 'a', reviewExecutor: null })
  assert.deepEqual(laneExecutors({ slug: 'core-x', labels: ['art'] }, rules), { implExecutor: 'a', reviewExecutor: null }, 'the first match wins')
  assert.deepEqual(laneExecutors({ slug: 'core-x' }, rules), { implExecutor: null, reviewExecutor: 'b' })
  assert.deepEqual(laneExecutors({ slug: 'other' }, rules), { implExecutor: 'c', reviewExecutor: 'c' })
  assert.deepEqual(laneExecutors({ slug: 'x' }, undefined), { implExecutor: null, reviewExecutor: null })
})

test('lw graph shows each lane\'s executors, and nothing without any', (t) => {
  const c = new Case(t)
  const state = join(c.tmp, 'state')
  mkdirSync(join(state, 'r'), { recursive: true })
  const prof = { repo: 'acme/widgets', root: '/nonexistent', executors: { ext: { run: 'x' } },
    laneModels: [{ when: { labels: '^art$' }, implExecutor: 'ext' }, { when: { slug: '^core-' }, reviewExecutor: 'ext' }] }
  writeJson(join(state, 'profile.json'), prof)
  c.env.LW_STATE = state
  const p = join(state, 'r', 'plan.json')
  writeJson(p, { lanes: [{ slug: 'pic', issues: [1], labels: ['art'] }, { slug: 'core-a', issues: [2] }, { slug: 'plain', issues: [3] }] })
  const g = c.cli(['graph', p])
  assert.deepEqual(g.executors, {
    pic: { implExecutor: 'ext', reviewExecutor: null },
    'core-a': { implExecutor: null, reviewExecutor: 'ext' },
    plain: { implExecutor: null, reviewExecutor: null },
  })
  assert.ok(g.mermaid.includes('pic["pic<br/>#1<br/>exec impl ext, review none"]'), g.mermaid)
  assert.ok(g.mermaid.includes('core_a["core-a<br/>#2<br/>exec impl none, review ext"]'), g.mermaid)
  assert.ok(g.mermaid.includes('plain["plain<br/>#3"]'), g.mermaid)
  writeJson(join(state, 'profile.json'), { repo: 'acme/widgets', root: '/nonexistent' })
  const none = c.cli(['graph', p])
  assert.equal(Object.hasOwn(none, 'executors'), false)
  assert.ok(!none.mermaid.includes('exec'), none.mermaid)
})
