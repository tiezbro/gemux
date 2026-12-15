// node --import tsx scripts/acceptance/settings.mjs [private-output-directory]
// No external workspace, browser profile, user service, connector or provider is touched.
// Real loopback console, configuration, SQLite ledger, engine, MCP and browser bridge.
// A protocol client consumes test jobs in place of a Google account.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { parse, stringify } from 'yaml'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Store } from '../../src/store/repositories.ts'
import { Engine } from '../../src/core/engine.ts'
import { ConfigManager } from '../../src/config/manager.ts'
import { BridgeClient } from '../../src/browser/bridge-client.ts'
import { HostBridge } from '../../src/browser/bridge.ts'
import { configuredBridge } from '../../src/hosts/bridge-key.ts'
import { startConsole } from '../../src/control-web/index.ts'
import { listenMcp } from '../../src/mcp/server.ts'
import { createPiNorth } from '../../src/hosts/pi-client.ts'

const base = await realpath(await mkdtemp(join(tmpdir(), 'gemux-settings-')))
const root = join(base, 'projects')
const workspace = join(root, 'sample')
const path = join(base, 'gemux.yaml')
const stateDir = join(base, 'state')
const out = process.argv[2]
const secret = () => randomBytes(32).toString('hex')
const env = { ADMIN: secret(), SOUTH: secret(), NATIVE: secret() }
let consolePassword
const matrix = []
const at = (obj, keys) => keys.reduce((o, k) => o?.[k], obj)
const yaml = () => readFile(path, 'utf8')
const compact = value => JSON.parse(JSON.stringify(value).replaceAll(base, '<temp>'))

async function port() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const number = server.address().port
  server.close()
  await once(server, 'close')
  return number
}

async function setup() {
  for (const name of ['sample', 'second', 'candidate-one', 'candidate-two']) await mkdir(join(root, name), { recursive: true })
  await writeFile(join(workspace, 'probe.txt'), '10')
  const data = await port()
  let paired
  do { paired = await port() } while (paired === data)
  await writeFile(path, stringify({
    server: { public_host: '127.0.0.1', public_port: data, admin_token: '${ADMIN}', mcp_secret: '${SOUTH}' },
    bridge: { port: paired },
    upstream_agents: [{ id: 'sample', token: '${NATIVE}', type: 'native', adapter: 'pi',
      trusted_roots: [root], workspaces: ['sample'], modes: ['readonly', 'patch'] }],
    workspaces: {
      sample: { root: workspace, trusted: true, modes: ['readonly', 'patch'], allowed_write_globs: ['probe.txt'],
        presets: {
          verify: { cmd: 'gemux:assert', kind: 'test', usage: ['verify'], inputs: ['probe.txt'] },
          build: { cmd: 'gemux:assert', kind: 'test', usage: ['verify'], inputs: ['probe.txt'], depends_on: ['verify'] },
        },
        gatekeeper: { verify_presets: ['verify'] } },
      second: { root: join(root, 'second') },
    },
    discovery: { trusted_roots: [root], monorepo_globs: ['candidate-*'] },
  }), { mode: 0o600 })
}

