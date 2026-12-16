import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi, type TestContext } from 'vitest'
import { ConfigManager, type ConfigEvent } from '../src/config/manager.js'
import { parseConfig } from '../src/config/schema.js'
import { settings } from '../src/control/settings.js'

const server = { mcp_secret: 'a'.repeat(64), admin_token: 'b'.repeat(32) }
const agent = { id: 'host', token: 'c'.repeat(32), workspaces: ['sample'] }
const config = { server, upstream_agents: [agent], workspaces: { sample: { root: '/example' } } }

describe('trusted configuration', () => {
  it('sets a fixed loopback control endpoint and no implicit command or write grant', () => {
    const parsed = parseConfig(config)
    expect(parsed.server).toMatchObject({
      control_host: '127.0.0.1', control_port: 8788, public_host: '0.0.0.0', public_port: 8787,
    })
    expect(parsed.workspaces.sample).toMatchObject({
      default_mode: 'readonly', review: 'off', trusted: false, presets: {},
      gatekeeper: { enabled: true, verify_presets: [], max_self_heal_retries: 3 },
      allowed_write_globs: [], turn_timeout_sec: 300, snapshot_retention: 20,
    })
    expect(parsed.tunnel.mode).toBe('off')
    expect(parsed.egolite.tab_policy).toBe('dynamic')
    expect(parsed.discovery.monorepo_globs).toEqual([])
    expect(parsed.upstream_agents[0].delegation).toBe('manual')
  })
})

const checker = { cmd: 'pnpm', args: ['run', 'check'], kind: 'typecheck', usage: ['verify'] }
const policy = {
  root: '/example', trusted: true, default_mode: 'patch', allowed_write_globs: ['src/**'],
  presets: {
    check: checker,
    unit: {
      cmd: 'node', kind: 'test', args: ['run-tests.js'], usage: ['manual', 'quick', 'verify'],
      depends_on: ['check'], entries: ['run-tests.js'], inputs: ['src/**'], min_tests: 1,
      warnings_as_errors: true, targets: { files: ['test/a.ts'], packages: ['lib'], scopes: ['unit'] },
    },
  },
  gatekeeper: { verify_presets: ['check', 'unit'] },
}
function withWorkspace(changes: object) {
  return { ...config, workspaces: { sample: { ...policy, ...changes } } }
}

it('allows declared preset uses on a trusted workspace and verifies their execution order', () => {
  const { sample } = parseConfig(withWorkspace({})).workspaces
  expect(sample.presets.check.timeout_sec).toBe(30)
  expect(sample.presets.unit.timeout_sec).toBe(60)
  for (const invalid of [
    { trusted: false }, { modes: ['readonly'] },
    { gatekeeper: { verify_presets: ['unknown'] } },
    { gatekeeper: { verify_presets: ['unit', 'check'] } },
    { gatekeeper: { verify_presets: ['check', 'check'] } },
    { presets: { ...policy.presets, check: { ...checker, usage: ['manual'] } } },
    { presets: { ...policy.presets, check: { ...checker, targets: { files: ['../outside'] } } } },
    { presets: { ...policy.presets, check: { ...checker, targets: { scopes: ['--flag'] } } } },
    { presets: { ...policy.presets, check: { ...checker, shell: true } } },
    { allowed_write_globs: ['../other/*'] }, { allowed_write_globs: ['!src/**'] },
    { sensitive_read_allow: ['**/*.pem'] },
  ]) expect(() => parseConfig(withWorkspace(invalid))).toThrow()
})

