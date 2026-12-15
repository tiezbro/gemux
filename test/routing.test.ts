import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it, type TestContext } from 'vitest'
import type { Actor } from '../src/mcp/contracts.js'
import { ConfigManager } from '../src/config/manager.js'
import { callerKey, resolveRoute } from '../src/sandbox/router.js'
import { PathGuard } from '../src/sandbox/path-guard.js'
import { WorkspaceReader } from '../src/sandbox/reader.js'

const actor = { agent: 'host', caller: 'developer', session_id: 'same' }
const env = { SOUTH: 'a'.repeat(64), ADMIN: 'b'.repeat(32), HOST: 'c'.repeat(32) }
async function setup(t: TestContext, options: {
  nested?: boolean
  linked?: boolean
  type?: 'native' | 'mcp'
  extra?: boolean
} = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'routing-')))
  const root = join(dir, 'main')
  const sub = join(root, 'packages', 'one')
  await mkdir(sub, { recursive: true })
  const path = join(dir, 'gemux.yaml')
  const project = {
    root, trusted: true, delegation: 'manual', snapshot_retention: 20,
    allowed_write_globs: ['packages/*/src/**', '**/tests/*', 'private/**'],
    forbidden_paths: ['packages/one/src/keys', 'secret'], extra_read_roots: options.extra ? [dir] : [],
  }
  await writeFile(path, JSON.stringify({
    server: { mcp_secret: '${SOUTH}', admin_token: '${ADMIN}', delegation: 'manual' },
    workspaces: { project, ...(options.nested && { module: { root: sub } }) },
    upstream_agents: [{
      id: 'host', type: options.type, token: '${HOST}', workspaces: options.nested ? ['project', 'module'] : ['project'],
      delegation: 'manual', trusted_roots: options.linked ? [dir] : [],
    }],
  }))
  const config = await ConfigManager.open(path, { env })
  t.onTestFinished(async () => {
    config.close()
    await rm(dir, { recursive: true, force: true })
  })
  return { dir, path, root, sub, config }
}

it.for(['native', 'mcp'] as const)('refuses missing host evidence on %s even for a single named project', async (type, t) => {
  const { config, root } = await setup(t, { type })
  const explicit = { ...actor, cwd: root, trigger: 'manual' as const }
  const target = { workspace: 'project' }
  for (const who of [
    { ...explicit, cwd: undefined }, { ...explicit, trigger: undefined },
    { ...explicit, trigger: 'unverified' as Actor['trigger'] },
  ]) await expect(resolveRoute(config, who, target)).rejects.toThrow('ROUTE_DENIED')
  const route = await resolveRoute(config, explicit, target)
  expect(route.workspace.root).toBe(root)
})

it('requires every policy to grant automatic dispatch and revokes the correct lease on reload', async t => {
  const { config, root } = await setup(t, { type: 'native' })
  const host = { ...actor, cwd: root }
  const automatic = () => resolveRoute(config, { ...host, trigger: 'auto' }, {})
  const manual = () => resolveRoute(config, { ...host, trigger: 'manual' }, {})
  const policy = ['workspaces', 'project', 'delegation']
  for (const path of [['server', 'delegation'], ['upstream_agents', 0, 'delegation'], policy]) {
    await expect(automatic()).rejects.toThrow('CONFIG_FORBIDDEN')
    await config.edit(path, 'auto')
  }
  const permitted = await automatic()
  const explicit = await manual()
  expect(permitted.identity).toBe(explicit.identity)
  await config.edit(policy, 'manual')
  expect(permitted.lease.revoked).toBe(true)
  await explicit.recheck()
  await config.edit(policy, 'off')
  expect(explicit.lease.revoked).toBe(true)
  await expect(manual()).rejects.toThrow('CONFIG_FORBIDDEN')
  await expect(automatic()).rejects.toThrow('CONFIG_FORBIDDEN')
})

