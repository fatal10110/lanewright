// `lw engine`: write a copy of engine/lanes.js with the run's plan.json and the resolved profile as
// the defaults of args.plan and args.profile, so a launch passes neither, and print the Workflow
// launches for it. The copy starts nothing by itself.
import { readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { BAKED_LINE } from '../shared/baked.ts'
import type { Baked } from '../shared/baked.ts'
import type { Args } from './args.ts'
import { copyRecord, planHash } from './baked.ts'
import { CliError } from './errors.ts'
import { exists, readJson, writeAtomic } from './fsx.ts'
import { out, runDir } from './io.ts'
import type { Ctx } from './io.ts'
import { addedLanes, planLanes, readPlan, validate } from './plan.ts'
import { launchEpoch, launchNames, launches } from './recover.ts'
import { pyJson } from './pycompat.ts'

export async function cmdEngine(a: Args, ctx: Ctx): Promise<number> {
  const run = String(a.run)
  const planFile = join(runDir(ctx, run), 'plan.json')
  const plan = readPlan(planFile, ctx.cwd)
  const errors = validate(plan, ctx.config)
  if (errors.length) {
    out(ctx, { ok: false, errors })
    return 1
  }
  const profileFile = join(ctx.config.state as string, 'profile.json')
  const profile = readJson(profileFile, null)
  if (profile === null) throw new CliError(`engine: no resolved profile at ${profileFile}; run \`lw profile --write\``)
  const names = launchNames(ctx, run, a.workers, plan as Record<string, unknown>, 'engine')
  const epoch = launchEpoch(ctx, run, a.epoch)

  // The CLI's entry file is <plugin>/cli/lw.mjs.
  const plugin = dirname(dirname(ctx.cliPath))
  const source = join(plugin, 'engine', 'lanes.js')
  const lines = readFileSync(source, 'utf8').split('\n')
  const at = lines.indexOf(BAKED_LINE)
  if (at < 0 || lines.lastIndexOf(BAKED_LINE) !== at) throw new CliError(`engine: ${source} does not hold exactly one placeholder line: update the plugin`)
  const version = String((readJson(join(plugin, '.claude-plugin', 'plugin.json'), {}) as Record<string, unknown>).version ?? 'unknown')
  const baked: Baked = { version, run, planHash: planHash(plan), plan, profile }
  // JSON.parse of a string literal, not an object literal: every key stays a plain key, and no text
  // of the plan is read as code.
  lines[at] = `const LW_BAKED = JSON.parse(${JSON.stringify(JSON.stringify(baked))})`

  const file = resolve(ctx.cwd, String(a.out))
  if (exists(file) && realpathSync(file) === realpathSync(source)) throw new CliError('engine: --out is the plugin\'s own engine; write the copy elsewhere')
  writeAtomic(file, lines.join('\n'))
  // Only the lanes the copy holds: one added after the plan was read is still an addition.
  const inCopy = new Set(planLanes(plan as Record<string, unknown>).map((l) => String((l as { slug?: unknown } | null)?.slug)))
  const added = addedLanes(ctx, run).filter((s) => inCopy.has(s))
  writeAtomic(copyRecord(ctx, run), pyJson({ file, version, plan_hash: baked.planHash, ...(added.length ? { added } : {}) }, 1))
  out(ctx, {
    ok: true,
    written: file,
    version,
    plan_hash: baked.planHash,
    epoch,
    note: 'Start the Workflows in order, each with this scriptPath and args; plan and profile are in the copy; probe true only for the first (SKILL.md Step 3)',
    invocations: launches(run, epoch, names).map((i) => ({ scriptPath: file, ...i })),
  })
  return 0
}
