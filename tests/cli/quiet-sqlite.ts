// Drops only node:sqlite's ExperimentalWarning; every other warning still prints.
// Install it before the first import that loads node:sqlite (import lock.ts dynamically after it).
const emit = process.emitWarning
process.emitWarning = function (this: NodeJS.Process, warning: string | Error, ...rest: unknown[]) {
  const opt = rest[0] as string | { type?: string } | undefined
  const type = typeof warning === 'string' ? (typeof opt === 'string' ? opt : opt?.type) : warning.name
  const text = typeof warning === 'string' ? warning : warning.message
  if (type === 'ExperimentalWarning' && text.includes('SQLite')) return
  return (emit as (...a: unknown[]) => void).call(this, warning, ...rest)
} as typeof process.emitWarning