it.for(['agent', 'project'])('revokes a live patch lease if %s withdraws execution', async (source, t) => {
  const { config, path, root } = await setup(t, { type: 'native' })
  const host = { ...actor, cwd: root, trigger: 'manual' as const }
  const before = await resolveRoute(config, host, { mode: 'patch' })
  const initial = await readFile(path, 'utf8')
  const next = JSON.parse(initial)
  const policy = source === 'agent' ? next.upstream_agents[0] : next.workspaces.project
  policy.modes = ['readonly', 'patch']
  await writeFile(path, JSON.stringify(next))
  expect(await config.reload()).toBe(true)
  expect(before.lease.revoked).toBe(true)
  const narrowed = await resolveRoute(config, host, { mode: 'patch' })
  await writeFile(path, initial)
  expect(await config.reload()).toBe(true)
  await expect(before.recheck()).rejects.toThrow('CONFIG_REVOKED')
  await narrowed.recheck()
  const frozen = source === 'agent' ? narrowed.lease.agent : narrowed.workspace
  expect(frozen.modes).not.toContain('exec')
})

it('retires the old lease and isolates history when the host adapter changes', async t => {
  const { config, path, root } = await setup(t, { type: 'native' })
  const host = { ...actor, cwd: root, trigger: 'manual' as const }
  const prior = await resolveRoute(config, host, {})
  const next = JSON.parse(await readFile(path, 'utf8'))
  next.upstream_agents[0].adapter = 'pi'
  await writeFile(path, JSON.stringify(next))
  expect(await config.reload()).toBe(true)
  expect(prior.lease.revoked).toBe(true)
  expect((await resolveRoute(config, host, {})).identity).not.toBe(prior.identity)
})

it('does not let tool arguments supply a session or choose between overlapping host policies', async t => {
  const { config, sub } = await setup(t, { type: 'native', nested: true })
  const host: Actor = { agent: actor.agent, caller: actor.caller, cwd: sub, trigger: 'manual' }
  await expect(resolveRoute(config, host, { workspace: 'project' })).rejects.toThrow('AMBIGUOUS_WORKSPACE')
  const chosen = { ...host, workspace: 'module' }
  await expect(resolveRoute(config, chosen, { session_id: 'chosen-by-tool' })).rejects.toThrow('ROUTE_DENIED')
  const first = await resolveRoute(config, chosen, { delegation_id: 'one' })
  const again = await resolveRoute(config, chosen, { delegation_id: 'one', session_id: first.session })
  const second = await resolveRoute(config, chosen, { delegation_id: 'two' })
  expect(first.identity).toBe(again.identity)
  expect(second.identity).not.toBe(first.identity)
  await expect(resolveRoute(config, chosen, {
    delegation_id: 'two', session_id: first.session,
  })).rejects.toThrow('ROUTE_DENIED')
})

it('blocks external read roots and symlink aliases on a real host, even with an approved extra root', async t => {
  const { config, root, sub, dir } = await setup(t, { type: 'mcp', extra: true })
  await writeFile(join(dir, 'outside.txt'), 'not for this delegation')
  await symlink(dir, join(sub, 'escape'))
  for (const cwd of [root, sub]) {
    const route = await resolveRoute(config, { ...actor, cwd, trigger: 'manual' }, {})
    const guard = new PathGuard(route.workspace.root, route.workspace)
    await expect(guard.read('@0/outside.txt')).rejects.toThrow('FORBIDDEN_PATH')
    const alias = cwd === sub ? 'escape' : 'packages/one/escape'
    await expect(guard.read(alias + '/outside.txt')).rejects.toThrow('FORBIDDEN_PATH')
  }
  expect(config.current.workspaces.project.extra_read_roots).toEqual([dir])
  const strict = new PathGuard(root, { ...config.current.workspaces.project, worktree_only: true })
  await expect(strict.read('@0/outside.txt')).rejects.toThrow('FORBIDDEN_PATH')
})

it('protects future files registered through an alias of the workspace', async t => {
  const { root, dir } = await setup(t)
  const alias = join(dir, 'alias')
  await symlink(root, alias)
  const guard = new PathGuard(alias, {
    allowed_write_globs: ['**'],
    protected_paths: [join(alias, 'local'), join(alias, 'future', 'private')],
  })
  await expect(guard.write('future/private/settings', true)).rejects.toThrow('FORBIDDEN_PATH')
  await expect(guard.write('future/PRIVATE/settings', true)).rejects.toThrow('FORBIDDEN_PATH')
  await writeFile(join(root, 'local'), 'private')
  await mkdir(join(root, 'future', 'private'), { recursive: true })
  await writeFile(join(root, 'future', 'private', 'settings'), 'private')
  await expect(guard.read('local')).rejects.toThrow('FORBIDDEN_PATH')
  await expect(guard.read('future/private/settings')).rejects.toThrow('FORBIDDEN_PATH')
  expect(await guard.write('future/public', true)).toBe(join(root, 'future', 'public'))
})

