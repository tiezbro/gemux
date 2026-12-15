import { expect, it } from 'vitest'
import { BrowserPages, type PageDriver, type PageInspection, type PageState } from '../src/browser/pages.js'

function browser() {
  let id = 0
  const tabs = new Map<string, PageInspection>()
  const driver: PageDriver = {
    async open(chatId) {
      const page = String(++id)
      tabs.set(page, { status: 'ready', chatId })
      return page
    },
    async inspect(page) { return tabs.get(page) ?? { status: 'missing' } },
    async close(page) { tabs.delete(page) },
  }
  const entries = new Map<string, PageState>()
  const store = {
    load: (binding: string) => entries.get(binding),
    save(binding: string, state: PageState) { entries.set(binding, state) },
  }
  const limits = { tabs: 6, concurrency: 6 }
  const pool = new BrowserPages(driver, store, { limits: () => limits })
  return { tabs, driver, store, limits, pool }
}

const a = { binding_id: 'a', role: 'developer' } as const
const b = { binding_id: 'b', role: 'developer' } as const

it('reserves a dedicated page before navigation and never lends it to another binding', async () => {
  const { pool } = browser()
  const first = pool.acquire(a)
  await expect(pool.acquire({ ...a, role: 'repair' })).rejects.toMatchObject({ code: 'PAGE_BUSY' })
  const left = await first
  const right = await pool.acquire(b)
  expect(left.pageId).not.toBe(right.pageId)
  await left.release()
  const resumed = await pool.acquire({ ...a, role: 'repair' })
  expect(resumed.pageId).toBe(left.pageId)
  await left.release()
  await expect(pool.acquire(a)).rejects.toMatchObject({ code: 'PAGE_BUSY' })
})

it('requires the assigned tab to confirm its chat before warm reuse or cold restoration', async () => {
  const { pool, store, tabs, driver } = browser()
  const lease = await pool.acquire(a)
  await lease.markSending()
  tabs.set(lease.pageId, { status: 'ready', chatId: 'original' })
  await expect(lease.bind('other')).rejects.toMatchObject({ code: 'PAGE_MISMATCH' })
  await lease.bind('original')
  await lease.release()
  const warm = await pool.acquire(a)
  expect(warm).toMatchObject({ chatId: 'original', pageId: lease.pageId })
  await expect(lease.bind('original')).rejects.toMatchObject({ code: 'PAGE_RELEASED' })
  await warm.release()
  tabs.clear()
  const cold = await new BrowserPages(driver, store).acquire(a)
  expect(cold.chatId).toBe('original')
  expect(tabs.get(cold.pageId)).toEqual({ status: 'ready', chatId: 'original' })
})

it('disposes each audit chat without replacing the developer or repair binding', async () => {
  const { pool, tabs } = browser()
  const dev = await pool.acquire(a)
  await dev.markSending()
  tabs.set(dev.pageId, { status: 'ready', chatId: 'develop' })
  await dev.bind('develop')
  await dev.release()
  const review = await pool.acquire({ ...a, role: 'reviewer' })
  expect(review.pageId).not.toBe(dev.pageId)
  expect(review.chatId).toBeUndefined()
  await review.markSending()
  tabs.set(review.pageId, { status: 'ready', chatId: 'review' })
  await review.bind('review')
  await review.release()
  expect(tabs.has(review.pageId)).toBe(false)
  const repair = await pool.acquire({ ...a, role: 'repair' })
  expect(repair).toMatchObject({ pageId: dev.pageId, chatId: 'develop' })
})

it('archives in-flight work only after release and restores its original chat lazily', async () => {
  const { pool, tabs } = browser()
  const lease = await pool.acquire(a)
  await lease.markSending()
  await pool.archive(a.binding_id)
  expect(tabs.has(lease.pageId)).toBe(true)
  tabs.set(lease.pageId, { status: 'ready', chatId: 'history' })
  await lease.bind('history')
  await lease.release()
  expect(tabs.size).toBe(0)
  await expect(pool.acquire(a)).rejects.toMatchObject({ code: 'PAGE_ARCHIVED' })
  await pool.unarchive(a.binding_id)
  expect(tabs.size).toBe(0)
  const next = await pool.acquire(a)
  expect(next.chatId).toBe('history')
  expect(next.pageId).not.toBe(lease.pageId)
})

