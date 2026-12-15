// node --import tsx scripts/acceptance/yaml-settings.mjs [private report directory]
// Each non-UI schema leaf is explicitly supplied in a private directory.
// Reject mutations through ConfigManager, never emit a credential or call an external service.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse, stringify } from 'yaml'
import { configSchema } from '../../src/config/schema.ts'
import { ConfigManager } from '../../src/config/manager.ts'
import { startDaemon } from '../../src/daemon.ts'
import { managedEgo } from '../../src/browser/runtime.ts'
import { defaultSendConfigured, resolveWebPreferences } from '../../src/browser/preferences.ts'
import { BridgeClient } from '../../src/browser/bridge-client.ts'
import { connectorOrigin } from '../../src/control-web/connector.ts'
import { lanGuard } from '../../src/control-web/guard.ts'
import { startCloudflared } from '../../src/hosts/cloudflared.ts'
import { agentFor } from '../../src/mcp/auth.ts'
import { nativeActor } from '../../src/hosts/native.ts'
import { resolveRoute } from '../../src/sandbox/router.ts'
import { PathGuard } from '../../src/sandbox/path-guard.ts'
import { Executor } from '../../src/sandbox/executor.ts'
import { Verifier } from '../../src/gatekeeper/verifier.ts'
import { assess } from '../../src/gatekeeper/report.ts'