it('keeps one physical tree across plain directory aliases but separates narrower identities', async t => {
  const { config, dir, root, sub } = await setup(t)
  const alias = join(dir, 'alias')
  await symlink(root, alias)
  const first = await resolveRoute(config, actor, {})
  const same = await resolveRoute(config, { ...actor, cwd: alias }, { mode: 'patch' })
  const nested = await resolveRoute(config, { ...actor, cwd: sub }, {})
  expect(first.workspace.root).toBe(root)
  expect(first.identity).toBe(same.identity)
  expect(first.caller).toBe(callerKey(actor, 'same'))
  expect(first.tree_id).toBe(nested.tree_id)
  expect(nested.identity).not.toBe(first.identity)
  expect(nested.workspace.root).toBe(sub)
  for (const delta of [{ caller: 'other' }, { controller: 'other' }, { branch_id: 'fork' }]) {
    const other = await resolveRoute(config, { ...actor, ...delta }, {})
    expect(other.caller).not.toBe(first.caller)
    expect(other.identity).not.toBe(first.identity)
  }
  const narrowed = await resolveRoute(config, { ...actor, modes: ['readonly'] }, {})
  expect(narrowed.identity).not.toBe(first.identity)
})

it('refuses identity mismatches, incomplete lineage, disabled actors and ambiguous nested candidates', async t => {
  const { config, sub } = await setup(t, { nested: true })
  await expect(resolveRoute(config, actor, {})).rejects.toThrow('AMBIGUOUS_WORKSPACE')
  await expect(resolveRoute(config, { ...actor, cwd: sub }, {})).rejects.toThrow('AMBIGUOUS_WORKSPACE')
  const bound = { ...actor, workspace: 'project' }
  for (const [who, args] of [
    [bound, { workspace: 'module' }],
    [bound, { session_id: 'other' }],
    [{ ...bound, agent: 'unknown' }, {}],
    [{ ...bound, parent: 'self' }, {}],
    [{ ...bound, disabled: true }, {}],
    [{ ...bound, modes: ['readonly'] }, { mode: 'patch' }],
  ] satisfies [Actor, Parameters<typeof resolveRoute>[2]][]) await expect(resolveRoute(config, who, args)).rejects.toThrow('ROUTE_DENIED')

  const unbound = { agent: actor.agent, caller: actor.caller, workspace: 'project' }
  const first = await resolveRoute(config, unbound, { delegation_id: 'one' })
  const again = await resolveRoute(config, unbound, { delegation_id: 'one' })
  const second = await resolveRoute(config, unbound, { delegation_id: 'two' })
  expect(first.session).toBe(again.session)
  expect(first.session).not.toBe(second.session)
})

it('keeps workspace-relative write and exclusion rules when the effective root is narrower', async t => {
  const { root, sub, config, dir } = await setup(t)
  const route = await resolveRoute(config, { ...actor, cwd: root, scope: 'packages/one' }, { mode: 'patch' })
  expect(route.workspace.root).toBe(sub)
  const guard = new PathGuard(route.workspace.root, route.workspace)
  expect(await guard.write('src/index.ts', true)).toBe(join(sub, 'src/index.ts'))
  expect(await guard.write('tests/test.ts', true)).toBe(join(sub, 'tests/test.ts'))
  await expect(guard.write('src/keys/password.txt', true)).rejects.toThrow('FORBIDDEN_PATH')
  await expect(guard.write('private/index.ts', true)).rejects.toThrow('FORBIDDEN_PATH')
  await mkdir(join(root, 'secret'))
  await symlink(dir, join(sub, 'escape'))
  for (const scope of ['../..', 'escape']) {
    await expect(resolveRoute(config, { ...actor, cwd: sub, scope }, {})).rejects.toThrow('ROUTE_DENIED')
  }
  await expect(resolveRoute(config, { ...actor, cwd: join(root, 'secret') }, {})).rejects.toThrow('ROUTE_DENIED')
})

