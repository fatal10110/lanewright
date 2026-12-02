// lw landed (a PR merged outside the run) and the notes a status change clears, against a fake gh
// that also takes write calls (`gh api -X PATCH <path> -f k=v`) and logs every call.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Case, writeJson } from './helpers.ts'
import type { Json } from './helpers.ts'

/** gh api [-X METHOD] <path> [-f k=v ...]: logs {method, path, fields} to $FAKE_GH/calls.jsonl;
 * a GET answers from $FAKE_GH/<path, '/' and '?' -> '_'>.json (404 when missing), a write with {}. */
const FAKE_GH = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
let method = 'GET', target = null
const fields = {}
for (let i = 1; i < args.length; i++) {
  if (args[i] === '-X') method = args[++i]
  else if (args[i] === '-f' || args[i] === '-F') { const kv = args[++i]; const j = kv.indexOf('='); fields[kv.slice(0, j)] = kv.slice(j + 1) }
  else if (target === null) target = args[i]
}
fs.appendFileSync(path.join(process.env.FAKE_GH, 'calls.jsonl'), JSON.stringify({ method, path: target, fields }) + '\\n')
if (method !== 'GET') { process.stdout.write('{}'); process.exit(0) }
const f = path.join(process.env.FAKE_GH, target.replace(/[/?]/g, '_') + '.json')
if (!fs.existsSync(f)) { process.stderr.write('HTTP 404: ' + target); process.exit(1) }
process.stdout.write(fs.readFileSync(f, 'utf8'))
`

const REPO = 'repos/acme/widgets'

class LandedCase extends Case {
  readonly state: string
  readonly fake: string

  constructor(t: TestContext) {
    super(t)
    this.state = join(this.tmp, 'state')
    this.fake = join(this.tmp, 'fakegh')
    mkdirSync(join(this.state, 'r'), { recursive: true })
    mkdirSync(this.fake)
    const gh = join(this.tmp, 'gh.cjs')
    writeFileSync(gh, FAKE_GH)
    chmodSync(gh, 0o755)
    writeJson(join(this.state, 'profile.json'), { repo: 'acme/widgets', root: '/nonexistent' })
    Object.assign(this.env, { LW_STATE: this.state, LW_POLL: '0.05', LW_GH: gh, FAKE_GH: this.fake })
    this.gh(REPO, { default_branch: 'main' })
  }

  plan(lanes: unknown[], kw: Record<string, unknown> = {}) {
    writeJson(join(this.state, 'r', 'plan.json'), { lanes, ...kw })
  }

  gh(path: string, obj: unknown) {
    writeJson(join(this.fake, path.replace(/[/?]/g, '_') + '.json'), obj)
  }

  pr(n: number, kw: Record<string, unknown>) {
    this.gh(`${REPO}/pulls/${n}`, { number: n, state: 'closed', merged: false, merge_commit_sha: null, base: { ref: 'main' }, head: { sha: 'h', ref: 'b' }, ...kw })
  }

  calls(): Json[] {
    const f = join(this.fake, 'calls.jsonl')
    return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []
  }

  writes(): Json[] {
    return this.calls().filter((c) => c.method !== 'GET')
  }

  set(slug: string, ...kv: string[]) {
    this.cli(['state', '--run', 'r', '--lane', slug, '--set', ...kv])
  }

  lane(slug: string): Json {
    return this.cli(['state', '--run', 'r', '--lane', slug])
  }

  landed(slug: string, ...extra: string[]) {
    return this.raw(['landed', '--run', 'r', '--lane', slug, ...extra])
  }
}

test('landed records a merged PR and closes the open issues off the default branch', (t) => {
  const c = new LandedCase(t)
  c.plan([{ slug: 'a', issues: [3, 4] }], { base: 'integration' })
  c.set('a', 'status=merge_blocked', 'pr=7', 'notes=the permission system refused the merge')
  c.pr(7, { merged: true, merge_commit_sha: 'abc123', base: { ref: 'integration' } })
  c.gh(`${REPO}/issues/3`, { number: 3, state: 'open' })
  c.gh(`${REPO}/issues/4`, { number: 4, state: 'closed' })
  const r = c.landed('a')
  assert.equal(r.status, 0, r.stderr)
  const o = JSON.parse(r.stdout)
  assert.equal(o.status, 'merged')
  assert.equal(o.merge_sha, 'abc123')
  assert.deepEqual(o.issues_closed, [3])
  assert.deepEqual(o.issues_already_closed, [4])
  assert.deepEqual(c.writes(), [{ method: 'PATCH', path: `${REPO}/issues/3`, fields: { state: 'closed', state_reason: 'completed' } }])
  const st = c.lane('a')
  assert.equal(st.status, 'merged')
  assert.equal(st.merge_sha, 'abc123')
  assert.equal(st.pr, 7, '--pr defaults to the PR in the lane state')
  assert.match(st.notes, /PR #7 merged outside the run/)
})

test('landed into the default branch leaves the issues to GitHub', (t) => {
  const c = new LandedCase(t)
  c.plan([{ slug: 'a', issues: [3] }])
  c.pr(9, { merged: true, merge_commit_sha: 'def456', base: { ref: 'main' } })
  const o = c.cli(['landed', '--run', 'r', '--lane', 'a', '--pr', '9'])
  assert.equal(o.status, 'merged')
  assert.equal(o.issues_closed_by_github, true)
  assert.deepEqual(c.writes(), [])
  assert.ok(!c.calls().some((x) => /issues/.test(x.path)), JSON.stringify(c.calls()))
  assert.equal(c.lane('a').pr, 9)
})

test('landed refuses an open or a closed unmerged PR and records nothing', (t) => {
  const c = new LandedCase(t)
  c.plan([{ slug: 'a', issues: [3] }], { base: 'integration' })
  c.set('a', 'status=merge_blocked', 'pr=7')
  for (const state of ['open', 'closed']) {
    c.pr(7, { state, merged: false, base: { ref: 'integration' } })
    const r = c.landed('a')
    assert.equal(r.status, 1)
    const o = JSON.parse(r.stdout)
    assert.equal(o.status, 'not_merged')
    assert.equal(o.state, state)
    assert.match(o.error, /not merged/)
    assert.equal(c.lane('a').status, 'merge_blocked')
  }
  assert.deepEqual(c.writes(), [])
})

test('landed without a PR, or with a PR gh cannot read, fails without recording', (t) => {
  const c = new LandedCase(t)
  c.plan([{ slug: 'a', issues: [3] }])
  let r = c.landed('a')
  assert.equal(r.status, 1)
  assert.match(r.stderr, /no PR in its state; pass --pr/)
  r = c.landed('a', '--pr', '5')
  assert.equal(r.status, 1)
  assert.match(JSON.parse(r.stdout).error, /404/)
  assert.ok(!c.lane('a').status)
})

test('landed reports an issue it could not close and exits 1', (t) => {
  const c = new LandedCase(t)
  c.plan([{ slug: 'a', issues: [3, 8] }], { base: 'integration' })
  c.pr(7, { merged: true, merge_commit_sha: 'abc', base: { ref: 'integration' } })
  c.gh(`${REPO}/issues/3`, { number: 3, state: 'open' })
  const r = c.landed('a', '--pr', '7')
  assert.equal(r.status, 1)
  const o = JSON.parse(r.stdout)
  assert.deepEqual(o.issues_closed, [3])
  assert.equal(o.issues_failed[0].issue, 8)
  assert.equal(c.lane('a').status, 'merged', 'the merge is recorded whatever happens to the issues')
})

test('a status change clears stale notes unless it sets new ones', (t) => {
  const c = new LandedCase(t)
  c.set('a', 'status=skipped', 'notes=deps did not land: x')
  c.set('a', 'stage=impl')
  assert.equal(c.lane('a').notes, 'deps did not land: x', 'no status change: the notes stay')
  c.set('a', 'status=skipped')
  assert.equal(c.lane('a').notes, 'deps did not land: x', 'the same status: the notes stay')
  c.set('a', 'status=active')
  assert.equal(c.lane('a').notes, undefined)
  c.set('a', 'status=blocked', 'notes=needs the owner')
  assert.equal(c.lane('a').notes, 'needs the owner', 'notes set with the status are kept')
})

test('a lane recorded by landed unblocks its skipped dependent on the next claim', (t) => {
  const c = new LandedCase(t)
  c.plan([{ slug: 'a', issues: [3] }, { slug: 'b', issues: [5], deps: ['a'] }], { base: 'integration' })
  c.set('a', 'status=merge_blocked', 'pr=7')
  const first = c.cli(['claim', '--run', 'r', '--worker', 'w1', '--wait', '0'])
  assert.deepEqual(first.skipped, ['b'])
  assert.match(c.lane('b').notes, /deps did not land: a/)
  c.pr(7, { merged: true, merge_commit_sha: 'abc', base: { ref: 'integration' } })
  c.gh(`${REPO}/issues/3`, { number: 3, state: 'open' })
  c.cli(['landed', '--run', 'r', '--lane', 'a'])
  const next = c.cli(['claim', '--run', 'r', '--worker', 'w1', '--epoch', '2', '--wait', '0'])
  assert.equal(next.lane, 'b')
  const b = c.lane('b')
  assert.equal(b.status, 'active')
  assert.equal(b.notes, undefined, 'the stale "deps did not land" note is gone')
})
