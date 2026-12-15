import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi, type TestContext } from 'vitest'
import { parseConfig } from '../src/config/schema.js'
import { managedEgo } from '../src/browser/runtime.js'
import { BrowserPages, type PageState } from '../src/browser/pages.js'

const launch = vi.hoisted(() => vi.fn())
vi.mock('playwright-core', () => ({ chromium: { launchPersistentContext: launch } }))
const capacity = vi.hoisted(() => ({ memoryMiB: 1024, load: 1 }))
vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(),
  freemem: () => capacity.memoryMiB * 1024 * 1024,
  availableParallelism: () => 4,
  loadavg: () => [capacity.load, 0, 0],
}))

async function runtime(t: TestContext, lifecycle: 'resident' | 'demand' | 'adaptive', quiet = true) {
  const stateDir = await mkdtemp(join(tmpdir(), 'gemux-browser-'))
  t.onTestFinished(() => rm(stateDir, { recursive: true, force: true }))
  const config = parseConfig({
    server: { mcp_secret: 'a'.repeat(64), admin_token: 'b'.repeat(32) },
    upstream_agents: [], workspaces: {},
    egolite: { lifecycle, quiet, launch: 'start', executable: process.execPath,
      account: 'owner@example.invalid', selectors: { account: '#user', editor: '#editor' } },
  })
  let serial = 0
  const close = vi.fn(async () => {})
  let otherPage: string | undefined
  const context = {
    newPage: async () => ({ goto: async () => {}, waitForSelector: async () => {},
      close: async () => {}, isClosed: () => false, evaluate: async () => ({ status: 'ready' }) }),
    newCDPSession: async () => ({
      send: async () => ({ targetInfo: { type: 'page', targetId: 'target-' + ++serial } }),
      detach: async () => {},
    }),
    pages: () => otherPage ? [{ url: () => otherPage }] : [],
    close, setDefaultTimeout() {},
  }
  launch.mockReset().mockResolvedValue(context)
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  t.onTestFinished(() => { vi.useRealTimers() })
  const driver = await managedEgo(config, stateDir)
  t.onTestFinished(() => driver.shutdown())
  return { driver, close, openOtherPage: (url = 'https://example.invalid/') => { otherPage = url } }
}

it('launches once for concurrent demand, preserves live pages, and only retires the idle browser', async t => {
  const { driver, close, openOtherPage } = await runtime(t, 'demand')
  expect(launch).not.toHaveBeenCalled()
  const [a, b] = await Promise.all([driver.open(), driver.open()])
  expect(launch).toHaveBeenCalledTimes(1)
  expect(launch.mock.calls[0][1].headless).toBe(true)
  await driver.close(a)
  await vi.advanceTimersByTimeAsync(60 * 60_000)
  expect(close).not.toHaveBeenCalled()
  await driver.close(b)
  await vi.advanceTimersByTimeAsync(60 * 60_000 - 1)
  expect(driver.running).toBe(true)
  await vi.advanceTimersByTimeAsync(1)
  expect(close).toHaveBeenCalledTimes(1)
  expect(driver.running).toBe(false)
  const resumed = await driver.open()
  expect(launch).toHaveBeenCalledTimes(2)
  await driver.close(resumed)
  openOtherPage()
  await vi.advanceTimersByTimeAsync(60 * 60_000)
  expect(close).toHaveBeenCalledTimes(1)
})

it('honors visible resident mode without creating a business page or timing out the instance', async t => {
  const { driver, close } = await runtime(t, 'resident', false)
  expect(driver.running).toBe(true)
  expect(launch.mock.calls[0][1].headless).toBe(false)
  await driver.close(await driver.open())
  await vi.advanceTimersByTimeAsync(5 * 60 * 60_000)
  expect(close).not.toHaveBeenCalled()
})

it('does not mistake a newly created personal blank tab for the original empty startup page', async t => {
  const { driver, close, openOtherPage } = await runtime(t, 'demand', false)
  const page = await driver.open()
  await driver.close(page)
  openOtherPage('about:blank')
  await vi.advanceTimersByTimeAsync(60 * 60_000)
  expect(close).not.toHaveBeenCalled()
})

it('adapts instance idle time to distinct developer dispatches and never evicts an unarchived page on time', async t => {
  const { driver, close } = await runtime(t, 'adaptive')
  const state = new Map<string, PageState>()
  const pool = new BrowserPages(driver, {
    load: key => state.get(key),
    save: (key, value) => { state.set(key, value) },
  }, { limits: () => ({ tabs: 4, concurrency: 4 }) })
  const binding_id = 'route'
  state.set(binding_id, { archived: false, chatId: 'chat' })
  for (const delegation_id of ['one', 'two', 'three']) {
    const lease = await pool.acquire({ binding_id, delegation_id, role: 'developer' })
    await lease.markSending()
    await lease.bind('chat')
    await lease.release()
  }
  expect(pool.tabCount).toBe(1)
  await pool.archive(binding_id)
  expect(pool.tabCount).toBe(0)
  await vi.advanceTimersByTimeAsync(60 * 60_000)
  expect(close).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(60 * 60_000)
  expect(close).toHaveBeenCalledTimes(1)
  await pool.unarchive(binding_id)
  expect(driver.running).toBe(false)
  for (const role of ['developer', 'developer', 'repair'] as const) {
    const lease = await pool.acquire({ binding_id, delegation_id: 'one-more', role })
    await lease.markSending()
    await lease.bind('chat')
    await lease.release()
  }
  await vi.advanceTimersByTimeAsync(5 * 60 * 60_000)
  expect(close).toHaveBeenCalledTimes(1)
  await pool.archive(binding_id)
  await vi.advanceTimersByTimeAsync(60 * 60_000)
  expect(close).toHaveBeenCalledTimes(2)
})

it.for([
  { memoryMiB: 1024, load: 1, minutes: 240 },
  { memoryMiB: 256, load: 1, minutes: 120 },
  { memoryMiB: 1024, load: 3, minutes: 120 },
])('adapts ten dispatches to $minutes idle minutes at $memoryMiB MiB free and load $load', async (input, t) => {
  const { driver } = await runtime(t, 'adaptive')
  const prior = { ...capacity }
  t.onTestFinished(() => { Object.assign(capacity, prior) })
  capacity.memoryMiB = input.memoryMiB
  capacity.load = input.load
  const page = await driver.open()
  for (let i = 0; i < 10; i++) driver.dispatched('task-' + i)
  await driver.close(page)
  await vi.advanceTimersByTimeAsync(input.minutes * 60_000 - 1)
  expect(driver.running).toBe(true)
  await vi.advanceTimersByTimeAsync(1)
  expect(driver.running).toBe(false)
})
