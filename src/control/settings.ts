import { realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { appMention, problem } from '../config/schema.js'
import { inside } from '../config/paths.js'
import { id } from '../mcp/contracts.js'
import { defaultSendConfigured } from '../browser/preferences.js'
import type { SettingChange, EditPath } from '../config/file.js'
import type { ConfigManager } from '../config/manager.js'
import type { Config } from '../config/schema.js'
import type { Store } from '../store/repositories.js'

type SessionList = ReturnType<Store['recentSessions']>

// A dynamic worktree is intentionally absent from YAML. Do not mistake a
// deleted static project for an inherited session when showing old history.
function inheritedSession(config: Config, session: SessionList[number]) {
  return /^host-[0-9a-f]{24}$/.test(session.workspace) && !Object.hasOwn(config.workspaces, session.workspace) &&
    config.upstream_agents.some(a => a.id === session.agent && a.policy_source === 'host')
}

const preferences = [
  'enabled', 'delegation', 'pause_new', 'review', 'web.model',
  'gatekeeper.max_self_heal_retries', 'gatekeeper.verify_presets',
  'turn_timeout_sec', 'snapshot_retention',
]

/** Positive lists for credentials, program definitions and arbitrary browser selectors. */
function view(cfg: Config) {
  const { server: s, discovery, tunnel, egolite: e, upstream_agents } = cfg
  return {
    server: {
      enabled: s.enabled, pause_new: s.pause_new, delegation: s.delegation, default_delegation: s.default_delegation,
      public_host: s.public_host, public_port: s.public_port, control_host: s.control_host, control_port: s.control_port,
      app_mention: s.app_mention, review: s.review, max_self_heal_retries: s.max_self_heal_retries,
      notify: s.notify, appearance: s.appearance,
    },
    tunnel: { mode: tunnel.mode, public_url: tunnel.public_url },
    console: cfg.console,
    session_preferences: cfg.session_preferences ?? {},
    bridge: cfg.bridge && { public_origin: cfg.bridge.public_origin },
    egolite: {
      launch: e.launch, profile: e.profile, web: e.web ?? {}, max_tabs: e.max_tabs, max_concurrency: e.max_concurrency,
      quiet: e.quiet, lifecycle: e.lifecycle, tab_policy: e.tab_policy, cdp_port: e.cdp_port,
      account_configured: !!e.account, selectors_configured: defaultSendConfigured(e.selectors, e.web),
      executable_configured: !!e.executable,
    },
    discovery: {
      trusted_roots: discovery.trusted_roots, monorepo_globs: discovery.monorepo_globs, exclude: discovery.exclude,
    },
    upstream_agents: upstream_agents.map(a => ({
      id: a.id, type: a.type, adapter: a.adapter, enabled: a.enabled, delegation: a.delegation,
      pause_new: a.pause_new, modes: a.modes, web: a.web ?? {}, workspaces: a.workspaces, policy_source: a.policy_source,
    })),
    workspaces: Object.fromEntries(Object.entries(cfg.workspaces).map(([id, w]) => [id, {
      root: w.root, enabled: w.enabled, trusted: w.trusted, delegation: w.delegation, pause_new: w.pause_new,
      modes: w.modes, default_mode: w.default_mode, web: w.web ?? {}, gatekeeper: w.gatekeeper, review: w.review,
      snapshot_retention: w.snapshot_retention, turn_timeout_sec: w.turn_timeout_sec,
      extra_read_root_count: w.extra_read_roots.length,
      presets: Object.fromEntries(Object.entries(w.presets).map(([key, p]) =>
        [key, { usage: p.usage, kind: p.kind, timeout_sec: p.timeout_sec, depends_on: p.depends_on,
          min_tests: p.min_tests, warnings_as_errors: p.warnings_as_errors }])),
    }])),
  }
}

export async function settings(manager: ConfigManager, sessions: SessionList) {
  const backups = await manager.backups()
  const candidates = await manager.discover()
  const config = view(manager.configured)
  const running = view(manager.current)
  const ids = Object.keys(config.workspaces)
  const templates = new Map(candidates.map(({ id, template }) => [id, template]))
  return {
    revision: manager.revision, paused: manager.paused, pendingRestart: manager.pendingRestart,
    config, running, configPath: manager.configPath, backups, pendingPaths: changedFields(running, config),
    sessions: sessions.map(session => ({ ...session, inherited: inheritedSession(manager.configured, session) })),
    agentOverrides: Object.fromEntries(config.upstream_agents.map(({ id }, index) =>
      [id, preferences.filter(key => manager.explicit(['upstream_agents', index, ...key.split('.')]))])),
    sessionOverrides: Object.fromEntries(sessions.map(({ id }) =>
      [id, preferences.filter(key => manager.explicit(['session_preferences', id, ...key.split('.')]))])),
    overrides: Object.fromEntries(ids.map(id => {
      const template = templates.get(id)
      const policy = template && !manager.explicit(['workspaces', id])
        ? ['discovery', 'templates', template, 'policy'] : ['workspaces', id]
      return [id, preferences.filter(key => manager.explicit([...policy, ...key.split('.')]))]
    })),
    autodiscovered: ids.filter(id => !manager.explicit(['workspaces', id])),
    candidates: candidates.map(({ id, root, template, toolchain, ambiguous }) => ({ id, root, template, toolchain, ambiguous })),
  }
}

const scope = ['enabled', 'delegation', 'pause_new']

function allowed(manager: ConfigManager, change: SettingChange, sessions: SessionList) {
  const { path: p, value } = change
  const [section, key, field, sub] = p
  const cfg = manager.configured
  if (section === 'server' && p.length === 2) {
    if (value === null) return false
    if (key === 'app_mention') return appMention.safeParse(value).success
    return [...scope, 'default_delegation', 'review', 'max_self_heal_retries', 'appearance', 'notify', 'public_port'].includes(String(key))
  }
  if (section === 'egolite') {
    if (p.length === 3 && key === 'web') return field === 'model'
    return p.length === 2 && ['lifecycle', 'quiet', 'max_tabs', 'max_concurrency'].includes(String(key))
  }
  if (section === 'session_preferences' && p.length === 4 && field === 'web' && sub === 'model') {
    return sessions.some(session => session.id === key)
  }
  if (section === 'upstream_agents' && typeof key === 'number' && cfg.upstream_agents[key]) {
    if (p.length === 4 && field === 'web') return sub === 'model'
    if (field === 'workspaces' && p.length === 3) {
      return Array.isArray(value) && value.every(id => manager.explicit(['workspaces', id]))
    }
    return p.length === 3 && scope.includes(String(field)) && value !== null
  }
  if (section === 'workspaces' && typeof key === 'string' && manager.explicit(['workspaces', key])) {
    if (field === 'web' && p.length === 4) return sub === 'model'
    if (field === 'gatekeeper' && p.length === 4) return sub === 'max_self_heal_retries' || sub === 'verify_presets'
    return p.length === 3 && [...scope, 'review', 'turn_timeout_sec', 'snapshot_retention'].includes(String(field))
  }
  if (section === 'discovery' && p.length === 2 && Array.isArray(value)) {
    if (key === 'trusted_roots') {
      const roots = [...cfg.discovery.trusted_roots, ...cfg.upstream_agents.flatMap(a => a.trusted_roots)]
      return value.every(root => roots.some(base => inside(base, root)) && isAbsolute(root))
    }
    return key === 'monorepo_globs' || key === 'exclude'
  }
  return false
}

async function prepare(manager: ConfigManager, changes: SettingChange[], sessions: SessionList) {
  const keys = new Set(changes.map(c => JSON.stringify(c.path)))
  if (keys.size !== changes.length) throw problem('UNSUPPORTED_EDIT')
  const edits: SettingChange[] = []
  const candidates = await manager.discover()
  for (const change of changes) {
    const { path, value } = change
    if (path.length === 2 && path[0] === 'workspaces') {
      const key = id.parse(path[1])
      if (Object.hasOwn(manager.configured.workspaces, key) || typeof value !== 'string' ||
          !candidates.some(c => !c.id && !c.ambiguous && c.root === value)) throw problem('UNSUPPORTED_EDIT')
      // The web API may register a discovered root, never a policy or credential.
      edits.push({ path: ['workspaces', key, 'root'], value })
      continue
    }
    if (!allowed(manager, change, sessions)) throw problem('UNSUPPORTED_EDIT')
    if (path[0] === 'discovery' && path[1] === 'trusted_roots' && Array.isArray(value)) {
      for (const root of value) {
        if (await realpath(root).catch(() => '') !== root) throw problem('INVALID_ROOT')
      }
    }
    edits.push(change)
  }
  return edits
}

function at(root: unknown, path: EditPath): unknown {
  let value = root
  for (const key of path) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return null
    value = (value as Record<string | number, unknown>)[key]
  }
  return value ?? null
}