const base = await realpath(await mkdtemp(join(tmpdir(), 'gemux-yaml-')))
const path = join(base, 'gemux.yaml'), envFile = join(base, '.env'), stateDir = join(base, 'state')
const out = process.argv[2], opts = { stateDir, envFile, env: {} }
const leaf = (o, keys) => keys.reduce((x, k) => x?.[k], o)
const secret = () => randomBytes(32).toString('hex')
const values = { SOUTH: secret(), ADMIN: secret(), UP: secret(), TUNNEL: secret(), ACCOUNT: secret() }
const ref = name => '$' + '{' + name + '}'
const shape = []
function walk(schema, p = '') {
  const d = schema.def
  if (d.innerType) return walk(d.innerType, p)
  if (d.type === 'pipe') return walk(d.in, p)
  if (d.type === 'object') {
    for (const [k, sub] of Object.entries(schema.shape)) walk(sub, p ? p + '.' + k : k)
  } else if (d.type === 'record') walk(d.valueType, p + '.*')
  else if (d.type === 'array' && d.element.def.type === 'object') walk(d.element, p + '.*')
  else shape.push(p)
}
walk(configSchema)
const access = ['enabled', 'pause_new', 'delegation']
const web = ['web.model']
const controls = Object.entries({
  server: [...access, 'app_mention', 'review', 'appearance', 'notify', 'max_self_heal_retries', 'public_port'],
  egolite: [...web, 'max_tabs', 'max_concurrency', 'quiet', 'lifecycle'],
  'upstream_agents.*': [...access, ...web, 'workspaces'],
  'workspaces.*': [...access, ...web, 'review', 'gatekeeper.verify_presets', 'gatekeeper.max_self_heal_retries',
    'turn_timeout_sec', 'snapshot_retention'],
  'session_preferences.*': web,
  discovery: ['trusted_roots', 'exclude', 'monorepo_globs'],
}).flatMap(([prefix, names]) => names.map(name => prefix + '.' + name))
const paths = shape.filter(p => !controls.includes(p))
const taskModes = paths.filter(p => p.endsWith('.web.mode'))
const fixed = ['server.control_host', 'server.control_port', 'egolite.tab_policy', ...taskModes]
const evidence = new Map()
function mark(keys, description) {
  for (const key of keys.split(' ')) {
    assert(paths.includes(key), key)
    evidence.set(key, [...(evidence.get(key) ?? []), description])
  }
}
const template = 'discovery.templates.*.policy.'
const direct = 'workspaces.*.'
const source = 'upstream_agents.*.'
const dir = join(base, 'trees')
const root = join(dir, 'explicit')
const generated = join(dir, 'generated')
const extra = join(base, 'extra')
const preset = {
  cmd: process.execPath, args: ['verify.cjs'], usage: ['verify', 'manual', 'quick'], timeout_sec: 2,
  kind: 'test', depends_on: [], entries: ['verify.cjs'], inputs: ['data.txt'], min_tests: 2,
  warnings_as_errors: true, targets: { files: ['data.txt'], packages: ['lib'], scopes: ['unit', 'slow'] },
}
const policy = {
  enabled: true, delegation: 'auto', pause_new: false,
  web: { mode: 'task', model: 'hydrogen' },
  modes: ['readonly', 'patch', 'exec'], default_mode: 'patch', trusted: true,
  allowed_write_globs: ['data.txt'], forbidden_paths: ['private.txt'], extra_read_roots: [extra],
  sensitive_read_allow: ['fixture.pem'], presets: {
    checks: preset, device: { cmd: process.execPath, args: ['--no-warnings', 'caller.cjs'],
      usage: ['manual'], kind: 'check', inputs: ['device.txt'], depends_on: ['checks'] },
  },
  gatekeeper: { enabled: true, verify_presets: ['checks'], upstream_presets: ['device'], max_self_heal_retries: 1 },
  review: 'required', turn_timeout_sec: 51, snapshot_retention: 6,
}
const privateWrite = (file, data) => writeFile(file, data, { mode: 0o600 })
const listener = createServer()
listener.listen(0, '127.0.0.1')
await once(listener, 'listening')
const port = listener.address().port
await new Promise(resolve => listener.close(resolve))
const raw = {
  server: { public_host: '127.0.0.1', control_host: '127.0.0.1', control_port: 8788, delegation: 'auto',
    mcp_secret: ref('SOUTH'), admin_token: ref('ADMIN'), allowed_origins: ['https://example.invalid'] },
  console: { bind: '192.168.11.20', subnet: '192.168.11.0/24', port: 18880, tls_port: 18881, host: 'admin.example.invalid' },
  bridge: { port, public_origin: 'https://example.invalid' },
  tunnel: { mode: 'cloudflared', token: ref('TUNNEL'), public_url: 'https://example.invalid' },
  egolite: { web: { mode: 'task' }, launch: 'off', executable: join(base, 'no-browser'), account: ref('ACCOUNT'), cdp_port: 9350,
    profile: 'local', tab_policy: 'dynamic', selectors: { account: '.account', editor: '.editor' } },
  upstream_agents: [{ id: 'omp', token: ref('UP'), type: 'native', adapter: 'pi', delegation: 'auto', web: { mode: 'task' },
    trusted_roots: [dir], workspaces: ['sample'], templates: ['rule'], modes: ['readonly', 'patch', 'exec'], policy_source: 'config' }],
  workspaces: { sample: { ...structuredClone(policy), root } },
  session_preferences: { ['a'.repeat(64)]: { web: { mode: 'task' } } },
  discovery: { trusted_roots: [dir], monorepo_globs: ['generated'], templates: {
    rule: { approved: true, match: ['generated'], policy: structuredClone(policy) },
  } },
}
function keysFor(p) {
  return p.split('.').map((k, i, a) => k === '*' ? {
    selectors: 'account', upstream_agents: 0, workspaces: 'sample', templates: 'rule', presets: 'checks',
    session_preferences: 'a'.repeat(64),
  }[a[i - 1]] : k)
}
const rows = []
async function files() {
  await mkdir(extra)
  await privateWrite(join(extra, 'only.txt'), 'extra')
  for (const w of [root, generated]) {
    await mkdir(join(w, 'lib'), { recursive: true })
    for (const f of ['data.txt', 'private.txt', 'fixture.pem', 'other.pem']) await privateWrite(join(w, f), 'data')
    await privateWrite(join(w, 'verify.cjs'), "if (process.argv[2] === 'slow') setTimeout(() => {}, 12000)\n" +
      "else console.log(process.argv[2] ?? 'manual')\n")
    await privateWrite(join(w, 'device.txt'), 'current')
    await privateWrite(join(w, 'caller.cjs'), "console.log(require('node:fs').readFileSync('device.txt', 'utf8'))\n")
  }
  await privateWrite(envFile, Object.entries(values).map(([k,v]) => k+'='+v).join('\n') + '\n')
  await privateWrite(path, stringify(raw))
}
async function trial(obj, fn) {
  await privateWrite(path, stringify(obj))
  const m = await ConfigManager.open(path, opts)
  try { return await fn(m) } finally { m.close() }
}
async function matrix() {
  const m = await ConfigManager.open(path, opts)
  const valid = await readFile(path, 'utf8')
  const disk = parse(valid)
  const baseline = m.current
  const auto = (await m.discover()).find(x=>x.root === generated)?.id
  assert(auto && baseline.upstream_agents[0].workspaces.includes(auto))
  try {
    for (const p of paths) {
      const keys = keysFor(p)
      const value = leaf(raw, keys)
      assert.notEqual(value, undefined, p)
      const expected = Object.entries(values).find(([k]) => value === ref(k))?.[1] ?? value
      assert.deepEqual(leaf(disk, keys), value, p)
      assert.deepEqual(leaf(baseline, keys), expected, p)
      if (p.startsWith(template)) {
        const k = keys.slice(4)
        assert.deepEqual(leaf(baseline.workspaces[auto], k), expected, p)
        mark(p, '实际扫描并将批准模板解析为新工作区，逐字段对比')
      }
      const bad = structuredClone(raw)
      const parent = leaf(bad, keys.slice(0,-1))
      parent[keys.at(-1)] = p === 'egolite.launch' ? 'attach' :
        p === 'egolite.selectors.*' ? '  ' : p === 'server.control_host' ? '0.0.0.0' :
        p === 'server.control_port' ? 9898 : p === 'egolite.tab_policy' ? 'fixed' :
        p.endsWith('policy_source') ? 'remote' : taskModes.includes(p) ? 'chat' : null
      await privateWrite(path, stringify(bad))
      assert.equal(await m.reload(), false, p)
      assert(m.paused, p)
      assert.deepEqual(leaf(m.current, keys), expected, p)
      await privateWrite(path, valid)
      assert.equal(await m.reload(), true, p)
      assert(!m.paused)
      assert.deepEqual(leaf(m.current, keys), expected, p)
      rows.push({ path: p, explicitYaml: true, parsed: true, rejectedBadReload: true,
        previousValuePreserved: true, restored: true })
    }
  } finally { m.close() }
}