it('requires caller-only checks to be additional ordered manual presets, never ordinary quick or fixed checks', () => {
  const device = { cmd: 'node', args: ['device.js'], kind: 'test', usage: ['manual', 'verify'],
    depends_on: ['unit'], min_tests: 1 }
  const confirm = { cmd: 'node', args: ['confirm.js'], usage: ['manual'], depends_on: ['device'] }
  const parse = (upstream_presets: string[], check = {}, verify_presets = ['check', 'unit']) =>
    parseConfig(withWorkspace({
      presets: { ...policy.presets, device: { ...device, ...check }, confirm },
      gatekeeper: { verify_presets, upstream_presets },
    }))
  expect(parse(['device', 'confirm']).workspaces.sample.gatekeeper).toMatchObject({
    verify_presets: ['check', 'unit'], upstream_presets: ['device', 'confirm'],
  })
  expect(parse(['device', 'confirm']).workspaces.sample.presets.confirm.entries).toEqual(['confirm.js'])
  const manual = { cmd: 'python3', args: ['-I', 'verify.py'], usage: ['manual'], min_tests: undefined }
  expect(parse(['device'], manual).workspaces.sample.presets.device.entries).toEqual(['verify.py'])
  expect(() => parse(['device'], { ...manual, args: ['-I', '../check.py'] })).toThrow('Invalid workspaces')
  for (const checks of [['unit'], ['unknown'], ['device', 'device'], ['confirm', 'device']]) {
    expect(() => parse(checks)).toThrow('Invalid workspaces')
  }
  for (const rule of [{ usage: ['verify'] }, { usage: ['manual', 'quick', 'verify'] },
    { targets: { files: ['optional'] } }, { depends_on: ['missing'] }]) {
    expect(() => parse(['device'], rule)).toThrow('Invalid workspaces')
  }
  expect(() => parse(['device'], { depends_on: [] }, [])).toThrow('Invalid workspaces')
  expect(() => parse(['device'], {}, ['check', 'unit', 'device'])).toThrow('Invalid workspaces')
})

it('reserves inherited worktrees for the supported native adapters, and their internal check for the runtime', () => {
  const base = { ...agent, id: 'omp', type: 'native', adapter: 'pi', policy_source: 'host', workspaces: [] }
  const parse = (overrides = {}) => parseConfig({ ...config, upstream_agents: [{ ...base, ...overrides }] })
  expect(parse().upstream_agents[0].policy_source).toBe('host')
  expect(parse({ id: 'hermes', adapter: 'stdio' }).upstream_agents[0].policy_source).toBe('host')
  for (const invalid of [{ type: 'mock', adapter: undefined }, { type: 'mcp', adapter: undefined },
    { id: 'pi' }, { id: 'hermes' }, { adapter: 'stdio' }, { adapter: undefined }, { policy_source: 'remote' }]) {
    expect(() => parse(invalid)).toThrow('Invalid upstream_agents')
  }
  const presets = { check: { cmd: 'gemux:worktree-check', usage: ['verify'] } }
  const forged = { trusted: true, presets, gatekeeper: { verify_presets: ['check'] } }
  expect(() => parseConfig(withWorkspace(forged))).toThrow('Invalid workspaces')
  expect(() => parseConfig({ ...config, discovery: { templates: {
    forged: { approved: true, match: ['*'], policy: forged },
  } } })).toThrow('Invalid discovery')
})

it('rejects inconsistent authority or transport settings without exposing supplied values', () => {
  const allowed = { ...server, allowed_origins: ['https://app.example.org'] }
  const candidate = {
    ...config, server: allowed,
    upstream_agents: [{ ...agent, trusted_roots: ['/example'], type: 'mock', modes: ['readonly'] }],
    egolite: { launch: 'attach', cdp_port: 9222, profile: 'test', selectors: { submit: 'button' } },
    tunnel: { mode: 'off' },
  }
  expect(parseConfig(candidate).upstream_agents[0].trusted_roots).toEqual(['/example'])
  for (const invalid of [
    { server: { ...server, unknown: true } },
    { server: { ...server, public_port: 8788 } },
    { server: { ...server, control_port: 9788 } },
    { server: { ...server, control_host: '0.0.0.0' } },
    { server: { ...server, mcp_secret: 'a'.repeat(63) } },
    { server: { ...server, admin_token: 'mini' } },
    { server: { ...server, allowed_origins: ['*'] } },
    { upstream_agents: [agent, { ...agent, token: 'd'.repeat(32) }] },
    { upstream_agents: [agent, { ...agent, id: 'other' }] },
    { upstream_agents: [{ ...agent, token: server.admin_token }] },
    { upstream_agents: [{ ...agent, workspaces: ['missing'] }] },
    { workspaces: { ...config.workspaces, extra: { root: '/example' } } },
    { tunnel: { mode: 'cloudflared' } },
    { egolite: { max_concurrency: 0 } },
    { [server.mcp_secret]: 'bad' },
  ]) {
    const parse = () => parseConfig({ ...candidate, ...invalid })
    expect(parse).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }))
    expect(parse).not.toThrow(server.mcp_secret)
  }
})

