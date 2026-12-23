// The engine copy `lw engine` writes: the built engine/lanes.js carries one placeholder line, which
// the command replaces with the run's plan and resolved profile. The build emits it, the CLI
// replaces that whole line; neither looks at the engine's source text.
export const BAKED_LINE = 'const LW_BAKED = null'

/** What a written copy carries: the defaults of args.plan and args.profile, and where they came from. */
export interface Baked {
  version: string
  run: string
  planHash: string
  plan: any
  profile: any
}
