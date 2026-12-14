import { unwatchFile, watch, watchFile } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { load, save, type ConfigOptions, type EditPath, type EditValue, type Snapshot } from './file.js'
import { leaseFor } from './lease.js'
export type { ConfigLease } from './lease.js'
import { problem, type Config, type Mode } from './schema.js'

export interface ConfigEvent {
  type: 'applied' | 'invalid'
  changedWorkspaces: string[]
  changedAgents: string[]
  pendingRestart: boolean
  code?: string
}

function changed(before: Record<string, unknown>, next: Record<string, unknown>) {
  const keys = new Set([...Object.keys(before), ...Object.keys(next)])
  return [...keys].filter(key => !isDeepStrictEqual(before[key], next[key]))
}

function agents(config: Config) {
  return Object.fromEntries(config.upstream_agents.map(agent => [agent.id, agent]))
}

export class ConfigManager {
  readonly #path: string
  readonly #options: ConfigOptions
  readonly #leases = new Set<() => void>()
  readonly #watchers: Array<() => void> = []
  readonly #listeners = new Set<(event: ConfigEvent) => void>()
  #snapshot: Snapshot
  #current: Config
  #error?: string
  #closed = false
  #timer?: NodeJS.Timeout
  #queue = Promise.resolve()

  private constructor(path: string, options: ConfigOptions, snapshot: Snapshot) {
    this.#path = path
    this.#options = options
    this.#snapshot = snapshot
    this.#current = snapshot.config
  }

  static async open(path: string, options: ConfigOptions = {}) {
    path = resolve(path)
    return new ConfigManager(path, options, await load(path, options))
  }

  get current() { return this.#current }
  get paused() { return this.#error !== undefined }
  get pendingRestart() { return this.#current !== this.#snapshot.config }

  lease(
    agentId: string, workspaceId: string, mode: Mode, directory?: string, delegation: 'manual' | 'auto' = 'manual',
  ) {
    if (this.#closed) throw problem('CONFIG_CLOSED')
    return leaseFor(this, this.#leases, agentId, workspaceId, mode, directory, delegation)
  }

  async discover() { return this.#snapshot.candidates }

  subscribe(listener: (event: ConfigEvent) => void) {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  #emit(event: ConfigEvent) {
    for (const listener of this.#listeners) listener(event)
  }

  #pause(code: string) {
    if (this.#closed || this.#error === code) return
    this.#error = code
    this.#emit({
      type: 'invalid', code, pendingRestart: this.pendingRestart,
      changedWorkspaces: Object.keys(this.current.workspaces),
      changedAgents: Object.keys(agents(this.current)),
    })
  }

  #apply(snapshot: Snapshot) {
    if (this.#closed) return
    const before = this.current
    const next = snapshot.config
    const notify = this.paused || !isDeepStrictEqual(this.#snapshot.config, next)
    const { public_host, public_port } = before.server
    this.#snapshot = snapshot
    // Only an actual restart can replace a listener or launch configuration.
    const { web: _currentPreference, ...running } = before.egolite
    const { web, ...requested } = next.egolite
    if (public_host !== next.server.public_host || public_port !== next.server.public_port ||
        !isDeepStrictEqual(before.tunnel, next.tunnel) || !isDeepStrictEqual(running, requested)) {
      this.#current = Object.freeze({
        ...next, tunnel: before.tunnel, egolite: Object.freeze({ ...running, ...(web && { web }) }),
        server: Object.freeze({ ...next.server, public_host, public_port }),
      })
    } else {
      this.#current = next
    }
    this.#error = undefined
    for (const check of this.#leases) check()
    if (notify) {
      this.#emit({
        type: 'applied', pendingRestart: this.pendingRestart,
        changedWorkspaces: changed(before.workspaces, next.workspaces),
        changedAgents: changed(agents(before), agents(next)),
      })
    }
  }

  #serial<T>(operation: () => Promise<T>) {
    const result = this.#queue.then(() => {
      if (this.#closed) throw problem('CONFIG_CLOSED')
      return operation()
    })
    this.#queue = result.then(() => {}, () => {})
    return result
  }

  edit(key: EditPath, value: EditValue) {
    return this.#serial(async () => {
      const { backup, next } = await save(this.#path, this.#options, this.#snapshot, key, value)
      this.#apply(next)
      return backup
    })
  }

  reload() {
    return this.#serial(async () => {
      try {
        this.#apply(await load(this.#path, this.#options))
        return true
      } catch (error) {
        const code = error instanceof Error && 'code' in error ? String(error.code) : 'INVALID_CONFIG'
        this.#pause(code)
        return false
      }
    })
  }

  watch() {
    if (this.#closed) throw problem('CONFIG_CLOSED')
    if (this.#watchers.length) return
    const files = [this.#path]
    if (this.#options.envFile) files.push(resolve(this.#options.envFile))
    const schedule = () => {
      if (this.#closed) return
      clearTimeout(this.#timer)
      this.#timer = setTimeout(() => {
        void this.reload().catch(() => this.#pause('WATCH_FAILED'))
      }, 50)
    }
    for (const directory of new Set(files.map(file => dirname(file)))) {
      const targets = files.filter(file => dirname(file) === directory).map(file => basename(file))
      const watcher = watch(directory, { persistent: false }, (_, file) => {
        if (!file || targets.includes(file)) schedule()
      })
      watcher.on('error', () => this.#pause('WATCH_FAILED'))
      this.#watchers.push(() => watcher.close())
    }
    // A rename may race initial subscription or a directory event may be coalesced.
    // Poll metadata only on the watched files to catch missed notifications.
    for (const file of files) {
      watchFile(file, { persistent: false, interval: 1000 }, schedule)
      this.#watchers.push(() => unwatchFile(file, schedule))
    }
    schedule()
  }

  close() {
    this.#closed = true
    clearTimeout(this.#timer)
    for (const stop of this.#watchers.splice(0)) stop()
    this.#listeners.clear()
    this.#leases.clear()
  }
}