it('never redirects a workspace check to a same-named script or package in a narrower directory', async t => {
  const { root, sub, path, config } = await setup(t, { type: 'native' })
  await repository(root)
  await writeFile(join(root, 'verify.mjs'), 'process.exit(1)')
  await writeFile(join(sub, 'verify.mjs'), 'process.exit(0)')
  const next = JSON.parse(await readFile(path, 'utf8'))
  next.workspaces.project.presets = {
    check: { cmd: process.execPath, args: ['verify.mjs'], usage: ['verify', 'quick', 'manual'] },
    test: { cmd: 'npm', args: ['test'], usage: ['verify', 'manual'] },
  }
  next.workspaces.project.gatekeeper = { verify_presets: ['check'] }
  await writeFile(path, JSON.stringify(next))
  expect(await config.reload()).toBe(true)
  const host: Actor = { ...actor, cwd: root, trigger: 'manual', modes: ['readonly', 'patch', 'exec'] }
  const project = await resolveRoute(config, host, {})
  expect(project.workspace.gatekeeper.verify_presets).toEqual(['check'])
  expect(project.workspace.presets.check.entries).toEqual(['verify.mjs'])
  for (const caller of [{ ...host, cwd: sub }, { ...host, scope: 'packages/one' }]) {
    const route = await resolveRoute(config, caller, {})
    expect(route.workspace.root).toBe(sub)
    expect(route.tree_id).toBe(project.tree_id)
    expect(route.mode).toBe('patch')
    expect(route.workspace.presets).toEqual({})
    expect(route.workspace.gatekeeper.verify_presets).toEqual([])
    expect((await resolveRoute(config, caller, { mode: 'readonly' })).identity).toBe(route.identity)
  }
  next.workspaces.module = {
    root: sub, trusted: true, presets: { check: next.workspaces.project.presets.check },
    gatekeeper: { verify_presets: ['check'] },
  }
  next.upstream_agents[0].workspaces.push('module')
  await writeFile(path, JSON.stringify(next))
  expect(await config.reload()).toBe(true)
  const approved = await resolveRoute(config, { ...host, cwd: sub, workspace: 'module' }, {})
  expect(approved.tree_id).toBe(project.tree_id)
  expect(approved.workspace.gatekeeper.verify_presets).toEqual(['check'])
  expect(approved.workspace.presets.check.entries).toEqual(['verify.mjs'])
})

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await promisify(execFile)('git', [
    '-c', 'user.name=Example', '-c', 'user.email=user@example.invalid',
    '-c', 'core.hooksPath=/dev/null', ...args,
  ], {
    cwd, env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    },
  })
  return stdout.trimEnd()
}

async function repository(root: string) {
  await git(root, 'init', '-b', 'main')
  await git(root, 'commit', '--allow-empty', '-m', 'initial')
}

async function inheritedFixture(t: TestContext, id = 'omp') {
  const f = await setup(t)
  await repository(f.root)
  const data = JSON.parse(await readFile(f.path, 'utf8'))
  const registered = data.workspaces.project
  data.workspaces = {}
  data.server.review = 'required'
  data.server.max_self_heal_retries = 1
  const agent = data.upstream_agents[0]
  Object.assign(agent, {
    id, type: 'native', adapter: id === 'omp' ? 'pi' : 'stdio',
    policy_source: 'host', delegation: 'auto', workspaces: [],
  })
  async function reload() {
    await writeFile(f.path, JSON.stringify(data))
    expect(await f.config.reload()).toBe(true)
  }
  await reload()
  const host: Actor = {
    ...actor, agent: id, cwd: f.root, trigger: 'auto', modes: ['readonly', 'patch', 'exec'],
  }
  return { ...f, host, data, agent, registered, reload }
}

