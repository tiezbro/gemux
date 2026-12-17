import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi, type TestContext } from 'vitest'
import { ConfigManager } from '../src/config/manager.js'
import { parseConfig } from '../src/config/schema.js'

const env = { SOUTH: 'a'.repeat(64), ADMIN: 'b'.repeat(40), PI: 'c'.repeat(40), CODEX: 'k'.repeat(40) }
const base = {
  server: { mcp_secret: env.SOUTH, admin_token: env.ADMIN },
  upstream_agents: [{ id: 'pi', token: env.PI, workspaces: ['sample'] }],
  workspaces: { sample: { root: '/example' } },
}

it('keeps both optional listeners off, and only accepts one private IPv4 binding inside its allowed subnet', () => {
  expect(parseConfig(base)).not.toHaveProperty('console')
  expect(parseConfig(base)).not.toHaveProperty('bridge')
  const lan = { bind: '192.168.12.6', subnet: '192.168.12.0/24' }
  const parsed = parseConfig({ ...base, console: lan, bridge: { port: 8792 } })
  expect(parsed.console).toEqual({ ...lan, port: 8788, tls_port: 8790 })
  for (const change of [{ bind: '0.0.0.0' }, { bind: '127.0.0.1' }, { subnet: '0.0.0.0/0' },
    { subnet: '192.168.13.0/24' }, { subnet: '192.168.12.5/24' }, { subnet: '192.168.12.0/8' },
    { tls_port: 8788 }, { port: 8787 }, { host: 'any:9000' }]) {
    expect(() => parseConfig({ ...base, console: { ...lan, ...change } })).toThrow()
  }
  for (const port of [0, 8787, 8788, 65536]) {
    expect(() => parseConfig({ ...base, bridge: { port } })).toThrow()
  }
})

it('allows the stdio adapter only for a native host registered in the local configuration', () => {
  const host = { ...base.upstream_agents[0], adapter: 'stdio' }
  const parsed = parseConfig({ ...base, upstream_agents: [{ ...host, type: 'native' }] })
  expect(parsed.upstream_agents[0].adapter).toBe('stdio')
  expect(() => parseConfig({ ...base, upstream_agents: [host] })).toThrow()
  expect(() => parseConfig({ ...base, upstream_agents: [{ ...host, type: 'mcp' }] })).toThrow()
})

it('accepts an exact multiword Gemini display name while rejecting ambiguous or malformed mentions', async t => {
  const { config, send } = await openApi(t)
  expect(config.current.server.app_mention).toBe('@gemux')
  const apply = (value: string) => send('/config/apply', {
    revision: config.revision, changes: [{ path: ['server', 'app_mention'], value }],
  })
  expect((await apply('@Gemux South')).status).toBe(200)
  expect(config.current.server.app_mention).toBe('@Gemux South')
  for (const value of ['@ Gemux', '@Gemux ', '@Gemux  South', '@Gemux\nSouth', '@Gemux @Other', '@' + 'a'.repeat(65)]) {
    expect((await apply(value)).status).toBe(400)
    expect(() => parseConfig({ ...base, server: { ...base.server, app_mention: value } })).toThrow()
  }
  expect(config.current.server.app_mention).toBe('@Gemux South')
})

const source = [
  '# reviewed setup', 'server:', '  mcp_secret: ${SOUTH}', '  admin_token: ${ADMIN}  # private',
  '  pause_new: false # pause', 'upstream_agents:', '  - id: pi', '    type: native',
  '    adapter: pi', '    token: ${PI}', '    workspaces: [sample]',
  'workspaces:', '  sample:', '    root: ./sample', '    # safe defaults', '    trusted: false', '',
].join('\n')

async function fixture(t: TestContext, yaml = source) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'gemux-console-')))
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'gemux.yaml')
  const stateDir = join(dir, 'state')
  await mkdir(join(dir, 'sample'))
  await writeFile(path, yaml)
  const config = await ConfigManager.open(path, { stateDir, env })
  t.onTestFinished(() => config.close())
  return { config, dir, path, stateDir }
}

it('inherits review and repair preferences, preserving explicitly configured workspace exceptions', async t => {
  const { config, path } = await fixture(t)
  await writeFile(path, source.replace('server:', 'server:\n  review: required\n  max_self_heal_retries: 1') +
    'bridge: {port: 8794}\negolite: {quiet: true, lifecycle: demand}\n')
  expect(await config.reload()).toBe(true)
  expect(config.current.workspaces.sample.review).toBe('required')
  expect(config.current.workspaces.sample.gatekeeper.max_self_heal_retries).toBe(1)
  expect(config.current.bridge).toBeUndefined()
  expect(config.current.egolite.lifecycle).toBe('adaptive')
  expect(config.pendingRestart).toBe(true)
  await writeFile(path, source.replace('server:', 'server:\n  review: required\n  max_self_heal_retries: 1') +
    '    review: off\n    gatekeeper: {max_self_heal_retries: 0}\n')
  expect(await config.reload()).toBe(true)
  expect(config.current.workspaces.sample.review).toBe('off')
  expect(config.current.workspaces.sample.gatekeeper.max_self_heal_retries).toBe(0)
  expect(config.pendingRestart).toBe(false)
})

it('distinguishes saved values, live listener values and source-only changes through backup restore', async t => {
  const { send, path, config } = await openApi(t)
  const change = { path: ['workspaces', 'sample', 'review'], value: 'off' }
  const port = { path: ['server', 'public_port'], value: 8801 }
  const body = { revision: config.revision, changes: [change, port] }
  const preview = await (await send('/config/preview', body)).json()
  expect(preview.changes).toMatchObject([
    { path: change.path, before: 'off', after: 'off', beforeExplicit: false, afterExplicit: true, restart: false },
    { path: port.path, before: 8787, after: 8801, restart: true },
  ])
  expect(await readFile(path, 'utf8')).toBe(source)
  const saved = await (await send('/config/apply', body)).json()
  expect(saved).toMatchObject({
    configPath: path, pendingRestart: true, pendingPaths: [port.path],
    config: { server: { public_port: 8801 } }, running: { server: { public_port: 8787 } },
  })
  const restore = { revision: saved.revision, id: saved.backups[0].id }
  const undo = await (await send('/config/restore', { ...restore, preview: true })).json()
  expect(undo.changes).toContainEqual(expect.objectContaining({
    path: change.path, before: 'off', after: 'off', beforeExplicit: true, afterExplicit: false,
  }))
  const restored = await (await send('/config/restore', restore)).json()
  expect(restored.pendingPaths).toEqual([])
  expect(restored.overrides.sample).not.toContain('review')
  expect(await readFile(path, 'utf8')).toBe(source)
})

it('preserves host-only YAML when a backup has the same normalized listener but a different source', async t => {
  const { send, path, config } = await openApi(t)
  const saved = await (await send('/config/apply', {
    revision: config.revision, changes: [{ path: ['server', 'pause_new'], value: true }],
  })).json()
  const edited = (await readFile(path, 'utf8')).replace('server:', 'server:\n  control_host: 127.0.0.1')
  await writeFile(path, edited)
  expect(await config.reload()).toBe(true)
  for (const preview of [true, false]) {
    const response = await send('/config/restore', { revision: config.revision, id: saved.backups[0].id, preview })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'UNSUPPORTED_EDIT' })
  }
  expect(await readFile(path, 'utf8')).toBe(edited)
})

