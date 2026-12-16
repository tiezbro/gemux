import { access, constants, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { parse, stringify } from 'smol-toml'
import { isMap, isScalar, isSeq, parseDocument } from 'yaml'
import { load } from '../config/file.js'
import { inside } from '../config/paths.js'
import { problem, type Config } from '../config/schema.js'
import { backupDirectory, digest, listHostBackups, previousHost, readHost, writeHost } from './onboard-files.js'
import { hostLaunch, nativePackage } from './onboard-managed.js'

export const hostNames = ['codex', 'claude', 'antigravity', 'pi', 'omp', 'hermes'] as const
export type HostName = typeof hostNames[number]
const locations: Record<HostName, string> = {
  codex: '.codex/config.toml',
  claude: '.claude.json',
  antigravity: '.gemini/config/mcp_config.json',
  pi: '.pi/agent/extensions/gemux.js',
  omp: '.omp/agent/extensions/gemux.ts',
  hermes: '.hermes/plugins/gemux/__init__.py',
}

export interface HostOptions {
  config: Config
  configPath: string
  envFile?: string
  home?: string
  cliPath?: string
}
export interface HostRequest {
  host: HostName
  agent: string
  action: 'install' | 'remove' | 'restore'
  backup?: string
}
export interface HostState {
  host: HostName
  /** Executable found in the service's search path. No claim about a live client or its adapter. */
  detected?: boolean
  path: string
  hookPath?: string
  status: 'absent' | 'managed' | 'conflict' | 'invalid'
  needsMigration?: boolean
  /** User plugin policy is controlled by Hermes, independently of the managed files. */
  pluginEnabled?: boolean | null
  agent?: string
  backups: { id: string, time: number, agent: string }[]
}
export interface HostChange extends HostState {
  action: HostRequest['action']
  revision: string
  changed: boolean
  backup?: string
  diff: string[]
}

function accepts(host: HostName, actor: Config['upstream_agents'][number]) {
  if (actor.type !== 'native' || actor.adapter !== (host === 'pi' || host === 'omp' ? 'pi' : 'stdio')) return false
  // Sharing a wire adapter does not grant one client the other's credentials.
  if (host === 'omp' || actor.id === 'omp' || host === 'hermes' || actor.id === 'hermes') return host === actor.id
  return true
}

function registration(options: HostOptions, host: HostName, agent: string) {
  if (host === 'hermes') {
    const entrypoint = join(dirname(options.cliPath!), '../examples/hermes/__init__.py')
    const env = options.envFile ? JSON.stringify(resolve(options.envFile)) : 'None'
    return 'from runpy import run_path\n\n_register = run_path(' + JSON.stringify(entrypoint) + ')["register"]\n\n' +
      'def register(ctx):\n    return _register(ctx, agent=' + JSON.stringify(agent) +
      ', config_path=' + JSON.stringify(resolve(options.configPath)) + ', env_file=' + env + ')\n'
  }
  if (host === 'pi' || host === 'omp') {
    const props = { agent, configPath: resolve(options.configPath), envFile: options.envFile && resolve(options.envFile) }
    if (host === 'omp') {
      const entrypoint = join(dirname(options.cliPath!), '../examples/omp/gemux.js')
      return 'import install from ' + JSON.stringify(entrypoint) +
        '\nexport default omp => install(omp, ' + JSON.stringify(props) + ')\n'
    }
    const entrypoint = pathToFileURL(join(dirname(options.cliPath!), 'index.js')).href
    return 'import { installPiHost } from ' + JSON.stringify(entrypoint) +
      '\nexport default pi => installPiHost(pi, ' + JSON.stringify(props) + ')\n'
  }
  const args = [options.cliPath!, '--stdio', agent, '--config', resolve(options.configPath)]
  if (options.envFile) args.push('--env-file', resolve(options.envFile))
  return {
    ...(host === 'claude' && { type: 'stdio' }),
    command: process.execPath, args, env: { GEMUX_HOST: host, ...(host !== 'codex' && { GEMUX_HOOK_REQUIRED: '1' }) },
    ...(host === 'codex' && { tool_timeout_sec: 3600 }),
    ...(host === 'antigravity' && { timeoutSeconds: 3600, tools: {
      delegate_turn: { eager: true }, cross_review: { eager: true }, reset_session: { eager: true },
    } }),
  }
}

const matcher = (host: HostName) => (host === 'claude' ? '^mcp__gemux__' : '^mcp_gemux_') +
  '(delegate_turn|cross_review|reset_session)$'

function registrations(options: HostOptions & { pluginManifest?: string }, host: HostName, agent: string): unknown[] {
  const server = registration(options, host, agent)
  if (host === 'hermes') return [server, options.pluginManifest]
  if (host !== 'claude' && host !== 'antigravity') return [server]
  const args = [process.execPath, options.cliPath!, '--host-hook', host, '--agent', agent, '--config', resolve(options.configPath)]
  if (options.envFile) args.push('--env-file', resolve(options.envFile))
  const command = args.map(arg => "'" + arg.replaceAll("'", "'\"'\"'") + "'").join(' ')
  const hook = { matcher: matcher(host), hooks: [{ type: 'command', command, timeout: 10 }] }
  return [server, host === 'claude' ? hook : { PreToolUse: [hook] }]
}

function codexFile(source: string | null) {
  const text = source ?? ''
  const { mcp_servers } = parse(text, { integersAsBigInt: 'asNeeded' })
  if (mcp_servers !== undefined && (!mcp_servers || typeof mcp_servers !== 'object' || Array.isArray(mcp_servers))) {
    throw problem('INVALID_CONFIG')
  }
  const entry = mcp_servers && 'gemux' in mcp_servers ? structuredClone(mcp_servers.gemux) : undefined
  function block(spec: unknown) {
    const section = stringify({ mcp_servers: { gemux: spec } })
    const contents = '\n# gemux begin\n' + section.trimEnd() + '\n# gemux end\n'
    return text.includes('\r\n') ? contents.replaceAll('\n', '\r\n') : contents
  }
  return {
    entry,
    install: (spec: unknown) => text + block(spec),
    replace(spec?: unknown) {
      const parts = text.split(block(entry))
      if (parts.length !== 2) throw problem('CONFIG_CONFLICT')
      return parts.join(spec === undefined ? '' : block(spec))
    },
  }
}

// Use the parser for offsets, not for reserialization. Other servers can
// contain credentials, numeric identifiers, and user-specific formatting.
function jsonFile(source: string | null, hook?: HostName) {
  const text = source ?? '{}\n'
  const value = JSON.parse(text)
  const doc = parseDocument(text, { schema: 'json' })
  if (!isMap(doc.contents) || doc.errors.length || doc.warnings.length) throw problem('INVALID_CONFIG')
  const claude = hook === 'claude'
  const container = claude ? 'hooks' : 'mcpServers'
  const servers = hook === 'antigravity' ? doc.contents : doc.get(container, true)
  const parent = servers === undefined ? doc.contents : servers
  if (!isMap(parent) || !parent.range) throw problem('INVALID_CONFIG')
  const list = claude ? parent.get('PreToolUse', true) : undefined
  if (list !== undefined && (!isSeq(list) || !list.range)) throw problem('INVALID_CONFIG')
  const offset = (list?.range ?? parent.range)[0] + 1
  const handlers: unknown[] = claude ? value.hooks?.PreToolUse ?? [] : []
  const indices = handlers.flatMap((item, index) => {
    if (!item || typeof item !== 'object') throw problem('INVALID_CONFIG')
    return 'matcher' in item && item.matcher === matcher('claude') ? [index] : []
  })
  if (indices.length > 1) throw problem('CONFIG_CONFLICT')
  const index = claude ? indices[0] : parent.items.findIndex(i => isScalar(i.key) && i.key.value === 'gemux')
  const entry = claude ? handlers[index] : hook ? value.gemux : value.mcpServers?.gemux
  return {
    entry,
    install(spec: unknown) {
      const value = JSON.stringify(spec)
      const pair = claude ? list ? value : '"PreToolUse":[' + value + ']' : '"gemux":' + value
      const field = servers === undefined ? '"' + container + '":{' + pair + '}' : pair
      return text.slice(0, offset) + field + ((list ?? parent).items.length ? ',' : '') + text.slice(offset)
    },
    replace(spec?: unknown) {
      const key = parent.items[index]?.key
      const value = list ? list.items[index] : parent.items[index]?.value
      if (!isMap(value) || !value.range) throw problem('CONFIG_CONFLICT')
      if (spec !== undefined) return text.slice(0, value.range[0]) + JSON.stringify(spec) + text.slice(value.range[1])
      const range = list ? value.range : isScalar(key) && key.range
      if (!range) throw problem('CONFIG_CONFLICT')
      let [start, end] = [range[0], value.range[1]]
      if (index > 0) start = text.lastIndexOf(',', start)
      else if ((list ?? parent).items.length > 1) end = text.indexOf(',', end) + 1
      return text.slice(0, start) + text.slice(end)
    },
  }
}

function extensionFile(source: string | null) {
  return { entry: source ?? undefined, install: String, replace: (spec?: unknown) => spec === undefined ? null : String(spec) }
}

function inspect(options: Awaited<ReturnType<typeof hostLaunch>>, host: HostName, sources: (string | null)[]) {
  let files
  try {
    const [source, hook] = sources
    if (host === 'pi' || host === 'omp' || host === 'hermes') files = sources.map(extensionFile)
    else {
      const file = host === 'codex' ? codexFile(source) : jsonFile(source)
      files = hook === undefined ? [file] : [file, jsonFile(hook, host)]
    }
  } catch {
    // Both parsers include the user's input in diagnostic messages.
    throw problem('INVALID_CONFIG')
  }
  const entries = files.map(f => f.entry)
  const empty = entries.every(entry => entry === undefined)
  // A known release path alone is insufficient. The complete generated
  // server, loader and companion hook must still match the same agent.
  if (!empty) {
    for (const cliPath of [options.cliPath, ...options.previous]) {
      const agent = options.config.upstream_agents.find(item =>
        accepts(host, item) &&
        isDeepStrictEqual(entries, registrations({ ...options, cliPath }, host, item.id)))?.id
      if (agent) return { status: 'managed' as const, agent, files, entries, needsMigration: cliPath !== options.cliPath }
    }
  }
  const status: HostState['status'] = empty ? 'absent' : 'conflict'
  return { status, agent: undefined, files, entries, needsMigration: false }
}

async function locate(options: HostOptions, host: HostName, forChange = false) {
  if (!hostNames.includes(host)) throw problem('INVALID_REQUEST')
  const home = await realpath(options.home ?? homedir())
  const path = join(home, locations[host])
  const hookPath = host === 'hermes' ? join(dirname(path), 'plugin.yaml') :
    host === 'claude' ? join(home, '.claude/settings.json') :
    host === 'antigravity' ? join(home, '.gemini/config/hooks.json') : undefined
  const targets = hookPath ? [path, hookPath] : [path]
  const launch = await hostLaunch(options, home, host)
  const { cliPath } = launch
  const paths = [...targets, cliPath, resolve(options.configPath), ...(options.envFile ? [resolve(options.envFile)] : [])]
  const { server, tunnel, upstream_agents } = options.config
  const secrets = [server.mcp_secret, server.admin_token, tunnel.token, ...upstream_agents.map(a => a.token)]
  if (!isAbsolute(cliPath) || new Set(paths).size !== paths.length ||
      paths.some(p => /[\x00-\x1f]|\$\{/.test(p) || secrets.some(value => value && p.includes(value))) ||
      Object.values(options.config.workspaces).some(w =>
        targets.some(target => inside(w.root, target)) || inside(w.root, backupDirectory(home)))) {
    throw problem('UNSAFE_HOST_PATH')
  }
  const before = await Promise.all(targets.map(target => readHost(home, target)))
  const pluginManifest = forChange || before.some(file => file !== null) ? await nativePackage(host, cliPath) : undefined
  return { home, path, hookPath, targets, before, options: { ...launch, pluginManifest } }
}

async function hermesEnabled(home: string) {
  try {
    const raw = await readHost(home, join(home, '.hermes/config.yaml'))
    if (!raw) return false
    const doc = parseDocument(raw, { prettyErrors: false })
    if (doc.errors.length || doc.warnings.length) return null
    const includes = (key: string) => {
      const names = doc.getIn(['plugins', key])
      if (names === undefined) return false
      if (!isSeq(names)) throw problem('INVALID_CONFIG')
      return names.items.some(name => isScalar(name) && name.value === 'gemux')
    }
    return includes('enabled') && !includes('disabled')
  } catch {
    return null
  }
}

async function detectClient(host: HostName, directories: Set<string>) {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return
  const names = host === 'antigravity' ? ['agy', 'antigravity'] : [host]
  let uncertain = false
  for (const directory of directories) {
    for (const name of names) {
      const file = join(directory, name)
      try {
        const info = await stat(file)
        if (!info.isFile() || !(info.mode & 0o111)) continue
        await access(file, constants.X_OK)
        return true
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException
        if (code !== 'ENOENT' && code !== 'ENOTDIR') uncertain = true
      }
    }
  }
  return uncertain ? undefined : false
}

export async function discoverHosts(input: HostOptions, searchPath?: readonly string[]): Promise<HostState[]> {
  // Login services may have a minimal PATH. Check only named files, never
  // invoke a discovered program or return its location to the caller.
  const userHome = input.home ?? homedir()
  const paths = searchPath ?? [
    ...(process.env.PATH ?? '').split(delimiter), '/usr/local/bin', '/usr/bin', '/opt/homebrew/bin',
  ]
  const userBins = ['bin', '.local/bin', '.bun/bin', '.npm-global/bin', '.local/share/pnpm', 'Library/pnpm']
  const directories = new Set([...paths, ...userBins.map(bin => join(userHome, bin))].filter(isAbsolute))
  return Promise.all(hostNames.map(async (host): Promise<HostState> => {
    const detected = await detectClient(host, directories)
    try {
      const { home, path, hookPath, options, before } = await locate(input, host)
      const { status, agent, needsMigration } = inspect(options, host, before)
      return { host, detected, path, hookPath, status, agent, needsMigration, backups: await listHostBackups(home, host),
        ...(host === 'hermes' && { pluginEnabled: await hermesEnabled(home) }) }
    } catch {
      return { host, detected, path: join(userHome, locations[host]), status: 'invalid', backups: [] }
    }
  }))
}

async function prepare(input: HostOptions, request: HostRequest) {
  const { host, agent, action, backup } = request
  if (!['install', 'remove', 'restore'].includes(action) || (action === 'restore') !== (backup !== undefined)) {
    throw problem('INVALID_REQUEST')
  }
  const { home, path, hookPath, targets, before, options } = await locate(input, host, true)
  const actor = options.config.upstream_agents.find(item => item.id === agent)
  if (!actor || !accepts(host, actor)) throw problem('INVALID_AGENT')
  const { files, entries, status, agent: owner, needsMigration } = inspect(options, host, before)
  if (status === 'conflict' || (owner && owner !== agent)) throw problem('CONFIG_CONFLICT')
  const backups = await listHostBackups(home, host)
  const specs = registrations(options, host, agent)
  let next = before
  if (action === 'restore') next = await previousHost(home, host, agent, backup!, before)
  if (action === 'install' && status === 'absent') next = files.map((file, i) => file.install(specs[i]))
  if (action === 'install' && needsMigration) next = files.map((file, i) => file.replace(specs[i]))
  if (action === 'remove' && owner) {
    next = files.map(file => file.replace())
    // Restore even an absent file or an empty parent map exactly, but only
    // when reapplying our own insertion would reproduce the live bytes.
    const recent = backups.find(b => b.agent === owner)
    if (recent) {
      const original = await previousHost(home, host, owner, recent.id, before).catch(() => undefined)
      if (original) {
        const previous = inspect(options, host, original)
        if (previous.status === 'absent' && previous.files.every((f, i) => f.install(entries[i]) === before[i])) next = original
      }
    }
  }
  const check = inspect(options, host, next)
  if (check.status === 'conflict' || (check.agent && check.agent !== agent) ||
      (action === 'install' && (check.agent !== agent || check.needsMigration)) || (action === 'remove' && check.agent)) {
    throw problem('CONFIG_CONFLICT')
  }
  const changed = !isDeepStrictEqual(next, before)
  const pluginEnabled = host === 'hermes' ? await hermesEnabled(home) : undefined
  const revision = digest([host, targets, actor, action, backup, before, next, options.active, pluginEnabled])
  const diff = changed ? targets.flatMap((target, i) => [
    ...(owner ? ['- ' + target + ' gemux ' + JSON.stringify(entries[i])] : []),
    ...(check.agent ? ['+ ' + target + ' gemux ' + JSON.stringify(check.entries[i])] : []),
  ]) : []
  const preview: HostChange = { host, path, hookPath, agent: owner, status, needsMigration, backups, revision, action,
    changed, diff, ...(host === 'hermes' && { pluginEnabled }) }
  return { home, preview, targets, before, next, check }
}

export async function previewHostChange(options: HostOptions, request: HostRequest): Promise<HostChange> {
  return (await prepare(options, request)).preview
}

export async function applyHostChange(options: HostOptions, request: HostRequest & { revision: string }): Promise<HostChange> {
  const { home, preview, targets, before, next, check } = await prepare(options, request)
  if (preview.revision !== request.revision) throw problem('CONFIG_CONFLICT')
  if (!preview.changed) return preview
  const backup = await writeHost(home, request.host, request.agent, targets, before, next)
  return { ...preview, status: check.status, agent: check.agent, needsMigration: check.needsMigration,
    backup, backups: await listHostBackups(home, request.host) }
}

export async function previewHostBatch(options: HostOptions, requests: readonly HostRequest[]) {
  if (!requests.length || requests.length > hostNames.length ||
      new Set(requests.map(row => row.host)).size !== requests.length ||
      new Set(requests.map(row => row.agent)).size !== requests.length) throw problem('INVALID_REQUEST')
  const changes = await Promise.all(requests.map(row => previewHostChange(options, row)))
  return { changes, revision: digest(changes.map(row => row.revision)), changed: changes.some(row => row.changed) }
}

export async function applyHostBatch(options: HostOptions, requests: readonly HostRequest[], revision: string) {
  const batch = await previewHostBatch(options, requests)
  if (batch.revision !== revision) throw problem('CONFIG_CONFLICT')
  const changes: HostChange[] = []
  try {
    for (const [i, request] of requests.entries()) {
      changes.push(await applyHostChange(options, { ...request, revision: batch.changes[i].revision }))
    }
    return { ...batch, changes }
  } catch (error) {
    const restored = await Promise.allSettled(changes.map(async ({ backup }, i) => {
      if (!backup) return
      const request = { ...requests[i], action: 'restore', backup } as const
      const undo = await previewHostChange(options, request)
      return applyHostChange(options, { ...request, revision: undo.revision })
    }))
    if (restored.some(item => item.status === 'rejected')) throw problem('HOST_PARTIAL_WRITE')
    throw error
  }
}

export async function runOnboarding(input: {
  configPath: string, envFile?: string, host: string, agent?: string,
  remove?: boolean, apply?: string, restore?: string,
}) {
  const { configPath, envFile, agent, apply, remove, restore } = input
  const { config } = await load(resolve(configPath), { envFile })
  const options = { config, configPath, envFile }
  if (input.host === 'list' && !agent && !apply && !remove && !restore) return discoverHosts(options)
  if (input.host.includes(',')) {
    const agents = agent?.split(',') ?? []
    const hosts = input.host.split(',')
    if (hosts.length !== agents.length || restore !== undefined) throw problem('INVALID_REQUEST')
    const requests = hosts.map((name, i): HostRequest => {
      const host = hostNames.find(key => key === name)
      if (!host || !agents[i]) throw problem('INVALID_REQUEST')
      return { host, agent: agents[i], action: remove ? 'remove' : 'install' }
    })
    return apply === undefined ? previewHostBatch(options, requests) : applyHostBatch(options, requests, apply)
  }
  const host = hostNames.find(name => name === input.host)
  if (!host || !agent || (remove && restore !== undefined)) throw problem('INVALID_REQUEST')
  const request: HostRequest = { host, agent, action: remove ? 'remove' : restore ? 'restore' : 'install', backup: restore }
  return apply === undefined ? previewHostChange(options, request) : applyHostChange(options, { ...request, revision: apply })
}
