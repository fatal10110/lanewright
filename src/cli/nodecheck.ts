// What the entry point does before it loads the main bundle. Kept free of newer syntax and APIs:
// it must run on an old Node to say that Node is too old.

/** The first Node release with `node:sqlite` unflagged. */
export const MIN_NODE: readonly [number, number] = [22, 13]

/** A message for a Node older than MIN_NODE, or null when `version` (e.g. "22.13.0") is new enough. */
export function versionError(version: string): string | null {
  const parts = String(version).replace(/^v/, '').split('.')
  const major = parseInt(parts[0] || '', 10)
  const minor = parseInt(parts[1] || '', 10)
  const ok = major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1])
  if (ok) return null
  return `lw needs Node.js ${MIN_NODE[0]}.${MIN_NODE[1]} or later; this is Node.js ${version}. Install a newer Node.js and run it again.`
}

/** Is this warning the ExperimentalWarning Node prints when `node:sqlite` loads? */
export function isSqliteWarning(warning: unknown, typeOrOptions?: unknown): boolean {
  let type: unknown = typeOrOptions
  if (typeOrOptions && typeof typeOrOptions === 'object') type = (typeOrOptions as { type?: unknown }).type
  let message = warning
  if (warning instanceof Error) {
    type = type || warning.name
    message = warning.message
  }
  return type === 'ExperimentalWarning' && typeof message === 'string' && /\bSQLite\b/.test(message)
}

type EmitWarning = (warning: string | Error, ...rest: unknown[]) => void

/** Drop only SQLite's ExperimentalWarning; every other warning is printed as before. */
export function filterSqliteWarning(proc: { emitWarning: EmitWarning }): void {
  const emit = proc.emitWarning
  proc.emitWarning = function (warning: string | Error, ...rest: unknown[]) {
    if (isSqliteWarning(warning, rest[0])) return
    return emit.call(proc, warning, ...rest)
  }
}