async function boundaries() {
  await trial(raw, async m => {
    const cfg = m.current
    const c = cfg.console
    const gate = (secure, host, ip) => lanGuard(c, secure)({
      socket: { remoteAddress: ip }, headers: {}, headersDistinct: { host: [host] }, method: 'GET', url: '/',
    })
    assert.equal(gate(false, c.bind + ':' + c.port, '192.168.11.9'), undefined)
    assert.equal(gate(true, c.host + ':' + c.tls_port, '192.168.11.9'), undefined)
    assert.equal(gate(true, c.host + ':' + c.tls_port, '192.168.22.9'), 403)
    assert.equal(gate(true, c.host + ':' + c.port, '192.168.11.9'), 403)
    assert.equal(gate(false, 'else.invalid:' + c.port, '192.168.11.9'), 403)
    mark('console.bind console.host console.port console.tls_port console.subnet', '实际 LAN 守卫接收指定 Host，并拒绝网段、主机名或端口不符的请求形状，未绑定私网地址')
    const agent = agentFor(cfg, values.UP)
    assert.equal(agent.id, 'omp')
    assert.equal(agentFor(cfg, values.ADMIN), undefined)
    const actor = { agent: 'omp', cwd: root, caller: 'caller', session_id: 'session', modes: ['patch'], trigger: 'manual' }
    const headers = { 'X-Gemux-Host': Buffer.from(JSON.stringify(actor)).toString('base64url') }
    const request = new Request('http://127.0.0.1/', { headers })
    assert.equal(nativeActor(agent, request).agent, 'omp')
    assert.throws(() => nativeActor({ ...agent, type: 'mock' }, request))
    assert.throws(() => nativeActor({ ...agent, adapter: undefined }, request))
    mark([source+'id',source+'token',source+'type',source+'adapter'].join(' '), '宿主凭据选中原生 Agent，拒绝错凭据、模拟宿主及缺少适配器')
    const auto = (await m.discover()).find(w => w.root === generated).id
    for (const [id, target, prefix] of [['sample', root, direct], [auto, generated, template]]) {
      const w = cfg.workspaces[id]
      const lease = m.lease('omp', id, 'patch', target, 'auto')
      lease.assertActive('dispatch')
      lease.assertActive('write')
      lease.close()
      assert.throws(() => m.lease('omp', id, 'patch', extra, 'manual'))
      const route = await resolveRoute(m, { ...actor, cwd: target }, {})
      assert.equal(route.workspace.root, target)
      assert.equal(route.workspace.extra_read_roots.length, 0)
      assert.equal(route.mode, 'patch')
      route.lease.close()
      const fallback = await resolveRoute(m, { ...actor, cwd: target, modes: undefined }, {})
      assert.equal(fallback.mode, 'patch')
      fallback.lease.close()
      const guard = new PathGuard(target, route.workspace)
      assert.equal(await guard.write('data.txt'), join(target, 'data.txt'))
      await assert.rejects(guard.write('fixture.pem'))
      await assert.rejects(guard.read('private.txt'))
      await assert.rejects(guard.read('other.pem'))
      assert.equal(await guard.read('fixture.pem'), join(target, 'fixture.pem'))
      await assert.rejects(guard.read('@0/only.txt'))
      assert.equal(await new PathGuard(target, w).read('@0/only.txt'), join(extra, 'only.txt'))
      for (const key of ['modes','trusted','default_mode','allowed_write_globs','forbidden_paths','sensitive_read_allow','extra_read_roots']) {
        mark(prefix + key, '工作区路由、授权和真实文件边界，原生禁用附加目录；本地直接守卫另验允许')
      }
      const executor = new Executor(new PathGuard(target, w), w)
      const verifier = new Verifier(executor)
      assert(verifier.protectedPaths().includes('verify.cjs'))
      assert(verifier.protectedPaths().includes('caller.cjs'))
      assert.deepEqual(w.gatekeeper.verify_presets, ['checks'])
      const [device] = w.gatekeeper.upstream_presets
      await assert.rejects(executor.run({ mode: 'patch', usage: 'verify', preset: device }))
      const check = await executor.run({ mode: 'patch', usage: 'manual', preset: device })
      assert.equal(check.exit_code, 0)
      assert.equal(check.output.trim(), 'current')
      const frozen = await verifier.freeze()
      const earlier = await verifier.version(frozen)
      await privateWrite(join(target,'device.txt'), 'modified')
      assert.notEqual(await verifier.version(frozen), earlier)
      await privateWrite(join(target,'device.txt'), 'current')
      assert.equal(await verifier.version(frozen), earlier)
      mark(prefix+'gatekeeper.upstream_presets', '冻结专属脚本与输入，独立运行真实临时进程，拒绝混入固定验收。未调用实体设备')
      const v = await verifier.version()
      await privateWrite(join(target,'data.txt'), 'changed')
      assert.notEqual(await verifier.version(), v)
      await privateWrite(join(target,'data.txt'), 'data')
      assert.equal(await verifier.version(), v)
      assert.deepEqual(new Verifier(new Executor(guard, { ...w, gatekeeper: { ...w.gatekeeper, enabled: false } })).protectedPaths(), [])
      const run = { mode: 'patch', preset: 'checks', usage: 'manual' }
      for (const [type, value] of [['file','data.txt'], ['package','lib'], ['scope','unit']]) {
        const done = await executor.run({ ...run, target: { type, value } })
        assert.equal(done.exit_code, 0)
        assert.equal(done.output.trim(), value)
        await assert.rejects(executor.run({ ...run, target: { type, value: 'other' } }))
        mark(prefix+'presets.*.targets.'+type+'s', '临时目录中真实 Node 进程收到允许的目标参数，未登记目标被拒绝')
      }
      await assert.rejects(executor.run({ ...run, usage:'quick', mode:'exec' }))
      const quick = await executor.run({ ...run, usage:'quick' })
      assert.equal(quick.output.trim(), 'manual')
      assert.equal((await executor.run({ ...run, deadline: Date.now() - 10 })).reason, 'timeout')
      const timed = await executor.run({ ...run, target: { type: 'scope', value: 'slow' } })
      assert(timed.started && timed.reason === 'timeout' && timed.cleanup_confirmed)
      const test = w.presets.checks
      const assessment = await assess(guard, test, { ...quick, output: JSON.stringify({
        run_id:quick.run_id, passed:1, failed:0, skipped:0, warnings:1,
      }) })
      assert.deepEqual(assessment.errors.map(e=>e.code), ['INSUFFICIENT_TESTS','WARNINGS'])
      mark(prefix+'gatekeeper.enabled', '启用保护入口、禁用后无固定验收入口')
      for (const k of ['entries','inputs']) mark(prefix+'presets.*.'+k, '冻结脚本入口，真实文件内容变化导致版本变化，恢复后版本一致')
      for (const k of ['cmd','args','usage','kind']) mark(prefix+'presets.*.'+k, '以指定 Node 命令及参数执行私有脚本，快速检查与越权用法分别核对，不代表系统级隔离')
      for (const k of ['min_tests','warnings_as_errors']) mark(prefix+'presets.*.'+k, '实际验收评估器拒绝构造的不足 2 项且有警告的结构化报告')
      mark(prefix+'presets.*.timeout_sec','耗时 Node 进程由单项时限中止并确认清理。已过上游截止时间时执行器拒绝启动')
    }
    mark('workspaces.*.root upstream_agents.*.trusted_roots upstream_agents.*.modes', '真实目录和自动发现目录均通过授权，额外根目录不授予主工作区身份')
    const resolved = resolveWebPreferences(cfg.workspaces[auto].web)
    assert.deepEqual(resolved,{mode:'task',model:'hydrogen'})
    mark(template+'web.model','运行时继承模板中显式指定的 Task + Hydrogen，未发送网页任务')
    for(const k of ['enabled','delegation','pause_new','gatekeeper.verify_presets'])mark(template+k, '自动发现项目已有授权、未暂停，真实校验器发现脚本入口')
    assert.equal(connectorOrigin(cfg),'https://example.invalid')
    assert.equal(connectorOrigin({...cfg,bridge:{...cfg.bridge,public_origin:'https://another.invalid'}}),undefined)
    mark('bridge.public_origin tunnel.public_url','单一 HTTPS 来源被接受，两个不同来源不能生成入口，无公网请求')
    assert.equal(startCloudflared(cfg, stateDir, []).status, 'missing')
    assert.equal(startCloudflared({...cfg,tunnel:{mode:'off'}}, stateDir, []),undefined)
    mark('tunnel.mode','以空可执行路径列表验证 managed 缺失状态及关闭分支，未启动外部隧道')
    assert.equal(defaultSendConfigured(cfg.egolite.selectors),false)
    mark('egolite.selectors.*','仅 account/editor 无法满足默认发件检查')
    const before=m.current.egolite.cdp_port
    const draft = structuredClone(raw)
    draft.egolite.cdp_port=before+1
    await privateWrite(path,stringify(draft))
    assert(await m.reload())
    assert(!m.pendingRestart)
    assert.equal(m.current.egolite.cdp_port,before+1)
    mark('egolite.cdp_port','单改保留键可读回，不导致重启提示，未打开端口')
  })
  for(const mutate of [x=>x.discovery.templates.rule.approved=false,x=>x.discovery.templates.rule.match=['no-match'],x=>x.upstream_agents[0].templates=[]]){
    const r=structuredClone(raw);mutate(r)
    await trial(r, m=>assert.deepEqual(Object.keys(m.current.workspaces),['sample']))
  }
  mark('discovery.templates.*.approved discovery.templates.*.match upstream_agents.*.templates','分别去掉批准、匹配和 Agent 选择后，均不自动创建候选工作区')
  const browser=structuredClone(raw)
  browser.egolite.launch='start'
  delete browser.bridge
  await trial(browser,async m=>await assert.rejects(managedEgo(m.current,stateDir),{code:'BROWSER_START_FAILED'}))
  mark('egolite.launch egolite.executable','start 调真实内置启动预检，缺失命令被拒，未启动浏览器')
  const bads = [
    ['egolite.launch',x=>x.egolite.launch='attach','UNSAFE_ATTACH'],
    ['egolite.selectors.*',x=>x.egolite.selectors.edittor='.bad','INVALID_CONFIG'],
    ['tunnel.token',x=>delete x.tunnel.token,'INVALID_CONFIG'],
    [direct+'presets.*.depends_on',x=>x.workspaces.sample.presets.checks.depends_on=['missing'],'INVALID_CONFIG'],
    [template+'presets.*.depends_on',x=>x.discovery.templates.rule.policy.presets.checks.depends_on=['missing'],'INVALID_CONFIG'],
    [direct+'gatekeeper.upstream_presets',x=>x.workspaces.sample.gatekeeper.upstream_presets=['checks'],'INVALID_CONFIG'],
    [template+'gatekeeper.upstream_presets',x=>x.discovery.templates.rule.policy.gatekeeper.upstream_presets=['unknown'],'INVALID_CONFIG'],
  ]
  for(const [key,mutate,code] of bads){
    const r=structuredClone(raw);mutate(r)
    await assert.rejects(trial(r,()=>{}),{code})
    mark(key,'真实配置入口拒绝不支持的值或缺失依赖，错误码 '+code)
  }
}

