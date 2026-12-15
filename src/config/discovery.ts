import { createHash } from 'node:crypto'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import picomatch from 'picomatch'
import { inside, narrow } from './paths.js'
import { problem, workspaceSchema, type Config, type Workspace } from './schema.js'

export interface WorkspaceCandidate {
  root: string
  workspace: Workspace
  toolchain: 'pnpm' | 'node' | 'python' | 'rust' | 'go' | 'custom'
  id?: string
  template?: string
  ambiguous?: boolean
}

const skip = /^(?:\.|node_modules$|dist$|target$|__pycache__$)/i
const matchOptions = { nonegate: true, noext: true, nobrace: true, nobracket: true }

async function recommend(root: string): Promise<WorkspaceCandidate['toolchain']> {
  // Only inspect marker names. No manifest or script content becomes policy.
  const names = new Set((await readdir(root, { withFileTypes: true })).filter(f => f.isFile()).map(f => f.name))
  if (names.has('pnpm-lock.yaml') || names.has('pnpm-workspace.yaml')) return 'pnpm'
  if (names.has('package.json')) return 'node'
  if (names.has('pyproject.toml') || names.has('requirements.txt')) return 'python'
  if (names.has('Cargo.toml')) return 'rust'
  if (names.has('go.mod')) return 'go'
  return 'custom'
}

function matcher(config: Config, state?: string) {
  const { trusted_roots, monorepo_globs, templates, exclude } = config.discovery
  const matches = picomatch(monorepo_globs, matchOptions)
  const skipPath = picomatch(exclude, { ...matchOptions, nocase: true })
  const rules = Object.entries(templates).map(([name, t]) => ({ name, test: picomatch(t.match, matchOptions) }))
  const roots = new Map<string, Set<string>>()

  function excluded(root: string) {
    if (state && inside(state, root)) return true
    return trusted_roots.some(base => {
      if (!inside(base, root)) return false
      for (let dir = root; dir !== base; dir = dirname(dir)) {
        if (skipPath(relative(base, dir))) return true
      }
      return false
    })
  }

  function collect(base: string, root: string) {
    const path = relative(base, root)
    if (!matches(path)) return
    const associations = roots.get(root) ?? new Set<string>()
    for (const { name, test } of rules) if (test(path)) associations.add(name)
    roots.set(root, associations)
  }
  return { roots, excluded, collect }
}

/** Only a hint to refresh. Discovery and the physical route checks still
 * establish authority. Check the actual path and its ancestors, never scan
 * a whole directory tree for an unrelated or already registered caller. */
export async function needsDiscovery(config: Config, agentId: string, cwd: string, state?: string) {
  const { trusted_roots, monorepo_globs, templates } = config.discovery
  if (!monorepo_globs.length || !isAbsolute(cwd)) return false
  const agent = config.upstream_agents.find(a => a.id === agentId)
  if (!agent?.enabled || !agent.templates.some(key => templates[key].approved)) return false
  const directory = await realpath(cwd).catch(() => undefined)
  if (!directory) return false
  const registered = new Set(Object.values(config.workspaces).map(w => w.root))
  const { roots, excluded, collect } = matcher(config, state)
  for (const base of trusted_roots) {
    if (!inside(base, directory)) continue
    for (let root = directory; root !== base; root = dirname(root)) {
      if (registered.has(root) || excluded(root) || relative(base, root).split(sep).some(s => skip.test(s))) continue
      if (agent.trusted_roots.length && !agent.trusted_roots.some(dir => inside(dir, root))) continue
      collect(base, root)
    }
  }
  for (const names of roots.values()) {
    if (names.size !== 1) continue
    const [name] = names
    if (templates[name].approved && agent.templates.includes(name)) return true
  }
  return false
}

export async function discover(config: Config, state?: string): Promise<WorkspaceCandidate[]> {
  const { trusted_roots, monorepo_globs, templates } = config.discovery
  if (!monorepo_globs.length) return []
  const { roots, excluded, collect } = matcher(config, state)

  async function visit(base: string, dir: string, patterns: string[]) {
    if (await realpath(dir) !== dir || !(await lstat(dir)).isDirectory()) throw problem('INVALID_ROOT')
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (!item.isDirectory() || skip.test(item.name)) continue
      const root = join(dir, item.name)
      if (excluded(root)) continue
      collect(base, root)
      const next = narrow(patterns, item.name)
      if (next.length) await visit(base, root, next)
    }
  }

  for (const base of trusted_roots) {
    if (!excluded(base)) await visit(base, base, monorepo_globs)
  }

  const registered = new Map(Object.entries(config.workspaces).map(([id, w]) => [w.root, id]))
  const result: WorkspaceCandidate[] = []
  for (const root of [...roots.keys()].sort()) {
    if (await realpath(root) !== root || !(await lstat(root)).isDirectory()) throw problem('INVALID_ROOT')
    const associations = roots.get(root)!
    const name = associations.size === 1 ? [...associations][0] : undefined
    let id = registered.get(root)
    if (!id && name && templates[name].approved) {
      const optedIn = config.upstream_agents.filter(a => a.templates.includes(name) &&
        (!a.trusted_roots.length || a.trusted_roots.some(base => inside(base, root))))
      if (optedIn.length) {
        id = 'auto-' + createHash('sha256').update(root).digest('hex').slice(0, 24)
        if (Object.hasOwn(config.workspaces, id)) throw problem('DUPLICATE_WORKSPACE')
        config.workspaces[id] = { ...templates[name].policy, root }
        for (const agent of optedIn) agent.workspaces.push(id)
      }
    }
    result.push({
      id, root, template: name, ambiguous: associations.size > 1, toolchain: await recommend(root),
      workspace: id ? config.workspaces[id] : workspaceSchema.parse({ root }),
    })
  }
  return result
}
