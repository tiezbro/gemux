import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi, type TestContext } from 'vitest'
import { managedEgo } from '../src/browser/runtime.js'
import { ConfigManager } from '../src/config/manager.js'
import { editSettings } from '../src/control/settings.js'

// This executable terminates at the process boundary. Playwright translates the
// real launch options into argv but no Chromium or Google session is opened.
async function instrument(t: TestContext, initial: { quiet: boolean, lifecycle: string }) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'gemux-ego-runtime-')))
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }))
  vi.stubEnv('HOME', dir)
  vi.stubEnv('TMPDIR', dir)
  vi.stubEnv('GEMUX_MCP_SECRET', 'must-not-reach-the-child')
  t.onTestFinished(() => { vi.unstubAllEnvs() })
  const executable = join(dir, 'record-launch.cjs')
  const configPath = join(dir, 'gemux.yaml')
  const stateDir = join(dir, 'state')
  const log = join(dir, 'launch.jsonl')
  await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs')
const argv = process.argv.slice(2)
fs.appendFileSync(__dirname + '/launch.jsonl', JSON.stringify({
  headless: argv.some(a => a === '--headless' || a.startsWith('--headless=')),
  privateProfile: argv.includes('--user-data-dir=' + __dirname + '/state/egolite-isolated'),
  blank: argv.includes('about:blank'),
  external: argv.some(a => /^https?:/.test(a)),
  secret: !!process.env.GEMUX_MCP_SECRET,
  home: process.env.HOME === __dirname,
}) + '\\n')
process.exitCode = 1
`, { mode: 0o700 })
  await writeFile(configPath, JSON.stringify({
    server: { mcp_secret: '${SOUTH}', admin_token: '${ADMIN}' },
    upstream_agents: [], workspaces: {},
    egolite: { ...initial, launch: 'start', profile: 'isolated', executable, account: '${OWNER}',
      selectors: { account: '#owner', editor: '#editor' } },
  }), { mode: 0o600 })
  const env = { SOUTH: 'a'.repeat(64), ADMIN: 'b'.repeat(40), OWNER: 'driver@example.invalid' }
  const open = async () => {
    const manager = await ConfigManager.open(configPath, { env, stateDir })
    t.onTestFinished(() => manager.close())
    return manager
  }
  return { open, stateDir, log, configPath }
}

it.runIf(process.platform !== 'win32').for([
  { quiet: false, lifecycle: 'resident' },
  { quiet: true, lifecycle: 'resident' },
  { quiet: false, lifecycle: 'demand' },
  { quiet: true, lifecycle: 'demand' },
  { quiet: false, lifecycle: 'adaptive' },
  { quiet: true, lifecycle: 'adaptive' },
] as const)('passes quiet=$quiet lifecycle=$lifecycle to Playwright on restart', { timeout: 15_000 }, async (choice, t) => {
  const initial = { quiet: !choice.quiet, lifecycle: choice.lifecycle === 'resident' ? 'demand' : 'resident' }
  const { open, stateDir, log, configPath } = await instrument(t, initial)
  const before = await open()
  const changes = Object.entries(choice).map(([key, value]) => ({ path: ['egolite', key], value }))
  const request = { revision: before.revision, changes }
  const source = await readFile(configPath, 'utf8')
  expect(await editSettings(before, 'preview', request, [])).toMatchObject({
    pendingRestart: true, changes: [{ restart: true }, { restart: true }],
  })
  expect(await readFile(configPath, 'utf8')).toBe(source)
  await editSettings(before, 'apply', request, [])
  expect(before.current.egolite).toMatchObject(initial)
  expect(before.configured.egolite).toMatchObject(choice)
  expect(before.pendingRestart).toBe(true)
  before.close()
  const restarted = await open()
  expect(restarted.current.egolite).toMatchObject(choice)
  expect(restarted.pendingRestart).toBe(false)
  if (choice.lifecycle === 'resident') {
    await expect(managedEgo(restarted.current, stateDir)).rejects.toMatchObject({ code: 'BROWSER_START_FAILED' })
  } else {
    const driver = await managedEgo(restarted.current, stateDir)
    t.onTestFinished(() => driver.shutdown())
    expect(driver.running).toBe(false)
    await expect(readFile(log)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(driver.open()).rejects.toMatchObject({ code: 'BROWSER_START_FAILED' })
    expect(driver.running).toBe(false)
  }
  const launches = (await readFile(log, 'utf8')).trim().split('\n').map(s => JSON.parse(s))
  expect(launches).toEqual([{
    headless: choice.quiet, privateProfile: true, blank: true, external: false, secret: false, home: true,
  }])
})