const env = { SOUTH: server.mcp_secret, ADMIN: server.admin_token, HOST: agent.token }
const source = [
  '# 模拟配置',
  'server:',
  '  mcp_secret: "${SOUTH}"  # keep this',
  "  admin_token: '${ADMIN}'",
  '  public_port: 8787',
  '  pause_new: false',
  '',
  'upstream_agents:',
  '  - id: host',
  '    token: ${HOST}',
  '    workspaces: [sample]',
  'workspaces:',
  '  sample:',
  '    root: ./sample',
  "    review: 'off'  # 审计",
  '',
  '# 尾注',
  '',
].join('\r\n')

async function fixture(t: TestContext, yaml = source) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'gateway-test-')))
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'gemux.yaml')
  await mkdir(join(dir, 'sample'))
  await writeFile(path, yaml)
  return { dir, path }
}

it('rejects test thresholds on commands that do not consume structured verification results', () => {
  for (const extra of [{ min_tests: 2 }, { warnings_as_errors: true }]) {
    for (const invalid of [checker, { ...checker, usage: ['manual'], kind: 'test' }]) {
      expect(() => parseConfig(withWorkspace({
        presets: { check: checker, unused: { ...invalid, ...extra } }, gatekeeper: { verify_presets: ['check'] },
      }))).toThrow()
    }
  }
})

it('does not require a service restart for a legacy inactive debugging port', async t => {
  const { path } = await fixture(t)
  const manager = await ConfigManager.open(path, { env })
  try {
    await writeFile(path, source + '\negolite:\n  cdp_port: 9431\n')
    expect(await manager.reload()).toBe(true)
    expect(manager.pendingRestart).toBe(false)
  } finally { manager.close() }
})

it('rejects unsafe attachment and unknown selector names before a change can be saved', async t => {
  const { path } = await fixture(t)
  for (const [key, code] of [
    ['launch: attach', 'UNSAFE_ATTACH'],
    ['selectors: { modeTaks: "#task" }', 'INVALID_CONFIG'],
    ['selectors: { send: " " }', 'INVALID_CONFIG'],
    ['selectors: { modeChat: "#chat" }', 'INVALID_CONFIG'],
    ['selectors: { availableChatNeonHigh: "#high" }', 'INVALID_CONFIG'],
    ['selectors: { thinkingHigh: "#high" }', 'INVALID_CONFIG'],
  ]) {
    await writeFile(path, source + '\negolite:\n  ' + key + '\n')
    const open = ConfigManager.open(path, { env })
    await expect(open).rejects.toMatchObject({ code })
  }
  await writeFile(path, source + '\negolite:\n  selectors: { modeTask: "#task", availableTaskNeon: "#neon", chooseNeon: "#select" }\n')
  const good = await ConfigManager.open(path, { env })
  good.close()
})

it('distinguishes a login-only browser profile from a configured default send path', async t => {
  const { path } = await fixture(t, source + '\negolite:\n  selectors: { account: "#own", editor: "#compose" }\n')
  const manager = await ConfigManager.open(path, { env })
  try {
    expect((await settings(manager, [])).config.egolite.selectors_configured).toBe(false)
    const keys = ['account', 'editor', 'send', 'sent', 'appOption', 'appChip', 'attachment', 'active',
      'blocked', 'uploading', 'modeTask', 'modelNeon']
    const selectors = Object.fromEntries(keys.map(k => [k, '#' + k]))
    await writeFile(path, source + '\negolite:\n  selectors: ' + JSON.stringify(selectors) + '\n')
    expect(await manager.reload()).toBe(true)
    expect((await settings(manager, [])).config.egolite.selectors_configured).toBe(true)
    await writeFile(path, await readFile(path, 'utf8') + '  web: { mode: task, model: carbon }\n')
    expect(await manager.reload()).toBe(true)
    expect((await settings(manager, [])).config.egolite.selectors_configured).toBe(false)
  } finally { manager.close() }
})