async function start() {
  const config = await ConfigManager.open(path, { stateDir, env })
  const store = new Store(stateDir)
  const options = await configuredBridge(stateDir, config.current)
  const bridge = new HostBridge({ ...options, pages: store.pages, checks: [{
    root: workspace, paths: ['probe.txt'], check(files) {
      return Number(files['probe.txt']) % 2 === 0 ? { passed: 1, assertions: [] }
        : { passed: 0, assertions: [{ file: 'probe.txt', line: 1, column: 1, message: 'Expected even' }] }
    },
  }] })
  const engine = new Engine({ config, store, dispatcher: bridge, protected_paths: [path, stateDir] })
  const web = await startConsole({ stateDir, config, store, engine })
  const peers = await listenMcp({
    config: () => config.current, host: engine, console: web, nativeCall: engine.nativeSouth.bind(engine),
    testLoopback: { data: config.current.server.public_port, control: 0 },
  })
  const paired = new BridgeClient({ token: options.token, url: await bridge.listen(options) })
  assert.equal(await paired.poll(7), null)
  const north = createPiNorth({ agent: 'sample', token: env.NATIVE, testLoopbackUrl: peers.northUrl })
  const native = new Client({ name: 'settings-check', version: '1' })
  const link = new StreamableHTTPClientTransport(new URL(peers.southUrl))
  await native.connect(link)
  const origin = new URL(peers.northUrl).origin
  const api = origin + '/console-api/'
  assert.equal((await fetch(api + 'config')).status, 401)
  const password = consolePassword ?? (await readFile(join(stateDir, 'console-login'), 'utf8')).trim()
  let login = await fetch(api + 'login', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password }),
  })
  assert.equal(login.status, 200)
  if (!consolePassword) {
    consolePassword = secret()
    login = await fetch(api + 'login', {
      method: 'POST', headers: { origin, 'content-type': 'application/json',
        cookie: login.headers.get('set-cookie').split(';')[0], 'x-gemux-csrf': (await login.json()).csrf },
      body: JSON.stringify({ action: 'change-password', newPassword: consolePassword }),
    })
  }
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie').split(';')[0]
  const csrf = (await login.json()).csrf
  async function request(route, input, expected = 200) {
    const res = await fetch(api + route, { headers: { 'content-type': 'application/json', 'x-gemux-csrf': csrf, cookie, origin },
      method: input ? 'POST' : 'GET', body: input && JSON.stringify(input) })
    const data = await res.json()
    assert.equal(res.status, expected, route + ' ' + (data.error ?? data.code ?? res.status))
    assert(!Object.values(env).some(key => JSON.stringify(data).includes(key)))
    return data
  }
  async function dispatch(session = 'stable', mode = 'readonly', web, trigger = 'manual') {
    const id = randomUUID()
    const actor = { caller: 'settings', agent: 'sample', session_id: session, cwd: workspace, trigger,
      delegation_id: id, modes: ['readonly', 'patch'] }
    const sent = Date.now()
    const pending = north.north(actor, 'delegate_turn', { delegation_id: id, prompt: 'Check settings', mode, web })
    let job
    for (let i = 0; i < 100 && !job; i++) {
      job = await Promise.race([paired.poll(7), pending.then(() => { throw Error('Unexpected early reply') })])
      if (!job) await sleep(12)
    }
    assert(job && job.delegation_id === id, 'No matching bridge dispatch')
    const page = randomUUID()
    await paired.arm(job, page)
    await paired.confirm(job, page, job.chatId || randomUUID())
    const tool = async (name, args) => {
      const result = await native.callTool({ name, arguments: { ...args, turn_id: job.turn_id } })
      assert(!result.isError, name + ' ' + result.structuredContent?.code)
      return result.structuredContent
    }
    const claim = await tool('claim_turn', {})
    const submit = (action, args) => tool('submit_turn', { action, operation_id: randomUUID(), ...args })
    async function finish() {
      await submit('deliver', { body: 'ok' })
      assert.equal((await pending).status, 'completed')
    }
    return { claim, job, sent, tool, submit, pending, finish }
  }
  return { config, bridge, request, dispatch, port: Number(new URL(peers.southUrl).port),
    async close() {
      await link.terminateSession().catch(() => {})
      await native.close()
      await peers.close()
      await web.close()
      await engine.close()
      await bridge.close()
      store.close()
      config.close()
    } }
}


let live
const server = ['server']
const browser = ['egolite']
const agent = ['upstream_agents', 0]
const ws = ['workspaces', 'sample']
const discovery = ['discovery']
const prepare = async (changes, revision) => live.request('config/preview', { changes, revision })
const apply = async changes => live.request('config/apply', { changes, revision: (await live.request('config')).revision })

