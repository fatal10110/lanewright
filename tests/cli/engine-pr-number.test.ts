// The PR number and the lane's issue numbers stay apart in every prompt (#133): issues are labeled
// ("issue #13"), the PR placeholder is <pr>, and the prompts that write or read the request's "pr"
// field say it is the PR number. The merge prompt of a run that never merges refers to no step it
// does not have.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildConfig } from '../../src/engine/context.ts'
import { mergePrompt } from '../../src/engine/prompts/broker.ts'
import { prompts, SHAPES } from './golden-prompts.ts'

const shape = (name: string) => {
  const s = SHAPES.find((x) => x.name === name)!
  return { c: buildConfig(s.args, () => {}), L: s.lane }
}
const ev = (L: any) => ({ id: `${L.slug}-review-1`, type: 'merge', from: `${L.slug}/review` })

test('no prompt uses the ambiguous <n> placeholder', () => {
  for (const s of SHAPES) {
    const { c, L } = shape(s.name)
    for (const [title, text] of prompts(c, L)) assert.ok(!text.includes('<n>'), `${s.name}: ${title}`)
  }
})

test('the merge, review and implementation prompts say <pr> is the PR number, not an issue number', () => {
  // waves-squash: lane alpha, issues 11 and 12; pr-only-owner: lane beta, issue 13.
  for (const [name, header, note] of [
    ['waves-squash', '(branch wf/alpha, issues #11, #12 plus 2 task(s))', "<pr> is the PR number, never one of the lane's issue numbers"],
    ['pr-only-owner', '(branch feature/beta, issue #13)', "<pr> is the PR number, never the lane's issue number"],
  ]) {
    const { c, L } = shape(name!)
    const all = new Map(prompts(c, L))
    assert.ok(all.get('mergePrompt(merge)')!.includes(header!), name)
    for (const title of ['mergePrompt(merge)', 'reviewerPrompt(first agent)', 'implPrompt(first agent, brief, checkpoints left)']) {
      assert.ok(all.get(title)!.includes(note!), `${name}: ${title}`)
    }
  }
})

test('a local run has no PR: its prompts carry no <pr> note', () => {
  const { c, L } = shape('graph-local')
  const all = new Map(prompts(c, L))
  assert.ok(all.get('mergePrompt(merge)')!.includes('(branch feature/beta, issue #13)'))
  for (const [title, text] of all) assert.ok(!text.includes('<pr> is the PR number'), title)
})

test('a merge prompt that never merges names its own ready command and no step 5', () => {
  const { c, L } = shape('pr-only-owner')
  for (const how of ['merge', 'gate', 'owner']) {
    const p = mergePrompt(c, ev(L), L, how)
    assert.ok(!p.includes("step 5's"), how)
    assert.ok(!p.includes('(as below)'), how)
  }
  assert.ok(mergePrompt(c, ev(L), L, 'merge').includes('mark it ready (gh pr ready <pr> -R acme/widgets; where GraphQL is refused, gh api -X POST repos/acme/widgets/pulls/<pr>/ccr/ready_for_review)'))
})

test('an already merged PR is answered merged in every landing; a closed one is merge_blocked', () => {
  const closed = 'If it prints "state": "closed" with "merged": false (closed without merging), answer merge_blocked with notes "PR closed without merging".'
  const { c, L } = shape('pr-only-owner')
  for (const how of ['merge', 'gate', 'owner']) {
    const p = mergePrompt(c, ev(L), L, how)
    assert.ok(p.includes('If pr-state prints "merged": true (the PR is already merged), it landed without this request: confirm every "Closes" issue is closed'), how)
    assert.ok(p.includes('state --run r3 --lane beta --set status=merged --set merge_sha=<sha> and answer merged with its merge SHA.'), how)
    assert.ok(p.includes('{"status":"ready|merged|'), how)
    assert.ok(p.includes(closed), how)
  }
  // The owner's request records anything but its landing as awaiting_owner: a merged PR is not that.
  assert.ok(mergePrompt(c, { ...ev(L), from: 'beta/owner' }, L, 'owner').includes('If you answer anything but ready or merged, also run'))
  // The owner lane's review agent acts on a merged answer.
  const all = new Map(prompts(c, L))
  assert.ok(all.get('reviewerPrompt(first agent)')!.includes('- merged (the PR landed without this request; the merge agent recorded it): send final'))
  const squash = shape('waves-squash')
  const p = mergePrompt(squash.c, ev(squash.L), squash.L, 'merge')
  assert.ok(p.includes(`If pr-state prints "merged": true (the PR is already merged), it landed without this request (an earlier merge agent merged it and stopped before answering, or someone merged it by hand): do step 5's checks`))
  assert.ok(p.includes(closed))
  assert.ok(!p.includes('issues/<i> '))
})

