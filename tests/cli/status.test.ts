import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEAD, DONE_BEFORE, FINAL, FINISHED, SATISFIED, TERMINAL_STATUSES, WAITING } from '../../src/shared/status.ts'

const sorted = (s: Iterable<string>) => [...s].sort()

test('TERMINAL_STATUSES: every status a lane can end with', () => {
  assert.deepEqual(sorted(TERMINAL_STATUSES), ['awaiting_owner', 'blocked', 'failed', 'merge_blocked', 'merged', 'no_change',
    'ready', 'skipped', 'stalled', 'stopped', 'unresolved'])
})

test('SATISFIED: a dep that landed', () => {
  assert.deepEqual(sorted(SATISFIED), ['merged', 'no_change'])
})

test('DEAD: a dep that never lands in this run', () => {
  assert.deepEqual(sorted(DEAD), ['blocked', 'failed', 'merge_blocked', 'skipped', 'stalled', 'unresolved'])
})

test('WAITING: a dep waiting for its owner or left open', () => {
  assert.deepEqual(sorted(WAITING), ['awaiting_owner', 'ready'])
})

test('FINISHED: terminal without stopped (a relaunch resumes a stopped lane)', () => {
  assert.ok(!FINISHED.has('stopped'))
  assert.deepEqual(sorted(FINISHED), sorted([...TERMINAL_STATUSES].filter((s) => s !== 'stopped')))
})

test('DONE_BEFORE (engine): not resumed; stopped is not among them', () => {
  assert.ok(!DONE_BEFORE.includes('stopped'))
  assert.deepEqual(sorted(DONE_BEFORE), sorted(FINISHED))
})

test('FINAL (engine): ends the lane agents, stopped included, skipped not', () => {
  assert.ok(FINAL.includes('stopped'))
  assert.ok(!FINAL.includes('skipped'))
  assert.equal(new Set(FINAL).size, 10)
})
