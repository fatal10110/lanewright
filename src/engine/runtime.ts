// The Workflow tool's globals. The built script passes them to main(), which stores them here
// before anything runs.
export type Agent = (prompt: string, opts?: any) => Promise<any>
export type Runtime = {
  agent: Agent
  parallel: (thunks: Array<() => Promise<any>>) => Promise<any[]>
  log: (message: string) => void
  phase: (title: string) => void
}

export let agent: Runtime['agent']
export let parallel: Runtime['parallel']
export let log: Runtime['log']
export let phase: Runtime['phase']

export function setRuntime(api: Runtime) {
  ;({ agent, parallel, log, phase } = api)
}