// Write through the authenticated endpoint, compare against the YAML file and the current
// runtime independently, and undo through a real backup rather than resetting an object.
async function exercise(keys, value, invalid, effect, verify, restart = false) {
  const label = keys.map(k => typeof k === 'string' && /^[a-f0-9]{64}$/.test(k) ? '<session>' : k).join('.')
  const before = await yaml()
  const { revision, running } = await live.request('config')
  const changes = [{ path: keys, value }]
  await live.request('config/apply', { revision, changes: [{ path: keys, value: invalid }] }, 400)
  const preview = await prepare(changes, revision)
  assert.equal(await yaml(), before)
  assert.equal(preview.pendingRestart, restart)
  assert.equal(preview.changes.length, 1, label)
  assert.deepEqual(preview.changes[0].path, keys)
  assert.equal(preview.changes[0].restart, restart)
  const saved = await apply(changes)
  const written = parse(await yaml())
  assert.deepEqual(at(written, keys), value)
  assert.deepEqual(at(saved.config, keys), value)
  assert.deepEqual(at(saved.running, keys), restart ? at(running, keys) : value)
  assert.equal(saved.pendingRestart, restart)
  assert.notEqual(saved.revision, revision)
  assert.deepEqual((await live.request('config')).running, saved.running)
  const backup = saved.backups.find(b => !previousBackups.has(b.id))
  assert(backup)
  previousBackups.add(backup.id)
  if (restart) {
    assert(saved.pendingPaths.some(p => JSON.stringify(p) === JSON.stringify(keys)))
    await live.close()
    live = await start()
    const fresh = await live.request('config')
    assert(!fresh.pendingRestart)
    assert.deepEqual(at(fresh.running, keys), value)
  }
  await verify?.(value)
  const undo = { revision: saved.revision, id: backup.id }
  await live.request('config/restore', { ...undo, preview: true })
  assert.deepEqual(at(parse(await yaml()), keys), value)
  const restored = await live.request('config/restore', undo)
  for (const b of restored.backups) previousBackups.add(b.id)
  assert.equal(await yaml(), before)
  if (restart) {
    await live.close()
    live = await start()
  }
  assert.deepEqual((await live.request('config')).running, running)
  matrix.push({ field: label, testedValue: compact(value), invalidRejected: true, previewReadOnly: true,
    coverage: label === 'server.app_mention' || label.includes('.web.') ? 'bridge-request'
      : ['egolite.quiet', 'egolite.lifecycle'].includes(label) ? 'built-in-only'
      : ['server.notify', 'server.appearance'].includes(label) ? 'client-readback' : 'local-runtime',
    saved: true, reloaded: true, restart, restored: true, effect })
}
const previousBackups = new Set()
const permission = (trigger = 'manual') => {
  const lease = live.config.lease('sample', 'sample', 'readonly', workspace, trigger)
  lease.assertActive('dispatch')
  lease.close()
}

