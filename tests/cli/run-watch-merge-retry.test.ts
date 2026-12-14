// lw watch: a merge request answered retry because its merge agent did not answer or failed (#132).
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, writeJson } from './ported/helpers.ts'
import type { Json } from './ported/helpers.ts'

class RetryCase extends Case {
  readonly state: string

  constructor(t: TestContext) {
    super(t)
    this.state = join(this.tmp, 'state')
    mkdirSync(join(this.state, 'r'), { recursive: true })
    writeJson(join(this.state, 'profile.json'), { repo: 'acme/widgets', root: '/nonexistent' })
    this.env.LW_STATE = this.state
    this.env.LW_POLL = '0.05'
    writeJson(join(this.state, 'r', 'plan.json'), { lanes: [{ slug: 'a', issues: [1] }] })
    mkdirSync(join(this.state, 'r', 'lanes', 'a'), { recursive: true })
    writeJson(join(this.state, 'r', 'lanes', 'a', 'state.json'), { lane: 'a', status: 'active' })
  }

  answer(id: string, status: string, notes: string) {
    mkdirSync(join(this.state, 'r', 'requests', 'taken'), { recursive: true })
    mkdirSync(join(this.state, 'r', 'answers'), { recursive: true })
    writeJson(join(this.state, 'r', 'requests', 'taken', `${id}.json`), { id, type: 'merge', from: 'a/review', question: 'q' })
    writeFileSync(join(this.state, 'r', 'answers', `${id}.md`), JSON.stringify({ status, notes }))
  }

  watch(): Json {
    return this.cli(['watch', '--run', 'r', '--wait', 0])
  }
}

test('a retry answer for a merge agent that did not answer is reported once', (t) => {
  const c = new RetryCase(t)
  assert.equal(c.watch().timeout, true)
  c.answer('m1', 'retry', 'merge agent did not answer')
  const r = c.watch()
  assert.deepEqual(r.changes, [{ lane: 'a', event: 'merge_retry', status: 'active', id: 'm1', notes: 'merge agent did not answer' }])
  assert.deepEqual(c.watch(), { changes: [], ended: false, timeout: true })
  c.answer('m2', 'retry', 'merge agent failed')
  assert.deepEqual((c.watch().changes as Json[]).map((x) => x.id), ['m2'])
})

test('other retry answers and answers older than the cursor are not reported', (t) => {
  const c = new RetryCase(t)
  c.answer('old', 'retry', 'merge agent failed')
  assert.equal(c.watch().timeout, true)
  writeJson(join(c.state, 'r', 'watch.json'), { a: { status: 'active', pr: '', waits: '' } })
  assert.equal(c.watch().timeout, true)
  c.answer('x', 'retry', 'ci outage')
  assert.equal(c.watch().timeout, true)
})