it('rejects obsolete Chat and fallback preferences at every configuration scope, even default-valued flags', () => {
  const layers = (web: object) => [
    { egolite: { web } },
    { upstream_agents: [{ ...agent, web }] },
    { workspaces: { sample: { ...config.workspaces.sample, web } } },
    { session_preferences: { ['a'.repeat(64)]: { web } } },
    { discovery: { templates: { demo: { match: ['*'], policy: { web } } } } },
  ]
  for (const valid of layers({ mode: 'task', model: 'carbon' })) {
    expect(() => parseConfig({ ...config, ...valid })).not.toThrow()
  }
  for (const bad of [{ mode: 'chat' }, { thinking: 'high' }, { thinking: 'default' },
    { allow_chat_fallback: false }, { allow_chat_fallback: true }]) {
    for (const layer of layers(bad)) expect(() => parseConfig({ ...config, ...layer })).toThrow()
  }
})

it('resolves only named environment sources in memory and canonicalizes relative roots', async t => {
  const { dir, path } = await fixture(t)
  const envFile = join(dir, '.env')
  await writeFile(envFile, 'HOST=' + agent.token)
  await expect(ConfigManager.open(path, { env: { SOUTH: env.SOUTH, ADMIN: env.ADMIN } }))
    .rejects.toMatchObject({ code: 'MISSING_ENV' })
  await expect(ConfigManager.open(path, { env: { ...env, HOST: 'd'.repeat(32) }, envFile }))
    .rejects.toMatchObject({ code: 'CONFLICTING_ENV' })
  const manager = await ConfigManager.open(path, { env: { SOUTH: env.SOUTH, ADMIN: env.ADMIN }, envFile })
  expect(manager.current.server.mcp_secret).toBe(env.SOUTH)
  expect(manager.current.upstream_agents[0].token).toBe(env.HOST)
  expect(manager.current.workspaces.sample.root).toBe(join(dir, 'sample'))
  expect(() => { manager.current.server.enabled = false }).toThrow()
  expect(await readFile(path, 'utf8')).toBe(source)
  expect(JSON.stringify(manager)).not.toContain(env.HOST)
  manager.close()
})

it('rejects raw or re-used credentials, unsafe YAML and invalid physical mappings on first start', async t => {
  const { dir, path } = await fixture(t)
  await symlink('sample', join(dir, 'alias'))
  for (const invalid of [
    source.replace('${SOUTH}', env.SOUTH),
    source.replace('${SOUTH}', 'prefix${SOUTH}'),
    source.replace('public_port: 8787', 'app_mention: "${ADMIN}"'),
    source.replace('public_port: 8787', 'app_mention: "${BAD:-x}"'),
    source + '  duplicate: {root: ./alias}\n',
    source.replace('./sample', './missing'),
    source.replace('./sample', './gemux.yaml'),
    source + 'server: {}\n',
    source.replace('public_port: 8787', 'public_port: &n 8787\n  control_port: *n'),
    source + '# ' + env.ADMIN + '\ninvalid: [',
  ]) {
    await writeFile(path, invalid)
    const startup = ConfigManager.open(path, { env })
    await expect(startup).rejects.toThrow()
    await expect(startup).rejects.not.toThrow(env.ADMIN)
  }
})

it('saves one changed scalar atomically, backs up original bytes and leaves all surrounding trivia intact', async t => {
  const { path } = await fixture(t)
  const manager = await ConfigManager.open(path, { env })
  const original = await stat(path)
  const backup = await manager.edit(['workspaces', 'sample', 'review'], 'required')
  expect(await readFile(backup, 'utf8')).toBe(source)
  expect((await stat(backup)).mode & 0o077).toBe(0)
  const next = source.replace("'off'", "'required'")
  expect(await readFile(path, 'utf8')).toBe(next)
  expect((await stat(path)).ino).not.toBe(original.ino)
  expect(manager.current.workspaces.sample.review).toBe('required')
  await manager.edit(['server', 'pause_new'], true)
  expect(await readFile(path, 'utf8')).toBe(next.replace('pause_new: false', 'pause_new: true'))
  manager.close()
})

it('rejects version conflicts and unsafe edits without writing stale, expanded or lossy content', async t => {
  const { path } = await fixture(t)
  const manager = await ConfigManager.open(path, { env })
  await expect(manager.edit(['server', 'mcp_secret'], env.SOUTH)).rejects.toMatchObject({ code: 'UNSUPPORTED_EDIT' })
  await expect(manager.edit(['server', 'missing'], true)).rejects.toMatchObject({ code: 'UNSUPPORTED_EDIT' })
  await expect(manager.edit(['server', 'public_port'], 8788)).rejects.toMatchObject({ code: 'INVALID_CONFIG' })
  const changed = source + '# someone else just saved\r\n'
  await writeFile(path, changed)
  await expect(manager.edit(['server', 'pause_new'], true)).rejects.toMatchObject({ code: 'CONFIG_CONFLICT' })
  expect(await readFile(path, 'utf8')).toBe(changed)
  manager.close()
})

