import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect } from 'vitest'
import { startDaemon } from '../src/daemon.js'
import { BridgeClient } from '../src/browser/bridge-client.js'
import { ConfigManager } from '../src/config/manager.js'
import { editSettings } from '../src/control/settings.js'

async function localPort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  server.close()
  await once(server, 'close')
  if (!addr || typeof addr === 'string') throw new Error('No test port')
  return addr.port
}

it('advertises only usable concurrency after changing the configured bridge tab limit', async t => {
  const base = await mkdtemp(join(tmpdir(), 'gemux-bridge-settings-'))
  t.onTestFinished(() => rm(base, { recursive: true, force: true }))
  const configPath = join(base, 'gemux.yaml')
  const env = { ADMIN: randomBytes(32).toString('hex'), SOUTH: randomBytes(32).toString('hex') }
  for (const [egolite, expected] of [
    [{ max_tabs: 2 }, 2],
    [{ max_tabs: 14, max_concurrency: 11 }, 11],
    [{ max_tabs: 5, max_concurrency: 2 }, 2],
    [{}, 6],
  ] as const) {
    await writeFile(configPath, JSON.stringify({
      server: { admin_token: '${ADMIN}', mcp_secret: '${SOUTH}' },
      bridge: { port: await localPort() }, egolite,
      upstream_agents: [], workspaces: {},
    }))
    const daemon = await startDaemon({ configPath, stateDir: join(base, 'state'), env, testLoopback: true })
    try {
      expect(daemon.bridge?.capacity).toEqual(expected)
    } finally {
      await daemon.close()
    }
  }
})

it('bounds dispatch by the paired host capability without changing other hosts or opening another channel', async t => {
  const base = await mkdtemp(join(tmpdir(), 'gemux-host-setting-'))
  t.onTestFinished(() => rm(base, { recursive: true, force: true }))
  const configPath = join(base, 'gemux.yaml')
  const env = { ADMIN: randomBytes(32).toString('hex'), SOUTH: randomBytes(32).toString('hex') }
  await writeFile(configPath, JSON.stringify({
    server: { admin_token: '${ADMIN}', mcp_secret: '${SOUTH}' }, upstream_agents: [], workspaces: {},
  }))
  const token = randomBytes(32).toString('hex')
  const app = await startDaemon({
    configPath, stateDir: join(base, 'state'), env, testLoopback: true,
    bridge: { token, port: 0, maxTabs: 12, capacity: 10 },
  })
  t.onTestFinished(() => app.close())
  const bridge = app.bridge!
  const client = new BridgeClient({ token, url: bridge.url! })
  await client.poll()
  expect(bridge.capacity).toBe(10)
  expect(bridge.hostTabLimit).toBeUndefined()
  await client.poll(7)
  expect(bridge.hostTabLimit).toBe(7)
  expect(bridge.capacity).toBe(7)
  await expect(new BridgeClient({ token, url: bridge.url! }).poll(1)).rejects.toMatchObject({ code: 'BRIDGE_IN_USE' })
  expect(bridge.capacity).toBe(7)
  await client.poll(17)
  expect(bridge.capacity).toBe(10)
  await bridge.close()
  expect(bridge.hostTabLimit).toBeUndefined()
})

it('keeps the independent host limit distinct from drafts and disables controls with no built-in browser', async () => {
  const { browserResources } = await import('../src/control-ui/settings.js' as string)
  const running = { bridge: {}, egolite: { launch: 'off', max_tabs: 12, max_concurrency: 8 } }
  const cfg = { running, config: { ...running, egolite: { ...running.egolite, max_tabs: 2, max_concurrency: 1 } } }
  expect(browserResources({ cfg, data: { hostTabLimit: 7, concurrency: 7 } })).toEqual({
    builtIn: false, tabs: 7, concurrency: 7,
  })
  expect(browserResources({ cfg, data: {} })).toEqual({ builtIn: false, tabs: undefined, concurrency: undefined })
  const browser = { egolite: { launch: 'start' } }
  expect(browserResources({ cfg: { config: browser, running: browser }, data: { concurrency: 3 } }))
    .toEqual({ builtIn: true, tabs: undefined, concurrency: 3 })
})

it('restores explicit Agent links when another project was supplied by a discovery template', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'gemux-discovery-link-')))
  t.onTestFinished(() => rm(base, { recursive: true, force: true }))
  const configPath = join(base, 'gemux.yaml')
  for (const name of ['explicit', 'discovered']) await mkdir(join(base, name))
  const env = {
    ADMIN: randomBytes(32).toString('hex'), SOUTH: randomBytes(32).toString('hex'), UP: randomBytes(32).toString('hex'),
  }
  const source = JSON.stringify({
    server: { admin_token: '${ADMIN}', mcp_secret: '${SOUTH}' },
    upstream_agents: [{ id: 'up', type: 'native', adapter: 'pi', token: '${UP}', workspaces: ['explicit'], templates: ['apps'] }],
    workspaces: { explicit: { root: './explicit' } },
    discovery: { trusted_roots: [base], monorepo_globs: ['discovered'], templates: {
      apps: { approved: true, match: ['discovered'], policy: {} },
    } },
  })
  await writeFile(configPath, source)
  const config = await ConfigManager.open(configPath, { env })
  t.onTestFinished(() => config.close())
  const originalLinks = config.current.upstream_agents[0].workspaces
  expect(originalLinks).toEqual(['explicit', expect.stringMatching(/^auto-/)])
  await editSettings(config, 'apply', {
    revision: config.revision, changes: [{ path: ['upstream_agents', 0, 'workspaces'], value: [] }],
  }, [])
  expect(config.current.upstream_agents[0].workspaces).toEqual(originalLinks.slice(1))
  const restore = { revision: config.revision, id: (await config.backups())[0].id }
  await editSettings(config, 'restore', { ...restore, preview: true }, [])
  await editSettings(config, 'restore', restore, [])
  expect(config.current.upstream_agents[0].workspaces).toEqual(originalLinks)
  expect(await readFile(configPath, 'utf8')).toBe(source)
})
