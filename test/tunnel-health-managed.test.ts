import { createHash } from 'node:crypto'
import { chmod, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi, type TestContext } from 'vitest'
import { parseConfig } from '../src/config/schema.js'
import { startCloudflared } from '../src/hosts/cloudflared.js'

const token = 'invalid!' + 't'.repeat(64)
const origin = 'https://connector.example.test'
const config = parseConfig({
  server: { mcp_secret: 'a'.repeat(64), admin_token: 'b'.repeat(44) },
  upstream_agents: [], workspaces: {},
  tunnel: { mode: 'cloudflared', public_url: origin, token },
})

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'gemux-managed-test-')))
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const bin = join(dir, 'cloudflared-test')
  const log = join(dir, 'observed.json')
  await writeFile(bin, `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
const file = args[args.indexOf('--token-file') + 1]
const token = fs.readFileSync(file, 'utf8').trim()
const sha = require('node:crypto').createHash('sha256').update(token).digest('hex')
const report = {
  argsSafe: !JSON.stringify(args).includes(token), sha,
  envSafe: !JSON.stringify(process.env).includes(token) && !process.env.TUNNEL_TOKEN,
  mode: fs.statSync(file).mode & 0o777, files: fs.readdirSync('.'),
  metrics: args[args.indexOf('--metrics') + 1],
  config: fs.readFileSync(args[args.indexOf('--config') + 1], 'utf8').trim(),
  noUpdates: args.includes('--no-autoupdate'), grace: args[args.indexOf('--grace-period') + 1],
  home: process.env.HOME,
}
process.on('SIGTERM', () => { fs.writeFileSync('term', 'stopped'); process.exit(0) })
fs.writeFileSync('observed.json', JSON.stringify(report))
setInterval(() => {}, 1000)
`, { mode: 0o700 })
  return { dir, bin, log }
}

it.runIf(process.platform !== 'win32')('runs and reaps only the managed tunnel with anonymous credentials', async t => {
  const { dir, bin, log } = await fixture(t)
  vi.stubEnv('TUNNEL_TOKEN', 'inherited-do-not-use')
  t.onTestFinished(() => { vi.unstubAllEnvs() })
  const service = startCloudflared(config, dir, [bin])!
  t.onTestFinished(() => service.close())
  await vi.waitFor(async () => expect(JSON.parse(await readFile(log, 'utf8'))).toEqual({
    argsSafe: true, sha: createHash('sha256').update(token).digest('hex'), envSafe: true,
    mode: 0o600, files: ['cloudflared-test'], metrics: '127.0.0.1:0', config: '{}', noUpdates: true,
    home: dir, grace: '3s',
  }), { timeout: 3000 })
  expect(service.status).toBe('running')
  await Promise.all([service.close(), service.close()])
  expect(service.status).toBe('stopped')
  expect(await readFile(join(dir, 'term'), 'utf8')).toBe('stopped')
  expect((await readdir(dir)).sort()).toEqual(['cloudflared-test', 'observed.json', 'term'])
})

it('does not create a second connector in off mode, including when an external HTTPS origin is present', async t => {
  const { dir, bin } = await fixture(t)
  const service = startCloudflared({ ...config, tunnel: { ...config.tunnel, mode: 'off' },
    bridge: { port: 8791, public_origin: origin } }, dir, [bin])
  expect(service).toBeUndefined()
  expect(await readdir(dir)).toEqual(['cloudflared-test'])
})

it.runIf(process.platform !== 'win32')('rejects conflicting endpoints, missing binaries and unsafe file ownership', async t => {
  const { dir, bin } = await fixture(t)
  const conflict = startCloudflared({ ...config,
    bridge: { port: 8791, public_origin: 'https://unrelated.example.test' } }, dir, [bin])
  expect(conflict?.status).toBe('unsafe')
  expect(startCloudflared(config, dir, [])?.status).toBe('missing')
  const withinProject = parseConfig({ ...config, workspaces: { project: { root: dir } } })
  expect(startCloudflared(withinProject, dir, [bin])?.status).toBe('missing')
  await chmod(bin, 0o770)
  expect(startCloudflared(config, dir, [bin])?.status).toBe('missing')
  expect(await readdir(dir)).toEqual(['cloudflared-test'])
})

it.runIf(process.platform !== 'win32')('surfaces a child crash without exposing output, secrets or orphaning the child', async t => {
  const { dir, bin } = await fixture(t)
  await writeFile(bin, `#!${process.execPath}
console.error(require('node:fs').readFileSync(3,'utf8'))
process.exit(2)
`)
  const before = process.listenerCount('exit')
  const service = startCloudflared(config, dir, [bin])!
  t.onTestFinished(() => service.close())
  await vi.waitFor(() => expect(service.status).toBe('exited'), { timeout: 3000 })
  await service.close()
  expect(JSON.stringify(service)).not.toContain(token)
  expect(process.listenerCount('exit')).toBe(before)
  expect(await readdir(dir)).toEqual(['cloudflared-test'])
})

it.runIf(process.platform !== 'win32')('bounds shutdown when a tunnel child ignores SIGTERM', async t => {
  const { dir, bin, log } = await fixture(t)
  await writeFile(bin, `#!${process.execPath}
process.on('SIGTERM', () => {})
require('node:fs').writeFileSync('observed.json', String(process.pid))
setInterval(() => {}, 1000)
`)
  const service = startCloudflared(config, dir, [bin])!
  t.onTestFinished(() => service.close())
  const pid = await vi.waitFor(async () => Number(await readFile(log, 'utf8')), { timeout: 3000 })
  expect(pid).toBeGreaterThan(0)
  await service.close()
  expect(service.status).toBe('stopped')
  expect(() => process.kill(pid, 0)).toThrow()
}, 9500)