it('does not reformat YAML, create a backup or change revision when a draft does nothing', async t => {
  const { send, path, config } = await openApi(t)
  const revision = config.revision
  const changes = [
    { path: ['server', 'pause_new'], value: false },
    { path: ['workspaces', 'sample', 'review'], value: null },
  ]
  const preview = await (await send('/config/preview', { revision, changes })).json()
  expect(preview.changes).toEqual([])
  const result = await (await send('/config/apply', { revision, changes })).json()
  expect(result).toMatchObject({ revision, backups: [] })
  expect(await readFile(path, 'utf8')).toBe(source)
})

async function openApi(t: TestContext, yaml = source, dispatcher?: import('../src/browser/dispatcher.js').TurnDispatcher) {
  const values = await fixture(t, yaml)
  const { Store } = await import('../src/store/repositories.js')
  const { Engine } = await import('../src/core/engine.js')
  const store = new Store<import('../src/core/engine.js').JobData, import('../src/core/engine.js').TurnData>(values.stateDir)
  const engine = new Engine({ config: values.config, store, dispatcher })
  t.onTestFinished(async () => { await engine.close(); store.close() })
  const { createConsoleApi, publicStatus } = await import('../src/control/console.js')
  const options = { config: values.config, engine, store, runtime: () => ({ executor: !!dispatcher }) }
  const api = createConsoleApi(options)
  const send = (endpoint: string, data?: unknown) => api.request(endpoint, data === undefined ? undefined : {
    method: 'POST', body: JSON.stringify(data), headers: { 'content-type': 'application/json' },
  })
  return { ...values, store, engine, send, status: () => publicStatus(options) }
}

it('keeps public counters anonymous and limits the admin view to non-secret values', async t => {
  const { send, status } = await openApi(t, source + 'egolite:\n  selectors: {account: hidden-selector}\n')
  const health = JSON.stringify(status())
  expect(health).not.toMatch(/sample|pi"|hidden-selector|\/example|fixture/)
  expect(status()).toMatchObject({ active: 0, queued: 0, completed: 0, connected: false })
  const response = await send('/config')
  const text = await response.text()
  expect(response.status).toBe(200)
  for (const value of [...Object.values(env), 'hidden-selector', 'admin_token', 'mcp_secret']) expect(text).not.toContain(value)
  expect(JSON.parse(text)).toMatchObject({ revision: expect.any(String), pendingRestart: false,
    config: { egolite: { selectors_configured: false }, upstream_agents: [{ id: 'pi' }] } })
})

const hostSource = source.replace('id: pi', 'id: omp')
  .replace('workspaces: [sample]', 'workspaces: []\n    policy_source: host')
  .split('\nworkspaces:')[0] + '\nworkspaces: {}\n'

it('does not convert a legacy automatic authorization ceiling into a registration opt-in', async t => {
  const { send } = await openApi(t, hostSource.replace('server:', 'server:\n  delegation: auto'))
  const { running } = await (await send('/config')).json()
  expect(running.server).toMatchObject({ delegation: 'auto', default_delegation: 'manual' })
  expect(running.upstream_agents[0].delegation).toBe('manual')
})

it('changes the registration default without changing old agents, including implicit manual grants', async t => {
  const { send, config, path } = await openApi(t, hostSource)
  const change = (value: string) => ({ path: ['server', 'default_delegation'], value })
  const initial = await (await send('/config')).json()
  expect(initial.running.server.default_delegation).toBe('manual')
  const input = { revision: config.revision, changes: [change('auto')] }
  expect((await send('/config/preview', input)).status).toBe(200)
  expect(await readFile(path, 'utf8')).toBe(hostSource)
  const applied = await (await send('/config/apply', input)).json()
  expect(applied.running.server.default_delegation).toBe('auto')
  expect(applied.running.upstream_agents[0].delegation).toBe('manual')
  const saved = await readFile(path, 'utf8')
  const extra = '  - id: codex\n    type: native\n    adapter: stdio\n    token: ${CODEX}\n    workspaces: []\n'
  await writeFile(path, saved.replace('\nworkspaces:', '\n' + extra + 'workspaces:'))
  expect(await config.reload()).toBe(true)
  expect(config.current.upstream_agents.map(a => a.delegation)).toEqual(['manual', 'auto'])
  const save = (changes: unknown[]) => send('/config/apply', { revision: config.revision, changes })
  expect((await save([change('off')])).status).toBe(200)
  expect(config.current.upstream_agents.map(a => a.delegation)).toEqual(['manual', 'auto'])
  expect((await save([change('off'), ...[0, 1].map(index =>
    ({ path: ['upstream_agents', index, 'delegation'], value: 'off' }))])).status).toBe(200)
  expect(config.current.upstream_agents.map(a => a.delegation)).toEqual(['off', 'off'])
})

it('allows a host to delegate without project links and keeps the source of authority out of web edits', async t => {
  const { send, config, path } = await openApi(t, hostSource)
  const agent = ['upstream_agents', 0]
  const initial = await (await send('/config')).json()
  expect(initial.running.upstream_agents[0]).toMatchObject({ policy_source: 'host', delegation: 'manual', workspaces: [] })
  const active = async () => (await (await send('/diagnostics')).json()).checks
    .find((check: { id: string }) => check.id === 'agents')
  expect(await active()).toMatchObject({ status: 'ok', detail: expect.stringContaining('工作树') })
  const auto = { revision: config.revision, changes: [{ path: [...agent, 'delegation'], value: 'auto' }] }
  expect((await send('/config/preview', auto)).status).toBe(200)
  expect(await readFile(path, 'utf8')).toBe(hostSource)
  const applied = await (await send('/config/apply', auto)).json()
  expect(applied.running.upstream_agents[0]).toMatchObject({ policy_source: 'host', delegation: 'auto', workspaces: [] })
  expect(applied.running.workspaces).toEqual({})
  expect(applied.pendingRestart).toBe(false)
  const update = (field: string, value: unknown) => send('/config/apply', {
    revision: config.revision, changes: [{ path: [...agent, field], value }],
  })
  expect((await update('policy_source', 'config')).status).toBe(400)
  expect((await update('pause_new', true)).status).toBe(200)
  expect((await active()).status).toBe('off')
  expect((await update('pause_new', false)).status).toBe(200)
  expect((await update('delegation', 'off')).status).toBe(200)
  expect((await active()).status).toBe('off')
})

it('validates host and dynamic session model overrides against global defaults with no registered projects', async t => {
  const { send, config, store } = await openApi(t, hostSource)
  const identity = 'd'.repeat(64)
  const { binding_id } = store.bind({ identity, tree_id: 'e'.repeat(64) })
  store.createDelegation({
    binding_id, delegation_id: 'host-worktree', caller: 'test', signature: 'sample', status: 'completed',
    data: {
      identity, agent: 'omp', workspace: 'host-' + 'a'.repeat(24), session: 'private', mode: 'readonly',
      request: { prompt: 'Inspect' }, owner: 'developer', authority: 'private-key', progress: {}, next_action: 'none',
    },
  })
  const agent = ['upstream_agents', 0, 'web']
  const session = ['session_preferences', identity, 'web']
  const preview = (changes: object[]) => send('/config/preview', { revision: config.revision, changes })
  const high = { path: ['egolite', 'web', 'thinking'], value: 'high' }
  const carbon = (at: (string | number)[]) => ({ path: [...at, 'model'], value: 'carbon' })
  expect((await preview([high, carbon(agent)])).status).toBe(400)
  expect((await preview([high, carbon(session)])).status).toBe(400)
  const valid = { revision: config.revision, changes: [
    { path: [...agent, 'model'], value: 'hydrogen' }, carbon(session),
  ] }
  const saved = await (await send('/config/apply', valid)).json()
  expect(saved.sessions).toMatchObject([{ id: identity, agent: 'omp', inherited: true }])
  expect(saved.running.session_preferences[identity].web.model).toBe('carbon')
  expect(saved.running.workspaces).toEqual({})
})

it('previews a full change as one unit, saves actual YAML and reverts backups without race or secret disclosure', async t => {
  const { send, path, config } = await openApi(t)
  const snapshot = await (await send('/config')).json()
  const changes = [
    { path: ['server', 'pause_new'], value: true },
    { path: ['egolite', 'web', 'model'], value: 'carbon' },
    { path: ['upstream_agents', 0, 'web', 'model'], value: 'hydrogen' },
    { path: ['workspaces', 'sample', 'gatekeeper', 'max_self_heal_retries'], value: 2 },
    { path: ['workspaces', 'sample', 'review'], value: 'advisory' },
    { path: ['egolite', 'max_tabs'], value: 6 }, { path: ['egolite', 'max_concurrency'], value: 3 },
  ]
  const body = { revision: snapshot.revision, changes }
  const preview = await send('/config/preview', body)
  expect(preview.status).toBe(200)
  expect(await preview.json()).toMatchObject({ pendingRestart: true, changes: [{ path: changes[0].path, before: false, after: true }, ...changes.slice(1).map(({ path }) => ({ path }))] })
  expect(await readFile(path, 'utf8')).toBe(source)
  const results = await Promise.all([send('/config/apply', body), send('/config/apply', body)])
  expect(results.map(r => r.status).sort()).toEqual([200, 409])
  const current = await (await send('/config')).json()
  expect(current.config.egolite.max_tabs).toBe(6)
  expect(config.current.egolite.max_tabs).toBeUndefined()
  expect(config.current.egolite.web?.model).toBe('carbon')
  expect(config.current.upstream_agents[0].web?.model).toBe('hydrogen')
  expect(config.current.workspaces.sample.gatekeeper.max_self_heal_retries).toBe(2)
  expect(config.current.server.pause_new).toBe(true)
  const saved = await readFile(path, 'utf8')
  for (const text of ['# private', '# pause', '# safe defaults', '${PI}', '${ADMIN}']) expect(saved).toContain(text)
  for (const value of Object.values(env)) expect(saved).not.toContain(value)
  expect(current.backups).toHaveLength(1)
  expect((await send('/config/restore', { revision: current.revision, id: current.backups[0].id, preview: true })).status).toBe(200)
  expect(await readFile(path, 'utf8')).toBe(saved)
  expect((await send('/config/restore', { revision: current.revision, id: current.backups[0].id })).status).toBe(200)
  expect(await readFile(path, 'utf8')).toBe(source)
  expect(config.pendingRestart).toBe(false)
})

it('shows only safe task metadata to the console and cancels through the owning engine', async t => {
  let wake!: () => void
  const dispatched = new Promise<void>(resolve => { wake = resolve })
  const { engine, send, status, dir } = await openApi(t, source, {
    dispatch() { wake() }, async probe() { return 'stopped' },
  })
  const actor = {
    agent: 'pi', caller: 'caller', cwd: join(dir, 'sample'), session_id: 'private-session', trigger: 'manual',
  } as const
  const request = engine.north(actor, 'delegate_turn', {
    prompt: 'Check the file\nPrivate details', delegation_id: 'test-job',
    plan: { version: 1, steps: [{ id: 'abc', description: 'Inspect', paths: ['sample.ts'] }] },
  })
  await Promise.race([dispatched, request.then(() => { throw new Error('unexpected reply') })])
  expect(status()).toMatchObject({ active: 1, connected: true })
  expect(JSON.stringify(status())).not.toContain('test-job')
  const page = await (await send('/overview')).json()
  expect(page).toMatchObject({ active: 1, executor: true, tasks: [
    { title: 'Check the file', workspace: 'sample', agent: 'pi', steps: 1, completed: 0, id: 'test-job' },
  ] })
  const detail = await (await send('/tasks/test-job')).json()
  expect(detail.plan).toEqual([{ id: 'abc', description: 'Inspect', completed: false }])
  for (const secret of ['private-session', 'Private details', 'authority', 'executor_hash', 'turn_', 'signature']) {
    expect(JSON.stringify(detail)).not.toContain(secret)
  }
  expect((await send('/tasks/unknown')).status).toBe(404)
  expect((await send('/tasks/test-job/cancel', {})).status).toBe(200)
  expect(await request).toMatchObject({ status: 'cancelled' })
  expect(status().active).toBe(0)
})

it('uses the installer hook for startup and reports only checks backed by runtime evidence', async t => {
  const { send, store, config, engine } = await openApi(t)
  const { createConsoleApi } = await import('../src/control/console.js')
  expect((await send('/autostart', { enabled: true })).status).toBe(409)
  const { checks } = await (await send('/diagnostics')).json()
  expect(checks.find((c: { id: string }) => c.id === 'executor').status).toBe('blocked')
  let enabled = false
  const installed = createConsoleApi({
    store, engine, config,
    autostart: { async get() { return enabled }, async set(value) { enabled = value } },
  })
  const change = (payload: unknown) => installed.request('/autostart', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
  })
  expect((await change({ enabled: true, command: 'x' })).status).toBe(400)
  expect(enabled).toBe(false)
  expect(await (await change({ enabled: true })).json()).toEqual({ enabled: true })
  expect((await (await installed.request('/overview')).json()).autostart).toBe(true)
})

