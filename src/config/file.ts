import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, readdir, realpath, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { constants } from 'node:fs'
import { parse as parseEnv } from 'dotenv'
import { isScalar, parseDocument, visit, type Document } from 'yaml'
import { inside } from './paths.js'
import { validBrowserSelectors } from '../browser/preferences.js'
import { discover } from './discovery.js'
import { parseConfig, problem, type Config } from './schema.js'

export interface ConfigOptions {
  env?: NodeJS.ProcessEnv
  envFile?: string
  stateDir?: string
}

const reference = /\$\{([a-zA-Z_][a-zA-Z_0-9]*)\}/g

function expand(document: unknown, env: NodeJS.ProcessEnv, file: Record<string, string>) {
  const resolved = new Set<string>()
  const credentials: string[] = []
  const visible: string[] = []
  function scalar(value: string, key: string) {
    const secret = /^(server\.(mcp_secret|admin_token)|upstream_agents\.\d+\.token|tunnel\.token|egolite\.account)$/.test(key)
    const plain = value.replace(reference, '')
    if (plain.includes('${') || (secret && (plain || Array.from(value.matchAll(reference)).length !== 1))) {
      throw problem('INVALID_ENV_REFERENCE')
    }
    const expanded = value.replace(reference, (_, name: string) => {
      const provided = Object.hasOwn(env, name) ? env[name] : undefined
      const saved = Object.hasOwn(file, name) ? file[name] : undefined
      if (provided !== undefined && saved !== undefined && provided !== saved) throw problem('CONFLICTING_ENV')
      const replacement = provided ?? saved
      if (!replacement) throw problem('MISSING_ENV')
      resolved.add(replacement)
      return replacement
    })
    if (secret) credentials.push(expanded)
    else visible.push(expanded)
    return expanded
  }

  function visit(value: unknown, key: string): unknown {
    if (typeof value === 'string') return scalar(value, key)
    if (Array.isArray(value)) return value.map((item, i) => visit(item, key + '.' + i))
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(Object.entries(value).map(([name, item]) => {
      if (name.includes('${') || name in Object.prototype) throw problem('INVALID_YAML')
      visible.push(name)
      return [name, visit(item, key ? key + '.' + name : name)]
    }))
  }

  const expanded = visit(document, '')
  if (credentials.some(secret => visible.some(value => value.includes(secret)))) throw problem('CONFLICTING_ENV')
  return { expanded, resolved }
}

async function checkRoots(config: Config, base: string) {
  async function directory(root: string) {
    const path = await realpath(resolve(base, root)).catch(() => { throw problem('INVALID_ROOT') })
    if (!(await stat(path)).isDirectory()) throw problem('INVALID_ROOT')
    return path
  }
  const discovery = config.discovery
  discovery.trusted_roots = [...new Set(await Promise.all(discovery.trusted_roots.map(directory)))]
  for (const { policy } of Object.values(discovery.templates)) {
    policy.extra_read_roots = await Promise.all(policy.extra_read_roots.map(directory))
  }
  for (const workspace of Object.values(config.workspaces)) {
    workspace.root = await directory(workspace.root)
    workspace.extra_read_roots = await Promise.all(workspace.extra_read_roots.map(directory))
  }
  const roots = Object.values(config.workspaces).map(w => w.root)
  if (new Set(roots).size !== roots.length) throw problem('DUPLICATE_ROOT')
  for (const agent of config.upstream_agents) {
    agent.trusted_roots = await Promise.all(agent.trusted_roots.map(directory))
  }
}

async function statePath(directory: string) {
  const target = resolve(directory)
  let ancestor = target
  while (!await lstat(ancestor).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })) {
    if (ancestor === dirname(ancestor)) throw problem('UNSAFE_STATE_DIRECTORY')
    ancestor = dirname(ancestor)
  }
  if (!(await stat(ancestor)).isDirectory()) throw problem('UNSAFE_STATE_DIRECTORY')
  return join(await realpath(ancestor), relative(ancestor, target))
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freeze(item)
    Object.freeze(value)
  }
  return value
}

