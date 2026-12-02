// Type-checks every TypeScript project in the repository: each tsconfig.json outside node_modules
// and dot directories, with `tsc -p`. A project with no .ts files yet is skipped (tsc reports
// TS18003 "No inputs were found"), so the step is a no-op until the sources arrive, and a lane that
// adds a tsconfig is checked without editing this file.
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const TSC = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc')

function findProjects(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      findProjects(join(dir, entry.name), found)
    } else if (entry.name === 'tsconfig.json') {
      found.push(join(dir, entry.name))
    }
  }
  return found
}

let failed = false
for (const project of findProjects(ROOT)) {
  const name = relative(ROOT, project)
  const r = spawnSync(process.execPath, [TSC, '-p', project, '--pretty', 'false'], { cwd: ROOT, encoding: 'utf8' })
  const out = `${r.stdout}${r.stderr}`.trim()
  if (r.status === 0) {
    console.log(`typecheck: ${name} ok`)
  } else if (/error TS18003\b/.test(out) && out.split('\n').every((l) => !/error TS/.test(l) || /error TS18003\b/.test(l))) {
    console.log(`typecheck: ${name} skipped (no .ts files yet)`)
  } else {
    console.error(out)
    console.error(`typecheck: ${name} failed`)
    failed = true
  }
}
if (failed) process.exitCode = 1