it('keeps host integration opt-in and binds each preview to the configured agent and host file', async t => {
  const { send, config, engine, store, dir } = await openApi(t,
    source.replace('id: pi', 'id: claude').replace('adapter: pi', 'adapter: stdio'))
  expect(await (await send('/hosts')).json()).toEqual({ available: false, hosts: [] })
  const change = { host: 'claude', agent: 'claude', action: 'install' }
  expect((await send('/hosts/preview', change)).status).toBe(409)
  const { createConsoleApi } = await import('../src/control/console.js')
  const api = createConsoleApi({ config, engine, store, onboarding: { home: dir, cliPath: join(dir, 'cli.js') } })
  const post = (name: string, data: object) => api.request('/hosts/' + name, {
    method: 'POST', body: JSON.stringify(data), headers: { 'content-type': 'application/json' },
  })
  const path = join(dir, '.claude.json')
  const raw = '{"keep":"private-existing-value"}\n'
  await writeFile(path, raw)
  const list = await (await api.request('/hosts')).json()
  expect(list.available).toBe(true)
  expect(list.hosts).toContainEqual(expect.objectContaining({ host: 'claude', status: 'absent', path }))
  expect((await post('preview', { ...change, home: dir })).status).toBe(400)
  expect((await post('apply', change)).status).toBe(400)
  const preview = await (await post('preview', change)).json()
  expect(preview).toMatchObject({ changed: true, action: 'install' })
  expect(await readFile(path, 'utf8')).toBe(raw)
  expect((await post('apply', { ...change, revision: '0'.repeat(64) })).status).toBe(409)
  const result = await (await post('apply', { ...change, revision: preview.revision })).json()
  expect(result).toMatchObject({ status: 'managed', backup: expect.any(String) })
  expect(JSON.parse(await readFile(path, 'utf8')).mcpServers.gemux.env.GEMUX_HOST).toBe('claude')
  expect((await post('apply', { ...change, revision: preview.revision })).status).toBe(409)
  const restore = { ...change, action: 'restore', backup: result.backup }
  const restoration = await (await post('preview', restore)).json()
  expect((await post('apply', { ...restore, revision: restoration.revision })).status).toBe(200)
  expect(await readFile(path, 'utf8')).toBe(raw)
  for (const secret of [...Object.values(env), 'private-existing-value']) {
    expect(JSON.stringify([list, preview, result, restoration])).not.toContain(secret)
  }
})

