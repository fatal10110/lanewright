// Port of tests/test_threads_refusal.py (ThreadsRefusalTest): the threads gate falls back to REST
// on a GraphQL refusal, however long gh's message is: the decision reads the whole message, not
// the last 300 characters that get printed. Same scenarios and assertions, and the same skip.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, CLI_PATH, writeFakeGh, writeJson } from './helpers.ts'
import type { Json } from './helpers.ts'

const skip = CLI_PATH !== null && CLI_PATH.endsWith('.py')
  ? 'the Python CLI decides on the last 300 characters of the refusal (fixed in the Node CLI)'
  : false

class RefusalCase extends Case {
  readonly fake: string

  constructor(t: TestContext) {
    super(t)
    const state = join(this.tmp, 'state')
    this.fake = join(this.tmp, 'fakegh')
    mkdirSync(state)
    mkdirSync(this.fake)
    const gh = join(this.tmp, 'gh.cjs')
    // A gh that refuses GraphQL with a long message naming GraphQL only at its start, and answers
    // REST calls from JSON files in $FAKE_GH.
    writeFakeGh(gh, { refusal: 'HTTP 403: GitHub GraphQL is not available in this environment. ' + 'Details follow. '.repeat(40), missing: '404' })
    writeJson(join(state, 'profile.json'), { repo: 'acme/widgets', root: join(this.tmp, 'proj'), gates: ['threads'] })
    Object.assign(this.env, { LW_STATE: state, LW_GH: gh, FAKE_GH: this.fake, LW_CI_POLL: '0.05' })
  }

  gate(): Json {
    const r = this.raw(['gate', '--run', 'r', '--lane', 'a', '--pr', '5', '--head', 'b'.repeat(40), '--gates', 'threads', '--wait', '0'])
    assert.equal(r.status, 0, r.stderr)
    return JSON.parse(r.stdout)
  }
}

test('a long graphql refusal still falls back to rest', { skip }, (t) => {
  const c = new RefusalCase(t)
  const threads = [{ id: 'T1', isResolved: false, path: 'a.go', line: 3 }]
  writeJson(join(c.fake, 'repos_acme_widgets_pulls_5_ccr_review_threads.json'), threads)
  const r = c.gate()
  assert.deepEqual([r.state, r.result.threads.map((x: Json) => x.id)], ['fail', ['T1']], JSON.stringify(r))
  writeFileSync(join(c.fake, 'repos_acme_widgets_pulls_5_ccr_review_threads.json'), '[]')
  assert.equal(c.gate().state, 'pass')
})

test('a failing fallback is retried like any gh error', { skip }, (t) => {
  const c = new RefusalCase(t)
  const r = c.gate() // no REST answer: the fallback's 404 counts as one failed attempt, not a crash
  assert.equal(r.state, 'pending', JSON.stringify(r))
})
