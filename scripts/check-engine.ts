// Checks the engine bundle against the Workflow sandbox: no clock, randomness, timers, Node globals
// or module loading, and `export const meta` a pure literal. The file is parsed (not grepped), so
// the same words inside prompt strings, comments or property names are not flagged.
// The engine tsconfig enforces the same rules on the TypeScript sources; this checks the output.
//
// Usage: node --import tsx scripts/check-engine.ts [file]   (file defaults to engine/lanes.js)
import ts from 'typescript'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

const FORBIDDEN_GLOBALS = new Set(['Date', 'performance', 'crypto', 'setTimeout', 'process'])

// An identifier in one of these positions names a property, not a variable.
function isPropertyName(id: ts.Identifier): boolean {
  const p = id.parent
  if (!p) return false
  if (ts.isPropertyAccessExpression(p)) return p.name === id
  if (ts.isQualifiedName(p)) return p.right === id
  if (ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p)
    || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p) || ts.isPropertySignature(p)) return p.name === id
  if (ts.isBindingElement(p)) return p.propertyName === id
  if (ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) return true
  return false
}

// A pure literal: strings, numbers, booleans, null, and arrays and objects of them.
function literalProblem(node: ts.Node): ts.Node | null {
  switch (node.kind) {
    case ts.SyntaxKind.StringLiteral:
    case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
    case ts.SyntaxKind.NumericLiteral:
    case ts.SyntaxKind.TrueKeyword:
    case ts.SyntaxKind.FalseKeyword:
    case ts.SyntaxKind.NullKeyword:
      return null
    case ts.SyntaxKind.PrefixUnaryExpression: {
      const u = node as ts.PrefixUnaryExpression
      return u.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(u.operand) ? null : node
    }
    case ts.SyntaxKind.ParenthesizedExpression:
      return literalProblem((node as ts.ParenthesizedExpression).expression)
    case ts.SyntaxKind.ArrayLiteralExpression:
      for (const e of (node as ts.ArrayLiteralExpression).elements) { const bad = literalProblem(e); if (bad) return bad }
      return null
    case ts.SyntaxKind.ObjectLiteralExpression:
      for (const p of (node as ts.ObjectLiteralExpression).properties) {
        if (!ts.isPropertyAssignment(p)) return p
        if (!(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNumericLiteral(p.name))) return p.name
        const bad = literalProblem(p.initializer)
        if (bad) return bad
      }
      return null
    default:
      return node
  }
}

export function checkEngine(source: string, fileName: string = 'engine/lanes.js'): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const problems: string[] = []
  const at = (node: ts.Node): string => {
    const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
    return `${fileName}:${line + 1}:${character + 1}`
  }
  for (const d of (sf as unknown as { parseDiagnostics?: ts.DiagnosticWithLocation[] }).parseDiagnostics ?? []) {
    const { line, character } = sf.getLineAndCharacterOfPosition(d.start ?? 0)
    problems.push(`${fileName}:${line + 1}:${character + 1}: syntax error: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`)
  }

  const metas: { st: ts.VariableStatement; decl: ts.VariableDeclaration }[] = []
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue
    if (!st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue
    for (const decl of st.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.name.text === 'meta') metas.push({ st, decl })
    }
  }
  if (metas.length !== 1) {
    problems.push(`${fileName}: expected exactly one \`export const meta\`, found ${metas.length}`)
  } else {
    const { st, decl } = metas[0]!
    if (!(st.declarationList.flags & ts.NodeFlags.Const)) problems.push(`${at(st)}: meta must be declared with const`)
    if (!decl.initializer) problems.push(`${at(decl)}: meta has no value`)
    else {
      const bad = literalProblem(decl.initializer)
      if (bad) problems.push(`${at(bad)}: meta must be a pure literal, found \`${bad.getText(sf).slice(0, 60)}\``)
    }
  }

  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && FORBIDDEN_GLOBALS.has(node.text) && !isPropertyName(node)) {
      problems.push(`${at(node)}: forbidden in the engine: ${node.text}`)
    } else if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
      && ts.isIdentifier(node.expression) && node.expression.text === 'Math'
      && (ts.isPropertyAccessExpression(node) ? node.name.text : ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text) === 'random') {
      problems.push(`${at(node)}: forbidden in the engine: Math.random`)
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require') {
      problems.push(`${at(node)}: forbidden in the engine: require(`)
    } else if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node)
      || (ts.isExportDeclaration(node) && node.moduleSpecifier)
      || (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
      || (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword)) {
      problems.push(`${at(node)}: forbidden in the engine: import`)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return problems
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const file = process.argv[2] ? resolve(process.argv[2]) : resolve(ROOT, 'engine/lanes.js')
  const problems = checkEngine(readFileSync(file, 'utf8'), process.argv[2] ?? 'engine/lanes.js')
  for (const p of problems) console.error(p)
  if (problems.length) {
    console.error(`check-engine: ${problems.length} problem(s)`)
    process.exitCode = 1
  } else {
    console.log('check-engine: ok')
  }
}