function changedFields(old: unknown, next: unknown, path: EditPath = []): EditPath[] {
  if (isDeepStrictEqual(old, next)) return []
  if (path.length === 1 && path[0] === 'upstream_agents' && Array.isArray(old) && Array.isArray(next)) {
    if (old.length !== next.length) throw problem('UNSUPPORTED_EDIT')
    return old.flatMap((v, index) => changedFields(v, next[index], [...path, index]))
  }
  const record = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value)
  if (!record(old) && !record(next)) return [path]
  const keys = new Set([...Object.keys(old ?? {}), ...Object.keys(next ?? {})])
  return [...keys].flatMap(key => changedFields(at(old, [key]), at(next, [key]), [...path, key]))
}

const segment = z.union([z.string().min(1).max(128), z.int().nonnegative().max(65535)])
const revision = z.string().regex(/^[a-f0-9]{64}$/)
const scalar = z.string().max(1024).regex(/^[^\x00-\x1f]*$/)
const update = z.strictObject({
  revision,
  changes: z.array(z.strictObject({
    path: z.array(segment).min(2).max(4),
    value: z.union([scalar, z.boolean(), z.int(), z.array(scalar).max(256), z.null()]),
  })).min(1).max(128),
})
const restore = z.strictObject({ revision, id: z.string().max(128), preview: z.boolean().optional() })