async function policies(session) {
  for (const prefix of [server, ws, agent]) {
    await exercise([...prefix, 'enabled'], false, 'yes', '停用后拒绝派单', () => {
      assert.throws(permission, { code: 'CONFIG_FORBIDDEN' })
    })
    await exercise([...prefix, 'delegation'], 'off', 'yes', '关闭委派后拒绝手动和自动派单', () => {
      for (const trigger of ['manual', 'auto']) assert.throws(() => permission(trigger), { code: 'CONFIG_FORBIDDEN' })
    })
    const lease = live.config.lease('sample', 'sample', 'readonly', workspace)
    await exercise([...prefix, 'pause_new'], true, 'yes', '暂停新委派，在途仍可读取', () => {
      assert.throws(permission, { code: 'CONFIG_PAUSED' })
      lease.assertActive('read')
    })
    lease.close()
  }
  await exercise([...agent, 'workspaces'], ['second'], ['ghost'], '解除关联的项目不能再申请授权', () => {
    assert.throws(permission, { code: 'CONFIG_FORBIDDEN' })
  })
  for (const prefix of [browser, ws, agent, ['session_preferences', session]]) {
    const before = await yaml()
    const { revision } = await live.request('config')
    for (const [key, value] of [['mode', 'task'], ['mode', 'chat'], ['thinking', 'high'], ['thinking', 'default'],
      ['allow_chat_fallback', true], ['allow_chat_fallback', false]]) {
      const changes = [{ path: [...prefix, 'web', key], value }]
      await live.request('config/apply', { changes, revision }, 400)
    }
    assert.equal(await yaml(), before)
    await exercise([...prefix, 'web', 'model'], 'carbon', 'bad', 'Task 模型送达桥接请求，未调用外部模型', async () => {
      const actual = await live.dispatch()
      assert.deepEqual(actual.job.preferences, { mode: 'task', model: 'carbon' })
      await actual.finish()
    })
  }
  await exercise([...server, 'app_mention'], '@Test App', '@bad  name', '实际派单中使用已保存的完整提及名', async () => {
    const d = await live.dispatch()
    assert.equal(d.job.appMention, '@Test App')
    await d.finish()
  })
  for (const prefix of [server, ws]) {
    await exercise([...prefix, 'review'], 'required', 'yes', '原生领取带有实际合并的审计要求', async () => {
      const d = await live.dispatch()
      assert.equal(d.claim.review, 'required')
      await d.finish()
    })
    const retries = prefix === server ? [...server, 'max_self_heal_retries'] : [...ws, 'gatekeeper', 'max_self_heal_retries']
    await exercise(retries, 1, 4, '首次固定断言失败后剩余 1 次，修复通过后剩余 0 次', async () => {
      const start = Number(await readFile(join(workspace, 'probe.txt'), 'utf8'))
      await patch(String(start), String(start + 2), true)
    })
  }
  await exercise([...ws, 'turn_timeout_sec'], 60, 0, '派单与领取携带同一执行期限', async () => {
    const d = await live.dispatch()
    assert(d.job.deadline >= d.sent + 60000 && d.job.deadline <= Date.now() + 60000)
    assert.equal(d.job.deadline, d.claim.deadline)
    await d.finish()
  })
  await exercise([...ws, 'gatekeeper', 'verify_presets'], [], ['build'], '空验收清单撤去补丁资格', async () => {
    const d = await live.dispatch('gate', 'patch')
    assert.equal(d.claim.capabilities.verification, 'unavailable')
    assert(!d.claim.capabilities.tools.includes('safe_patch'))
    await d.submit('fail', { reason: 'TEST_COMPLETE' })
    await d.pending
  })
  await exercise([...ws, 'snapshot_retention'], 1, 0, '保留最近一次已完成的补丁快照', async () => {
    const start = Number(await readFile(join(workspace, 'probe.txt'), 'utf8'))
    await patch(String(start), String(start + 2))
    await patch(String(start + 2), String(start + 4))
    assert.equal((await readdir(join(workspace, '.gemux-trash'))).filter(s => s.startsWith('journal-bound-')).length, 1)
  })
}

async function patch(previous, next, repair = false) {
  const d = await live.dispatch('writing', 'patch')
  assert.equal(d.claim.capabilities.verification, 'ready')
  const file = 'probe.txt'
  const steps = repair ? ['edit', 'repair'] : ['edit']
  const plan = { version: 1, steps: steps.map(id => ({ id, description: id, paths: [file] })) }
  await d.submit('plan', { plan })
  for (const [i, step_id] of steps.entries()) {
    const { items } = await d.tool('batch_read', { items: [{ path: file }] })
    const old_str = i === 0 ? previous : String(Number(previous) + 1)
    const new_str = i === steps.length - 1 ? next : String(Number(previous) + 1)
    const result = await d.tool('safe_patch', { operation_id: step_id, step_id, plan_version: 1,
      edits: [{ path: file, expected_sha256: items[0].sha256, old_str, new_str }] })
    assert.deepEqual(result.changed, [file])
    const verified = await d.submit('verify')
    assert.equal(verified.accepted, i === steps.length - 1)
    if (repair) assert.equal(verified.remaining, 1 - i)
  }
  await d.finish()
  assert.equal(await readFile(join(workspace, file), 'utf8'), next)
}