it('previews a multi-client installation together and rejects stale host batches before applying', async t => {
  const { config, engine, store, dir } = await openApi(t, source.replace('\nworkspaces:', [
    '', '  - id: codex', '    type: native', '    adapter: stdio',
    '    token: ${CODEX}', '    workspaces: [sample]', 'workspaces:',
  ].join('\n')))
  const { createConsoleApi } = await import('../src/control/console.js')
  const api = createConsoleApi({ config, engine, store, onboarding: { home: dir, cliPath: join(dir, 'cli.js') } })
  const post = (name: string, data: object) => api.request('/hosts/' + name, {
    method: 'POST', body: JSON.stringify(data), headers: { 'content-type': 'application/json' },
  })
  const requests = ['codex', 'pi'].map(host => ({ host, agent: host, action: 'install' }))
  expect((await post('preview', { requests: [] })).status).toBe(400)
  expect((await post('preview', { requests: [requests[0], requests[0]] })).status).toBe(400)
  const batch = await (await post('preview', { requests })).json()
  expect(batch).toMatchObject({ changed: true, changes: [{ host: 'codex' }, { host: 'pi' }] })
  const path = join(dir, '.codex/config.toml')
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await post('apply', { requests: requests.slice(0, 1), revision: batch.revision })).status).toBe(409)
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
  const result = await (await post('apply', { requests, revision: batch.revision })).json()
  expect(result.changes).toMatchObject(requests.map(row => ({
    host: row.host, agent: row.agent, status: 'managed', backup: expect.any(String),
  })))
  expect((await (await post('preview', { requests })).json()).changed).toBe(false)
  for (const secret of Object.values(env)) expect(JSON.stringify([batch, result])).not.toContain(secret)
})

it('shows audited stage times, handoff and receipt metadata without assuming a displayed result', async t => {
  const { store, send } = await openApi(t)
  const { binding_id } = store.bind({ identity: 'session', tree_id: 'e'.repeat(64) })
  const delegation_id = 'event-test'
  store.createDelegation({
    delegation_id, binding_id, caller: 'local', signature: 'request', status: 'completed',
    data: {
      agent: 'pi', owner: 'upstream', next_action: 'none', identity: 'session', authority: 'private-key',
      session: 'private-chat', workspace: 'sample', mode: 'patch', request: { prompt: 'Inspect\nprivate details' },
      // Old on-disk row, never accepted as a current dispatch preference.
      web: JSON.parse('{"mode":"chat","model":"neon","thinking":"high","allow_chat_fallback":true}'),
      progress: { version: 'hidden', pending_acceptance: ['private-device'],
        upstream_checks: [
          { preset: 'smoke', version: 'hidden', operation_id: 'private-op', run_id: 'private-run' },
          { preset: 'stale', version: 'prior', operation_id: 'private-alt' },
        ],
        verification: { round: 2, remaining: 2, accepted: true, cleanup_confirmed: true, version: 'hidden',
        next_action: 'deliver', repairable: false, verification_errors: [], checks: [
          { preset: 'unit', status: 'passed', errors: [] },
        ] } },
      handoff: { reason: 'NOT_CONNECTED', fault: true, applied: ['first'], completed: ['first'], files_changed: ['a.ts'] },
      delivery: { source: 'original', bytes: 6, body: 'hidden', sha256: 'internal-hash', host_received: true, displayed: false },
    },
  })
  const historical = await (await send('/tasks/' + delegation_id)).json()
  expect(historical).not.toHaveProperty('started_at')
  expect(historical).not.toHaveProperty('finished_at')
  store.audit({ delegation_id, kind: 'stage_started' })
  store.audit({ delegation_id, kind: 'delivery' })
  const detail = await (await send('/tasks/' + delegation_id)).json()
  expect(detail).toMatchObject({
    writer: false, tree_id: expect.any(String), web: { mode: 'chat', model: 'neon', thinking: 'high' }, files: ['a.ts'],
    started_at: detail.events[0].time, finished_at: detail.events[1].time,
    handoff: { reason: 'NOT_CONNECTED', fault: true, completed: ['first'], applied: ['first'] },
    upstream: { passed: ['smoke'], pending: 1 },
    delivery: { source: 'original', bytes: 6, host_received: true, displayed: false },
    verification: { attempt: 2, remaining: 2, checks: [{ preset: 'unit', status: 'passed' }] },
  })
  expect(detail.web).not.toHaveProperty('allow_chat_fallback')
  expect(detail.upstream.passed).toEqual(['smoke'])
  const overview = await (await send('/overview')).json()
  expect(overview.tasks[0]).toMatchObject({ started_at: detail.started_at, finished_at: detail.finished_at,
    tree_id: detail.tree_id, delivery: detail.delivery })
  expect(JSON.stringify([overview, detail])).not.toMatch(/hidden|internal-hash|private-|private details/)
})

it('counts completion on the service-local delivery day even when acknowledgement arrived after midnight', async t => {
  const { store, send, status } = await openApi(t)
  vi.useFakeTimers({ toFake: ['Date'] })
  t.onTestFinished(() => { vi.useRealTimers() })
  vi.setSystemTime(new Date(2026, 0, 12, 23, 59))
  const { binding_id } = store.bind({ identity: 'session', tree_id: 'e'.repeat(64) })
  const delegation_id = 'late-ack'
  const { record } = store.createDelegation({
    delegation_id, binding_id, caller: 'caller', signature: 'request', status: 'completed',
    data: {
      agent: 'pi', owner: 'developer', next_action: 'none', identity: 'session', authority: 'auth',
      session: 'private', workspace: 'sample', mode: 'readonly', request: { prompt: 'Read' }, progress: {},
    },
  })
  store.audit({ delegation_id, kind: 'delivery' })
  expect(status().today).toBe(1)
  vi.setSystemTime(new Date(2026, 0, 13, 0, 1))
  store.updateDelegation(delegation_id, record.version, { data: record.data })
  store.audit({ delegation_id, kind: 'host_receipt' })
  expect(status()).toMatchObject({ today: 0, completed: 1 })
  expect(await (await send('/overview')).json()).toMatchObject({
    today: 0, todayZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  })
})

it('registers only an actual discovered folder with no implied write access or agent linkage', async t => {
  const { config, dir, path, send } = await openApi(t)
  await mkdir(join(dir, 'projects', 'candidate'), { recursive: true })
  await writeFile(path, source + 'discovery:\n  trusted_roots: [./projects]\n  monorepo_globs: ["*"]\n')
  expect(await config.reload()).toBe(true)
  const { revision, candidates } = await (await send('/config')).json()
  expect(candidates).toMatchObject([{ root: join(dir, 'projects/candidate') }])
  const register = (name: string, value: string) => send('/config/apply', {
    revision, changes: [{ path: ['workspaces', name], value }],
  })
  expect((await register('existing', dir)).status).toBe(400)
  expect((await register('sample', candidates[0].root)).status).toBe(400)
  expect((await register('new-project', candidates[0].root)).status).toBe(200)
  expect(config.current.workspaces['new-project']).toMatchObject({ trusted: false,
    root: candidates[0].root, modes: ['readonly'], default_mode: 'readonly', presets: {} })
  expect(config.current.upstream_agents[0].workspaces).toEqual(['sample'])
  const result = await (await send('/config')).json()
  expect(result.candidates[0].id).toBe('new-project')
  const undo = await send('/config/restore', { revision: result.revision, id: result.backups[0].id })
  expect(undo.status).toBe(200)
  expect(config.current.workspaces['new-project']).toBeUndefined()
})

