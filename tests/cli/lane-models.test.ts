// The profile's `laneModels` rules: validation at `lw profile`, the shared resolver, and the
// per-lane models `lw graph` prints.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { laneModelsErrors, resolveProfile } from '../../src/cli/profile.ts'
import { resolveLaneModels, whenMatches } from '../../src/shared/models.ts'
import { Case, writeJson } from './ported/helpers.ts'

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lw-lanemodels-')))
after(() => rmSync(tmp, { recursive: true, force: true }))

function project(name: string, prof: unknown): string {
  const proj = join(tmp, name)
  mkdirSync(join(proj, '.git'), { recursive: true })
  mkdirSync(join(proj, '.lanewright'), { recursive: true })
  writeFileSync(join(proj, '.lanewright', 'profile.json'), JSON.stringify(prof))
  return proj
}

test('lw profile accepts valid laneModels rules and keeps them', () => {
  const rules = [{ when: { labels: '^(quest|tests)$' }, implModel: 'model-r', implEffort: 'high' }, { reviewEffort: 'low' }]
  const [prof, errs] = resolveProfile('.lanewright/profile.json', '/cli', project('ok', { repo: 'acme/app', laneModels: rules }))
  assert.deepEqual(errs, [])
  assert.deepEqual(prof.laneModels, rules)
})

test('lw profile refuses malformed laneModels rules', () => {
  const [, errs] = resolveProfile('.lanewright/profile.json', '/cli', project('bad', { repo: 'acme/app', laneModels: { implModel: 'x' } }))
  assert.deepEqual(errs, ['laneModels must be a list of {when, implModel, implEffort, reviewModel, reviewEffort} rules'])
  const cases: [unknown, string][] = [
    ['x', 'laneModels[0]: laneModels must be a list of {when, implModel, implEffort, reviewModel, reviewEffort} rules'],
    [{ implModel: '' }, 'laneModels[0]: implModel must be a model name or alias'],
    [{ reviewModel: 3 }, 'laneModels[0]: reviewModel must be a model name or alias'],
    [{ implEffort: 'huge' }, 'laneModels[0]: implEffort must be low, medium, high, xhigh or max'],
    [{ when: { labels: '(' }, implModel: 'm' }, 'laneModels[0]: when.labels must be a JavaScript regular expression'],
    [{ when: { labels: ['a'] }, implModel: 'm' }, 'laneModels[0]: when.labels must be a JavaScript regular expression'],
    [{ when: 'quest', implModel: 'm' }, 'laneModels[0]: when maps lane fields (labels, slug, milestone, ...) to regular expressions'],
    [{ implModel: 'm', model: 'm' }, "laneModels[0]: unknown field 'model'"],
    [{ when: { labels: 'x' } }, 'laneModels[0]: sets none of implModel, implEffort, reviewModel, reviewEffort'],
  ]
  for (const [rule, want] of cases) assert.deepEqual(laneModelsErrors([rule]), [want], JSON.stringify(rule))
  assert.deepEqual(laneModelsErrors([{ implModel: 'm' }, { implEffort: 'max' }]), [])
})

test('resolveLaneModels: lane field, then the first matching rule, then models', () => {
  const rules = [{ when: { labels: '^quest$' }, implModel: 'r1', implEffort: 'high' }, { when: { labels: 'quest' }, implModel: 'r2', reviewModel: 'r2' }]
  const models = { impl: 'd-impl', review: 'd-review' }
  assert.deepEqual(resolveLaneModels({ slug: 'a', labels: ['x', 'quest'] }, rules, models),
    { implModel: 'r1', implEffort: 'high', reviewModel: 'd-review', reviewEffort: null })
  assert.deepEqual(resolveLaneModels({ slug: 'a', labels: ['quest'], implModel: 'own' }, rules, models),
    { implModel: 'own', implEffort: 'high', reviewModel: 'd-review', reviewEffort: null })
  assert.deepEqual(resolveLaneModels({ slug: 'a', labels: ['questline'] }, rules, models),
    { implModel: 'r2', implEffort: null, reviewModel: 'r2', reviewEffort: null })
  assert.deepEqual(resolveLaneModels({ slug: 'a' }, rules, {}), { implModel: null, implEffort: null, reviewModel: null, reviewEffort: null })
  assert.deepEqual(resolveLaneModels({ slug: 'a' }, undefined, undefined), { implModel: null, implEffort: null, reviewModel: null, reviewEffort: null })
  assert.equal(whenMatches(undefined, { slug: 'a' }), true, 'no when: every lane')
  assert.equal(whenMatches({ milestone: 'M1' }, { slug: 'a' }), false, 'a missing lane field never matches')
})

test('lw graph prints each lane\'s models and efforts', (t) => {
  const c = new Case(t)
  const state = join(c.tmp, 'state')
  mkdirSync(join(state, 'r'), { recursive: true })
  writeJson(join(state, 'profile.json'), { repo: 'acme/widgets', root: '/nonexistent', models: { review: 'm-review' },
    laneModels: [{ when: { labels: '^quest$' }, implModel: 'm-rule', implEffort: 'high' }] })
  c.env.LW_STATE = state
  const p = join(state, 'r', 'plan.json')
  writeJson(p, { lanes: [{ slug: 'q', issues: [1], labels: ['quest'] }, { slug: 'own', issues: [2], labels: ['quest'], implModel: 'm-own' },
    { slug: 'plain', issues: [3] }] })
  const g = c.cli(['graph', p])
  assert.deepEqual(g.models, {
    q: { implModel: 'm-rule', implEffort: 'high', reviewModel: 'm-review', reviewEffort: null },
    own: { implModel: 'm-own', implEffort: 'high', reviewModel: 'm-review', reviewEffort: null },
    plain: { implModel: null, implEffort: null, reviewModel: 'm-review', reviewEffort: null },
  })
  assert.ok(g.mermaid.includes('q["q<br/>#1<br/>impl m-rule high, review m-review"]'), g.mermaid)
  assert.ok(g.mermaid.includes('plain["plain<br/>#3<br/>impl default, review m-review"]'), g.mermaid)
})
