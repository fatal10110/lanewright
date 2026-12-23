// The closing-refs gate (#166): a merge may close only the lane's plan issues and the ones it recorded.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { closingRefs, defuse } from '../../src/cli/github.ts'
import { Case, writeFakeGh, writeJson, type Json } from './ported/helpers.ts'

class Gate extends Case {
  readonly fake: string
  readonly state: string

  constructor(t: TestContext, refusal: string | null = 'HTTP 403: GraphQL is not available') {
    super(t)
    this.state = join(this.tmp, 'state')
    this.fake = join(this.tmp, 'fakegh')
    mkdirSync(join(this.state, 'r'), { recursive: true })
    mkdirSync(this.fake)
    const gh = join(this.tmp, 'gh.cjs')
    writeFakeGh(gh, { refusal: refusal ?? undefined, missing: '404' })
    writeJson(join(this.state, 'profile.json'), { repo: 'acme/widgets', root: join(this.tmp, 'proj') })
    writeJson(join(this.state, 'r', 'plan.json'), { lanes: [{ slug: 'a', issues: [1] }] })
    Object.assign(this.env, { LW_STATE: this.state, LW_GH: gh, FAKE_GH: this.fake, LW_CI_POLL: '0.05' })
    this.answer('', {})
    for (const n of [1, 2, 3]) this.answer(`/issues/${n}`, { state: 'open' })
  }

  answer(path: string, obj: unknown) {
    writeJson(join(this.fake, `repos_acme_widgets${path.replace(/[/?]/g, '_')}.json`), obj)
  }

  pr(body: string, ...commits: string[]) {
    this.answer('/pulls/5', { title: 'Do it', body })
    this.answer('/pulls/5/commits?per_page=100&page=1', (commits.length ? commits : ['Do it']).map((message) => ({ commit: { message } })))
  }

  gate(): Json {
    const r = this.raw(['gate', '--run', 'r', '--lane', 'a', '--pr', '5', '--head', 'b'.repeat(40), '--gates', 'closing-refs', '--wait', '0'])
    assert.equal(r.status, 0, r.stderr)
    return JSON.parse(r.stdout)
  }
}

test('only the lane issues pass, one more fails and is named, none passes', (t) => {
  const c = new Gate(t)
  c.pr('Closes #1')
  assert.equal(c.gate().state, 'pass')
  c.pr('Closes #1\nThis does not close #2, and does not fix: acme/widgets#3 either.')
  const r = c.gate()
  assert.deepEqual([r.state, r.kind, r.result.issues], ['fail', 'closing-refs', [2, 3]], JSON.stringify(r))
  assert.match(r.result.notes, /^closing-refs: .*#2, #3/)
  c.pr('Part of #2.')
  assert.equal(c.gate().state, 'pass')
  // Code and comments count too.
  c.pr('<!-- fix #2 -->\n`close #3`')
  assert.deepEqual(c.gate().result.issues, [2, 3])
})

test('a recorded close is allowed; closed issues, pull requests and unknown numbers close nothing', (t) => {
  const c = new Gate(t)
  c.pr('Fixes #2\nResolves #3, closed #9 and fix #8')
  c.answer('/issues/3', { state: 'closed' })
  c.answer('/issues/8', { state: 'open', pull_request: {} })
  assert.deepEqual(c.gate().result.issues, [2])
  setState(c, ['--set', 'closes=2,7'])
  assert.equal(c.gate().state, 'pass')
})

function setState(c: Gate, args: string[]) {
  const r = c.raw(['state', '--run', 'r', '--lane', 'a', ...args])
  assert.equal(r.status, 0, r.stderr)
}

test('a commit message that would close another issue passes with a merge message that does not', (t) => {
  const c = new Gate(t)
  c.pr('Closes #1', 'Start\n\nThis does not close #2.', 'Closes #1')
  const r = c.gate()
  assert.equal(r.state, 'pass', JSON.stringify(r))
  const [res] = r.gates
  assert.deepEqual(res.issues, [2])
  const files = [...String(res.merge_args).matchAll(/(commit_title|commit_message)=@([^' ]+)/g)].map((m) => readFileSync(m[2]!, 'utf8'))
  assert.deepEqual(files, ['Do it (#5)', '* Start\n\nThis does not close issue #2.\n\n* Closes #1'])
  c.answer('', { squash_merge_commit_message: 'BLANK' })
  assert.equal(c.gate().gates[0].merge_args, undefined)
})

test('where GraphQL answers, an issue linked by hand counts too', (t) => {
  const c = new Gate(t, null)
  c.pr('Closes #1')
  const nodes = [{ number: 2, repository: { nameWithOwner: 'acme/widgets' } }]
  writeJson(join(c.fake, 'graphql.json'), { data: { repository: { pullRequest: { closingIssuesReferences: { nodes } } } } })
  const r = c.gate()
  assert.deepEqual(r.result.issues, [2])
  assert.match(r.result.notes, /#2: linked by hand/)
})

test('a repository with issues turned off never fails it', (t) => {
  const c = new Gate(t)
  const gh = join(c.tmp, 'gh410.cjs')
  writeFileSync(gh, `#!/usr/bin/env node
if ((process.argv[3] || '').includes('/issues/')) { process.stderr.write('HTTP 410: Issues are disabled for this repo'); process.exit(1) }
require(${JSON.stringify(c.env.LW_GH)})
`)
  chmodSync(gh, 0o755)
  c.env.LW_GH = gh
  c.pr('Fixes #2')
  assert.equal(c.gate().state, 'pass')
})

test('closing keywords as GitHub reads them', () => {
  const refs = (s: string) => closingRefs(s, 'acme/widgets')
  assert.deepEqual(refs('CLOSES: #1, #2; fixed\n#3 Resolved GH-4 close https://github.com/other/x/issues/5'), [1, 3, 4, 'other/x#5'])
  assert.deepEqual(refs('prefixes #1, closing #2, closes issue #3, leaves #4 open'), [])
  assert.equal(defuse('Fix #1, closes: #2', 'acme/widgets', new Set([2])), 'Fix #1, closes issue #2')
})