async function hostInheritance() {
  const cwd = join(base, 'checkout')
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'init', '--quiet', '-b', 'main', cwd], {
    cwd: base, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  })
  const local = structuredClone(raw)
  local.server.delegation = 'manual'
  const [agent] = local.upstream_agents
  Object.assign(agent, { trusted_roots: [], workspaces: [], templates: [] })
  const input = { agent: agent.id, caller: 'caller', session_id: 'session', cwd,
    trigger: 'auto', modes: ['readonly', 'patch'] }
  await trial(local, async m => {
    const actor = nativeActor(agentFor(m.current, values.UP), new Request('http://127.0.0.1/', {
      headers: { 'X-Gemux-Host': Buffer.from(JSON.stringify(input)).toString('base64url') },
    }))
    await assert.rejects(resolveRoute(m, actor, {}), { code: 'ROUTE_DENIED' })
    agent.policy_source = 'host'
    await privateWrite(path, stringify(local))
    assert(await m.reload())
    const route = await resolveRoute(m, actor, {})
    assert.equal(route.mode, 'patch')
    assert.equal(route.workspace.root, cwd)
    assert.match(route.workspaceId, /^host-[a-f0-9]{24}$/)
    assert(!Object.hasOwn(m.current.workspaces, route.workspaceId))
    assert.deepEqual(route.workspace.gatekeeper.verify_presets, ['worktree-check'])
    await assert.rejects(resolveRoute(m, actor, { mode: 'exec' }), { code: 'ROUTE_DENIED' })
    agent.policy_source = 'config'
    await privateWrite(path, stringify(local))
    assert(await m.reload())
    assert(route.lease.revoked)
  })
  mark(source+'policy_source','临时 Git 工作树，未配置目录授权。config 拒绝，host 按宿主允许模式放行，恢复配置后立即撤权')
}

