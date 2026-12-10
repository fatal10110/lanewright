// examples/executors/codex-exec.sh with a fake `codex` on PATH (no network, no account), and
// examples/executors/profile.json against the CLI's profile validation.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { resolveProfile } from '../../src/cli/profile.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const script = join(root, 'examples', 'executors', 'codex-exec.sh')
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lw-codexex-')))
after(() => rmSync(tmp, { recursive: true, force: true }))

// Records argv (one per line) and stdin, writes the `-o` file, exits with FAKE_RC.
const FAKE = `#!/bin/sh
rec=$(dirname "$0")
: > "$rec/argv.txt"
out=
prev=
for a in "$@"; do
  printf '%s\\n' "$a" >> "$rec/argv.txt"
  [ "$prev" = "-o" ] && out=$a
  prev=$a
done
cat > "$rec/stdin.txt"
echo "codex progress noise"
printf 'the last message' > "$out"
echo "$out" > "$rec/outfile.txt"
exit "\${FAKE_RC:-0}"
`

let n = 0
function world() {
  const dir = join(tmp, `w${++n}`)
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'codex'), FAKE)
  chmodSync(join(bin, 'codex'), 0o755)
  const task = join(dir, 'task.md')
  writeFileSync(task, 'change the thing\nacceptance: it works\n')
  return { dir, bin, task, wt: join(dir, 'wt') }
}
// bash by absolute path, so a test can run the script with a PATH that holds no tools at all.
const bash = spawnSync('sh', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout.trim()
const run = (args: string[], path: string, extra: Record<string, string> = {}) =>
  spawnSync(bash, [script, ...args], { encoding: 'utf8', env: { PATH: path, HOME: tmp, ...extra } })
const argv = (bin: string) => readFileSync(join(bin, 'argv.txt'), 'utf8').trimEnd().split('\n')

test('write mode: workspace-write sandbox, task on stdin, last message on stdout', () => {
  const w = world()
  const r = run(['write', w.task, w.wt], `${w.bin}:/usr/bin:/bin`)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, 'the last message')
  assert.match(r.stderr, /codex progress noise/)
  const args = argv(w.bin)
  assert.deepEqual(args.slice(0, 8), ['exec', '--ephemeral', '--color', 'never', '-C', w.wt, '-s', 'workspace-write'])
  assert.equal(args[8], '-o')
  assert.equal(args[10], '-')
  assert.equal(args.length, 11)
  assert.equal(readFileSync(join(w.bin, 'stdin.txt'), 'utf8'), readFileSync(w.task, 'utf8'))
})

test('read mode uses the read-only sandbox', () => {
  const w = world()
  const r = run(['read', w.task, w.wt], `${w.bin}:/usr/bin:/bin`)
  assert.equal(r.status, 0, r.stderr)
  const args = argv(w.bin)
  assert.deepEqual(args.slice(4, 8), ['-C', w.wt, '-s', 'read-only'])
})

test('no bypass flag and no credential in the script or the profile', () => {
  const text = readFileSync(script, 'utf8') + readFileSync(join(root, 'examples', 'executors', 'profile.json'), 'utf8')
  assert.doesNotMatch(text, /--dangerously|--full-auto|--yolo|bypass-approvals|danger-full-access|\bsk-[A-Za-z0-9]{8}/)
  assert.doesNotMatch(readFileSync(script, 'utf8'), /^\s*(export\s+)?\w*(KEY|TOKEN)\w*=/m)
})

test("codex's exit code passes through, and the temp file is removed", () => {
  const w = world()
  const r = run(['write', w.task, w.wt], `${w.bin}:/usr/bin:/bin`, { FAKE_RC: '7' })
  assert.equal(r.status, 7)
  assert.equal(r.stdout, 'the last message')
  const out = readFileSync(join(w.bin, 'outfile.txt'), 'utf8').trim()
  const gone = spawnSync('test', ['-e', out])
  assert.equal(gone.status, 1, 'the -o file is cleaned up')
})

test('errors: one line on stderr, non-zero exit', () => {
  const w = world()
  const path = `${w.bin}:/usr/bin:/bin`
  const bad = run(['build', w.task, w.wt], path)
  assert.notEqual(bad.status, 0)
  assert.match(bad.stderr, /^codex-exec: unknown mode 'build'.*\n$/)
  assert.equal(bad.stderr.trimEnd().split('\n').length, 1)

  const noTask = run(['write', join(w.dir, 'nope.md'), w.wt], path)
  assert.notEqual(noTask.status, 0)
  assert.match(noTask.stderr, /^codex-exec: task file '.*nope\.md' not found\n$/)

  const bare = join(w.dir, 'empty')
  mkdirSync(bare)
  const noCodex = run(['write', w.task, w.wt], bare)
  assert.notEqual(noCodex.status, 0)
  assert.match(noCodex.stderr, /^codex-exec: codex is not on PATH.*\n$/)
  assert.equal(noCodex.stderr.trimEnd().split('\n').length, 1)

  const args = run(['write'], path)
  assert.notEqual(args.status, 0)
  assert.match(args.stderr, /usage/)
})

test('examples/executors/profile.json passes lw profile validation', () => {
  const proj = join(tmp, 'proj')
  mkdirSync(join(proj, '.git'), { recursive: true })
  mkdirSync(join(proj, '.lanewright'), { recursive: true })
  writeFileSync(join(proj, '.lanewright', 'profile.json'), readFileSync(join(root, 'examples', 'executors', 'profile.json')))
  const [prof, errs] = resolveProfile('.lanewright/profile.json', '/cli', proj)
  assert.deepEqual(errs, [])
  const ex = (prof.executors as Record<string, { timeoutMin: number, env: string[] }>).codex!
  assert.equal(ex.timeoutMin, 9)
  assert.ok(ex.env.includes('CODEX_HOME'))
  assert.equal((prof.laneModels as unknown[]).length, 2)
})
