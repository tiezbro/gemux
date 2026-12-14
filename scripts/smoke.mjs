import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Re-run this script alongside the build so both the SDK clients and gemux
// must resolve imports from a frozen, production-only install.
function stage() {
  const cwd = mkdtempSync(join(tmpdir(), 'gemux-smoke-'))
  try {
    for (const path of ['dist', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'gemux.example.yaml', 'LICENSE', 'NOTICE']) {
      cpSync(path, join(cwd, path), { recursive: true })
    }
    execFileSync('pnpm', ['install', '--frozen-lockfile', '--prod', '--offline', '--ignore-scripts'], {
      cwd, stdio: 'inherit',
    })
    const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
    const help = execFileSync(process.execPath, ['dist/cli.js', '--help'], { cwd, env, encoding: 'utf8', timeout: 15000 })
    assert.match(help, /Usage: gemux --config/)
    const flags = isBuiltin('node:sqlite') ? [] : ['--experimental-sqlite']
    console.log('CLI --help passed without Node flags. Testing SDK on', process.version, ...flags)
    assert.match(readFileSync(join(cwd, 'node_modules/@vscode/tree-sitter-wasm/LICENSE'), 'utf8'), /MIT License/i)
    execFileSync(process.execPath, [...flags, '--input-type=module', '-e',
      "import { startDaemon } from './dist/index.js'; if (typeof startDaemon !== 'function') process.exit(1)"],
    { cwd, env, stdio: 'inherit', timeout: 15000 })
    execFileSync(process.execPath, ['dist/cli.js', '--self-test'], { cwd, env, stdio: 'inherit', timeout: 60000 })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

stage()