it('watches across repeated atomic replacements and pauses on bad input until fully revalidated', async t => {
  const { path, dir } = await fixture(t)
  const manager = await ConfigManager.open(path, { env })
  t.onTestFinished(() => manager.close())
  const events: ConfigEvent[] = []
  manager.subscribe(event => events.push(event))
  manager.watch()
  async function replace(content: string) {
    const tmp = join(dir, 'staging')
    await writeFile(tmp, content)
    await rename(tmp, path)
  }
  await replace('server: [' + env.SOUTH)
  await vi.waitFor(() => expect(manager.paused).toBe(true), { timeout: 3000 })
  expect(manager.current.workspaces.sample.review).toBe('off')
  expect(events[0]).toMatchObject({ type: 'invalid', code: 'INVALID_YAML' })
  expect(JSON.stringify(events)).not.toContain(env.SOUTH)

  const next = source.replace("'off'", "'required'").replace('8787', '8989')
  await replace(next)
  await vi.waitFor(() => expect(manager.paused).toBe(false), { timeout: 3000 })
  expect(manager.current.workspaces.sample.review).toBe('required')
  expect(manager.current.server.public_port).toBe(8787)
  expect(manager.pendingRestart).toBe(true)
  expect(events.at(-1)).toMatchObject({ type: 'applied', changedWorkspaces: ['sample'], pendingRestart: true })
  await replace(source)
  await vi.waitFor(() => expect(manager.pendingRestart).toBe(false), { timeout: 3000 })
  expect(manager.current.workspaces.sample.review).toBe('off')
  expect(await manager.reload()).toBe(true)
  expect(events).toHaveLength(3)
})

const writable = source.replace('    root: ./sample', [
  '    root: ./sample',
  '    trusted: true',
  '    allowed_write_globs: ["src/**"]',
].join('\r\n'))

it('freezes grants per task, pauses only new dispatch and irrevocably stops a withdrawn grant', async t => {
  const { path } = await fixture(t, writable)
  const manager = await ConfigManager.open(path, { env })
  const first = manager.lease('host', 'sample', 'patch')
  expect(() => first.assertActive('write')).not.toThrow()
  await manager.edit(['server', 'pause_new'], true)
  expect(() => manager.lease('host', 'sample', 'readonly')).toThrow('CONFIG_PAUSED')
  expect(() => first.assertActive('dispatch')).toThrow('CONFIG_PAUSED')
  expect(() => first.assertActive('write')).not.toThrow()

  await writeFile(path, writable.replace('["src/**"]', '["src/**", "test/**"]'))
  expect(await manager.reload()).toBe(true)
  const second = manager.lease('host', 'sample', 'patch')
  expect(first.workspace.allowed_write_globs).toEqual(['src/**'])
  expect(second.workspace.allowed_write_globs).toEqual(['src/**', 'test/**'])

  await writeFile(path, writable)
  expect(await manager.reload()).toBe(true)
  expect(() => first.assertActive('write')).not.toThrow()
  expect(second.revoked).toBe(true)
  await writeFile(path, writable.replace('["src/**"]', '["src/**", "test/**"]'))
  expect(await manager.reload()).toBe(true)
  expect(() => second.assertActive('write')).toThrow('CONFIG_REVOKED')
  manager.close()
  expect(first.revoked).toBe(true)
})