async function validate(path: string, options: ConfigOptions, source: string) {
  const document = parseDocument(source, { prettyErrors: false, stringKeys: true })
  if (document.errors.length || document.warnings.length) throw problem('INVALID_YAML')
  const file = options.envFile ? parseEnv(await readFile(options.envFile, 'utf8')) : {}
  let data: unknown
  try {
    data = document.toJS({ maxAliasCount: 0 })
  } catch {
    throw problem('INVALID_YAML')
  }
  const { expanded, resolved } = expand(data, options.env ?? process.env, file)
  const config = parseConfig(expanded)
  if (config.egolite.launch === 'attach') throw problem('UNSAFE_ATTACH')
  if (!validBrowserSelectors(config.egolite.selectors)) throw problem('INVALID_CONFIG')
  await checkRoots(config, dirname(path))
  const state = options.stateDir === undefined ? undefined : await statePath(options.stateDir)
    .catch(() => { throw problem('UNSAFE_STATE_DIRECTORY') })
  const candidates = await discover(config, state)
  if (state) {
    for (const workspace of Object.values(config.workspaces)) {
      const roots = [workspace.root, ...workspace.extra_read_roots]
      if (roots.some(root => inside(root, state) || inside(state, root))) throw problem('UNSAFE_STATE_DIRECTORY')
    }
  }
  return { source, document, resolved, config: freeze(config), candidates: freeze(candidates) }
}

export type Snapshot = Awaited<ReturnType<typeof load>>

async function readSource(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.nlink !== 1) throw problem('INVALID_CONFIG_FILE')
    const raw = await file.readFile()
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw)
  } finally {
    await file.close()
  }
}

export async function load(path: string, options: ConfigOptions) {
  return validate(path, options, await readSource(path))
}

export type EditPath = readonly (string | number)[]
export type EditValue = string | boolean | number
export type SettingChange = { path: EditPath; value: EditValue | string[] | null }

function replaceScalar({ document, source, resolved }: Snapshot, key: EditPath, value: EditValue) {
  const node = document.getIn(key, true)
  if (!isScalar(node) || !node.range) throw problem('UNSUPPORTED_EDIT')
  const [start, end] = node.range
  if (node.anchor || node.tag || !['PLAIN', 'QUOTE_SINGLE', 'QUOTE_DOUBLE'].includes(node.type ?? '') ||
      /[\r\n]/.test(source.slice(start, end)) || String(node.value).includes('${') ||
      (typeof value === 'string' && (/[\r\n]/.test(value) || value.includes('${') ||
        Array.from(resolved).some(text => value.includes(text))))) {
    throw problem('UNSUPPORTED_EDIT')
  }
  // Replace only the scalar token: no reflow, normalization or comment reattachment.
  let replacement = JSON.stringify(value)
  if (typeof value === 'string') {
    if (node.type === 'QUOTE_SINGLE') replacement = "'" + value.replaceAll("'", "''") + "'"
    if (node.type === 'PLAIN' && /^[a-zA-Z][\w.-]*$/.test(value)) replacement = value
  }
  return source.slice(0, start) + replacement + source.slice(end)
}

async function writeNew(path: string, source: string) {
  const file = await open(path, 'wx', 0o600)
  try {
    await file.writeFile(source)
    await file.sync()
  } finally {
    await file.close()
  }
}

function comments({ document }: {document: Document}) {
  const records = [document.commentBefore, document.comment]
  visit(document, { Node(_, node) { records.push(node.commentBefore ?? null, node.comment ?? null) } })
  return records
}

export async function save(
  path: string, options: ConfigOptions, before: Snapshot, key: EditPath, value: EditValue,
) {
  if (await readSource(path) !== before.source) throw problem('CONFIG_CONFLICT')
  if (registrationDefault(key)) {
    const next = await candidate(path, options, before, [{ path: key, value }])
    return commit(path, before, next)
  }
  const source = replaceScalar(before, key, value)
  const next = await validate(path, options, source)
  const expected = before.document.clone()
  expected.setIn(key, value)
  if (!isDeepStrictEqual(expected.toJS(), next.document.toJS()) ||
      !isDeepStrictEqual(comments(before), comments(next))) throw problem('UNSUPPORTED_EDIT')
  return commit(path, before, next)
}

function checksum(source: string) {
  return createHash('sha256').update(source).digest('hex')
}

const backupId = /^\d{13}-[a-f0-9-]{36}-[a-f0-9]{64}$/

