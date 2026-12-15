import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import ts from 'typescript'

// Ancestor node_modules (e.g. an unrelated Electron checkout) can change the
// compiler's traversal order, exported declaration bytes and dependency graph.
export function emitDeclarations(root, outDir) {
  const project = join(root, 'tsconfig.publish.json')
  const parsed = ts.getParsedCommandLineOfConfigFile(project, { outDir }, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => { throw Error('Invalid declaration configuration') },
  })
  assert(parsed && !parsed.errors.length && parsed.options.emitDeclarationOnly)
  const host = ts.createCompilerHost(parsed.options)
  const allowed = file => {
    const path = relative(root, file)
    return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
  }
  for (const key of ['fileExists', 'directoryExists']) {
    const exists = host[key].bind(host)
    host[key] = path => allowed(path) && exists(path) && allowed(realpathSync(path))
  }
  const program = ts.createProgram(parsed.fileNames, parsed.options, host)
  for (const source of program.getSourceFiles()) {
    assert(allowed(realpathSync(source.fileName)), 'Unexpected external declaration')
  }
  const problems = ts.getPreEmitDiagnostics(program)
  if (!problems.length) {
    const result = program.emit()
    if (!result.emitSkipped && !result.diagnostics.length) return
    problems.push(...result.diagnostics)
  }
  throw new Error(ts.formatDiagnostics(problems, host) || 'Declaration emit failed')
}