it('enforces agent and workspace modes in the physical directory and never migrates existing tasks', async t => {
  const limited = writable.replace('    workspaces: [sample]', [
    '    workspaces: [sample]',
    '    modes: [readonly, exec]',
    '    trusted_roots: [./sample, ./other]',
  ].join('\r\n'))
  const { path, dir } = await fixture(t, limited)
  await mkdir(join(dir, 'other'))
  await mkdir(join(dir, 'outside'))
  await symlink('../outside', join(dir, 'sample', 'escape'))
  const manager = await ConfigManager.open(path, { env })
  expect(() => manager.lease('host', 'sample', 'patch')).toThrow('CONFIG_FORBIDDEN')
  expect(() => manager.lease('host', 'sample', 'readonly', join(dir, 'sample', 'escape'))).toThrow('CONFIG_FORBIDDEN')
  const run = manager.lease('host', 'sample', 'exec')
  expect(() => run.assertActive('write')).toThrow('CONFIG_FORBIDDEN')
  const read = manager.lease('host', 'sample', 'readonly')
  expect(() => read.assertActive('exec')).toThrow('CONFIG_FORBIDDEN')

  await writeFile(path, 'invalid:')
  expect(await manager.reload()).toBe(false)
  expect(manager.paused).toBe(true)
  expect(() => run.assertActive('exec')).toThrow('CONFIG_PAUSED')
  await writeFile(path, limited.replace('root: ./sample', 'root: ./other'))
  expect(await manager.reload()).toBe(true)
  expect(run.workspace.root).toBe(join(dir, 'sample'))
  expect(() => run.assertActive('exec')).toThrow('CONFIG_REVOKED')
  expect(read.revoked).toBe(true)
  const fresh = manager.lease('host', 'sample', 'exec')
  expect(fresh.workspace.root).toBe(join(dir, 'other'))
  await writeFile(path, limited.replace('root: ./sample', 'root: ./other').replace('pause_new: false', 'enabled: false'))
  expect(await manager.reload()).toBe(true)
  expect(fresh.revoked).toBe(true)
  manager.close()
})

it('discovers a physical project once and only activates an approved template for opted-in agents', async t => {
  const yaml = source.replace('    workspaces: [sample]', '    workspaces: [sample]\n    templates: [node]') + [
    'discovery:',
    '  trusted_roots: [./sample, ./alias]',
    '  monorepo_globs: ["packages/*", "**/one"]',
    '  exclude: ["packages/skip"]',
    '  templates:',
    '    node:',
    '      approved: false',
    '      match: ["packages/one"]',
    '      policy:',
    '        trusted: true',
    '        default_mode: patch',
    '        allowed_write_globs: ["src/**"]',
    '        presets: {check: {cmd: pnpm, args: [typecheck], usage: [verify]}}',
    '        gatekeeper: {verify_presets: [check]}',
    '',
  ].join('\n')
  const { path, dir } = await fixture(t, yaml)
  const packages = join(dir, 'sample', 'packages')
  await symlink('sample', join(dir, 'alias'))
  for (const name of ['one', 'two', 'skip']) {
    await mkdir(join(packages, name), { recursive: true })
    await writeFile(join(packages, name, 'package.json'), '{"scripts":{"test":"unapproved"}}')
  }
  await writeFile(join(packages, 'one', 'pnpm-lock.yaml'), '')
  await mkdir(join(dir, 'outside'))
  await writeFile(join(dir, 'outside', 'package.json'), '{}')
  await symlink(join(dir, 'outside'), join(packages, 'escape'))
  await symlink('one', join(packages, 'another'))

  const manager = await ConfigManager.open(path, { env })
  const candidates = await manager.discover()
  expect(candidates.map(c => c.root)).toEqual([join(packages, 'one'), join(packages, 'two')])
  expect(candidates[0]).toMatchObject({ toolchain: 'pnpm', template: 'node', workspace: { trusted: false, presets: {} } })
  expect(candidates[1].toolchain).toBe('node')
  expect(manager.current.upstream_agents[0].workspaces).toEqual(['sample'])

  await manager.edit(['discovery', 'templates', 'node', 'approved'], true)
  const [project, other] = await manager.discover()
  expect(project.workspace.gatekeeper.verify_presets).toEqual(['check'])
  expect(other.workspace.trusted).toBe(false)
  expect(manager.current.upstream_agents[0].workspaces).toEqual(['sample', project.id])
  const active = manager.lease('host', project.id!, 'patch')
  expect(active.workspace.presets.check.cmd).toBe('pnpm')

  await writeFile(path, yaml.replace('approved: false', 'approved: true').replace('templates: [node]', 'templates: []'))
  expect(await manager.reload()).toBe(true)
  expect(active.revoked).toBe(true)
  expect(manager.current.upstream_agents[0].workspaces).toEqual(['sample'])
  manager.close()
})