test("the review agent's merge request command line carries no prose", () => {
  for (const name of ['waves-squash', 'pr-only-owner', 'graph-local']) {
    const { c, L } = shape(name)
    const p = new Map(prompts(c, L)).get('reviewerPrompt(first agent)')!
    const line = p.split('\n').find((l) => l.includes(' ask ') && l.includes('--type merge'))!
    assert.match(line, /--wait \d+$/, name)
  }
})

test('a local gate check never offers merged; the owner request keeps a lane that cannot land awaiting_owner', () => {
  const local = shape('graph-local')
  assert.ok(mergePrompt(local.c, ev(local.L), local.L, 'gate').includes('{"status":"ready|conflict|'))
  const { c, L } = shape('pr-only-owner')
  const owner = mergePrompt(c, { ...ev(L), from: 'beta/owner' }, L, 'owner')
  assert.ok(!owner.includes('--set status=merge_blocked'), 'merge_blocked is dead: the dependents of an approved lane would be skipped')
  assert.ok(owner.includes('If you answer anything but ready or merged, also run'))
})

test('a gate check of a squash run that finds the PR merged cleans up like step 5; pr-only leaves the branch but checks the issues', () => {
  const squash = shape('waves-squash')
  const g = mergePrompt(squash.c, ev(squash.L), squash.L, 'gate')
  assert.ok(g.includes('it landed without this request: git -C /repo push origin --delete wf/alpha'))
  const pr = shape('pr-only-owner')
  const pg = mergePrompt(pr.c, ev(pr.L), pr.L, 'gate')
  assert.ok(!pg.includes('push origin --delete') && pg.includes('it landed without this request: confirm every "Closes" issue is closed'))
})

test('a lane with no issues and no tasks gets no empty parentheses or dangling colon', () => {
  const { c } = shape('waves-squash')
  const L = { slug: 'bare', track: 't1', wave: '1' }
  for (const [title, text] of prompts(c, L)) {
    assert.ok(!text.includes(' ()'), title)
    assert.ok(!/of acme\/widgets: \./.test(text), title)
  }
})

test("the review agent keeps the merge agent's reason on a merge_blocked lane", () => {
  const { c, L } = shape('waves-squash')
  const rp = new Map(prompts(c, L)).get('reviewerPrompt(first agent)')!
  assert.ok(rp.includes("--set status=merge_blocked --set 'notes=<notes of the answer, without quotes, backticks or $>'"))
})

test('a PR merged or closed by hand while the gates ran is answered for what it is now', () => {
  const now = 'run pr-state again: if it now prints "merged": true (someone merged the PR while the gates ran), do what step 1 says for a merged PR; if it prints "state": "closed" with "merged": false, answer merge_blocked with notes "PR closed without merging"'
  const recheck = `Before you answer, ${now}.`
  const { c, L } = shape('pr-only-owner')
  for (const how of ['merge', 'gate', 'owner']) assert.ok(mergePrompt(c, ev(L), L, how).includes(recheck), how)
  const squash = shape('waves-squash')
  const sq = mergePrompt(squash.c, ev(squash.L), squash.L, 'merge')
  assert.ok(sq.includes('If the merge call fails for any reason, first run pr-state again: if it now prints "merged": true (someone merged the PR while the gates ran), go to step 5; if it prints "state": "closed" with "merged": false, answer merge_blocked with notes "PR closed without merging".'))
  // A gate that fails or times out after a hand merge or close is answered for what the PR is now.
  assert.ok(sq.includes(`On state pass go on. Before any other answer from this step, ${now}. Still pending after the last run: answer retry.`))
  const local = shape('graph-local')
  assert.ok(!mergePrompt(local.c, ev(local.L), local.L, 'merge').includes('run pr-state again'))
  assert.ok(mergePrompt(squash.c, ev(squash.L), squash.L, 'gate').includes(recheck))
})

