import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, join, isAbsolute, relative, resolve } from 'node:path'
import { promisify, isDeepStrictEqual } from 'node:util'
import { PathGuard, type GuardOptions } from './path-guard.js'
import type { ConfigManager, ConfigLease } from '../config/manager.js'
import type { Mode, Workspace } from '../config/schema.js'
import { inside, narrow } from '../config/paths.js'
import { problem } from '../config/schema.js'
import type { Actor } from '../mcp/contracts.js'

export interface Route {
  identity: string
  tree_id: string
  caller: string
  workspace: Workspace & Pick<GuardOptions, 'worktree_only'>
  workspaceId: string
  session: string
  mode: Mode
  lease: ConfigLease
  recheck(): Promise<void>
}

interface Target {
  workspace?: string
  session_id?: string
  mode?: Mode
  delegation_id?: string
}

function hash(...parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

export function callerKey(actor: Actor, session: string) {
  return hash('caller', actor.agent, actor.caller, actor.controller, actor.parent, actor.branch_id, session)
}

async function physical(path: string) {
  const info = await stat(path, { bigint: true })
  return hash(info.dev.toString(), info.ino.toString(), info.birthtimeNs.toString())
}

async function directory(path: string) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw problem('ROUTE_DENIED')
  const actual = await realpath(path).catch(() => undefined)
  if (!actual || !(await stat(actual)).isDirectory()) throw problem('ROUTE_DENIED')
  return actual
}

async function gitRoot(path: string) {
  for (let dir = path; ; dir = dirname(dir)) {
    const marker = await lstat(join(dir, '.git')).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw problem('ROUTE_DENIED')
    })
    if (marker) {
      if (!marker.isDirectory() && !(marker.isFile() && marker.nlink === 1)) throw problem('ROUTE_DENIED')
      return dir
    }
    if (dir === dirname(dir)) return
  }
}

async function pointer(file: string, label = '') {
  const info = await lstat(file)
  if (!info.isFile() || info.nlink !== 1 || info.size > 8192) throw problem('ROUTE_DENIED')
  const line = (await readFile(file, 'utf8')).trimEnd()
  if (!line.startsWith(label) || /[\r\n]/.test(line)) throw problem('ROUTE_DENIED')
  return realpath(resolve(dirname(file), line.slice(label.length)))
}

async function inspectGit(selected: string) {
  const top = await gitRoot(selected)
  if (!top) return
  const { stdout } = await promisify(execFile)('git', [
    '-c', 'core.fsmonitor=false', 'rev-parse', '--path-format=absolute',
    '--show-toplevel', '--git-dir', '--git-common-dir',
  ], {
    cwd: selected, timeout: 5000,
    env: {
      PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
    },
  })
  const [gitTop, git, common, ...rest] = stdout.trimEnd().split('\n')
  if (rest.length || gitTop !== top || await realpath(git) !== git || await realpath(common) !== common) {
    throw problem('ROUTE_DENIED')
  }
  const marker = join(top, '.git')
  if (common === git) {
    if (git !== marker) throw problem('ROUTE_DENIED')
  } else if (dirname(git) !== join(common, 'worktrees') || await pointer(marker, 'gitdir: ') !== git ||
             await pointer(join(git, 'gitdir')) !== marker || await pointer(join(git, 'commondir')) !== common) {
    throw problem('ROUTE_DENIED')
  }
  // Symbolic HEAD is stable over normal commits. Detached HEAD binds a specific commit.
  const branch = (await readFile(join(git, 'HEAD'), 'utf8')).trimEnd()
  if (!/^(?:ref: refs\/heads\/\S+|[a-f0-9]{40}|[a-f0-9]{64})$/.test(branch)) throw problem('ROUTE_DENIED')
  return { top, common, git, git_id: await physical(git), common_id: await physical(common), branch }
}

async function linkedBase(policy: Workspace, cwd: string) {
  const [source, target] = await Promise.all([inspectGit(policy.root), inspectGit(cwd)])
  if (!source || !target || source.common !== target.common || target.git === target.common) return
  const base = join(target.top, relative(source.top, policy.root))
  if (inside(base, cwd) && await realpath(base) === base) return base
}

async function mapping(policy: Workspace, base: string, selected: string) {
  const info = await inspectGit(selected)
  if (info && !inside(info.top, base)) throw problem('ROUTE_DENIED')
  if (base !== policy.root && await linkedBase(policy, selected) !== base) throw problem('ROUTE_DENIED')
  return { tree_id: await physical(info?.top ?? policy.root), info, scope: await physical(selected) }
}

