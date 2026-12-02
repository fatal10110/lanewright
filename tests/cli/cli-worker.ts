// Child process for tests/cli/runstate.test.ts: runs the command lines given as a JSON array of
// argv arrays (argv[2]) through main(), one after the other, in this one process, and prints one
// JSON line per call: {code, stdout, stderr}.
import './quiet-sqlite.ts'

const { main } = await import('../../src/cli/main.ts')
const calls = JSON.parse(process.argv[2]!) as string[][]
for (const argv of calls) {
  let stdout = ''
  let stderr = ''
  const code = await main(argv, {
    io: { stdout: (t) => { stdout += t }, stderr: (t) => { stderr += t } },
    env: { ...process.env, LW_POLL: '0.05' }, cwd: process.cwd(), cliPath: '/x/cli/lw.mjs',
  })
  process.stdout.write(`${JSON.stringify({ code, stdout, stderr })}\n`)
}