test('a resumed review agent at stage merge reads the PR the way pr-state reports it', () => {
  const { c, L } = shape('waves-squash')
  const rp = new Map(prompts(c, L)).get('reviewerPrompt(resumed, retried lane)')!
  // A merged PR ends the lane without the merge broker (it may be down after a relaunch), with its SHA.
  assert.ok(rp.includes(`check the PR first (gh api repos/acme/widgets/pulls/<pr> --jq '{state,merged,merge_commit_sha}'). "merged": true: send final {"reason":"merged","merge_sha":"<merge_commit_sha>"} --set status=merged --set merge_sha=<merge_commit_sha> and return status merged`))
  assert.ok(rp.includes(`"state": "closed" with "merged": false and no merge request pending (below): send final {"reason":"merge_blocked"} --set status=merge_blocked --set 'notes=PR closed without merging'`))
  assert.ok(!rp.includes('MERGED:'))
  const local = shape('graph-local')
  assert.ok(new Map(prompts(local.c, local.L)).get('reviewerPrompt(resumed, retried lane)')!.includes('check the lane state first. status merged: send final'))
})

test('a squash merge call that fails with the PR still open is answered retry', () => {
  const { c, L } = shape('waves-squash')
  assert.ok(mergePrompt(c, ev(L), L, 'merge').includes('or the merge endpoint answers 403/405 for permissions or branch protection: a required review or status check, a rule, a protected branch, a merge method not allowed), do not try another route: answer merge_blocked with notes \"merge refused: <the error, without quotes, backticks or $>\". Any other failure with the PR still open (none of the above): answer retry with the error in notes.'))
  assert.ok(mergePrompt(c, ev(L), L, 'merge').includes('(at most 3 times; after that, answer retry with the error in notes)'))
})

test('no prompt carries an unrendered ${...} placeholder', () => {
  for (const s of SHAPES) {
    const { c, L } = shape(s.name)
    for (const [title, text] of prompts(c, L)) assert.ok(!/\$\{[A-Za-z_]/.test(text), `${s.name}: ${title}`)
  }
})

test("the owner request's notes are shell-safe; the gate header names the merged outcome", () => {
  const { c, L } = shape('pr-only-owner')
  const owner = mergePrompt(c, { ...ev(L), from: 'beta/owner' }, L, 'owner')
  assert.ok(owner.includes("--set status=awaiting_owner --set 'notes=<status>: <notes, without quotes, backticks or $>'"))
  assert.ok(mergePrompt(c, ev(L), L, 'gate').includes('run its gates and answer ready when they pass (or merged, if the PR already landed: step 1).'))
})

test('a local gate check names no merged outcome; pr-only names no refused merge', () => {
  const local = shape('graph-local')
  assert.ok(!mergePrompt(local.c, ev(local.L), local.L, 'gate').includes('or merged, if the PR already landed'))
  const { c, L } = shape('pr-only-owner')
  const rp = new Map(prompts(c, L)).get('reviewerPrompt(first agent)')!
  assert.ok(rp.includes('- merge_blocked (a PR closed without merging): send final') && !rp.includes('a refused merge'))
})

test("an owner lane's review agent in a squash run names no refused merge (its requests never merge)", () => {
  const { c } = shape('waves-squash')
  const owner = { slug: 'dose', track: 't1', wave: '1', issues: [4] }
  const c2 = { ...c, GATES: [...c.GATES, { name: 'owner', kind: 'owner-approval' }] }
  const rp = new Map(prompts(c2 as any, { ...owner, gates: ['owner'] })).get('reviewerPrompt(first agent)')!
  assert.ok(rp.includes('- merge_blocked (a PR closed without merging): send final'))
})

test("a resumed review agent at stage merge counts a pending owner request: an approved owner lane is not ended merge_blocked", () => {
  const { c, L } = shape('pr-only-owner')
  const rp = new Map(prompts(c, L)).get('reviewerPrompt(resumed, retried lane)')!
  assert.ok(rp.includes(`rg '^${L.slug}-(review|owner)-' , newest first`))
})