it('keeps an ambiguous send isolated across release, archive and restart', async () => {
  const { pool, store, tabs, driver } = browser()
  const lease = await pool.acquire(a)
  await lease.markSending()
  await expect(lease.markSending()).rejects.toMatchObject({ code: 'PAGE_PENDING' })
  await expect(lease.bind('unconfirmed')).rejects.toMatchObject({ code: 'PAGE_MISMATCH' })
  await lease.release()
  await pool.archive(a.binding_id)
  await pool.unarchive(a.binding_id)
  await pool.close()
  expect(tabs.has(lease.pageId)).toBe(true)
  const restarted = new BrowserPages(driver, store)
  await expect(restarted.acquire(a)).rejects.toMatchObject({ code: 'PAGE_PENDING' })
  expect(tabs.size).toBe(1)
})

it('distinguishes a vanished tab from a verified deleted chat or an unknown resolution', async () => {
  const { tabs, pool } = browser()
  const first = await pool.acquire(a)
  await first.markSending()
  tabs.set(first.pageId, { status: 'ready', chatId: 'old' })
  await first.bind('old')
  await first.release()
  tabs.delete(first.pageId)
  const reopened = await pool.acquire(a)
  expect(tabs.get(reopened.pageId)).toEqual({ status: 'ready', chatId: 'old' })
  await reopened.release()
  for (const status of ['unknown', 'blocked'] as const) {
    tabs.set(reopened.pageId, { status })
    await expect(pool.acquire(a)).rejects.toMatchObject({ code: 'PAGE_NOT_READY' })
    expect(tabs.size).toBe(1)
    expect(tabs.has(reopened.pageId)).toBe(true)
  }
  tabs.set(reopened.pageId, { status: 'deleted' })
  const fresh = await pool.acquire(a)
  expect(fresh.chatId).toBeUndefined()
  expect(fresh.pageId).not.toBe(reopened.pageId)
  expect(tabs.has(reopened.pageId)).toBe(false)
  await fresh.markSending()
  tabs.set(fresh.pageId, { status: 'ready', chatId: 'new' })
  await fresh.bind('new')
  await fresh.release()
  expect((await pool.acquire(a)).chatId).toBe('new')
})

it('reserves execution independently from warm tabs and adjusts to changing host limits', async () => {
  const { tabs, pool, limits } = browser()
  expect(pool.capacity).toBe(6)
  const live = await pool.acquire(a)
  const idle = await pool.acquire(b)
  await idle.markSending()
  limits.tabs = 1
  limits.concurrency = 1
  await pool.rebalance()
  expect(pool.capacity).toBe(1)
  expect(tabs.size).toBe(2)
  await expect(pool.acquire({ binding_id: 'third', role: 'developer' })).rejects.toMatchObject({ code: 'PAGE_CAPACITY' })
  tabs.set(idle.pageId, { status: 'ready', chatId: 'idle' })
  await idle.bind('idle')
  await idle.release()
  expect([...tabs.keys()]).toEqual([live.pageId])
  limits.tabs = 2
  limits.concurrency = 3
  expect(pool.capacity).toBe(2)
  const next = await pool.acquire(b)
  expect(next.chatId).toBe('idle')
  limits.concurrency = 1
  await next.release()
  await live.release()
  expect(tabs.size).toBe(2)
  expect((await pool.acquire(a)).pageId).toBe(live.pageId)
})

it('allows a verified in-flight response to bind without reclaiming a protected approval page', async () => {
  const { pool, tabs, limits } = browser()
  const lease = await pool.acquire(a)
  await lease.markSending()
  tabs.set(lease.pageId, { status: 'blocked' })
  await expect(lease.bind('reply')).rejects.toMatchObject({ code: 'PAGE_MISMATCH' })
  tabs.set(lease.pageId, { status: 'blocked', chatId: 'reply' })
  await expect(lease.bind('wrong')).rejects.toMatchObject({ code: 'PAGE_MISMATCH' })
  await lease.bind('reply')
  await lease.release()
  limits.tabs = 1
  await expect(pool.acquire(b)).rejects.toMatchObject({ code: 'PAGE_CAPACITY' })
  expect([...tabs.keys()]).toEqual([lease.pageId])
  await pool.archive(a.binding_id)
  expect(tabs.has(lease.pageId)).toBe(true)
  tabs.set(lease.pageId, { status: 'ready', chatId: 'reply' })
  await pool.rebalance()
  expect(tabs.size).toBe(0)
})