it('rescans approved project roots on request and reports effective template overrides without editing YAML', async t => {
  const yaml = source.replace('    adapter: pi', '    adapter: pi\n    templates: [approved]') + [
    'discovery:', '  trusted_roots: [./sample]', '  monorepo_globs: ["*"]', '  exclude: [ignored]',
    '  templates:', '    approved:', '      approved: true', '      match: [managed]',
    '      policy: {review: required, gatekeeper: {max_self_heal_retries: 0}}', '',
  ].join('\n')
  const { send, path, dir, config } = await openApi(t, yaml)
  for (const name of ['ignored', 'managed', 'candidate']) await mkdir(join(dir, 'sample', name))
  expect((await (await send('/config')).json()).candidates).toEqual([])
  const before = config.revision
  expect((await send('/config/rescan', { root: dir })).status).toBe(400)
  const result = await (await send('/config/rescan', {})).json()
  expect(result.candidates.map((c: {root:string}) => c.root)).toEqual(
    [join(dir, 'sample/candidate'), join(dir, 'sample/managed')])
  const key = result.candidates[1].id
  expect(result.autodiscovered).toEqual([key])
  expect(result.overrides[key]).toEqual(['review', 'gatekeeper.max_self_heal_retries'])
  expect(result.running.workspaces[key].review).toBe('required')
  expect(config.current.workspaces[key].gatekeeper.max_self_heal_retries).toBe(0)
  expect(config.current.upstream_agents[0].workspaces).toContain(key)
  expect(result.revision).not.toBe(before)
  expect((await send('/config/apply', { revision: result.revision, changes: [
    { path: ['workspaces', key, 'review'], value: 'off' },
  ] })).status).toBe(400)
  expect(await readFile(path, 'utf8')).toBe(yaml)
})

it('discovers newly eligible projects on delegation without reloading unrelated paths or rotating a live binding', async t => {
  const yaml = source.replace('    workspaces: [sample]', '    workspaces: []\n    templates: [approved]') + [
    'discovery:', '  trusted_roots: [./sample]', '  monorepo_globs: ["*"]', '  exclude: [managed-excluded]',
    '  templates:', '    approved: {approved: true, match: ["managed-*"]}', '',
  ].join('\n')
  let ready!: (id: string) => void
  const { send, engine, dir, config, path } = await openApi(t, yaml, {
    dispatch(wake) { ready(wake.binding_id) }, async probe() { return 'stopped' },
  })
  const dispatch = async (project: string, delegation_id: string) => {
    const dispatched = new Promise<string>(resolve => { ready = resolve })
    const result = engine.north({
      agent: 'pi', caller: 'user', session_id: 'shared', cwd: join(dir, 'sample', project), trigger: 'manual',
    }, 'delegate_turn', { prompt: 'Check the file', delegation_id })
    const id = await Promise.race([dispatched, result.then(() => { throw new Error('no dispatch') })])
    await send('/tasks/' + delegation_id + '/cancel', {})
    await result
    return id
  }
  const revision = config.revision
  await mkdir(join(dir, 'sample/managed-first/src'), { recursive: true })
  await mkdir(join(dir, 'sample/managed-excluded'))
  await mkdir(join(dir, 'sample/other'))
  await writeFile(path, yaml + '# externally edited\n')
  for (const name of ['managed-excluded', 'other']) {
    await expect(dispatch(name, name)).rejects.toMatchObject({ code: 'ROUTE_DENIED' })
    expect(config.revision).toBe(revision)
  }
  const original = await dispatch('managed-first/src', 'one')
  expect(config.current.upstream_agents[0].workspaces).toHaveLength(1)
  await mkdir(join(dir, 'sample/managed-next'))
  expect(await dispatch('managed-next', 'two')).not.toBe(original)
  expect(config.current.upstream_agents[0].workspaces).toHaveLength(2)
  expect(await dispatch('managed-first/src', 'three')).toBe(original)
})

it('restricts a bridge public origin to one canonical HTTPS site configured on the host', async t => {
  const bridge = { port: 8792, public_origin: 'https://example.com' }
  expect(parseConfig({ ...base, bridge }).bridge).toEqual(bridge)
  for (const public_origin of ['http://example.com', 'https://example.com/', 'https://secret@example.com',
    'https://example.com/mcp/id', 'https://example.com?q=mine', 'https://example.com#anchor', 'https://*.example.com']) {
    expect(() => parseConfig({ ...base, bridge: { ...bridge, public_origin } })).toThrow()
  }
  const { send } = await openApi(t)
  const { revision } = await (await send('/config')).json()
  const response = await send('/config/apply', {
    revision, changes: [{ path: ['bridge', 'public_origin'], value: bridge.public_origin }],
  })
  expect(response.status).toBe(400)
})

it('shows the public origin only to the signed-in administrator without claiming connectivity from config', async t => {
  const { send, status } = await openApi(t, source + 'bridge: { port: 8792, public_origin: https://gemux.example.com }\n')
  const { config } = await (await send('/config')).json()
  expect(config.bridge.public_origin).toBe('https://gemux.example.com')
  expect(JSON.stringify(status())).not.toContain('example.com')
  const { checks } = await (await send('/diagnostics')).json()
  expect(checks.find((c: { id: string }) => c.id === 'tunnel')).toMatchObject({
    detail: expect.stringContaining('https://gemux.example.com'), status: 'blocked',
  })
})

it('distinguishes configured dispatch, cold browser, human login and paused project eligibility', async t => {
  const { store, engine, config } = await openApi(t, source.replace('pause_new: false', 'pause_new: true'))
  const { createConsoleApi } = await import('../src/control/console.js')
  const api = createConsoleApi({
    store, engine, config,
    runtime: () => ({ web: true, executor: true, browserRunning: false, activeSlots: 0, tabs: 0, concurrency: 3 }),
  })
  expect(await (await api.request('/overview')).json()).toMatchObject({
    web: true, executor: true, paused: true, browserRunning: false, activeSlots: 0, tabs: 0, concurrency: 3,
  })
  const { checks } = await (await api.request('/diagnostics')).json()
  const check = (id: string) => checks.find((entry: {id: string}) => entry.id === id)
  expect(check('agents').status).toBe('off')
  expect(check('browser').status).toBe('off')
  expect(check('login').status).toBe('blocked')
  expect(check('delivery').status).toBe('off')
  expect(check('mention').detail).toContain('@gemux')
})

