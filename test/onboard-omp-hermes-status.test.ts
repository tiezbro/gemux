import { expect, it } from 'vitest'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigManager } from '../src/config/manager.js'
import { createConsoleApi } from '../src/control/console.js'
import { Engine, type JobData, type TurnData } from '../src/core/engine.js'
import { Store } from '../src/store/repositories.js'

const { clientRows, hostSummary, readClients } = await import('../src/control-ui/connections.js' as string)

const agent = (id: string) => ({
  id, type: 'native', adapter: id === 'omp' || id === 'pi' ? 'pi' : 'stdio',
  enabled: true, pause_new: false, delegation: 'manual',
})
const row = (id: string, changes = {}) =>
  clientRows([{ ...agent(id), ...changes }]).find((r: { host: string }) => r.host === id)
const inventory = (host: string, status: string, extra = {}) =>
  ({ available: true, hosts: [{ host, status, agent: host, ...extra }] })

it.each(['omp', 'pi', 'hermes', 'claude', 'codex', 'antigravity'])(
  'separates %s service registration from local file evidence', host => {
    const client = row(host)
    expect(hostSummary(client, inventory(host, 'absent'))).toContain('服务端已登记 · 客户端未安装')
    expect(hostSummary(client, inventory(host, 'managed'))).toContain('服务端已登记 · 客户端已安装')
    for (const state of [undefined, { available: false }, inventory(host, 'invalid'), inventory(host, 'conflict')]) {
      expect(hostSummary(client, state)).toContain('客户端未能确认')
    }
    expect(hostSummary(client, inventory(host, 'managed', { agent: 'other' }))).toContain('关联其他 Agent')
  })

it('separates Hermes activation from installation, and never treats discovery as a working adapter', () => {
  const hermes = row('hermes')
  expect(hostSummary(hermes, inventory('hermes', 'managed', { pluginEnabled: true }))).toContain('插件已启用')
  expect(hostSummary(hermes, inventory('hermes', 'managed', { pluginEnabled: false }))).toContain('插件未启用')
  expect(hostSummary(hermes, inventory('hermes', 'managed', { pluginEnabled: null }))).toContain('插件启用状态待核实')
  const installed = inventory('pi', 'managed')
  expect(hostSummary(row('pi', { type: 'mock' }), installed)).toContain('模拟宿主')
  expect(hostSummary(row('pi', { type: 'mcp' }), installed)).toContain('仅 MCP 发现')
  expect(hostSummary(row('pi', { adapter: undefined }), installed)).toContain('缺少原生适配器')
  expect(hostSummary(row('pi', { adapter: 'stdio' }), installed)).toContain('适配器不匹配')
})

it('rejects older client discovery results after refresh, logout or a failed recheck', async () => {
  let release!: (result: unknown) => void
  let result = new Promise<unknown>(resolve => { release = resolve })
  const u = {
    session: { authenticated: true }, request: () => result,
    hostSnapshot: undefined as unknown, clientLookup: undefined as unknown,
  }
  const slow = readClients(u)
  result = Promise.resolve(inventory('omp', 'absent'))
  await readClients(u)
  release(inventory('omp', 'managed'))
  await slow
  expect(u.hostSnapshot).toMatchObject(inventory('omp', 'absent'))
  result = Promise.reject(Error('offline'))
  await expect(readClients(u)).rejects.toThrow('offline')
  expect(u.hostSnapshot).toBeFalsy()
  result = Promise.resolve(inventory('omp', 'managed'))
  const late = readClients(u)
  u.session.authenticated = false
  await late
  expect(u.hostSnapshot).toBeFalsy()
})

it('counts only native agents with an adapter and a project in the service diagnostics', async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'gemux-host-view-')))
  t.onTestFinished(() => rm(home, { recursive: true, force: true }))
  const file = join(home, 'gemux.yaml')
  const root = join(home, 'worktree')
  await mkdir(root)
  const stateDir = join(home, 'state')
  const env = { SOUTH: '0'.repeat(64), ADMIN: 'a'.repeat(36), HOST: 'b'.repeat(36) }
  const update = async (type: string, adapter?: string) => writeFile(file, JSON.stringify({
    server: { mcp_secret: '${SOUTH}', admin_token: '${ADMIN}' },
    upstream_agents: [{ id: 'test-agent', type, adapter, token: '${HOST}', workspaces: ['sample'] }],
    workspaces: { sample: { root } },
  }))
  await update('mock')
  const config = await ConfigManager.open(file, { stateDir, env })
  const store = new Store<JobData, TurnData>(stateDir)
  const engine = new Engine({ config, store })
  t.onTestFinished(async () => { await engine.close(); store.close(); config.close() })
  const api = createConsoleApi({ config, store, engine })
  const agents = async () => {
    const { checks } = await (await api.request('/diagnostics')).json()
    return checks.find((c: { id: string }) => c.id === 'agents')
  }
  expect(await agents()).toMatchObject({ status: 'off' })
  for (const type of ['mcp', 'native']) {
    await update(type)
    expect(await config.reload()).toBe(true)
    expect(await agents()).toMatchObject({ status: 'off' })
  }
  await update('native', 'pi')
  expect(await config.reload()).toBe(true)
  expect(await agents()).toMatchObject({ status: 'ok', detail: expect.stringContaining('1 个原生') })
})