export async function backups(path: string) {
  const directory = join(dirname(path), '.gemux')
  const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!info) return []
  if (!info.isDirectory()) throw problem('INVALID_BACKUP_DIRECTORY')
  const start = basename(path) + '.'
  return (await readdir(directory, { withFileTypes: true }))
    .filter(f => f.isFile() && f.name.startsWith(start) && f.name.endsWith('.bak'))
    .map(f => f.name.slice(start.length, -4)).filter(id => backupId.test(id))
    .sort().reverse().slice(0, 50).map(id => ({ id, time: Number(id.slice(0, 13)) }))
}

async function restore(path: string, id: string) {
  if (!backupId.test(id) || !(await backups(path)).some(row => row.id === id)) throw problem('NOT_FOUND')
  const original = await readSource(join(dirname(path), '.gemux', basename(path) + '.' + id + '.bak'))
  if (!id.endsWith('-' + checksum(original))) throw problem('BACKUP_CHANGED')
  return original
}

function registrationDefault(path: EditPath) {
  return path.length === 2 && path[0] === 'server' && path[1] === 'default_delegation'
}

function rewrite(before: Snapshot, changes: SettingChange[]) {
  const draft = before.document.clone()
  if (changes.some(({ path }) => registrationDefault(path))) {
    // Freeze the current modes before changing the default. Explicit batch edits below still win.
    before.config.upstream_agents.forEach((agent, index) => {
      const path = ['upstream_agents', index, 'delegation']
      if (!draft.hasIn(path)) draft.setIn(path, agent.delegation)
    })
  }
  for (const { path, value } of changes) {
    const old = draft.getIn(path, true)
    if (JSON.stringify(old)?.includes('${') || JSON.stringify(value).includes('${')) throw problem('UNSUPPORTED_EDIT')
    if (value === null) {
      if (old !== undefined) draft.deleteIn(path)
    } else if (Array.isArray(value)) {
      const node = draft.createNode(value)
      if (old && typeof old === 'object' && 'comment' in old) {
        node.comment = old.comment as string
      }
      draft.setIn(path, node)
    } else {
      draft.setIn(path, value)
    }
  }
  if (isDeepStrictEqual(before.document.toJS(), draft.toJS())) return before.source
  // A removed override can own a comment. Preserve it as a trailing note.
  const commentList = (document: Document) => comments({ document })
    .filter((item): item is string => !!item).flatMap(s => s.split('\n'))
  const remaining = commentList(draft)
  for (const item of commentList(before.document)) {
    const index = remaining.indexOf(item)
    if (index === -1) draft.comment = [draft.comment, item].filter(Boolean).join('\n')
    else remaining.splice(index, 1)
  }
  const source = draft.toString({ lineWidth: 0 })
  return before.source.includes('\r\n') ? source.replace(/\n/g, '\r\n') : source
}

export async function candidate(
  path: string, options: ConfigOptions, before: Snapshot, input: SettingChange[] | string,
) {
  if (await readSource(path) !== before.source) throw problem('CONFIG_CONFLICT')
  const actual = await validate(path, options, before.source)
  if (!isDeepStrictEqual(actual.config, before.config)) throw problem('CONFIG_CONFLICT')
  const source = typeof input === 'string' ? await restore(path, input) : rewrite(before, input)
  return validate(path, options, source)
}

export async function commit(path: string, before: Snapshot, next: Snapshot) {
  const { source } = next
  async function checkVersion() {
    if (await readSource(path) !== before.source) throw problem('CONFIG_CONFLICT')
  }
  await checkVersion()

  const base = dirname(path)
  const backups = join(base, '.gemux')
  await mkdir(backups, { recursive: true, mode: 0o700 })
  if (!(await lstat(backups)).isDirectory()) throw problem('INVALID_BACKUP_DIRECTORY')
  const stamp = Date.now() + '-' + randomUUID() + '-' + checksum(before.source)
  const backup = join(backups, basename(path) + '.' + stamp + '.bak')
  const temporary = join(base, '.gemux-' + stamp + '.tmp')
  await writeNew(backup, before.source)
  await writeNew(temporary, source)
  try {
    if (await readSource(backup) !== before.source || await readSource(temporary) !== source) {
      throw problem('CONFIG_WRITE_FAILED')
    }
    await checkVersion()
    await rename(temporary, path)
  } catch (err) {
    await unlink(temporary).catch(() => {})
    throw err
  }
  return { backup, next }
}
