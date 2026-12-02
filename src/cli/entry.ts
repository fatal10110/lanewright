// cli/lw.mjs: the CLI's entry point. Built with conservative syntax (es2020) so an old Node can
// parse it and say what it needs; only then does it load the main bundle (cli/lw-main.mjs).
import { filterSqliteWarning, versionError } from './nodecheck.ts'

const tooOld = versionError(process.versions.node)
if (tooOld) {
  process.stderr.write(`${tooOld}\n`)
  process.exitCode = 1
} else {
  filterSqliteWarning(process as unknown as Parameters<typeof filterSqliteWarning>[0])
  const MAIN: string = './lw-main.mjs'
  const main = (await import(MAIN)) as typeof import('./main.ts')
  await main.cli()
}
