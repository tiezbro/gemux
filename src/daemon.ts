import { resolve } from 'node:path'
import type { TurnDispatcher } from './browser/dispatcher.js'
import { BrowserPages } from './browser/pages.js'
import { WebDispatcher, type PageSource, type WebDriver } from './browser/web.js'
import { managedEgo } from './browser/runtime.js'
import { problem } from './config/schema.js'
import { ConfigManager } from './config/manager.js'
import { Engine, type JobData, type TurnData } from './core/engine.js'
import { listenMcp } from './mcp/server.js'
import { Store } from './store/repositories.js'
import { HostBridge, type HostBridgeOptions } from './browser/bridge.js'
import { HostPairs } from './browser/host-pairs.js'
import { tailscaleStatus } from './hosts/tailscale.js'
import { configuredBridge } from './hosts/bridge-key.js'
import { startConsole, type WebConsole } from './control-web/index.js'
import { TunnelHealth } from './control/tunnel-health.js'
import { startCloudflared } from './hosts/cloudflared.js'

export interface DaemonOptions {
  configPath: string
  stateDir: string
  env?: NodeJS.ProcessEnv
  envFile?: string
  dispatcher?: TurnDispatcher
  bridge?: HostBridgeOptions & { port: number }
  autostart?: { get(): Promise<boolean>; set(on: boolean): Promise<void> }
  onboarding?: { home?: string; cliPath?: string }
  /** Driver/limits overrides are loopback fixtures only. */
  web?: { source?: PageSource, driver?: WebDriver, limits?: () => { tabs: number; concurrency: number } }
  capacity?: number
  resolveHost?: Parameters<typeof listenMcp>[0]['resolveHost']
  /** Test harness only. Both listeners bind ephemeral loopback ports. */
  testLoopback?: boolean | { data: number; control: number }
}

export interface Daemon {
  readonly web: boolean
  readonly engine: Engine
  readonly bridge?: HostBridge
  readonly northUrl: string
  /** Contains the data-plane credential. Never log this URL. */
  readonly southUrl: string
  close(): Promise<void>
}

export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const { env, web, capacity, resolveHost, testLoopback } = options
  if (web && options.dispatcher) throw new Error('Specify only one dispatcher')
  const stateDir = resolve(options.stateDir)
  const configPath = resolve(options.configPath)
  const envFile = options.envFile && resolve(options.envFile)
  const config = await ConfigManager.open(configPath, { env, envFile, stateDir })
  const tunnelHealth = testLoopback ? undefined : new TunnelHealth(config.current)
  let managedTunnel: ReturnType<typeof startCloudflared>
  let store: Store<JobData, TurnData> | undefined
  let engine: Engine | undefined
  let pages: BrowserPages | undefined
  let browser: Awaited<ReturnType<typeof managedEgo>> | undefined
  let listeners: Awaited<ReturnType<typeof listenMcp>> | undefined
  let bridge: HostBridge | undefined
  let webConsole: WebConsole | undefined
  let closing: Promise<void> | undefined

  function signal() {
    void close().catch(() => { process.exitCode = 1 })
  }

  function close() {
    return closing ??= drain()
  }

  async function drain() {
    try {
      tunnelHealth?.close()
      // Stop admissions immediately. Keep the ledger open until active work
      // (including child process termination) has left a durable receipt.
      const results = await Promise.allSettled([
        listeners?.close(), engine?.close(), bridge?.close(), webConsole?.close(), managedTunnel?.close(),
      ])
      await pages?.close()
      for (const result of results) if (result.status === 'rejected') throw result.reason
    } finally {
      process.off('SIGTERM', signal)
      process.off('SIGINT', signal)
      try { await browser?.shutdown() } finally {
        config.close()
        store?.close()
      }
    }
  }

  try {
    if ((options.bridge || config.current.bridge) && (web || options.dispatcher)) throw problem('INVALID_DISPATCHER')
    const { server, upstream_agents, tunnel } = config.current
    const { launch } = config.current.egolite
    if (launch === 'attach') throw problem('UNSAFE_ATTACH')
    if (!testLoopback && (web?.driver || web?.limits)) throw problem('BROWSER_CONFIG')
    if (launch === 'start' && (options.dispatcher || options.bridge || config.current.bridge)) throw problem('INVALID_DISPATCHER')
    const protected_paths = [configPath, stateDir]
    if (envFile) protected_paths.push(envFile)
    store = new Store<JobData, TurnData>(stateDir)
    // Acquire exclusive ownership of a private state directory before touching
    // its pairing key, including when this is the first boot.
    const opts = options.bridge ?? await configuredBridge(stateDir, config.current)
    if (opts && [server.admin_token, server.mcp_secret, tunnel.token, ...upstream_agents.map(a => a.token)]
      .includes(opts.token)) throw problem('INVALID_BRIDGE_TOKEN')
    let dispatcher = options.dispatcher
    if (opts) {
      bridge = new HostBridge({ ...opts, pages: store.pages, pairs: await HostPairs.open(stateDir) })
      dispatcher = bridge
    }
    if (web || launch === 'start') {
      if (!web?.driver) browser = await managedEgo(config.current, stateDir)
      const driver = web?.driver ?? browser!
      pages = new BrowserPages(driver, store.pages, { ...config.current.egolite, limits: web?.limits })
      dispatcher = new WebDispatcher(pages, driver, web?.source)
    }
    engine = new Engine({ config, store, dispatcher, capacity, protected_paths })
    config.watch()
    if (!testLoopback) webConsole = await startConsole({
      stateDir, config, engine, store, bridge, network: () => tailscaleStatus({mcpPort: server.public_port}),
      tunnel: tunnelHealth, autostart: options.autostart, onboarding: options.onboarding,
      runtime: () => ({
        catalogServedAt: listeners?.catalogServedAt,
        northRunning: listeners?.northRunning, southRunning: listeners?.southRunning,
        executor: bridge ? bridge.connected : !!dispatcher, blockReason: bridge?.blockReason,
        web: bridge ? bridge.connected : !!pages, concurrency: dispatcher?.capacity,
        browserRunning: browser?.running, hostTabLimit: bridge?.hostTabLimit, tunnelProcess: managedTunnel?.status,
        activeSlots: bridge?.activeSlots ?? pages?.activeSlots, tabs: bridge?.tabCount ?? pages?.tabCount, primaryLinked: engine?.primaryLinked,
      }),
    })
    listeners = await listenMcp({
      stateDir, config: () => config.current, host: engine, resolveHost, testLoopback, tunnel: tunnelHealth,
      lifecycle: engine.setArchived.bind(engine),
      resolveExecutor: dispatcher?.resolveExecutor?.bind(dispatcher),
      console: webConsole, nativeCall: dispatcher?.nativeCall && !web?.source ? engine.nativeSouth.bind(engine) : undefined,
    })
    if (bridge && opts) await bridge.listen({ port: opts.port })
    if (!testLoopback) managedTunnel = startCloudflared(config.current, stateDir)
    process.on('SIGTERM', signal)
    process.on('SIGINT', signal)
    const origin = new URL(listeners.southUrl).origin
    return {
      engine, web: !!pages, bridge, northUrl: listeners.northUrl, close,
      get southUrl() { return origin + '/mcp/' + config.current.server.mcp_secret },
    }
  } catch (error) {
    await close()
    throw error
  }
}