async function resources() {
  const existing = async () => (await live.request('config')).candidates.map(c => c.root.split('/').pop())
  assert.deepEqual(await existing(), ['candidate-one', 'candidate-two'])
  for (const [key, value, invalid, found] of [
    ['trusted_roots', [workspace], [base], []],
    ['exclude', ['candidate-two'], ['../not-valid'], ['candidate-one']],
    ['monorepo_globs', ['candidate-two'], ['../not-valid'], ['candidate-two']],
  ]) {
    await exercise([...discovery, key], value, invalid, '实际扫描临时目录，按规则控制候选', async () => {
      assert.deepEqual(await existing(), found)
    })
  }
  await exercise([...server, 'public_port'], await port(), 8788, '重启后实际监听新端口并完成 MCP 初始化', value => {
    assert.equal(live.port, value)
  }, true)
  for (const [key, requested, max] of [['max_tabs', 2, 2], ['max_concurrency', 3, 3]]) {
    await exercise([...browser, key], requested, 0, '重启后实际配对，调度容量按新上限生效', async () => {
      assert.equal(live.bridge.capacity, max)
      const d = await live.dispatch()
      if (key === 'max_tabs') assert.equal(d.job.maxTabs, 2)
      await d.finish()
    }, true)
  }
  for (const [key, value] of [['quiet', false], ['lifecycle', 'demand']]) {
    await exercise([...browser, key], value, 'bad', '仅内置驱动，独立宿主下不生效。验证配置重启恢复，未启动真实浏览器', undefined, true)
  }
  for (const [key, value] of [['appearance', 'dark'], ['notify', false]]) {
    await exercise([...server, key], value, 'bad', '控制台读取值已改变，界面表现另验')
  }
}

async function crossChecks(session) {
  const results = []
  const original = await yaml()
  const before = (await live.request('config')).revision
  const set = (path, value) => ({ path, value })
  await live.request('config/apply', { revision: before, changes: [
    set([...browser, 'max_tabs'], 2), set([...browser, 'max_concurrency'], 3),
  ] }, 400)
  assert.equal(await yaml(), original)
  results.push('并发上限高于标签上限时整批拒绝，配置保持原样')
  const automatic = [server, agent, ws].map(prefix => set([...prefix, 'delegation'], 'auto'))
  for (const choice of automatic) {
    assert.throws(() => permission('auto'), { code: 'CONFIG_FORBIDDEN' })
    await apply([choice])
  }
  permission('auto')
  const active = await live.dispatch('auto-session', 'readonly', undefined, 'auto')
  await active.finish()
  results.push('三层均允许后自动委派，缺任一层拒绝')
  await live.request('config/apply', { revision: before, changes: automatic }, 409)
  results.push('旧修订号拒绝写入')
  // A change in the workspace's delegation grant changes the authority boundary.
  // Select the new session's opaque identity, never reuse the previous grant.
  const current = await live.dispatch()
  await current.finish()
  const currentId = (await live.request('config')).sessions[0].id
  assert.notEqual(currentId, session)
  const perSession = ['session_preferences', currentId, 'web']
  await apply([
    set([...browser, 'web', 'model'], 'auto'), set([...ws, 'web', 'model'], 'hydrogen'),
    set([...agent, 'web', 'model'], 'carbon'), set([...perSession, 'model'], 'neon'),
  ])
  const checkModel = async (model, session = 'stable', web) => {
    const task = await live.dispatch(session, 'readonly', web)
    assert.deepEqual(task.job.preferences, { mode: 'task', model })
    await task.finish()
  }
  await checkModel('neon')
  await checkModel('carbon', 'another-session')
  await checkModel('hydrogen', 'stable', { mode: 'task', model: 'hydrogen' })
  await checkModel('neon')
  await apply([set([...perSession, 'model'], null)])
  await checkModel('carbon')
  await apply([set([...agent, 'web', 'model'], null)])
  await checkModel('hydrogen')
  await apply([set([...ws, 'web', 'model'], null)])
  await checkModel('auto')
  await apply([set([...browser, 'web', 'model'], null)])
  await checkModel('neon')
  results.push('Task 模型按任务、会话、Agent、项目、全局逐层覆盖，清除覆盖后恢复默认 Neon，旧模式及回退字段均拒绝')
  await mkdir(join(root, 'candidate-new'))
  assert(!(await live.request('config')).candidates.some(c => c.root.endsWith('/candidate-new')))
  const scan = await live.request('config/rescan', {})
  const candidate = scan.candidates.find(c => c.root.endsWith('/candidate-new'))
  assert(candidate && !candidate.id)
  const registered = await apply([set(['workspaces', 'added'], candidate.root)])
  assert.equal(registered.running.workspaces.added.trusted, false)
  assert.deepEqual(registered.running.workspaces.added.modes, ['readonly'])
  assert(!registered.running.upstream_agents[0].workspaces.includes('added'))
  assert.throws(() => live.config.lease('sample', 'added', 'readonly'), { code: 'CONFIG_FORBIDDEN' })
  await apply([set([...agent, 'workspaces'], ['sample', 'added'])])
  live.config.lease('sample', 'added', 'readonly').close()
  assert.throws(() => live.config.lease('sample', 'added', 'patch'), { code: 'CONFIG_FORBIDDEN' })
  results.push('手动扫描发现新项目，登记后须另行关联，未授权写入')
  await live.request('autostart', { enabled: true }, 409)
  assert.equal((await live.request('overview')).autostart, null)
  results.push('没有用户服务管理器时自启动接口拒绝更改')
  assert.notEqual(await yaml(), original)
  return results
}

