import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { expect, onTestFinished, test, vi } from 'vitest'
import { startDaemon, type SouthInputs, type Wake } from '../src/index.js'
import { Store } from '../src/store/repositories.js'
import { deliveryHost } from './helpers/delivery-host.js'

const path = 'answer.mjs'
const prompt = 'Return the correct answer'
const delegation_id = 'answer'
const source = (n: number) => 'export default ' + n + '\n'
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

// The trusted runner records every actual invocation outside the input tree.
const suite = `
  import assert from 'node:assert/strict'
  import { appendFileSync } from 'node:fs'
  import answer from './answer.mjs'
  appendFileSync('../checks.log', answer + '\\n')
  const assertions = []
  try { assert.equal(answer, 42) } catch {
    assertions.push({
      file: 'answer.mjs', line: 1, column: 16,
      message: 'Expected 42. Bearer synthetic-diagnostic-marker',
    })
    process.exitCode = 1
  }
  console.log(JSON.stringify({
    run_id: process.env.GEMUX_RUN_ID, passed: 1 - assertions.length,
    failed: assertions.length, skipped: 0, assertions,
  }))
`

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'gatekeeper-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'project')
  const stateDir = join(dir, 'state')
  const configPath = join(dir, 'config.yaml')
  const file = join(root, path)
  const checks = join(dir, 'checks.log')
  await mkdir(root)
  await writeFile(file, source(40))
  await writeFile(join(root, 'check.mjs'), suite)
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: root, stdio: 'pipe',
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  })
  git('init', '-q')
  git('add', '--', path, 'check.mjs')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Seed fixture')
  await writeFile(configPath, JSON.stringify({
    server: { public_host: '127.0.0.1', mcp_secret: '${SOUTH}', admin_token: '${ADMIN}' },
    upstream_agents: [{ id: 'host', token: '${HOST}', workspaces: ['sample'] }],
    workspaces: { sample: {
      root, default_mode: 'patch', trusted: true, allowed_write_globs: [path],
      presets: { assertions: { cmd: process.execPath, args: ['check.mjs'], kind: 'test', usage: ['verify'] } },
      gatekeeper: { verify_presets: ['assertions'] },
    } },
  }))
  const env = { SOUTH: 'a'.repeat(64), ADMIN: 'b'.repeat(32), HOST: 'c'.repeat(32) }
  const wakes: Wake[] = []
  const daemon = await startDaemon({
    configPath, env, stateDir, testLoopback: true,
    resolveHost: agent => ({ agent, caller: 'author', session_id: 'conversation', cwd: root }),
    dispatcher: { dispatch(wake) { wakes.push(wake) } },
  })
  onTestFinished(daemon.close)
  return { daemon, wakes, stateDir, file, checks, git, token: env.HOST }
}

async function connect(url: string, token: string, client = new Client({ name: 'acceptance', version: '1' })) {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: 'Bearer ' + token } },
  })
  onTestFinished(() => client.close())
  await client.connect(transport)
  expect(transport.protocolVersion).toBe('2025-11-25')
  return client
}

async function call(client: Client, name: string, args: Record<string, unknown>, error?: string) {
  const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }))
  const data = result.structuredContent!
  if (error) expect(data.code).toBe(error)
  else expect(data.code).toBeUndefined()
  expect(result.isError).toBe(!!error)
  return data
}

