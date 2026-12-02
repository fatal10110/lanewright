// The CLI's two error kinds. main() turns them into the exit contract: a CliError prints its
// message on stderr and exits 1 (Python's `SystemExit(msg)`); a UsageError prints the command's
// usage line and `lw <cmd>: error: <msg>` on stderr and exits 2 (argparse).

export class CliError extends Error {
  readonly code: number
  constructor(message: string, code = 1) {
    super(message)
    this.name = 'CliError'
    this.code = code
  }
}

export class UsageError extends Error {
  readonly usage: string
  readonly prog: string
  constructor(prog: string, usage: string, message: string) {
    super(message)
    this.name = 'UsageError'
    this.prog = prog
    this.usage = usage
  }
}
