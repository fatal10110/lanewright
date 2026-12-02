// The Workflow tool's globals. The built script passes them to main(), which puts them in the
// RunContext (ctx.rt); no module keeps them.
export type Agent = (prompt: string, opts?: any) => Promise<any>
export type Runtime = {
  agent: Agent
  parallel: (thunks: Array<() => Promise<any>>) => Promise<any[]>
  log: (message: string) => void
  phase: (title: string) => void
}