export async function editSettings(
  manager: ConfigManager, action: 'preview' | 'apply' | 'restore', input: unknown, sessions: SessionList,
) {
  const body = action === 'restore' ? restore.parse(input) : update.parse(input)
  const preview = 'id' in body ? !!body.preview : action === 'preview'
  const edits = 'id' in body ? body.id : await prepare(manager, body.changes, sessions)
  const candidates = await manager.discover()
  const result = await manager.change(body.revision, edits, preview, (before, next, source) => {
    // Every scope carries one schema-validated model. There are no
    // cross-field mode/thinking combinations to reconcile after inheritance.
    if (Array.isArray(edits)) for (const { path, value } of edits) {
      if (path[0] === 'workspaces' && path[2] === 'root' && next.workspaces[path[1]].root !== value) {
        throw problem('INVALID_ROOT')
      }
    }
    const paths = 'changes' in body ? body.changes.map(c => c.path)
      .filter(path => !isDeepStrictEqual(at(source.before, path), at(source.next, path)))
      : changedFields(source.before, source.next)
    // Check precisely the YAML fields that will be replaced. Comparing only
    // effective values misses credential aliases and explicitly pinned defaults.
    if ('id' in body) for (const path of paths) {
      if ([source.before, source.next].some(raw => JSON.stringify(at(raw, path)).includes('${'))) {
        throw problem('UNSUPPORTED_EDIT')
      }
      if (path[0] === 'workspaces' && (!before.workspaces[path[1]] || !next.workspaces[path[1]])) {
        const w = before.workspaces[path[1]] ?? next.workspaces[path[1]]
        if (path.length === 3 && path[2] === 'root' && w && !w.trusted && !w.extra_read_roots.length &&
            !w.sensitive_read_allow.length &&
            candidates.some(c => c.root === w.root && !c.ambiguous)) continue
        throw problem('UNSUPPORTED_EDIT')
      }
      // A template can add transient IDs to the effective Agent links. Check the
      // saved list here, exactly as we do for an edit. Discovery reapplies its own grants.
      const links = path[0] === 'upstream_agents' && path[2] === 'workspaces'
      const value = at(links ? source.next : next, path) as SettingChange['value']
      if (!allowed(manager, { path, value }, sessions)) throw problem('UNSUPPORTED_EDIT')
    }
    const from = view(before)
    const to = view(next)
    const running = view(manager.current)
    return paths.map(path => {
      const [section, key] = path
      const restart = (section === 'egolite' && key !== 'web' || section === 'server' && key === 'public_port') &&
        !isDeepStrictEqual(at(to, path), at(running, path))
      return { path, before: at(from, path), after: at(to, path), restart,
        beforeExplicit: at(source.before, path) !== null, afterExplicit: at(source.next, path) !== null }
    })
  })
  return preview ? result : settings(manager, sessions)
}