it.for(['omp', 'hermes'])('inherits %s native grants for a live Git checkout without registering any folder', async (id, t) => {
  const { host, config, root, sub, dir, path } = await inheritedFixture(t, id)
  const before = await readFile(path, 'utf8')
  const first = await resolveRoute(config, host, {})
  expect(first.workspaceId).toMatch(/^host-[a-f0-9]{24}$/)
  expect(first.mode).toBe('patch')
  expect(first.workspace).toMatchObject({
    root, worktree_only: true, extra_read_roots: [], allowed_write_globs: ['**'],
    review: 'required', gatekeeper: { max_self_heal_retries: 1, verify_presets: ['worktree-check'] },
    presets: { 'worktree-check': { cmd: 'gemux:worktree-check', kind: 'check', usage: ['verify'] } },
  })
  const guard = new PathGuard(root, first.workspace)
  expect(await guard.write('new.txt', true)).toEqual(join(root, 'new.txt'))
  for (const name of ['.git/config', '.env', '../other', 'private.pem', '.ssh/id_rsa']) {
    await expect(guard.write(name, true)).rejects.toThrow('FORBIDDEN_PATH')
  }
  const linked = join(dir, 'feature')
  await git(root, 'worktree', 'add', '-b', 'feature', linked)
  const second = await resolveRoute(config, { ...host, cwd: linked }, {})
  expect(second.tree_id).not.toEqual(first.tree_id)
  expect(second.workspaceId).not.toEqual(first.workspaceId)
  expect(second.workspace.root).toEqual(linked)
  const narrowed = await resolveRoute(config, { ...host, cwd: sub }, {})
  expect(narrowed.tree_id).toEqual(first.tree_id)
  expect(narrowed.identity).not.toEqual(first.identity)
  expect(narrowed.workspace.root).toBe(sub)
  const scoped = await resolveRoute(config, { ...host, scope: 'packages/one' }, {})
  expect(scoped.workspace.root).toBe(sub)
  expect(scoped.workspace.gatekeeper.verify_presets).toEqual(['worktree-check'])
  expect(scoped.tree_id).toBe(first.tree_id)
  const read = await resolveRoute(config, { ...host, modes: ['readonly'] }, {})
  expect(read.mode).toBe('readonly')
  expect(read.workspace.allowed_write_globs).toEqual([])
  expect(read.workspace.gatekeeper.verify_presets).toEqual([])
  expect(read.identity).not.toEqual(first.identity)
  await expect(resolveRoute(config, { ...host, modes: ['readonly'] }, { mode: 'patch' })).rejects.toThrow('ROUTE_DENIED')
  expect((await resolveRoute(config, host, { workspace: first.workspaceId })).identity).toBe(first.identity)
  expect(config.current.workspaces).toEqual({})
  expect(await readFile(path, 'utf8')).toEqual(before)
})

it('does not turn a host checkout into a bypass for excluded subprojects or their aliases', async t => {
  const { config, host, root, sub, data, reload } = await inheritedFixture(t)
  const initial = await resolveRoute(config, host, {})
  await writeFile(join(sub, 'private.txt'), 'private')
  await symlink(sub, join(root, 'alias'))
  data.workspaces.excluded = { root: sub, enabled: false }
  await reload()
  expect(initial.lease.revoked).toBe(true)
  const inherited = await resolveRoute(config, host, {})
  const guard = new PathGuard(root, inherited.workspace)
  expect(await guard.write('new.txt', true)).toBe(join(root, 'new.txt'))
  for (const name of ['packages/one', 'alias']) {
    await expect(guard.read(name + '/private.txt')).rejects.toThrow('FORBIDDEN_PATH')
    await expect(guard.write(name + '/new.txt', true)).rejects.toThrow('FORBIDDEN_PATH')
  }
  await expect(resolveRoute(config, { ...host, cwd: sub }, {})).rejects.toThrow('ROUTE_DENIED')
  await expect(resolveRoute(config, { ...host, scope: sub }, {})).rejects.toThrow('ROUTE_DENIED')
})

