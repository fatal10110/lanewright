// A prompt that hands the agent project skills carries the MCP-to-CLI line (SKILL_MCP) exactly once;
// a prompt without project skills does not carry it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildConfig, SKILL_MCP } from '../../src/engine/context.ts'
import { implPrompt, implResume, reviewerPrompt, reviewerResume } from '../../src/engine/prompts/lane.ts'
import { SHAPES, prompts } from './golden-prompts.ts'

const count = (text: string) => text.split(SKILL_MCP).length - 1
const shape = (name: string) => SHAPES.find((s) => s.name === name)!
const lanePrompts = (args: any, L: any) => {
  const c = buildConfig(args, () => {})
  return {
    impl: [implPrompt(c, L, null, '# brief', true), implPrompt(c, L, implResume(c, L, 'Stopped.'), null, false)],
    review: [reviewerPrompt(c, L, null, c.MAX_ROUNDS), reviewerPrompt(c, L, reviewerResume(c, L, 'Stopped.'), c.MAX_ROUNDS)],
  }
}
const withSkills = (s: any, skills: any) => ({ ...s.args, profile: { ...s.args.profile, skills } })

test('SKILL_MCP is generic: it names the MCP tool pattern and the CLI, no project', () => {
  assert.match(SKILL_MCP, /mcp__<server>__<tool>/)
  assert.match(SKILL_MCP, /`gh api` \(REST\) for GitHub/)
})

for (const name of ['waves-squash', 'pr-only-owner']) {
  test(`${name}: every implementation and review prompt with skills carries the line once`, () => {
    const s = shape(name)
    const p = lanePrompts(s.args, s.lane)
    for (const text of [...p.impl, ...p.review]) assert.equal(count(text), 1)
  })
}

test('graph-local (no skills): no prompt of the shape carries the line', () => {
  const s = shape('graph-local')
  for (const [title, text] of prompts(buildConfig(s.args, () => {}), s.lane)) assert.equal(count(text), 0, title)
})

test('skills.dir alone hands no skill, so no prompt carries the line', () => {
  const s = shape('waves-squash')
  const p = lanePrompts(withSkills(s, { dir: '/repo/.claude/skills' }), s.lane)
  for (const text of [...p.impl, ...p.review]) assert.equal(count(text), 0)
})

test('only the prompt that hands a skill carries the line', () => {
  const s = shape('waves-squash')
  const review = lanePrompts(withSkills(s, { dir: '/d', review: 'rev' }), s.lane)
  for (const text of review.impl) assert.equal(count(text), 0)
  for (const text of review.review) assert.equal(count(text), 1)
  const fix = lanePrompts(withSkills(s, { dir: '/d', fixComments: 'fix' }), s.lane)
  for (const text of fix.impl) assert.equal(count(text), 1)
  for (const text of fix.review) assert.equal(count(text), 0)
})

test('a local run does not use the fixComments skill, so it alone adds no line', () => {
  const s = shape('graph-local')
  const p = lanePrompts(withSkills(s, { dir: '/d', fixComments: 'fix' }), s.lane)
  for (const text of p.impl) assert.equal(count(text), 0)
  const q = lanePrompts(withSkills(s, { dir: '/d', implement: 'impl', fixComments: 'fix' }), s.lane)
  for (const text of q.impl) assert.equal(count(text), 1)
})