test('one developer repairs a failed assertion and delivers the verified Git change exactly once', async () => {
  const { daemon, wakes, stateDir, file, checks, git, token } = await fixture()
  const host = deliveryHost()
  const north = await connect(daemon.northUrl, token, host.client)
  expect((await north.listTools()).tools).toHaveLength(3)
  const start = { delegation_id, prompt, action: 'start' }
  const resume = { delegation_id, action: 'resume' }
  const sdkReply = vi.fn((result: Record<string, unknown>) => ({ result, ...host.receive(result) }))
  const delivery = call(north, 'delegate_turn', start).then(sdkReply)
  // A failing intermediate assertion may close the socket while the caller is waiting.
  delivery.catch(() => {})
  await vi.waitFor(() => expect(wakes.length).toBe(1), { timeout: 5000, interval: 10 })
  const { turn_id, executor, binding_id } = wakes[0]
  expect(await call(north, 'delegate_turn', start)).toMatchObject({ delegation_id, binding_id, status: 'active' })
  expect(sdkReply).not.toHaveBeenCalled()

  const south = await connect(daemon.southUrl, executor)
  expect((await south.listTools()).tools).toHaveLength(9)
  const actions: string[] = []
  const submit = (input: Omit<SouthInputs['submit_turn'], 'turn_id'>) => {
    actions.push(input.action)
    return call(south, 'submit_turn', { turn_id, ...input })
  }
  const read = async (value: number) => {
    const { items } = await call(south, 'batch_read', { turn_id, items: [{ path }] })
    expect(items).toMatchObject([{ path, text: source(value), sha256: 'sha256:' + digest(source(value)).slice(0, 16) }])
    return (items as { sha256: string }[])[0].sha256
  }
  const patch = (operation_id: string, step_id: string, expected_sha256: string, n: number) => ({
    operation_id, step_id, turn_id, plan_version: 1,
    edits: [{ path, expected_sha256, old_str: String(n), new_str: String(n + 1) }],
  })

  expect(await call(south, 'claim_turn', { turn_id })).toMatchObject({
    prompt, role: 'developer', mode: 'patch', verify_presets: ['assertions'],
    snapshot: { tree: [path, 'check.mjs'] },
  })
  const original = await read(40)
  const plan = { version: 1, steps: [
    { id: 'edit', description: 'Adjust answer', paths: [path] },
    { id: 'repair', description: 'Correct failed assertions', paths: [path], depends_on: ['edit'] },
  ] }
  expect(await submit({ operation_id: 'plan', action: 'plan', plan }))
    .toMatchObject({ plan_version: 1, plan, completed: [] })
  expect(await readFile(file, 'utf8')).toBe(source(40))
  await expect(readFile(checks)).rejects.toMatchObject({ code: 'ENOENT' })

  const first = patch('first', 'edit', original, 40)
  const committed = await call(south, 'safe_patch', first)
  expect(committed).toMatchObject({ changed: [path], snapshot_id: expect.any(String) })
  expect(await call(south, 'safe_patch', first)).toEqual(committed)
  expect(await readFile(file, 'utf8')).toBe(source(41))
  const failure = await submit({ operation_id: 'red', action: 'verify' })
  expect(JSON.stringify(failure).includes('synthetic-diagnostic-marker')).toBe(false)
  expect(failure).toMatchObject({
    accepted: false, round: 1, remaining: 3, repairable: true, next_action: 'repair',
    verification_errors: [{
      code: 'ASSERTION_FAILED', category: 'code', preset: 'assertions', file: path,
      line: 1, column: 16, reason: expect.stringContaining('Expected 42'),
    }],
  })
  expect(await readFile(checks, 'utf8')).toBe('41\n')
  expect(await call(north, 'delegate_turn', resume)).toMatchObject({ status: 'active' })
  expect(sdkReply).not.toHaveBeenCalled()
  await call(south, 'safe_patch', patch('stale', 'repair', original, 41), 'CAS_CONFLICT')
  expect(await readFile(file, 'utf8')).toBe(source(41))
  const fixed = await call(south, 'safe_patch', patch('fix', 'repair', await read(41), 41))
  expect(fixed.snapshot_id).not.toEqual(committed.snapshot_id)
  const last = await read(42)
  const passed = await submit({ operation_id: 'green', action: 'verify' })
  expect(passed).toMatchObject({ accepted: true, verification_errors: [], round: 2, remaining: 2, next_action: 'deliver' })
  expect(passed.version).not.toBe(failure.version)
  await call(south, 'safe_patch', patch('frozen', 'repair', last, 42), 'DELIVERY_ONLY')
  expect(await readFile(file, 'utf8')).toBe(source(42))
  expect(await call(north, 'delegate_turn', resume)).toMatchObject({
    status: 'active', verification: { accepted: true, round: 2 },
  })
  expect(sdkReply).not.toHaveBeenCalled()

  expect(host.receive).not.toHaveBeenCalled()
  expect(host.display).not.toHaveBeenCalled()
  const body = 'Corrected the answer to 42. ✓\n'
  const report = await submit({ operation_id: 'deliver', action: 'deliver', body })
  expect(report).toMatchObject({
    version: passed.version, body, files_changed: [path], diff_stat: { added: 1, deleted: 1 },
  })
  const { result, received, displayed } = await delivery
  const fingerprint = { sha256: digest(body), bytes: Buffer.byteLength(body) }
  expect(result).toMatchObject({
    delegation_id, binding_id, status: 'completed', result: report,
    delivery: { source: 'original', body, ...fingerprint, host_received: false, displayed: false },
    verification: { accepted: true, version: passed.version, round: 2 },
  })
  expect(received).toEqual({ delegation_id, message_id: expect.any(String), ...fingerprint })
  expect(displayed).toEqual(received)
  expect(await call(north, 'delegate_turn', resume)).toEqual(result)
  expect(await call(north, 'delegate_turn', start)).toEqual(result)
  expect(actions).toEqual(['plan', 'verify', 'verify', 'deliver'])
  expect(sdkReply).toHaveBeenCalledTimes(1)
  expect(host.receive).toHaveBeenCalledTimes(1)
  expect(host.display).toHaveBeenCalledExactlyOnceWith(body)
  expect(wakes.length).toBe(1)
  expect(await readFile(checks, 'utf8')).toBe('41\n42\n')
  expect(git('diff', '--name-only').toString()).toBe(path + '\n')
  await Promise.all([north.close(), south.close()])
  await daemon.close()
  expect(host.provider).not.toHaveBeenCalled()

  const store = new Store(stateDir)
  try {
    expect(store.delegations().length).toBe(1)
    expect(store.delegation(delegation_id)?.data).toMatchObject({ progress: { plan }, delivery: { body } })
    expect(store.turns(delegation_id)).toMatchObject([{ revoked: true }])
    expect(store.snapshots(delegation_id)).toMatchObject([
      { snapshot_id: committed.snapshot_id, status: 'committed' },
      { snapshot_id: fixed.snapshot_id, status: 'committed' },
    ])
    const events = store.events(delegation_id)
    expect(events.filter(item => item.kind === 'submit_turn' && item.phase === 'result'))
      .toHaveLength(4)
    expect(events.filter(item => item.kind === 'delivery'))
      .toMatchObject([{ delegation_id, data: { source: 'original', ...fingerprint } }])
    expect(store.pending()).toHaveLength(0)
  } finally {
    store.close()
  }
}, 20000)
