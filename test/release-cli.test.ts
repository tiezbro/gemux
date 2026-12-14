import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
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
