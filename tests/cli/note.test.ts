// lw note: an operator message to a running lane's implementation and review agents.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { main } from '../../src/cli/main.ts'

function world() {
  const state = realpathSync(mkdtempSync(join(tmpdir(), 'lw-note-')))
  const lw = async (...argv: string[]) => {
    let stdout = ''
    let stderr = ''
    const code = await main(['--state', state, ...argv], {
      io: { stdout: (t) => { stdout += t }, stderr: (t) => { stderr += t } }, env: {}, cwd: state, cliPath: '/plugin/cli/lw.mjs',
    })
    return { code, stderr, out: stdout ? JSON.parse(stdout) : null }
  }
  const on = ['--run', 'r', '--lane', 'a']
  const recv = async (box: string, ...more: string[]) => (await lw('recv', ...on, '--box', box, '--wait', '0', ...more)).out.messages
  const ready = () => lw('send', ...on, '--box', 'review', '--kind', 'ready', '--data', '{"head":"h"}', '--set', 'stage=review')
  return { state, lw, on, recv, ready }
}

test('a note reaches both boxes once, is kept in the lane directory, and lw status shows it unread', async () => {
  const { state, lw, on, recv } = world()
  await lw('state', ...on, '--set', 'status=active')
  const sent = await lw('note', ...on, '--text', 'only the CLI')
  assert.equal(sent.code, 0, sent.stderr)
  assert.equal(JSON.parse(readFileSync(sent.out.file, 'utf8')).text, 'only the CLI')
  assert.deepEqual((await lw('status', '--run', 'r')).out.unread_notes, { a: ['note 1 (impl, review)'] })
  // A watcher (--peek) is not woken by it.
  assert.deepEqual(await recv('impl', '--peek'), [])
  for (const box of ['impl', 'review']) {
    const msgs = await recv(box)
    assert.equal(msgs.length, 1)
    assert.equal(msgs[0].kind, 'note')
    assert.deepEqual(msgs[0].data, { n: 1, text: 'only the CLI', answer: join(state, 'r', 'lanes', 'a', 'notes', `1.${box}.md`) })
    assert.deepEqual(await recv(box), [])
  }
  assert.equal((await lw('status', '--run', 'r')).out.unread_notes, undefined)
})

test('recv --peek returns a --wake note from the implementation box only', async () => {
  const { lw, on, recv } = world()
  await lw('state', ...on, '--set', 'status=active')
  await lw('note', ...on, '--text', 'waits')
  assert.equal((await lw('note', ...on, '--text', 'now', '--wake')).code, 0)
  assert.deepEqual((await recv('impl', '--peek')).map((m: any) => m.data.text), ['now'])
  assert.deepEqual(await recv('review', '--peek'), [])
  // The peek consumed nothing: the fresh agent's recv reads both.
  assert.deepEqual((await recv('impl')).map((m: any) => m.data.text), ['waits', 'now'])
  assert.deepEqual(await recv('impl', '--peek'), [])
})

test('ready is held while the implementation box has an unread note, then sends', async () => {
  const { lw, on, recv, ready, state } = world()
  writeFileSync(join(state, 'note.txt'), 'also the README\n')
  await lw('state', ...on, '--set', 'status=active')
  // A queued review message stays queued when the note is taken.
  await lw('send', ...on, '--box', 'impl', '--kind', 'review', '--data', '{"round":1}')
  assert.equal((await lw('note', ...on, '--file', 'note.txt')).code, 0)
  const held = await ready()
  assert.equal(held.out.held, true)
  assert.deepEqual(held.out.notes.map((n: any) => n.text), ['also the README\n'])
  assert.equal((await lw('state', ...on)).out.stage, undefined, 'a held send sets nothing')
  assert.deepEqual((await recv('impl')).map((m: any) => m.kind), ['review'])
  assert.equal((await ready()).out.seq, 2, 'the note is 1 in the review box')
  assert.deepEqual((await recv('review')).map((m: any) => m.kind), ['note', 'ready'])
})

test('a note does not defeat send --once', async () => {
  const { lw, on } = world()
  const final = () => lw('send', ...on, '--box', 'impl', '--kind', 'final', '--once')
  await final()
  await lw('note', ...on, '--text', 'late')
  assert.equal((await final()).out.skipped, true)
})

test('a note to a finished lane or an unknown lane is refused with the reason', async () => {
  const { lw, on, state } = world()
  for (const [slug, status] of [['done', 'merged'], ['broken', 'failed'], ['owner', 'awaiting_owner']] as const) {
    await lw('state', '--run', 'r', '--lane', slug, '--set', `status=${status}`)
    const r = await lw('note', '--run', 'r', '--lane', slug, '--text', 'x')
    assert.notEqual(r.code, 0)
    assert.match(r.stderr, new RegExp(`lane ${slug} is finished \\(${status}\\)`))
    assert.ok(!existsSync(join(state, 'r', 'lanes', slug, 'notes')))
  }
  // A stopped lane resumes, so it takes a note.
  await lw('state', ...on, '--set', 'status=stopped')
  assert.equal((await lw('note', ...on, '--text', 'x')).code, 0)
  const unknown = await lw('note', '--run', 'r', '--lane', 'typo', '--text', 'x')
  assert.match(unknown.stderr, /run r has no lane typo/)
  assert.match((await lw('note', ...on)).stderr, /exactly one of --text and --file/)
})