it('reports a native claim only from runtime evidence, keeping unknown and zero observed tabs distinct', async t => {
  const { store, engine, config } = await openApi(t)
  const { createConsoleApi } = await import('../src/control/console.js')
  const runtime: { web: boolean, primaryLinked?: boolean, tabs?: number } = { web: true }
  const api = createConsoleApi({ store, engine, config, runtime: () => runtime })
  const state = async () => (await api.request('/overview')).json()
  expect(await state()).not.toHaveProperty('primaryLinked')
  expect(await state()).not.toHaveProperty('tabs')
  runtime.primaryLinked = true
  runtime.tabs = 0
  expect(await state()).toMatchObject({ primaryLinked: true, tabs: 0 })
  const { checks } = await (await api.request('/diagnostics')).json()
  expect(checks).toContainEqual(expect.objectContaining({ id: 'login', status: 'ok' }))
  expect(checks).toContainEqual(expect.objectContaining({ id: 'browser', status: 'ok' }))
})

it('rejects mode, thinking and fallback edits at every scope before saving model-only overrides', async t => {
  const { send, config, path, store } = await openApi(t)
  const { revision } = await (await send('/config')).json()
  const identity = 'a'.repeat(64)
  const { binding_id } = store.bind({ identity, tree_id: 'b'.repeat(64) })
  store.createDelegation({
    binding_id, delegation_id: 'model-scope', caller: 'test', signature: 'sample', status: 'completed',
    data: {
      identity, agent: 'pi', workspace: 'sample', session: 'private', mode: 'readonly',
      request: { prompt: 'Inspect' }, owner: 'developer', authority: 'private-key', progress: {}, next_action: 'none',
    },
  })
  const project = { path: ['workspaces', 'sample', 'web', 'model'], value: 'carbon' }
  for (const scope of [['egolite'], ['workspaces', 'sample'], ['upstream_agents', 0], ['session_preferences', identity]]) {
    for (const [field, value] of [['mode', 'task'], ['mode', 'chat'], ['thinking', 'high'], ['thinking', 'default'],
      ['allow_chat_fallback', true], ['allow_chat_fallback', false]]) {
      const changes = [project, { path: [...scope, 'web', field], value }]
      for (const step of ['preview', 'apply']) {
        const bad = await send('/config/' + step, { revision, changes })
        expect(bad.status).toBe(400)
        expect(await bad.json()).toMatchObject({ error: 'UNSUPPORTED_EDIT' })
      }
    }
  }
  expect(await readFile(path, 'utf8')).toBe(source)
  const save = await send('/config/apply', {
    revision, changes: [project, { path: ['egolite', 'web', 'model'], value: 'hydrogen' }],
  })
  expect(save.status).toBe(200)
  const updated = await save.json()
  expect(updated.overrides.sample.filter((name: string) => name.startsWith('web.'))).toEqual(['web.model'])
  const inherit = await send('/config/apply', { revision: updated.revision, changes: [
    { path: project.path, value: null },
  ] })
  expect(inherit.status).toBe(200)
  expect((await inherit.json()).overrides.sample).not.toContain('web.model')
  expect(config.current.egolite.web).toEqual({ model: 'hydrogen' })
})

it('applies session overrides only to the matching next dispatch and restores per-field inheritance', async t => {
  let wake!: (value: unknown) => void
  const { engine, send, config, dir } = await openApi(t, source, {
    dispatch(_ticket, context) { wake(context?.preferences) },
    async resolveExecutor() { return undefined }, async probe() { return 'stopped' },
  })
  async function dispatch(session_id: string, delegation_id: string, web?: { model: 'auto' }) {
    const dispatched = new Promise(resolve => { wake = resolve })
    const job = engine.north({
      agent: 'pi', caller: 'test-caller', cwd: join(dir, 'sample'), session_id, trigger: 'manual',
    }, 'delegate_turn', { prompt: 'Read', delegation_id, web })
    const pref = await Promise.race([dispatched, job.then(() => { throw new Error('unexpected reply') })])
    expect((await send('/tasks/' + delegation_id + '/cancel', {})).status).toBe(200)
    await job
    return pref
  }
  expect(await dispatch('private-session', 'alpha')).toMatchObject({ mode: 'task', model: 'neon' })
  const initial = await (await send('/config')).json()
  expect(initial.sessions).toMatchObject([{ agent: 'pi', workspace: 'sample', id: expect.stringMatching(/^[a-f0-9]{64}$/) }])
  expect(JSON.stringify(initial)).not.toContain('private-session')
  const key = initial.sessions[0].id
  const apply = (changes: object[]) => send('/config/apply', { revision: config.revision, changes })
  const session = ['session_preferences', key, 'web']
  expect((await apply([{ path: ['session_preferences', '0'.repeat(64), 'web', 'model'], value: 'auto' }])).status).toBe(400)
  const saved = await (await apply([
    { path: ['egolite', 'web', 'model'], value: 'auto' },
    { path: ['workspaces', 'sample', 'web', 'model'], value: 'hydrogen' },
    { path: ['upstream_agents', 0, 'web', 'model'], value: 'carbon' },
    { path: [...session, 'model'], value: 'neon' },
  ])).json()
  expect(saved.agentOverrides.pi).toContain('web.model')
  expect(saved.sessionOverrides[key]).toContain('web.model')
  expect(saved.config.session_preferences[key].web.model).toBe('neon')
  expect(await dispatch('private-session', 'beta')).toEqual({ mode: 'task', model: 'neon' })
  expect(await dispatch('private-session', 'gamma', { model: 'auto' })).toMatchObject({ model: 'auto' })
  expect(await dispatch('different-session', 'delta')).toEqual({ mode: 'task', model: 'carbon' })
  const restored = await (await apply([{ path: [...session, 'model'], value: null }])).json()
  expect(restored.sessionOverrides[key]).toEqual([])
  expect(await dispatch('private-session', 'epsilon')).toEqual({ mode: 'task', model: 'carbon' })
})

it('refuses confidential inputs, command edits, unknown roots, invalid batches and modified backups', async t => {
  const { send, config, path, dir } = await openApi(t)
  const { revision } = await (await send('/config')).json()
  const pause = { path: ['server', 'pause_new'], value: true }
  for (const change of [
    { path: ['server', 'admin_token'], value: env.ADMIN },
    { path: ['workspaces', 'sample', 'root'], value: dir },
    { path: ['workspaces', 'sample', 'trusted'], value: true },
    { path: ['workspaces', 'sample', 'modes'], value: ['patch'] },
    { path: ['workspaces', 'sample', 'presets', 'cmd'], value: 'sh' },
    { path: ['upstream_agents', 0, 'token'], value: '${ADMIN}' },
    { path: ['upstream_agents', 0, 'policy_source'], value: 'host' },
    { path: ['upstream_agents', 0, 'workspaces'], value: ['unknown'] },
    { path: ['discovery', 'trusted_roots'], value: [dir] },
    { path: ['egolite', 'executable'], value: '/bin/sh' },
    { path: ['console', 'bind'], value: '10.0.1.2' },
    { path: ['server', 'max_self_heal_retries'], value: 4 },
    { path: ['server', 'notify'], value: '${ADMIN}' },
    { path: ['__proto__', 'bad'], value: 'pollution' },
    { path: ['server', 'pause_new'], value: false },
  ]) {
    const bad = await send('/config/apply', { revision, changes: [pause, change] })
    expect(bad.status).toBe(400)
    expect(await bad.text()).not.toContain(env.ADMIN)
    expect(config.current.server.pause_new).toBe(false)
  }
  expect(await readFile(path, 'utf8')).toBe(source)
  const result = await (await send('/config/apply', { revision, changes: [pause] })).json()
  const backup = result.backups[0].id
  const file = join(dir, '.gemux', 'gemux.yaml.' + backup + '.bak')
  await writeFile(file, source + '# changed\n')
  for (const id of [backup, '../../gemux.yaml', '\0']) {
    const restore = await send('/config/restore', { revision: result.revision, id })
    expect([400, 404]).toContain(restore.status)
    expect(config.current.server.pause_new).toBe(true)
  }
})

