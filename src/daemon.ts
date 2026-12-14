import { resolve } from 'node:path'
import type { TurnDispatcher } from './browser/dispatcher.js'
import { BrowserPages } from './browser/pages.js'
import { WebDispatcher, type PageSource, type WebDriver } from './browser/web.js'
import { launchEgo } from './browser/runtime.js'
import { problem } from './config/schema.js'
import { ConfigManager } from './config/manager.js'
import { Engine, type JobData, type TurnData } from './core/engine.js'
import { listenMcp } from './mcp/server.js'
import { Store } from './store/repositories.js'

export interface DaemonOptions {
  configPath: string
  stateDir: string
  env?: NodeJS.ProcessEnv
  envFile?: string
  dispatcher?: TurnDispatcher
  /** A proof provider is required for real work. Driver/limits overrides are loopback fixtures only. */
  web?: { source: PageSource, driver?: WebDriver, limits?: () => { tabs: number; concurrency: number } }
  capacity?: number
  resolveHost?: Parameters<typeof listenMcp>[0]['resolveHost']
  /** Test harness only. Both listeners bind ephemeral loopback ports. */
  testLoopback?: boolean
}

export interface Daemon {
  readonly engine: Engine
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
  let store: Store<JobData, TurnData> | undefined
  let engine: Engine | undefined
  let pages: BrowserPages | undefined
  let browser: Awaited<ReturnType<typeof launchEgo>> | undefined
  let listeners: Awaited<ReturnType<typeof listenMcp>> | undefined
  let closing: Promise<void> | undefined

  function signal() {
    void close().catch(() => { process.exitCode = 1 })
  }

  function close() {
    return closing ??= drain()
  }

  async function drain() {
    try {
      // Stop admissions immediately. Keep the ledger open until active work
      // (including child process termination) has left a durable receipt.
      const results = await Promise.allSettled([listeners?.close(), engine?.close()])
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
    const { launch } = config.current.egolite
    if (launch === 'attach') throw problem('UNSAFE_ATTACH')
    if (!testLoopback && (web?.driver || web?.limits)) throw problem('BROWSER_CONFIG')
    if (launch === 'start' && !web?.source) throw problem('SOURCE_UNVERIFIED')
    if (web && !web.source) throw problem('SOURCE_UNVERIFIED')
    const protected_paths = [configPath, stateDir]
    if (envFile) protected_paths.push(envFile)
    store = new Store<JobData, TurnData>(stateDir)
    let dispatcher = options.dispatcher
    if (web) {
      if (!web.driver) browser = await launchEgo(config.current, stateDir)
      const driver = web.driver ?? browser!
      pages = new BrowserPages(driver, store.pages, { ...config.current.egolite, limits: web.limits })
      dispatcher = new WebDispatcher(pages, driver, web.source)
    }
    engine = new Engine({ config, store, dispatcher, capacity, protected_paths })
    config.watch()
    listeners = await listenMcp({
      config: () => config.current, host: engine, resolveHost, testLoopback,
      resolveExecutor: dispatcher?.resolveExecutor?.bind(dispatcher),
    })
    process.on('SIGTERM', signal)
    process.on('SIGINT', signal)
    const origin = new URL(listeners.southUrl).origin
    return {
      engine, northUrl: listeners.northUrl, close,
      get southUrl() { return origin + '/mcp/' + config.current.server.mcp_secret },
    }
  } catch (error) {
    await close()
    throw error
  }
}