it('denies ambiguous template matches and applies exclusions even through nested discovery roots', async t => {
  const yaml = source.replace('    workspaces: [sample]', '    workspaces: []\n    templates: [first, second]') + [
    'discovery:',
    '  trusted_roots: [./sample, ./sample/packages]',
    '  monorepo_globs: ["packages/*", "*"]',
    '  exclude: ["packages/private"]',
    '  templates:',
    '    first: {approved: true, match: ["packages/*", "*"], policy: {trusted: true}}',
    '    second: {approved: true, match: ["packages/shared"], policy: {trusted: true}}',
  ].join('\n')
  const { path, dir } = await fixture(t, yaml)
  for (const name of ['private', 'shared']) {
    await mkdir(join(dir, 'sample', 'packages', name), { recursive: true })
  }
  const manager = await ConfigManager.open(path, { env })
  const candidates = await manager.discover()
  expect(candidates.some(c => c.root.endsWith('/private'))).toBe(false)
  const shared = candidates.find(c => c.root.endsWith('/shared'))
  expect(shared?.ambiguous).toBe(true)
  expect(shared?.workspace.trusted).toBe(false)
  expect(shared?.id).toBeUndefined()
  manager.close()
})

it('keeps active and registered agents on their initial mode across default changes, reload and restart', async t => {
  const automatic = writable
    .replace('server:', 'server:\n  delegation: auto\n  default_delegation: auto')
    .replace('  sample:', '  sample:\n    delegation: auto')
  const { path } = await fixture(t, automatic)
  const manager = await ConfigManager.open(path, { env })
  t.onTestFinished(() => manager.close())
  const active = manager.lease('host', 'sample', 'readonly', undefined, 'auto')
  await manager.edit(['server', 'default_delegation'], 'off')
  expect(active.revoked).toBe(false)
  expect(manager.current.server.default_delegation).toBe('off')
  expect(manager.current.upstream_agents[0].delegation).toBe('auto')
  const restarted = await ConfigManager.open(path, { env })
  t.onTestFinished(() => restarted.close())
  expect(restarted.current.upstream_agents[0].delegation).toBe('auto')
  restarted.lease('host', 'sample', 'readonly', undefined, 'auto').close()
})

it('requires the explicit auto policy at every layer and a trusted project before automatic admission', async t => {
  const automatic = writable
    .replace('server:', 'server:\n  delegation: auto')
    .replace('  - id: host', '  - id: host\n    delegation: auto')
    .replace('  sample:', '  sample:\n    delegation: auto')
  const { path } = await fixture(t, automatic)
  const manager = await ConfigManager.open(path, { env })
  const active = manager.lease('host', 'sample', 'patch', undefined, 'auto')
  await manager.edit(['upstream_agents', 0, 'delegation'], 'manual')
  expect(active.revoked).toBe(true)
  expect(() => manager.lease('host', 'sample', 'readonly', undefined, 'auto')).toThrow('CONFIG_FORBIDDEN')
  const explicit = manager.lease('host', 'sample', 'readonly')
  await manager.edit(['workspaces', 'sample', 'delegation'], 'off')
  expect(explicit.revoked).toBe(true)
  expect(() => manager.lease('host', 'sample', 'readonly')).toThrow('CONFIG_FORBIDDEN')
  await writeFile(path, automatic.replace('trusted: true', 'trusted: false').replace('["src/**"]', '[]'))
  expect(await manager.reload()).toBe(true)
  expect(() => manager.lease('host', 'sample', 'readonly', undefined, 'auto')).toThrow('CONFIG_FORBIDDEN')
  manager.close()
})

it('loads the portable six-section example with loopback-only listeners and no automatic actions', async t => {
  const yaml = await readFile(new URL('../gemux.example.yaml', import.meta.url), 'utf8')
  const { path, dir } = await fixture(t, yaml)
  const manager = await ConfigManager.open(path, { env: {
    GEMUX_MCP_SECRET: env.SOUTH, GEMUX_ADMIN_TOKEN: env.ADMIN,
    GEMUX_AGENT_TOKEN: env.HOST, GEMUX_WORKSPACE_ROOT: join(dir, 'sample'),
  } })
  expect(manager.current.server.public_host).toBe('127.0.0.1')
  expect(manager.current.tunnel.mode).toBe('off')
  expect(manager.current.egolite.launch).toBe('off')
  expect(await manager.discover()).toEqual([])
  expect(manager.lease('example', 'example', 'readonly').workspace.root).toBe(join(dir, 'sample'))
  expect(() => manager.lease('example', 'example', 'exec')).toThrow('CONFIG_FORBIDDEN')
  manager.close()
})

