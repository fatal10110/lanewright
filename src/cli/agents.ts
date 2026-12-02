// `lw agents`: list the slim agent types lanewright ships (agents/lw-*.md next to cli/), or copy
// them into a project's .claude/agents (--install), for sessions that run the engine without the
// plugin installed.
import { readFileSync, mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import type { Args } from './args.ts'
import { exists, globSorted, readJson, resolvePath, writeAtomic } from './fsx.ts'
import { out } from './io.ts'
import type { Ctx } from './io.ts'
import { asObj } from './mailbox.ts'
import { pyJson, pySortKeys, pySplitlines, pyTruthy } from './pycompat.ts'

/** The plugin's agents/ directory: the CLI's entry file is <plugin>/cli/lw.mjs. */
export const pluginAgents = (cliPath: string): string => join(dirname(dirname(cliPath)), 'agents')

/** The frontmatter fields of an agent definition (name, tools, model, maxTurns). */
export function agentFront(text: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---/.exec(text)
  const res: Record<string, string> = {}
  for (const line of m ? pySplitlines(m[1]!) : []) {
    const i = line.indexOf(': ')
    if (i >= 0) Object.defineProperty(res, line.slice(0, i), { value: line.slice(i + 2), enumerable: true, writable: true, configurable: true })
  }
  return res
}

const FIELDS = ['name', 'tools', 'model', 'maxTurns']
const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
const stem = (p: string) => basename(p).replace(/\.md$/, '')

export async function cmdAgents(a: Args, ctx: Ctx): Promise<void> {
  const dir = pluginAgents(ctx.cliPath)
  const shipped = globSorted(dir, 'lw-*.md')
  if (!a.install) {
    const rows = shipped.map((p) => {
      const f = agentFront(readFileSync(p, 'utf8'))
      return Object.fromEntries(FIELDS.map((k) => [k, Object.hasOwn(f, k) ? f[k] : null]))
    })
    out(ctx, { agents: rows, dir })
    return
  }
  const given = pyTruthy(a.dir) ? a.dir as string : null
  const root = given !== null ? resolvePath(given, ctx.cwd) : join(ctx.config.needRepo(), '.claude', 'agents')
  mkdirSync(root, { recursive: true })
  const done: Record<string, string[]> = { installed: [], updated: [], unchanged: [], kept: [] }
  // What the last install wrote, per file: a copy still equal to it is a stale shipped copy (update
  // it); one that differs was edited in the project (a model, a turn cap): never overwritten unasked.
  const recordFile = join(root, '.lanewright-agents.json')
  const record = { ...asObj(readJson(recordFile, {})) }
  for (const p of shipped) {
    const name = basename(p)
    const dst = join(root, name)
    const text = readFileSync(p, 'utf8')
    const had = exists(dst)
    const cur = had ? readFileSync(dst, 'utf8') : null
    if (cur === text) {
      done.unchanged!.push(stem(p))
    } else if (cur !== null && !a.force && record[name] !== digest(cur)) {
      done.kept!.push(stem(p))
      continue
    } else {
      done[had ? 'updated' : 'installed']!.push(stem(p))
      writeAtomic(dst, text)
    }
    Object.defineProperty(record, name, { value: digest(text), enumerable: true, writable: true, configurable: true })
  }
  writeAtomic(recordFile, pyJson(pySortKeys(record), 1))
  let note = 'start a new session so it lists them'
  if (done.kept!.length) note += '; kept were edited in the project: pass --force to replace them'
  out(ctx, { ...done, dir: given ?? root, note })
}
