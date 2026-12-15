import { spawnSync } from 'node:child_process'
import { mkdtempSync, statSync, rmSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'

const script = fileURLToPath(new URL('../scripts/cli.mjs', import.meta.url))
const release = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

function run(args: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx', script, ...args], {
    env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 20_000,
  })
}

test('prints just the package version without requiring a private configuration', () => {
  for (const flag of ['--version', '-v']) {
    const result = run([flag])
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe(release)
  }
}, 45_000)

test('self-test runs a disposable read-only delegation without user config, a browser or a model', () => {
  const result = run(['--self-test'])
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('Read-only delegation passed over both MCP endpoints. SQLite WAL integrity verified.')
  expect(result.stdout).toContain('synthetic executor')
  expect(result.stdout).not.toContain('/mcp/')
}, 25_000)

test('initializes a private install outside the project and preserves its credentials on retry', t => {
  const base = mkdtempSync(join(tmpdir(), 'gemux-init-'))
  t.onTestFinished(() => rmSync(base,{recursive:true,force:true}))
  const project = join(base,'source')
  const home = join(base,'private')
  mkdirSync(project)
  const args = ['--init', home, '--project', project, '--public-origin', 'https://gateway.example.org']
  const first = run(args)
  expect(first.status).toBe(0)
  const config = readFileSync(join(home,'gemux.yaml'),'utf8')
  const secrets = readFileSync(join(home,'credentials.env'),'utf8')
  expect(config).toContain('gateway.example.org')
  expect(statSync(join(home,'state')).mode & 0o777).toBe(0o700)
  expect(statSync(join(home,'credentials.env')).mode & 0o777).toBe(0o600)
  expect(first.stdout + config).not.toMatch(/[a-f0-9]{64}/)
  expect(run(args).status).toBe(0)
  expect(readFileSync(join(home,'credentials.env'),'utf8')).toBe(secrets)
  expect(run(['--init',join(project,'private'),'--project',project]).status).not.toBe(0)
},30000)