it('refuses explicit shell command runners while keeping fixed executables usable', () => {
  const withCheck = (cmd: string, args: string[]) => withWorkspace({
    presets: { ...policy.presets, check: { ...checker, cmd, args } },
  })
  for (const [cmd, args] of [
    ['sh', ['-c', 'echo example']],
    ['/bin/bash', ['-lc', 'echo example']],
    ['zsh', ['-c', 'echo example']],
    ['pwsh', ['-Command', 'echo example']],
    ['cmd.exe', ['/c', 'echo example']],
    ['/usr/bin/env', ['sh', '-c', 'echo example']],
    ['pnpm', ['exec', 'sh', '-c', 'echo example']],
    ['sh -c echo example', []],
  ] satisfies [string, string[]][]) {
    expect(() => parseConfig(withCheck(cmd, args))).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }))
  }
  expect(parseConfig(withCheck('tools/check', ['--strict'])).workspaces.sample.presets.check.cmd).toBe('tools/check')
})

it('retains direct interpreter verification scripts after flags alongside declared indirect entries', () => {
  const withProgram = (cmd: string, args: string[]) => parseConfig(withWorkspace({
    presets: {
      ...policy.presets,
      check: { ...checker, cmd, args, entries: ['tools/settings.json'] },
    },
  })).workspaces.sample.presets.check.entries
  expect(withProgram('node', ['--no-warnings', './tools/check.mjs', 'edited.ts']))
    .toEqual(['tools/settings.json', 'tools/check.mjs'])
  expect(withProgram('/usr/bin/python3', ['-u', 'tools/check.py']))
    .toEqual(['tools/settings.json', 'tools/check.py'])
  expect(withProgram('node', ['-e', 'process.exit(0)'])).toEqual(['tools/settings.json'])
  expect(() => withProgram('node', ['--no-warnings', '../unapproved.js'])).toThrow()
})

it('keeps state separate from workspace and read roots even before state exists and on reload', async t => {
  const { path, dir } = await fixture(t)
  await symlink('sample', join(dir, 'alias'))
  for (const stateDir of [dir, join(dir, 'sample'), join(dir, 'alias', 'state', 'nested')]) {
    await expect(ConfigManager.open(path, { env, stateDir }))
      .rejects.toMatchObject({ code: 'UNSAFE_STATE_DIRECTORY' })
  }
  await mkdir(join(dir, 'separate'))
  const stateDir = join(dir, 'separate', 'state')
  const manager = await ConfigManager.open(path, { env, stateDir })
  await writeFile(path, source + '    extra_read_roots: [./separate]\n')
  expect(await manager.reload()).toBe(false)
  expect(manager.paused).toBe(true)
  expect(manager.current.workspaces.sample.extra_read_roots).toEqual([])
  manager.close()
})

it('applies preferences to new delegations while keeping a changed browser profile pending restart', async t => {
  const { path } = await fixture(t)
  const manager = await ConfigManager.open(path, { env })
  t.onTestFinished(() => manager.close())
  await writeFile(path, source + 'egolite: { web: { mode: task, model: neon } }\n')
  expect(await manager.reload()).toBe(true)
  expect(manager.pendingRestart).toBe(false)
  expect(manager.current.egolite.web).toEqual({ mode: 'task', model: 'neon' })
  for (const legacy of ['mode: chat', 'thinking: default', 'allow_chat_fallback: false']) {
    await writeFile(path, source + 'egolite: { web: { ' + legacy + ', model: auto } }\n')
    expect(await manager.reload()).toBe(false)
    expect(manager.paused).toBe(true)
    expect(manager.current.egolite.web).toEqual({ mode: 'task', model: 'neon' })
  }
  await writeFile(path, source + 'egolite: { profile: different, web: { model: hydrogen } }\n')
  expect(await manager.reload()).toBe(true)
  expect(manager.paused).toBe(false)
  expect(manager.pendingRestart).toBe(true)
  expect(manager.current.egolite.web).toEqual({ model: 'hydrogen' })
  expect(manager.current.egolite.profile).toBeUndefined()
})
