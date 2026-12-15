import { realpathSync, statSync } from 'node:fs'
import { inside } from './paths.js'
import { isDeepStrictEqual } from 'node:util'
import { problem } from './schema.js'
import type { Agent, Config, Mode, Workspace } from './schema.js'

export interface ConfigLease {
  readonly agent: Agent
  readonly workspace: Workspace
  readonly mode: Mode
  readonly revoked: boolean
  assertActive(operation?: 'dispatch' | 'read' | 'write' | 'exec'): void
  close(): void
}

/** Only the native router can resolve a policy for a host-supplied checkout.
 * Re-evaluate it on reload without turning it into a persistent project. */
export type HostWorkspace = (config: Config, agent: Agent) => Workspace | undefined

function location(path: string) {
  try {
    const root = realpathSync.native(path)
    const { dev, ino } = statSync(root, { bigint: true })
    return { root, dev, ino }
  } catch {
    return undefined
  }
}

function preserved(old: Workspace, next: Workspace, mode: Mode) {
  if (old.root !== next.root || (old.trusted && !next.trusted) || next.turn_timeout_sec < old.turn_timeout_sec ||
      !old.modes.every(grant => next.modes.includes(grant)) ||
      !old.extra_read_roots.every((r, index) => next.extra_read_roots[index] === r) ||
      !old.sensitive_read_allow.every(p => next.sensitive_read_allow.includes(p)) ||
      !next.forbidden_paths.every(p => old.forbidden_paths.includes(p))) return false
  if (mode === 'readonly') return true
  return old.allowed_write_globs.every(g => next.allowed_write_globs.includes(g)) &&
    Object.entries(old.presets).every(([key, preset]) => isDeepStrictEqual(next.presets[key], preset)) &&
    isDeepStrictEqual(next.gatekeeper, old.gatekeeper) && next.review === old.review
}

export function leaseFor(
  manager: { current: Config; paused: boolean },
  checks: Set<() => void>,
  agentId: string,
  id: string,
  mode: Mode,
  directory: string | undefined,
  delegation: 'manual' | 'auto',
  host?: HostWorkspace,
): ConfigLease {
  function grant() {
    const { server, upstream_agents, workspaces } = manager.current
    const agent = upstream_agents.find(a => a.id === agentId)
    if (!server.enabled || !agent?.enabled || !agent.modes.includes(mode)) return
    if (host ? agent.policy_source !== 'host' : !agent.workspaces.includes(id)) return
    const workspace = host ? host(manager.current, agent) : workspaces[id]
    if (!workspace?.enabled || !workspace.modes.includes(mode)) return
    const policies = [server.delegation, agent.delegation, workspace.delegation]
    if (policies.includes('off')) return
    if (delegation === 'auto' && (host ? agent.delegation !== 'auto'
      : !workspace.trusted || policies.some(rule => rule !== 'auto'))) return
    const target = location(directory ?? workspace.root)
    if (!target) return
    // The router additionally verifies both directions of Git's linked worktree registration.
    if (host && directory !== target.root) return
    if (agent.trusted_roots.length ? !agent.trusted_roots.some(root => inside(root, target.root))
      : !host && !inside(workspace.root, target.root)) return
    return { agent, workspace, target }
  }

  const initial = grant()
  if (!initial) throw problem('CONFIG_FORBIDDEN')
  const { agent, workspace, target } = initial
  const close = () => { checks.delete(recheck) }
  function recheck() {
    const current = grant()
    if (!current || current.agent.token !== agent.token || current.agent.type !== agent.type ||
        current.agent.adapter !== agent.adapter || current.agent.policy_source !== agent.policy_source ||
        !agent.modes.every(grant => current.agent.modes.includes(grant)) ||
        !isDeepStrictEqual(current.target, target) || !preserved(workspace, current.workspace, mode)) {
      close()
      return
    }
    return current
  }

  const lease: ConfigLease = {
    agent, workspace, mode, close,
    get revoked() { return !checks.has(recheck) },
    assertActive(operation = 'read') {
      const now = checks.has(recheck) && recheck()
      if (!now) throw problem('CONFIG_REVOKED')
      if (manager.paused || (operation === 'dispatch' &&
          (manager.current.server.pause_new || now.agent.pause_new || now.workspace.pause_new))) {
        throw problem('CONFIG_PAUSED')
      }
      if ((operation === 'write' && mode !== 'patch') || (operation === 'exec' && mode === 'readonly')) {
        throw problem('CONFIG_FORBIDDEN')
      }
    },
  }
  checks.add(recheck)
  try {
    lease.assertActive('dispatch')
    return Object.freeze(lease)
  } catch (error) {
    close()
    throw error
  }
}