it('will not overwrite a changed file or accept a stale snapshot when environment references changed', async t => {
  const envFile = await realpath(await mkdtemp(join(tmpdir(), 'gemux-console-env-')))
  t.onTestFinished(() => rm(envFile, {recursive:true, force:true}))
  const file = join(envFile, '.env')
  await writeFile(file, 'PI=' + env.PI + '\n')
  const { config, path } = await fixture(t)
  const other = await ConfigManager.open(path, { envFile: file, env: { SOUTH: env.SOUTH, ADMIN: env.ADMIN } })
  t.onTestFinished(() => other.close())
  const change = [{ path: ['server', 'pause_new'], value: true }]
  await writeFile(file, 'PI=' + 'd'.repeat(40) + '\n')
  await expect(other.change(other.revision, change, false, () => null)).rejects.toMatchObject({ code: 'CONFIG_CONFLICT' })
  await writeFile(path, source + '# external edit\n')
  await expect(config.change(config.revision, change, false, () => null)).rejects.toMatchObject({ code: 'CONFIG_CONFLICT' })
  expect(await readFile(path, 'utf8')).toBe(source + '# external edit\n')
})

it('shows the known Google pause in authenticated diagnostics, never in aggregate public status', async t => {
  const { store, engine, config } = await openApi(t)
  const { createConsoleApi, publicStatus } = await import('../src/control/console.js')
  const options = { store, engine, config, runtime: () => ({ executor: false, blockReason: 'PAGE_UNUSUAL_TRAFFIC' as const }) }
  expect(publicStatus(options)).not.toHaveProperty('executorIssue')
  const api = createConsoleApi(options)
  const state = await (await api.request('/overview')).json()
  expect(state.executorIssue).toContain('异常流量')
  const { checks } = await (await api.request('/diagnostics')).json()
  expect(checks).toContainEqual(expect.objectContaining({ id:'executor', status:'blocked', detail:state.executorIssue }))
})

it('distinguishes configured remote access, current device connectivity and private network evidence', async t => {
  const { config, store, engine } = await openApi(t, source +
    'bridge: { port: 8791, private_origin: "https://dev.demo.ts.net:8443" }\n')
  const { createConsoleApi } = await import('../src/control/console.js')
  const network = vi.fn(async () => ({ state:'online' as const, version:'1.92.0', dnsName:'private.demo.ts.net', serve:true }))
  const app = createConsoleApi({config,store,engine,network})
  const view = async () => (await app.request('/overview')).json()
  expect((await view()).connections).toMatchObject({mode:'remote',network:{state:'unknown'}})
  await app.request('/hosts')
  const data = await view()
  expect(data.connections).toMatchObject({mode:'remote',network:{state:'online',serve:true},host:{online:false,paired:false}})
  expect(JSON.stringify(data)).not.toContain('private.demo.ts.net')
  expect(network).toHaveBeenCalledTimes(1)
  expect((await app.request('/device',{method:'POST',body:JSON.stringify({action:'approve'})})).status).toBeGreaterThanOrEqual(400)
})

it('requires a deliberate Host confirmation and keeps revocation available during interrupted work', async t => {
  const { config, store, engine, stateDir } = await openApi(t, source +
    'bridge: {port: 8791, private_origin: "https://dev.demo.ts.net:8443"}\n')
  const { createConsoleApi } = await import('../src/control/console.js')
  const { HostBridge } = await import('../src/browser/bridge.js')
  const { HostPairs } = await import('../src/browser/host-pairs.js')
  const { randomBytes } = await import('node:crypto')
  const pairs = await HostPairs.open(stateDir)
  const secret = () => randomBytes(32).toString('hex')
  const bridge = new HostBridge({token:secret(), pages:store.pages, pairs})
  const app = createConsoleApi({config, store, engine, bridge})
  const post = (record: object) => app.request('/device', {
    method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(record),
  })
  const candidate = {name:'computer', token:secret(), account:secret(), version:'0.2.0'}
  const {id} = pairs.offer('peer',candidate)
  const pending = await (await app.request('/overview')).json()
  expect(pending.connections.host.pending).toMatchObject([{id}])
  for (const value of [candidate.token,candidate.account]) expect(JSON.stringify(pending)).not.toContain(value)
  expect((await post({action:'approve',id,previous:null})).status).toBe(200)
  expect(pairs.keyFor('peer')).toBeUndefined()
  pairs.offer('peer',{...candidate,activate:true})
  expect(pairs.keyFor('peer')).toBe(candidate.token)
  const identity = secret()
  const { binding_id } = store.bind({identity, tree_id:'demo'})
  store.pages.save(binding_id,{pending:true,archived:false})
  expect((await post({action:'revoke',id})).status).toBe(200)
  expect(pairs.keyFor('peer')).toBeUndefined()
  expect(store.pages.load(binding_id)?.pending).toBe(true)
  expect((await post({action:'revoke',id})).status).toBe(400)
})

it('reports the configured private console without exposing credentials or claiming unobserved results', async t => {
  const { config, store, engine } = await openApi(t, source +
    'bridge: { port: 8791, private_origin: "https://dev.demo.ts.net:8443" }\n')
  const { createConsoleApi } = await import('../src/control/console.js')
  const report = await (await createConsoleApi({config,store,engine}).request('/deployment')).json()
  expect(report).toMatchObject({managementUrl:'https://dev.demo.ts.net:8443',remote:true,verified:false,received:0})
  expect(JSON.stringify(report)).not.toContain(config.current.server.admin_token)
  expect(JSON.stringify(report)).not.toContain(config.current.server.mcp_secret)
})

it('reports an online Host without advertising execution during user control', async t => {
  const { store, engine, config } = await openApi(t)
  const { createConsoleApi, publicStatus } = await import('../src/control/console.js')
  const { HostBridge } = await import('../src/browser/bridge.js')
  const bridge = new HostBridge({ token: env.SOUTH, pages: store.pages })
  Object.defineProperty(bridge, 'waitingForHandback', { value: true })
  const options = { store, engine, config, bridge, runtime: () => ({ web: false, executor: false }) }
  const api = createConsoleApi(options)
  const read = async (path: string) => (await api.request(path)).json()
  expect(publicStatus(options)).toMatchObject({ connected: false, waitingForHandback: true })
  expect(await read('/overview')).toMatchObject({
    executor: false, web: false, connections: { host: { online: true, waitingForHandback: true } },
  })
  const report = await read('/deployment')
  expect(report).toMatchObject({ hostOnline: true, waitingForHandback: true })
  expect(report.next).toContain('return_control_to_agent')
  expect(report.next).not.toContain('check_browser_host')
  const { checks } = await read('/diagnostics')
  for (const id of ['web','executor']) expect(checks).toContainEqual(expect.objectContaining({
    id, status: 'blocked', detail: expect.stringContaining('交还'),
  }))
})