it('requires native session evidence and verifies the actual Git checkout, branch and host scope', async t => {
  const { config, host, root, dir, path, sub } = await inheritedFixture(t)
  for (const missing of [
    { cwd: undefined }, { cwd: dir }, { session_id: undefined }, { modes: undefined }, { modes: [] },
    { scope: '..' }, { trigger: undefined }, { workspace: 'picked' },
  ]) await expect(resolveRoute(config, { ...host, ...missing }, {})).rejects.toThrow('ROUTE_DENIED')
  await expect(resolveRoute(config, host, { workspace: 'chosen-by-tool' })).rejects.toThrow('ROUTE_DENIED')
  await expect(resolveRoute(config, host, { session_id: 'chosen-by-tool' })).rejects.toThrow('ROUTE_DENIED')
  const unsafe = await ConfigManager.open(path, { env, stateDir: sub })
  try {
    await expect(resolveRoute(unsafe, host, {})).rejects.toThrow('UNSAFE_STATE_DIRECTORY')
  } finally { unsafe.close() }
  const linked = join(dir, 'checkout'), copy = join(dir, 'copy')
  await git(root, 'worktree', 'add', '-b', 'another', linked)
  await mkdir(copy)
  await writeFile(join(copy, '.git'), await readFile(join(linked, '.git')))
  await expect(resolveRoute(config, { ...host, cwd: copy }, {})).rejects.toThrow('ROUTE_DENIED')
  const prior = await resolveRoute(config, host, {})
  await git(root, 'switch', '-c', 'new-branch')
  await expect(prior.recheck()).rejects.toThrow('ROUTE_CHANGED')
  expect(prior.lease.revoked).toBe(true)
})

it('does not bypass explicit project checks, denied projects, or a host narrowing during a lease', async t => {
  const { config, host, data, agent, registered, reload, root, dir } = await inheritedFixture(t)
  const previous = await resolveRoute(config, host, {})
  const linked = join(dir, 'checkout')
  await git(root, 'worktree', 'add', '-b', 'work', linked)
  const linkedHost = { ...host, cwd: linked }
  const previousLinked = await resolveRoute(config, linkedHost, {})
  data.workspaces.authorized = {
    ...registered, presets: { verify: { cmd: 'node', args: ['check.js'], usage: ['manual', 'verify'] } },
    gatekeeper: { verify_presets: ['verify'] },
  }
  await reload()
  expect(previous.lease.revoked).toBe(true)
  expect(previousLinked.lease.revoked).toBe(true)
  for (const who of [host, linkedHost]) await expect(resolveRoute(config, who, {})).rejects.toThrow('ROUTE_DENIED')
  agent.workspaces = ['authorized']
  await reload()
  const direct = await resolveRoute(config, host, {})
  const checkout = await resolveRoute(config, linkedHost, {})
  expect(checkout.workspace.root).toBe(linked)
  expect(checkout.workspace.allowed_write_globs).toEqual(registered.allowed_write_globs)
  expect(checkout.workspace.gatekeeper.verify_presets).toEqual(['verify'])
  expect(checkout.workspace.presets.verify.entries).toEqual(['check.js'])
  data.workspaces.authorized.delegation = 'off'
  await reload()
  expect(direct.lease.revoked).toBe(true)
  expect(checkout.lease.revoked).toBe(true)
  await expect(resolveRoute(config, linkedHost, {})).rejects.toThrow('CONFIG_FORBIDDEN')
  data.workspaces.authorized = { root }
  await reload()
  expect((await resolveRoute(config, host, {})).mode).toBe('readonly')
  await expect(resolveRoute(config, host, { mode: 'patch' })).rejects.toThrow('CONFIG_FORBIDDEN')
  data.workspaces.authorized.enabled = false
  await reload()
  await expect(resolveRoute(config, host, {})).rejects.toThrow('CONFIG_FORBIDDEN')
})

it('does not borrow authority from another linked checkout of the same repository', async t => {
  const { config, host, data, agent, registered, reload, root, dir } = await inheritedFixture(t)
  const sibling = join(dir, 'sibling')
  const next = join(dir, 'next')
  await git(root, 'worktree', 'add', '-b', 'sibling', sibling)
  await git(root, 'worktree', 'add', '-b', 'next', next)
  data.workspaces.sibling = {
    ...registered, root: sibling,
    presets: { private: { cmd: 'node', args: ['private.js'], usage: ['manual', 'verify'] } },
    gatekeeper: { verify_presets: ['private'] },
  }
  agent.workspaces = ['sibling']
  await reload()
  const other = await resolveRoute(config, { ...host, cwd: next }, {})
  expect(other.workspace.root).toBe(next)
  expect(Object.keys(other.workspace.presets)).toEqual(['worktree-check'])
  await expect(resolveRoute(config, { ...host, cwd: next }, { workspace: 'sibling' })).rejects.toThrow('ROUTE_DENIED')
})