async function scoped(policy: Workspace, base: string, cwd: string, scope?: string) {
  const root = scope === undefined ? cwd : await directory(resolve(cwd, scope))
  if (!inside(cwd, root) || !inside(base, root)) throw problem('ROUTE_DENIED')
  const prefix = relative(base, root)
  const guard = new PathGuard(base, policy)
  const checked = await guard.read(prefix || '.').catch(() => undefined)
  if (checked !== root) throw problem('ROUTE_DENIED')
  if (!prefix) return { ...policy, root }
  return {
    ...policy, root,
    allowed_write_globs: narrow(policy.allowed_write_globs, prefix),
    forbidden_paths: [...policy.forbidden_paths, ...narrow(policy.forbidden_paths, prefix, true)],
    sensitive_read_allow: [
      ...policy.sensitive_read_allow.filter(path => /^@\d+\//.test(path)),
      ...narrow(policy.sensitive_read_allow, prefix),
    ],
  }
}

export async function resolveRoute(config: ConfigManager, actor: Actor, input: Target): Promise<Route> {
  const current = config.current
  const agent = current.upstream_agents.find(a => a.id === actor.agent)
  if (!agent?.enabled || actor.disabled || !actor.caller ||
      (actor.parent !== undefined && (!actor.parent || !actor.controller || actor.parent === actor.caller))) {
    throw problem('ROUTE_DENIED')
  }
  const { cwd: path, scope } = actor
  const mock = agent.type === 'mock'
  const trigger = mock && actor.trigger === undefined ? 'manual' : actor.trigger
  if ((!mock && path === undefined) || (trigger !== 'manual' && trigger !== 'auto')) throw problem('ROUTE_DENIED')
  // Only the host can disambiguate real workspaces and name reusable sessions.
  const id = actor.workspace ?? (mock ? input.workspace : undefined)
  const session = actor.session_id ?? (mock ? input.session_id : undefined) ??
    'isolated-' + hash(actor.delegation_id ?? input.delegation_id ?? randomUUID())
  if (!session || (input.session_id !== undefined && input.session_id !== session)) throw problem('ROUTE_DENIED')
  const cwd = path === undefined ? undefined : await directory(path)
  const candidates: { workspaceId: string; base: string }[] = []
  for (const workspaceId of agent.workspaces) {
    if (id && workspaceId !== id) continue
    const workspace = current.workspaces[workspaceId]
    if (!cwd || inside(workspace.root, cwd)) {
      candidates.push({ workspaceId, base: workspace.root })
    } else if (agent.trusted_roots.some(root => inside(root, cwd))) {
      const base = await linkedBase(workspace, cwd).catch(() => undefined)
      if (base) candidates.push({ workspaceId, base })
    }
  }
  if (!candidates.length) throw problem('ROUTE_DENIED')
  if (candidates.length > 1) throw problem('AMBIGUOUS_WORKSPACE')
  const { workspaceId, base } = candidates[0]
  if (input.workspace !== undefined && input.workspace !== workspaceId) throw problem('ROUTE_DENIED')
  const configured = current.workspaces[workspaceId]
  // An external executor inherits only the current worktree and approved subdirectory.
  const policy = mock ? configured : { ...configured, extra_read_roots: [], worktree_only: true }
  const workspace = await scoped(policy, base, cwd ?? base, actor.scope)
  const mode = input.mode ?? policy.default_mode
  if (actor.modes && !actor.modes.includes(mode)) throw problem('ROUTE_DENIED')
  const caller = callerKey(actor, session)
  const evidence = await mapping(policy, base, workspace.root).catch(() => { throw problem('ROUTE_DENIED') })
  const { tree_id } = evidence
  // Recovery also checks this fingerprint. Keep authorization and verification
  // rules, but normalize retention to the original M1 default for old ledgers.
  const boundary = { ...workspace, web: undefined, snapshot_retention: 20 }
  const principal = mock ? caller : [agent.type, agent.adapter, caller, actor.session_id !== undefined,
    current.egolite.account, current.egolite.profile, current.server.app_mention]
  const identity = hash(principal, evidence, workspaceId, boundary, actor.modes, agent.modes)
  if (!isDeepStrictEqual(current, config.current)) throw problem('ROUTE_CHANGED')
  const lease = config.lease(actor.agent, workspaceId, mode, workspace.root, trigger)
  return {
    workspace, workspaceId, caller, session, tree_id, identity, mode, lease,
    async recheck() {
      lease.assertActive()
      const selected = path === undefined ? base : await directory(path).catch(() => undefined)
      const root = selected === (cwd ?? base) && await directory(resolve(selected, scope ?? '.')).catch(() => undefined)
      const actual = root === workspace.root && await mapping(policy, base, root).catch(() => undefined)
      if (!isDeepStrictEqual(evidence, actual)) {
        lease.close()
        throw problem('ROUTE_CHANGED')
      }
      lease.assertActive()
    },
  }
}
