// The engine's prompts match the golden files: tests/cli/golden-prompts.ts calls every prompt
// function with fixed inputs (three run shapes) and tests/golden/ holds what they returned. A
// deliberate prompt change rewrites them with `node --import tsx scripts/capture-golden.ts`, in the same PR.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { goldenFiles } from './golden-prompts.ts'

const GOLDEN = fileURLToPath(new URL('../golden/', import.meta.url))
const HINT = 'If a prompt changed on purpose, run node --import tsx scripts/capture-golden.ts and commit tests/golden/.'

test('tests/golden/ holds exactly the golden files of the prompt shapes', () => {
  const onDisk = readdirSync(GOLDEN).filter((f) => f.endsWith('.txt')).sort()
  assert.deepEqual(onDisk, Object.keys(goldenFiles()).sort(), HINT)
})

for (const [name, text] of Object.entries(goldenFiles())) {
  test(`the engine's prompts match tests/golden/${name}`, () => {
    assert.equal(text, readFileSync(GOLDEN + name, 'utf8'), HINT)
  })
}

test('the prompts are deterministic: a second rendering is identical', () => {
  assert.deepEqual(goldenFiles(), goldenFiles())
})