it('rechecks auto, explicit roots, pause, policy changes and agent rights on a transient route', async t => {
  const { config, host, data, agent, reload, sub } = await inheritedFixture(t)
  const automatic = () => resolveRoute(config, host, {})
  const manual = () => resolveRoute(config, { ...host, trigger: 'manual' }, {})
  const first = await automatic()
  const saved = await manual()
  agent.delegation = 'manual'
  await reload()
  expect(first.lease.revoked).toBe(true)
  await saved.recheck()
  await expect(automatic()).rejects.toThrow('CONFIG_FORBIDDEN')
  data.server.pause_new = true
  await reload()
  await expect(manual()).rejects.toThrow('CONFIG_PAUSED')
  await saved.recheck()
  data.server.pause_new = false
  agent.modes = ['readonly']
  await reload()
  expect(saved.lease.revoked).toBe(true)
  const read = await manual()
  expect(read.mode).toBe('readonly')
  agent.trusted_roots = [sub]
  await reload()
  expect(read.lease.revoked).toBe(true)
  await expect(manual()).rejects.toThrow('CONFIG_FORBIDDEN')
  agent.trusted_roots = []
  agent.delegation = 'auto'
  await reload()
  const beforeOff = await automatic()
  data.server.delegation = 'off'
  await reload()
  expect(beforeOff.lease.revoked).toBe(true)
  await expect(manual()).rejects.toThrow('CONFIG_FORBIDDEN')
  data.server.delegation = 'manual'
  await reload()
  const present = await automatic()
  agent.policy_source = 'config'
  await reload()
  expect(present.lease.revoked).toBe(true)
  await expect(manual()).rejects.toThrow('ROUTE_DENIED')
})

it('keeps a binding across retention changes but separates new history visibility and host types', async t => {
  const { config, root } = await setup(t, { type: 'native' })
  const host = { ...actor, cwd: root, trigger: 'manual' as const }
  const first = await resolveRoute(config, host, {})
  await config.edit(['workspaces', 'project', 'snapshot_retention'], 7)
  const next = await resolveRoute(config, host, {})
  expect(next.identity).toBe(first.identity)
  expect(next.workspace.snapshot_retention).toBe(7)
  await config.edit(['workspaces', 'project', 'forbidden_paths', 1], 'secret-v2')
  const changed = await resolveRoute(config, host, {})
  expect(changed.identity).not.toBe(first.identity)
  expect(first.lease.revoked).toBe(true)
  await config.edit(['upstream_agents', 0, 'type'], 'mcp')
  expect((await resolveRoute(config, host, {})).identity).not.toBe(changed.identity)
})

it('excludes nested repositories and linked worktrees from host reads, writes and scans', async t => {
  const { config, root } = await setup(t, { type: 'native' })
  await repository(root)
  const route = await resolveRoute(config, { ...actor, cwd: root, trigger: 'manual' }, { mode: 'patch' })
  const guard = new PathGuard(route.workspace.root, route.workspace)
  const reader = new WorkspaceReader(guard)
  const nested = join(root, 'private', 'repo')
  await mkdir(nested, { recursive: true })
  await repository(nested)
  await git(root, 'worktree', 'add', '-b', 'topic', join(root, 'private', 'linked'))
  await writeFile(join(root, 'private', 'visible.txt'), 'visible text')
  for (const name of ['repo', 'linked']) {
    const file = 'private/' + name + '/private.txt'
    await writeFile(join(root, file), 'invisible text')
    await symlink(join(root, file), join(root, name + '-alias'))
    await expect(guard.read(file)).rejects.toThrow('FORBIDDEN_PATH')
    await expect(guard.write(file)).rejects.toThrow('FORBIDDEN_PATH')
    await expect(guard.write('private/' + name + '/new.txt', true)).rejects.toThrow('FORBIDDEN_PATH')
    await expect(guard.read(name + '-alias')).rejects.toThrow('FORBIDDEN_PATH')
  }
  await symlink(join(root, 'private', 'visible.txt'), join(root, 'allowed'))
  expect(await guard.read('allowed')).toBe(join(root, 'private', 'visible.txt'))
  const result = await reader.snapshot()
  expect(result.tree).toContain('private/visible.txt')
  expect(JSON.stringify(result)).not.toMatch(/private\/(?:repo|linked)/)
  expect((await reader.search({ pattern: 'text' })).matches.map(match => match.path))
    .toEqual(['private/visible.txt'])
})

