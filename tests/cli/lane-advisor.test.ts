// The `advisor` field of a `laneModels` rule: validation at `lw profile`, the resolvers the engine
// uses, and the line the other agents get.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { laneModelsErrors, resolveProfile } from '../../src/cli/profile.ts'
import { NO_ADVISOR } from '../../src/engine/prompts/common.ts'
import { laneAdvisor, profileAdvisor, resolveLaneModels } from '../../src/shared/models.ts'

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lw-advisor-')))
after(() => rmSync(tmp, { recursive: true, force: true }))

const rule = { when: { labels: '^quest$' }, implModel: 'model-r', advisor: 'Consult once, on the design.' }

test('lw profile accepts an advisor on a rule that sets implModel and keeps it', () => {
  const proj = join(tmp, 'ok')
  mkdirSync(join(proj, '.git'), { recursive: true })
  mkdirSync(join(proj, '.lanewright'), { recursive: true })
  writeFileSync(join(proj, '.lanewright', 'profile.json'), JSON.stringify({ repo: 'acme/app', laneModels: [rule] }))
  const [prof, errs] = resolveProfile('.lanewright/profile.json', '/cli', proj)
  assert.deepEqual(errs, [])
  assert.deepEqual(prof.laneModels, [rule])
})

test('lw profile refuses an advisor that is empty, not text, or on a rule without implModel', () => {
  assert.deepEqual(laneModelsErrors([rule]), [])
  assert.deepEqual(laneModelsErrors([{ implModel: 'm', advisor: '  ' }]), ['laneModels[0]: advisor must be the text telling the lane\'s first implementation agent when to consult the advisor'])
  assert.equal(laneModelsErrors([{ implModel: 'm', advisor: true }]).length, 1)
  assert.deepEqual(laneModelsErrors([{ reviewModel: 'm', advisor: 'x' }]), ['laneModels[0]: advisor needs implModel in the same rule (the rule that moves a lane to a weaker model carries it)'])
  assert.match(laneModelsErrors([{ advisor: 'x' }]).join('\n'), /sets none of implModel/)
})

test('laneAdvisor reads the first matching rule, and none for an escalated retry', () => {
  const quest = { slug: 'q', labels: ['quest'] }
  const rules = [{ when: { slug: '^plain$' }, implModel: 'm' }, rule, { implModel: 'm2', advisor: 'later rule' }]
  assert.equal(laneAdvisor(quest, rules), 'Consult once, on the design.')
  assert.equal(laneAdvisor({ slug: 'plain', labels: ['quest'] }, rules), null, 'the first matching rule has no advisor: later rules are ignored')
  assert.equal(laneAdvisor({ slug: 'other', labels: [] }, rules), 'later rule')
  assert.equal(laneAdvisor(quest, []), null)
  const esc = [{ ...rule, escalate: true }]
  assert.equal(laneAdvisor(quest, esc, 'failed'), null, 'a lane escalated to the session model has no advisor')
  assert.equal(laneAdvisor(quest, esc, 'unresolved'), 'Consult once, on the design.')
  assert.equal(laneAdvisor({ ...quest, implModel: 'own' }, esc, 'stalled'), 'Consult once, on the design.')
  // resolveLaneModels keeps its four fields.
  assert.deepEqual(Object.keys(resolveLaneModels(quest, rules, {})), ['implModel', 'implEffort', 'reviewModel', 'reviewEffort'])
})

test('profileAdvisor and NO_ADVISOR: the line is there only when some rule declares an advisor', () => {
  assert.equal(profileAdvisor([]), false)
  assert.equal(profileAdvisor(undefined), false)
  assert.equal(profileAdvisor([{ implModel: 'm' }]), false)
  assert.equal(profileAdvisor([{ implModel: 'm' }, rule]), true)
  assert.equal(NO_ADVISOR({ P: { laneModels: [] } } as any), '')
  assert.match(NO_ADVISOR({ P: { laneModels: [rule] } } as any), /do not call the advisor tool/)
})