async function loopback() {
  const local = structuredClone(raw)
  // The fixture must never start a real external tunnel. Ephemeral HTTP
  // ports keep the deployment's control port and production state untouched.
  local.tunnel = { mode: 'off' }
  delete local.console
  await privateWrite(path, stringify(local))
  const daemon = await startDaemon({configPath:path,...opts,testLoopback:true})
  try {
    const address = new URL(daemon.northUrl)
    assert.equal(address.hostname,'127.0.0.1')
    assert.equal(new URL(daemon.southUrl).hostname,'127.0.0.1')
    const health = new URL('/api/health',address)
    const headers = { Authorization: 'Bearer '+values.ADMIN, Origin:'https://example.invalid' }
    const status = async (url, headers) => {
      const response = await fetch(url,{headers,redirect:'error',signal:AbortSignal.timeout(3500)})
      await response.body?.cancel()
      return response.status
    }
    assert.equal(await status(health, headers),200)
    assert.equal(await status(health, { ...headers, Authorization:'Bearer '+values.UP }),401)
    assert.equal(await status(health, { ...headers, Origin:'https://other.invalid' }),403)
    assert.equal(await status(daemon.southUrl, { Origin: 'https://other.invalid' }),403)
    assert.equal(await status(new URL('/mcp/'+secret(), daemon.southUrl),{}),404)
    mark('server.admin_token server.allowed_origins server.mcp_secret','真实回环 HTTP 管理认证、错凭据拒绝、跨源拒绝以及错误南向路径拒绝')
    const token = (await readFile(join(stateDir,'bridge-key'),'utf8')).trim()
    const bridge = new BridgeClient({token,url:'http://127.0.0.1:'+port})
    assert.equal(await bridge.poll(3),null)
    assert(daemon.bridge?.connected)
    mark('bridge.port','守护服务使用配置桥接端口，真实 BridgeClient 完成认证轮询')
  } finally {await daemon.close()}
  for(const p of fixed) {
    mark(p, taskModes.includes(p) ? '仅允许 Task，写入 Chat 时重载失败且保留原值' :
      '固定值被接受，尝试替代值被管理器拒绝，未在生产端口启动')
  }
  const r=structuredClone(raw)
  r.server.public_host='localhost'
  const m=await ConfigManager.open(path,opts)
  try {
    await privateWrite(path,stringify({...local,server:r.server}))
    assert(await m.reload())
    assert(m.pendingRestart && m.current.server.public_host==='127.0.0.1' && m.configured.server.public_host==='localhost')
    mark('server.public_host','真实重载保留原监听配置并要求重启，回环测试不用生产端口')
  } finally {m.close()}
  for (const [name, next] of [['profile','changed'],['account',ref('OTHER')]]) {
    await privateWrite(envFile,(await readFile(envFile,'utf8'))+(name==='account'?'OTHER='+secret()+'\n':''))
    await trial(raw,async manager=>{
      const prev=manager.current.egolite[name], draft=structuredClone(raw)
      draft.egolite[name]=next
      await privateWrite(path,stringify(draft))
      assert(await manager.reload())
      assert(manager.pendingRestart && manager.current.egolite[name]===prev && manager.configured.egolite[name]!==prev)
      mark('egolite.'+name,'实际重载保留旧运行值，新值要求重启。未打开浏览器或登录外部账号')
    })
  }
}
function refs(p) {
  if (p.startsWith('console.')) return 'control-web'
  if (p.startsWith('tunnel.')) return 'tunnel-health-managed,tunnel-health'
  if (p.startsWith('bridge.')) return 'bridge,tunnel-health'
  if (p.startsWith('server.')) return 'transport-boundary,console'
  if (p.startsWith('egolite.')) return 'ego-runtime-settings,config-manager,daemon-shutdown'
  if (p.includes('.presets.')) return 'executor,runner,gatekeeper-loop,verification-recovery'
  if (p.includes('.web.')) return 'web-channel,control-ui'
  if (p.endsWith('upstream_presets')) return 'partial-acceptance,worktree-check,config-manager'
  if (p.endsWith('policy_source')) return 'routing,worktree-check,config-manager'
  if (p.endsWith('extra_read_roots')) return 'routing,sandbox-escape'
  if (p.includes('gatekeeper.')) return 'gatekeeper-loop,config-manager'
  return 'routing,config-manager'
}
async function main() {
  assert.equal(controls.length, 32)
  assert.equal(taskModes.length, 5)
  assert.deepEqual([...controls, ...paths].sort(), [...shape].sort())
  assert.equal(new Set(shape).size, shape.length)
  assert(!shape.some(p => p.endsWith('.web.thinking') || p.endsWith('.web.allow_chat_fallback')))
  await files()
  await matrix()
  await hostInheritance()
  await boundaries()
  await loopback()
  for (const row of rows) {
    row.checked = evidence.get(row.path) ?? []
    row.relatedTestFiles = refs(row.path).split(',').map(n=>'test/'+n+'.test.ts')
    row.boundary = row.path.startsWith('discovery.templates.*.policy.') && row.checked.length===1 ? 'template-inheritance' : fixed.includes(row.path) ? 'literal-constraint' : 'targeted-local-probe'
    row.limit = row.path.startsWith('discovery.templates.*.policy.') && row.checked.length===1 ?
      '本项只验模板继承到真实工作区，逐项行为参照普通工作区套件或设置验收报告' :
      '以 checked 所列范围为限，未修改生产环境、未派发真实外部模型任务'
  }
  const summary={schemaFields:shape.length,editable:controls.length,fields:rows.length,reloadAndRestore:rows.filter(r=>r.restored).length,
    targetedProbe:rows.filter(r=>r.boundary==='targeted-local-probe').length,
    literalConstraint:rows.filter(r=>r.boundary==='literal-constraint').length,
    templateInheritanceOnly:rows.filter(r=>r.limit.startsWith('本项只验模板继承')).length,
    noAdditionalProbe:rows.filter(r=>!r.checked.length).map(r=>r.path)}
  assert.equal(summary.editable + summary.fields, summary.schemaFields)
  assert.deepEqual(summary.noAdditionalProbe, [])
  if (out) {
    await mkdir(out,{recursive:true,mode:0o700})
    await privateWrite(join(out,'yaml-matrix.json'),JSON.stringify({summary,rows},null,2)+'\n')
  }
  console.log(JSON.stringify(summary))
}
try { await main() } finally { await rm(base,{recursive:true,force:true}) }