it('maintains a writer across subprojects and a binding across commits, but rejects branch drift', async t => {
  const { root, config, sub } = await setup(t, { nested: true })
  await repository(root)
  const first = await resolveRoute(config, actor, { workspace: 'project' })
  const nested = await resolveRoute(config, actor, { workspace: 'module' })
  expect(nested.tree_id).toBe(first.tree_id)
  expect(nested.workspace.root).toBe(sub)
  expect(nested.identity).not.toBe(first.identity)
  await git(root, 'commit', '--allow-empty', '-m', 'ordinary commit')
  await first.recheck()
  expect((await resolveRoute(config, actor, { workspace: 'project' })).identity).toBe(first.identity)

  await git(root, 'switch', '-c', 'next')
  await expect(first.recheck()).rejects.toThrow('ROUTE_CHANGED')
  const next = await resolveRoute(config, actor, { workspace: 'project' })
  expect(next.tree_id).toBe(first.tree_id)
  expect(next.identity).not.toBe(first.identity)
  expect(first.lease.revoked).toBe(true)
  await git(root, 'switch', '--detach')
  const detached = await resolveRoute(config, actor, { workspace: 'project' })
  await git(root, 'commit', '--allow-empty', '-m', 'detached commit')
  await expect(detached.recheck()).rejects.toThrow('ROUTE_CHANGED')
})

it('revalidates the real caller directory even when an absolute subdirectory is still accessible', async t => {
  const { config, dir, root, sub } = await setup(t, { type: 'native', linked: true })
  await repository(root)
  const linked = join(dir, 'linked')
  await git(root, 'worktree', 'add', '-b', 'topic', linked)
  const cwd = join(dir, 'current')
  const host = { ...actor, cwd, trigger: 'manual' as const }
  await symlink(root, cwd)
  const original = await resolveRoute(config, host, {})
  const scoped = await resolveRoute(config, { ...host, scope: sub }, {})
  await unlink(cwd)
  await symlink(linked, cwd)
  await expect(scoped.recheck()).rejects.toThrow('ROUTE_CHANGED')
  const other = await resolveRoute(config, host, {})
  expect(other.tree_id).not.toBe(original.tree_id)
  expect(other.identity).not.toBe(original.identity)
  await unlink(cwd)
  await symlink(root, cwd)
  expect((await resolveRoute(config, host, {})).identity).toBe(original.identity)
})

it('requires trusted storage and bidirectional repository registration for external linked trees', async t => {
  const { dir, root, config } = await setup(t, { linked: true })
  await repository(root)
  const linked = join(dir, 'linked')
  await git(root, 'worktree', 'add', '-b', 'topic', linked)
  const owner = await resolveRoute(config, actor, {})
  const route = await resolveRoute(config, { ...actor, cwd: linked }, {})
  expect(route.workspace.root).toBe(linked)
  expect(route.tree_id).not.toBe(owner.tree_id)
  expect(route.identity).not.toBe(owner.identity)
  await route.recheck()

  const fake = join(dir, 'fake')
  await mkdir(fake)
  await writeFile(join(fake, '.git'), await readFile(join(linked, '.git')))
  await expect(resolveRoute(config, { ...actor, cwd: fake }, {})).rejects.toThrow('ROUTE_DENIED')
  const metadata = await git(linked, 'rev-parse', '--absolute-git-dir')
  await writeFile(join(metadata, 'gitdir'), join(fake, '.git') + '\n')
  await expect(route.recheck()).rejects.toThrow('ROUTE_CHANGED')
  await expect(resolveRoute(config, { ...actor, cwd: linked }, {})).rejects.toThrow('ROUTE_DENIED')

  const untrusted = await setup(t)
  await repository(untrusted.root)
  const other = join(untrusted.dir, 'linked')
  await git(untrusted.root, 'worktree', 'add', '-b', 'topic', other)
  await expect(resolveRoute(untrusted.config, { ...actor, cwd: other }, {})).rejects.toThrow('ROUTE_DENIED')
})
