// Child process for tests/cli/lock.test.ts. Modes:
//   inc <lock> <counter> <n>   n locked read-increment-writes of a counter file
//   hold <lock>                take the lock, print "held", keep it until killed
//   try <lock> <waitMs>        take the lock within waitMs, print one JSON line, release, exit
import './quiet-sqlite.ts'
import { readFileSync, writeFileSync } from 'node:fs'

const { acquire, withLock } = await import('../../src/cli/lock.ts')
const [mode, lock, ...args] = process.argv.slice(2)

if (mode === 'inc') {
  const [counter, n] = args
  for (let i = 0; i < Number(n); i++) {
    await withLock(lock!, async () => {
      const v = Number(readFileSync(counter!, 'utf8') || '0')
      await new Promise((r) => setImmediate(r))
      writeFileSync(counter!, String(v + 1))
    })
  }
} else if (mode === 'hold') {
  await acquire(lock!)
  process.stdout.write('held\n')
  setInterval(() => {}, 1 << 30)
} else if (mode === 'try') {
  const t0 = performance.now()
  try {
    const l = await acquire(lock!, { waitMs: Number(args[0]) })
    l.release()
    console.log(JSON.stringify({ ok: true, ms: Math.round(performance.now() - t0) }))
  } catch (err) {
    const e = err as Error & { exitCode?: number }
    console.log(JSON.stringify({ ok: false, name: e.name, message: e.message, exitCode: e.exitCode }))
  }
} else {
  throw new Error(`lock-worker: unknown mode ${mode}`)
}