// An auto-discovered workspace must actually enforce the template values.
// Reuse the live MCP transport and the same patch/verification path as manual registration.
async function exerciseTemplate() {
  await live.close()
  live = undefined
  await setup()
  const config = parse(await yaml())
  const { root: project, ...policy } = config.workspaces.sample
  assert.equal(project, workspace)
  delete config.workspaces.sample
  config.upstream_agents[0].templates = ['discovered']
  config.upstream_agents[0].workspaces = []
  config.discovery.monorepo_globs = ['sample']
  policy.review = 'required'
  policy.turn_timeout_sec = 51
  policy.snapshot_retention = 1
  policy.gatekeeper.max_self_heal_retries = 1
  config.discovery.templates = { discovered: { approved: true, match: ['sample'], policy } }
  await writeFile(path, stringify(config))
  live = await start()
  const d = await live.dispatch('template')
  assert.equal(d.claim.review, 'required')
  assert.equal(d.job.deadline, d.claim.deadline)
  assert(d.job.deadline >= d.sent + 51000 && d.job.deadline <= Date.now() + 51000)
  await d.finish()
  policy.review = 'off'
  await writeFile(path, stringify(config))
  assert(await live.config.reload())
  await patch('10', '12', true)
  await patch('12', '14')
  const journals = (await readdir(join(workspace, '.gemux-trash'))).filter(s => s.startsWith('journal-bound-'))
  assert.equal(journals.length, 1)
  return {
    review: d.claim.review, turn_timeout_sec: policy.turn_timeout_sec,
    snapshot_retention: journals.length, max_self_heal_retries: policy.gatekeeper.max_self_heal_retries,
  }
}

try {
  await setup()
  live = await start()
  const probe = await live.dispatch()
  assert.deepEqual(probe.job.preferences, { mode: 'task', model: 'neon' })
  await probe.finish()
  const session = (await live.request('config')).sessions[0].id
  await policies(session)
  await resources()
  assert.equal(new Set(matrix.map(m => m.field)).size, 32)
  assert.equal(matrix.length, 32)
  const checks = await crossChecks(session)
  const template = await exerciseTemplate()
  if (out) {
    await mkdir(out, { recursive: true, mode: 0o700 })
    await writeFile(join(out, 'template-behavior.json'), JSON.stringify(template, null, 2) + '\n', { mode: 0o600 })
    await writeFile(join(out, 'matrix.json'), JSON.stringify(matrix, null, 2) + '\n', { mode: 0o600 })
    await writeFile(join(out, 'cross-checks.json'), JSON.stringify(checks, null, 2) + '\n', { mode: 0o600 })
  }
  console.log('PASS', matrix.length, 'settings,', checks.length, 'cross-checks and', Object.keys(template).length, 'template behaviors')
} catch (error) {
  console.error('Stopped at', matrix.length, 'verified rows;', matrix.at(-1)?.field)
  throw error
} finally {
  await live?.close()
  await rm(base, { recursive: true, force: true })
}