it('uses the same measured topology for checks, overview and deployment, independent from account and execution', async t => {
  const { config, store, engine } = await openApi(t, source +
    'bridge: { port: 8791, private_origin: "https://dev.demo.ts.net:8443" }\n')
  const { createConsoleApi } = await import('../src/control/console.js')
  const { HostBridge } = await import('../src/browser/bridge.js')
  const { BridgeClient } = await import('../src/browser/bridge-client.js')
  const bridge = new HostBridge({token:env.SOUTH, pages:store.pages})
  const client = new BridgeClient({url:await bridge.listen({port:0}), token:env.SOUTH})
  t.onTestFinished(()=>bridge.close())
  const network = vi.fn(async () => ({state:'online' as const, serve:true}))
  const api = createConsoleApi({config,store,engine,bridge,network,
    runtime:()=>({web:bridge.connected,executor:bridge.connected})})
  const read = async (path: string) => (await api.request(path)).json()
  await client.heartbeat('login',{spaceName:'demo',browserVersion:'0.6.5.30'})
  const d = await read('/diagnostics')
  expect(d.connections.host).toMatchObject({online:true,state:'login',spaceName:'demo',browserVersion:'0.6.5.30'})
  expect(d.connections.host).not.toHaveProperty('accountVerifiedAt')
  expect(d.topology.browser).toContainEqual(expect.objectContaining({id:'google',status:'blocked'}))
  expect(d.topology.developer).toContainEqual(expect.objectContaining({id:'agent',status:'blocked'}))
  expect(d.topology.network).toContainEqual(expect.objectContaining({id:'route',status:'blocked'}))
  expect((await read('/overview')).topology).toEqual(d.topology)
  const report = await read('/deployment')
  expect(report.topology).toEqual(d.topology)
  expect(report.hostOnline).toBe(true)
  expect(report.next).not.toContain('check_browser_host')
  await read('/diagnostics')
  expect(network).toHaveBeenCalledTimes(3)
  const accountVerifiedAt=Date.now()
  await client.heartbeat('ready',{spaceName:'demo',accountVerifiedAt})
  await client.poll(7)
  const live = await read('/overview')
  expect(live.connections.host).toMatchObject({state:'ready',accountVerifiedAt,accountBound:true})
  expect(live.topology.browser).toContainEqual(expect.objectContaining({id:'google',status:'ok'}))
  expect(live.topology.gemini).toContainEqual(expect.objectContaining({id:'claim',status:'blocked'}))
  await client.heartbeat('handback',{spaceName:'demo',accountVerifiedAt})
  const controlled = await read('/overview')
  expect(controlled.connections.host).toMatchObject({state:'handback',online:true,accountVerifiedAt})
  expect(controlled.executor).toBe(false)
  expect(controlled.topology.browser).toContainEqual(expect.objectContaining({
    id:'google',status:'ok',detail:expect.stringContaining('接管前'),
  }))
  expect(controlled.topology.browser).toContainEqual(expect.objectContaining({id:'space',status:'ok'}))
  await client.heartbeat('handback',{spaceName:'demo'})
  const unknown = await read('/overview')
  expect(unknown.topology.browser).toContainEqual(expect.objectContaining({id:'google',status:'off'}))
  await client.heartbeat('account_mismatch',{spaceName:'demo',accountVerifiedAt})
  expect((await read('/overview')).topology.browser).toContainEqual(expect.objectContaining({
    id:'google',status:'blocked',detail:expect.stringContaining('不一致'),
  }))
})

it('tracks live Agent and Gemini MCP listeners independently from client installation', async t => {
  const {config,store,engine} = await openApi(t)
  const {listenMcp} = await import('../src/mcp/server.js')
  const {createConsoleApi} = await import('../src/control/console.js')
  const listeners = await listenMcp({config:()=>config.current,host:engine,testLoopback:true})
  t.onTestFinished(()=>listeners.close())
  const api = createConsoleApi({config,store,engine,runtime:()=>({
    northRunning:listeners.northRunning,southRunning:listeners.southRunning,
  })})
  const read = async () => (await (await api.request('/diagnostics')).json()).topology
  const running = await read()
  expect(running.developer).toContainEqual(expect.objectContaining({id:'mcp',status:'ok'}))
  expect(running.developer).toContainEqual(expect.objectContaining({id:'agent',status:'blocked'}))
  expect(running.gemini).toContainEqual(expect.objectContaining({id:'tools',status:'ok'}))
  await listeners.close()
  const stopped = await read()
  expect(stopped.developer).toContainEqual(expect.objectContaining({id:'mcp',status:'off'}))
  expect(stopped.gemini).toContainEqual(expect.objectContaining({id:'tools',status:'off'}))
})

it('manually rechecks HTTPS after a recent positive instead of serving the automatic probe cache', async t => {
  const {config,store,engine} = await openApi(t,source+'bridge: {port: 8791, public_origin: https://service.example.test}\n')
  const {TunnelHealth} = await import('../src/control/tunnel-health.js')
  const {createConsoleApi} = await import('../src/control/console.js')
  let reachable = true
  const tunnel = new TunnelHealth(config.current, async url => {
    if (reachable) tunnel.observe(url.pathname)
    return true
  })
  t.onTestFinished(()=>tunnel.close())
  const app = createConsoleApi({config,store,engine,tunnel})
  await tunnel.check()
  expect(tunnel.online).toBe(true)
  reachable = false
  const check = await (await app.request('/diagnostics')).json()
  expect(check.topology.gemini).toContainEqual(expect.objectContaining({id:'https',status:'blocked'}))
  expect(check.checks).toContainEqual(expect.objectContaining({id:'tunnel',status:'blocked'}))
})

it('separates catalog discovery, native claims, permissions and unbound device status', async t => {
  const { config, store, engine, stateDir } = await openApi(t, source +
    'bridge: {port: 8791, private_origin: "https://dev.demo.ts.net:8443"}\n')
  const { createConsoleApi } = await import('../src/control/console.js')
  const { HostBridge } = await import('../src/browser/bridge.js')
  const { HostPairs } = await import('../src/browser/host-pairs.js')
  const pairs = await HostPairs.open(stateDir)
  const bridge = new HostBridge({token:env.SOUTH, pages:store.pages, pairs})
  const candidate = { name:'mbp', version:'0.3.2', token:'1'.repeat(64), account:null }
  const { id } = pairs.offer('peer', candidate)
  bridge.changeDevice({action:'approve', id, previous:null})
  pairs.offer('peer', {...candidate,activate:true})
  const runtime = {primaryLinked:false, catalogServedAt:undefined as number | undefined}
  const api = createConsoleApi({config,store,engine,bridge,runtime:()=>runtime})
  const read = async (path = '/overview') => (await api.request(path)).json()
  const first = await read()
  expect(first.connections.host).toMatchObject({accountPending:true,accountBound:false})
  expect(first.topology.gemini.find((r:{id:string})=>r.id==='link').status).toBe('blocked')
  runtime.catalogServedAt = Date.now()
  const catalog = await read()
  expect(catalog.topology.gemini).toContainEqual(expect.objectContaining({id:'link',status:'ok'}))
  expect(catalog.topology.gemini).toContainEqual(expect.objectContaining({id:'claim',status:'blocked'}))
  expect(catalog.primaryLinked).toBe(false)
  pairs.bindAccount(candidate.token,'2'.repeat(64))
  runtime.primaryLinked=true
  runtime.catalogServedAt=undefined
  const active = await read()
  expect(active.connections.host).toMatchObject({accountPending:false,accountBound:true})
  expect(active.topology.gemini.slice(-2).every((r:{status:string})=>r.status==='ok')).toBe(true)
  expect(await read('/deployment')).toMatchObject({operationPermissions:'unverified',primaryLinked:true,verified:false})
})
