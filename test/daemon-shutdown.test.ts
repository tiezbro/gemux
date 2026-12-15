import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { startDaemon } from '../src/index.js'
import { Store } from '../src/store/repositories.js'

const south = 'a'.repeat(64)
const host = 'b'.repeat(32)
const admin = 'c'.repeat(32)

async function fixture(public_port?: number) {
  const dir = await mkdtemp(join(tmpdir(), 'shutdown-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'project')
  const stateDir = join(dir, 'state')
  const configPath = join(dir, 'config.yaml')
  const envFile = join(dir, 'gateway.env')
  await mkdir(root)
  await writeFile(configPath, JSON.stringify({
    server: { public_host: '127.0.0.1', public_port, mcp_secret: '${MCP_KEY}', admin_token: '${ADMIN_KEY}' },
    upstream_agents: [{ id: 'host', token: '${HOST_KEY}', workspaces: ['sample'] }],
    workspaces: { sample: {
      root, trusted: true, allowed_write_globs: ['change.txt', 'started.txt'],
      presets: { hold: { cmd: process.execPath, args: ['hold.mjs'], usage: ['verify'], timeout_sec: 30 } },
      gatekeeper: { verify_presets: ['hold'] },
    } },
  }))
  const rotate = (token: string, secret = south) => writeFile(envFile,
    'MCP_KEY=' + secret + '\nADMIN_KEY=' + token + '\nHOST_KEY=' + host + '\n', { mode: 0o600 })
  await rotate(admin)
  return { configPath, stateDir, envFile, rotate, root, dir }
}

async function expectFree(url: string) {
  const socket = createServer()
  socket.listen(Number(new URL(url).port), '127.0.0.1')
  await once(socket, 'listening')
  socket.close()
  await once(socket, 'close')
}

test('watches credentials, refuses unconnected work and releases both listeners and the store exactly once', async () => {
  const { configPath, stateDir, envFile, rotate } = await fixture()
  const signals = () => ['SIGINT', 'SIGTERM'].map(name => process.listenerCount(name))
  const before = signals()
  const daemon = await startDaemon({ configPath, stateDir, envFile, env: {}, testLoopback: true })
  onTestFinished(daemon.close)
  const health = async (token: string) => {
    const result = await fetch(new URL('/api/health', daemon.northUrl), {
      headers: { authorization: 'Bearer ' + token },
    })
    await result.arrayBuffer()
    return result.status
  }
  expect(await health(admin)).toBe(200)
  const previous = daemon.southUrl
  const replacement = 'd'.repeat(32)
  await rotate(replacement, 'e'.repeat(64))
  await vi.waitFor(async () => expect(await health(replacement)).toBe(200), { timeout: 3000 })
  expect(await health(admin)).toBe(401)
  expect((await fetch(previous)).status).toBe(404)
  expect((await fetch(daemon.southUrl)).status).toBe(401)
  await expect(daemon.engine.north({ agent: 'host', caller: 'host' }, 'delegate_turn', { prompt: 'Inspect' }))
    .rejects.toMatchObject({ code: 'NOT_CONNECTED' })
  expect(() => new Store(stateDir)).toThrow('STORE_IN_USE')
  await Promise.all([daemon.close(), daemon.close()])
  expect(signals()).toEqual(before)
  await expectFree(daemon.northUrl)
  await expectFree(daemon.southUrl)
  new Store(stateDir).close()
})

test('refuses to put the ledger in the workspace', async () => {
  const { configPath, envFile, root } = await fixture()
  await expect(startDaemon({
    configPath, envFile, env: {}, stateDir: join(root, 'private'), testLoopback: true,
  }).then(async daemon => { await daemon.close() })).rejects.toMatchObject({ code: 'UNSAFE_STATE_DIRECTORY' })
})

test('quarantines an unconfirmed operation before serving status and preserves its intent on close', async () => {
  const { configPath, stateDir, envFile } = await fixture()
  const delegation_id = 'interrupted'
  const prior = new Store(stateDir)
  const { binding_id } = prior.bind({ identity: 'session', tree_id: 'tree' })
  prior.createDelegation({
    delegation_id, binding_id, caller: 'host', signature: 'original', status: 'cancelled',
    data: { owner: 'developer', next_action: 'none', progress: {} },
  })
  const { record } = prior.issueTurn({
    delegation_id, role: 'developer', expires_at: Date.now() + 60_000,
    data: { binding_id, executor_hash: 'digest', claimed: true },
  })
  const intent = prior.beginOperation({
    delegation_id, stage_id: record.stage_id, operation_id: 'check', kind: 'scoped_exec', signature: 'preset',
  }).record
  prior.close()

  let dispatched = 0
  const daemon = await startDaemon({
    configPath, envFile, stateDir, env: {}, testLoopback: true,
    dispatcher: { dispatch() { dispatched++ } },
  })
  onTestFinished(daemon.close)
  const status = await fetch(new URL('/api/status/' + delegation_id, daemon.northUrl), {
    headers: { authorization: 'Bearer ' + admin },
  })
  expect(await status.json()).toMatchObject({ status: 'recovering', next_action: 'reconcile' })
  await daemon.close()
  expect(dispatched).toBe(0)
  const after = new Store(stateDir)
  try {
    expect(after.pending()).toEqual([intent])
  } finally {
    after.close()
  }
})

test('a failed bind releases daemon ownership without stopping a different listener', async () => {
  const owner = createServer()
  owner.listen(0, '127.0.0.1')
  await once(owner, 'listening')
  onTestFinished(async () => {
    owner.close()
    await once(owner, 'close')
  })
  const address = owner.address()
  if (!address || typeof address === 'string') throw new Error('No local address')
  const { configPath, envFile, stateDir } = await fixture(address.port)
  await expect(startDaemon({ configPath, envFile, env: {}, stateDir })).rejects.toMatchObject({
    code: 'EADDRINUSE',
  })
  expect(owner.listening).toBe(true)
  new Store(stateDir).close()
})

test('the development CLI provides usage and never echoes failed inputs or secrets', async () => {
  const { configPath, envFile, stateDir } = await fixture()
  const cli = (...args: string[]) => spawnSync(process.execPath,
    ['--import', 'tsx', 'scripts/cli.mjs', ...args],
    { encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 6000 })
  const help = cli('--help')
  expect(help.status).toBe(0)
  expect(help.stdout).toContain('--config FILE --state-dir DIR [--env-file FILE]')
  expect(help.stdout).toContain('--browser-check')
  const noBrowser = cli('--config', configPath, '--state-dir', stateDir, '--env-file', envFile, '--browser-check')
  expect(noBrowser.status).toBe(1)
  expect(noBrowser.stderr).toContain('BROWSER_CONFIG')
  await writeFile(configPath, 'server: { mcp_secret: ' + south + ' }')
  const failed = cli('--config', configPath, '--state-dir', stateDir, '--env-file', envFile)
  expect(failed.status).toBe(1)
  expect(failed.stderr).toContain('INVALID_ENV_REFERENCE')
  for (const value of [configPath, envFile, stateDir, admin, host, south]) {
    expect((failed.stdout + failed.stderr).includes(value)).toBe(false)
  }
}, 15000)

// Signal an isolated process, never the test worker. Only origins and safe
// outcomes cross IPC. The dispatcher retains both live credentials in memory.
const activeDaemon = `
  import { startDaemon } from './src/index.ts'
  const [, configPath, stateDir, envFile] = process.argv
  const actor = { agent: 'host', caller: 'author', session_id: 'example', workspace: 'sample' }
  const dispatcher = {
    async dispatch({ executor, turn_id }) {
      await engine.south(executor, 'claim_turn', { turn_id })
      await engine.south(executor, 'safe_patch', {
        turn_id, operation_id: 'prepare', plan_version: 1, step_id: 'edit',
        edits: [{ path: 'started.txt', create: true, old_str: '', new_str: 'Ready' }],
      })
      await engine.south(executor, 'submit_turn', {
        turn_id, operation_id: 'verify', action: 'verify',
      })
    },
    async stop({ executor, turn_id }) {
      const reject = request => request.then(() => 'ACCEPTED', error => error.code)
      const north = await reject(engine.north(actor, 'delegate_turn', { prompt: 'Too late' }))
      const south = await reject(engine.south(executor, 'safe_patch', {
        turn_id, operation_id: 'late', plan_version: 1, step_id: 'edit',
        edits: [{ path: 'change.txt', create: true, old_str: '', new_str: 'Too late' }],
      }))
      process.send({ north, south })
    },
    async probe() { return 'stopped' },
  }
  const { engine, northUrl, southUrl } = await startDaemon({
    configPath, stateDir, envFile, testLoopback: true, dispatcher,
  })
  process.send({ origins: [new URL(northUrl).origin, new URL(southUrl).origin] })
  await engine.north(actor, 'delegate_turn', {
    delegation_id: 'running', prompt: 'Check the project', mode: 'patch',
    plan: { version: 1, steps: [{ id: 'edit', description: 'Create a file', paths: ['started.txt'] }] },
  })
`

test.each(['SIGTERM', 'SIGINT'] as const)('%s drains a running verification and preserves its receipt', async signal => {
  const { root, dir, envFile, stateDir, configPath } = await fixture()
  await writeFile(join(root, 'hold.mjs'), `
    import { writeFileSync } from 'node:fs'
    writeFileSync('../worker.pid', String(process.pid))
    setTimeout(() => { process.exitCode = 1 }, 30000)
  `)
  const flags = process.execArgv.filter(flag => flag === '--experimental-sqlite')
  const child = spawn(process.execPath, [
    ...flags, '--import', 'tsx', '--input-type=module', '-e', activeDaemon, configPath, stateDir, envFile,
  ], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: { PATH: process.env.PATH } })
  const closed = once(child, 'close')
  onTestFinished(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    await closed
  })
  const messages: unknown[] = []
  let origins: string[] = []
  child.on('message', message => {
    if (message && typeof message === 'object' && 'origins' in message && Array.isArray(message.origins)) {
      origins = message.origins
    } else messages.push(message)
  })
  const worker = await vi.waitFor(async () => {
    const pid = Number(await readFile(join(dir, 'worker.pid'), 'utf8').catch(() => ''))
    expect(pid).toBeGreaterThan(1)
    return pid
  }, { timeout: 6000 })
  expect(process.kill(worker, 0)).toBe(true)
  expect(child.kill(signal)).toBe(true)
  expect(await closed).toEqual([0, null])
  expect(messages).toContainEqual({ north: 'CANCELLED', south: 'CANCELLED' })
  expect(origins).toHaveLength(2)
  for (const url of origins) await expectFree(url)
  expect(() => process.kill(worker, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
  expect(await readFile(join(root, 'started.txt'), 'utf8')).toBe('Ready')
  await expect(readFile(join(root, 'change.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  const store = new Store(stateDir)
  try {
    expect(store.delegation('running')).toMatchObject({ writer: false, status: 'cancelled' })
    expect(store.turns('running')).toMatchObject([{ revoked: true }])
    expect(store.operation('running', 'verify')).toMatchObject({
      finished: true, result: { reply: {
        accepted: false, cleanup_confirmed: true,
        checks: [{ execution: { started: true, reason: 'cancelled' } }],
      } },
    })
  } finally {
    store.close()
  }
}, 15000)

test('a web runtime cannot open an arbitrary user profile, accept a raw CDP attachment, or start a missing executable', async () => {
  const { configPath, stateDir, envFile, root } = await fixture()
  const config = JSON.parse(await readFile(configPath, 'utf8'))
  const options = { configPath, stateDir, envFile, testLoopback: true, env: { BROWSER_ACCOUNT: 'owner@example.invalid' } }
  const base = {
    launch: 'start', executable: '/unavailable/example', account: '${BROWSER_ACCOUNT}',
    selectors: { editor: '#editor', account: '#account' },
  }
  const check = async (egolite: object, code: string) => {
    await writeFile(configPath, JSON.stringify({ ...config, egolite }))
    const opened = startDaemon(options)
    opened.then(server => server.close(), () => undefined)
    await expect(opened).rejects.toMatchObject({ code })
  }
  await check({ ...base, profile: root }, 'INVALID_CONFIG')
  await check({ ...base, profile: '../personal' }, 'INVALID_CONFIG')
  await check({ ...base, profile: 'dedicated' }, 'BROWSER_START_FAILED')
  await check({ launch: 'attach' }, 'UNSAFE_ATTACH')
})
