import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { problem, type Config } from '../config/schema.js'
import { EgoDriver, type EgoSend } from './ego.js'
import { hostLimits } from './pages.js'

/** The validated state directory is already excluded from every workspace. */
export function launchEgo(config: Config, stateDir: string, interactive = false) {
  const { launch, profile, executable, account, selectors } = config.egolite
  if (launch !== 'start' || !executable || !account) throw problem('BROWSER_CONFIG')
  return EgoDriver.launch({
    profile: join(stateDir, 'egolite-' + (profile ?? 'default')),
    executablePath: executable, account, selectors, headless: !interactive && config.egolite.quiet,
  })
}

/** One private instance per daemon. No open tab is closed by the idle timer. */
export async function managedEgo(config: Config, stateDir: string) {
  const { executable, lifecycle } = config.egolite
  if (config.egolite.launch !== 'start' || !executable || !isAbsolute(executable)) throw problem('BROWSER_CONFIG')
  // Validate the configured binary at startup even for a cold instance.
  const unavailable = () => { throw problem('BROWSER_START_FAILED') }
  await access(executable, constants.X_OK).catch(unavailable)
  if (!(await stat(executable).catch(unavailable)).isFile()) unavailable()
  let driver: EgoDriver | undefined
  let starting: Promise<EgoDriver> | undefined
  let stopping: Promise<void> | undefined
  let timer: NodeJS.Timeout | undefined
  let closed = false
  let opening = 0
  const dispatches = new Map<string, number>()

  function idleMinutes() {
    if (lifecycle !== 'adaptive') return 60
    const now = Date.now()
    const elapsed = [...dispatches.values()].map(time => (now - time) / 60_000)
    if (elapsed.filter(minutes => minutes < 120).length >= 10) {
      const { tabs, concurrency } = hostLimits()
      if (tabs > 1 && concurrency > 1) return 240
    }
    return elapsed.filter(minutes => minutes < 30).length >= 3 ? 120 : 60
  }

  async function start() {
    clearTimeout(timer)
    if (stopping) await stopping
    if (closed) throw problem('PAGE_CLOSED')
    if (driver) return driver
    return starting ??= launchEgo(config, stateDir)
      .then(browser => driver = browser).finally(() => { starting = undefined })
  }

  function stop() {
    if (!driver) return
    // A failed shutdown remains attached. Never start a second instance
    // against a profile whose release has not been confirmed.
    return stopping ??= driver.shutdown().then(() => { driver = undefined; stopping = undefined })
  }

  function onIdle() {
    if (lifecycle === 'resident' || closed || opening || !driver?.idle) return
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (!closed && !opening && driver?.idle) void stop()?.catch(() => {})
    }, idleMinutes() * 60_000).unref()
  }

  function current() {
    if (!driver || closed || stopping) throw problem('PAGE_CLOSED')
    return driver
  }

  if (lifecycle === 'resident') await start()
  return {
    get running() { return !!driver && !stopping && !closed },
    dispatched(id: string) {
      if (lifecycle !== 'adaptive') return
      const now = Date.now()
      for (const [key, time] of dispatches) if (now - time >= 120 * 60_000) dispatches.delete(key)
      if (!dispatches.has(id)) dispatches.set(id, now)
    },
    async open(chatId?: string) {
      opening++
      try {
        await start()
        return await current().open(chatId)
      } finally {
        opening--
        onIdle()
      }
    },
    async inspect(id: string) {
      const page = await current().inspect(id)
      if (page.status === 'missing') onIdle()
      return page
    },
    available: async (id: string) => current().available(id),
    send: async (id: string, input: EgoSend) => current().send(id, input),
    stop: async (id: string) => current().stop(id),
    async close(id: string) {
      await current().close(id)
      onIdle()
    },
    async shutdown() {
      closed = true
      clearTimeout(timer)
      await starting?.catch(() => {})
      await stop()
    },
  }
}
