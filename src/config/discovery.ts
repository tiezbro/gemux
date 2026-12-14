import { createHash } from 'node:crypto'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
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

export async function discover(config: Config, state?: string): Promise<WorkspaceCandidate[]> {
  const { trusted_roots, monorepo_globs, templates, exclude } = config.discovery
  if (!monorepo_globs.length) return []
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

  async function visit(base: string, dir: string, patterns: string[]) {
    if (await realpath(dir) !== dir || !(await lstat(dir)).isDirectory()) throw problem('INVALID_ROOT')
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (!item.isDirectory() || skip.test(item.name)) continue
      const root = join(dir, item.name)
      const path = relative(base, root)
      if (excluded(root)) continue
      if (matches(path)) {
        const associations = roots.get(root) ?? new Set<string>()
        for (const { name, test } of rules) if (test(path)) associations.add(name)
        roots.set(root, associations)
      }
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