it('refuses a driver yielding an already leased tab or another active conversation', async () => {
  const { driver, pool, tabs } = browser()
  const original = await pool.acquire(a)
  const open = driver.open
  driver.open = async () => original.pageId
  await expect(pool.acquire(b)).rejects.toMatchObject({ code: 'PAGE_CONFLICT' })
  expect(tabs.has(original.pageId)).toBe(true)
  driver.open = open
  await original.markSending()
  tabs.set(original.pageId, { status: 'ready', chatId: 'shared' })
  await original.bind('shared')
  await original.release()
  const review = await pool.acquire({ ...a, role: 'reviewer' })
  await review.markSending()
  tabs.set(review.pageId, { status: 'ready', chatId: 'shared' })
  await expect(review.bind('shared')).rejects.toMatchObject({ code: 'PAGE_CONFLICT' })
  await review.release()
  expect((await pool.acquire(a)).pageId).toBe(original.pageId)
})

it('revokes unfinished acquisition on archive and only closes the tab proven to be safe', async () => {
  const { pool, driver, tabs } = browser()
  const open = driver.open
  let proceed!: () => void
  const paused = new Promise<void>(resolve => { proceed = resolve })
  driver.open = async chat => {
    await paused
    return open(chat)
  }
  const pending = pool.acquire(a)
  await pool.archive(a.binding_id)
  proceed()
  await expect(pending).rejects.toMatchObject({ code: 'PAGE_ARCHIVED' })
  expect(tabs.size).toBe(0)
  await pool.unarchive(a.binding_id)
  const session = await pool.acquire(a)
  await pool.archive(a.binding_id)
  await pool.unarchive(a.binding_id)
  await expect(session.markSending()).rejects.toMatchObject({ code: 'PAGE_ARCHIVED' })
  await session.release()
  expect(tabs.size).toBe(0)
})

it('applies manual ceilings and evicts recoverable pages by last use, preserving drafts', async () => {
  const { driver, store, tabs } = browser()
  const pool = new BrowserPages(driver, store, {
    max_tabs: 3, max_concurrency: 2, limits: () => ({ tabs: 6, concurrency: 6 }),
  })
  expect(pool.capacity).toBe(2)
  const load = async (binding_id: string) => {
    const lease = await pool.acquire({ ...a, binding_id })
    await lease.markSending()
    const chatId = lease.chatId ?? binding_id
    tabs.set(lease.pageId, { status: 'ready', chatId })
    await lease.bind(chatId)
    await lease.release()
    return lease.pageId
  }
  const one = await load('one')
  const two = await load('two')
  const three = await load('three')
  expect(await load('one')).toBe(one)
  tabs.set(two, { status: 'blocked' })
  await load('four')
  expect(tabs.has(one)).toBe(true)
  expect(tabs.has(two)).toBe(true)
  expect(tabs.has(three)).toBe(false)
  tabs.set(two, { status: 'ready', chatId: 'unmanaged' })
  await pool.close()
  expect([...tabs.keys()]).toEqual([two])
  await expect(pool.acquire(a)).rejects.toMatchObject({ code: 'PAGE_CLOSED' })
})

it('never adopts a chat selected outside a recorded send', async () => {
  const { pool, tabs } = browser()
  const lease = await pool.acquire(a)
  tabs.set(lease.pageId, { status: 'ready', chatId: 'manual' })
  await expect(lease.bind('manual')).rejects.toMatchObject({ code: 'PAGE_MISMATCH' })
  await lease.release()
  await expect(pool.acquire(a)).rejects.toMatchObject({ code: 'PAGE_MISMATCH' })
  await pool.close()
  expect(tabs.get(lease.pageId)).toEqual({ status: 'ready', chatId: 'manual' })
})

it('fills two available slots concurrently even when both warm tabs must be evicted', async () => {
  const { pool, tabs, limits } = browser()
  limits.tabs = limits.concurrency = 2
  for (const wake of [a, b]) {
    const lease = await pool.acquire(wake)
    await lease.markSending()
    tabs.set(lease.pageId, { status: 'ready', chatId: wake.binding_id })
    await lease.bind(wake.binding_id)
    await lease.release()
  }
  const leases = await Promise.all(['third', 'fourth'].map(binding_id => pool.acquire({ ...a, binding_id })))
  expect(new Set(leases.map(lease => lease.pageId))).toEqual(new Set(tabs.keys()))
})

it('never reopens an old Chat binding as a Task or silently clears its saved ownership', async () => {
  const {pool,store,tabs} = browser()
  const before = {archived:false,mode:'chat' as const,chatId:'oldChat'}
  store.save('a', before)
  await expect(pool.acquire(a)).rejects.toMatchObject({ code:'MODEL_UNAVAILABLE' })
  expect(tabs.size).toBe(0)
  expect(store.load('a')).toEqual(before)
})
