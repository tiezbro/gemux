import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { Wake, WebContext } from '../src/browser/dispatcher.js'
import type { EgoSend } from '../src/browser/ego.js'
import { BrowserPages, type PageState } from '../src/browser/pages.js'
import { WebDispatcher, type PageSource } from '../src/browser/web.js'

// The fixture channel knows the page independently of any model-supplied input.
function setup() {
  const states = new Map<string, PageState>()
  const tabs = new Map<string, string | undefined>()
  const sent: string[] = []
  let interrupt = false
  const driver = {
    async open(chat?: string) { const id = randomUUID(); tabs.set(id, chat); return id },
    async close(id: string) { tabs.delete(id) },
    async inspect(id: string) { return { status: 'ready' as const, chatId: tabs.get(id) } },
    async send(page: string, input: EgoSend) {
      await input.beforeSend()
      sent.push(JSON.stringify(input))
      if (interrupt) throw Error('no receipt')
      const chat = tabs.get(page) ?? randomUUID()
      tabs.set(page, chat)
      return chat
    },
    async stop() {},
  }
  const pool = new BrowserPages(driver, {
    load: id => states.get(id), save: (id, value) => { states.set(id, value) },
  }, { limits: () => ({ tabs: 6, concurrency: 6 }) })
  const evidence = new Map<string, { pageId: string; stage_id: string }>()
  const source: PageSource = {
    async arm(stage) { evidence.set(stage.stage_id, stage) },
    async identify(request) {
      const entry = evidence.get(request.headers.get('fixture-channel')!)
      const chatId = entry && tabs.get(entry.pageId)
      return entry && chatId ? { ...entry, chatId } : undefined
    },
    async revoke() {},
    async probe() { return 'stopped' },
  }
  const auth = (id: string) => new Request('https://fixture.invalid', { headers: { 'fixture-channel': id } })
  return { pool, driver, source, tabs, sent, auth, states, interrupt: () => { interrupt = true } }
}

function task(): Wake {
  return {
    stage_id: randomUUID(), binding_id: randomUUID(), delegation_id: randomUUID(), role: 'developer', deadline: Date.now() + 60_000,
    turn_id: 'turn_' + randomBytes(16).toString('hex'), executor: randomBytes(32).toString('hex'),
  }
}

test('rejects legacy web options before opening a page, including for drivers without an options list', async () => {
  const { pool, driver, tabs, sent } = setup()
  const web = new WebDispatcher(pool, driver)
  for (const rejected of [{ mode: 'chat' }, { thinking: 'default' }, { allow_chat_fallback: false }]) {
    const wake = task()
    const preferences = { mode: 'task', model: 'neon', ...rejected } as WebContext['preferences']
    await expect(web.dispatch(wake, { preferences, appMention: '@gemux', authorize: async () => {} }))
      .rejects.toMatchObject({ code: 'INVALID_WEB_PREFERENCES' })
    await web.stop(wake)
  }
  expect(tabs.size).toBe(0)
  expect(sent).toEqual([])
})

test('an available Task Auto cannot replace Neon, but an explicit Auto request can send', async () => {
  const { pool, driver, source, sent } = setup()
  const auto = { mode: 'task', model: 'auto' } as const
  const web = new WebDispatcher(pool, { ...driver, available: async () => [auto] }, source)
  const first = task()
  await expect(web.dispatch(first)).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' })
  await web.stop(first)
  expect(sent).toEqual([])
  const second = task()
  await web.dispatch(second, { preferences: auto, appMention: '@gemux', authorize: async () => {} })
  expect(sent).toHaveLength(1)
  expect(JSON.parse(sent[0])).toMatchObject(auto)
  await web.finish(second)
  await pool.close()
})

test('only an independent live page and stage match unlocks an executor, never its task reference', async () => {
  const { pool, driver, source, tabs, auth, sent } = setup()
  const web = new WebDispatcher(pool, driver, source)
  const a = task(), b = task()
  await Promise.all([web.dispatch(a), web.dispatch(b)])
  expect(tabs.size).toBe(2)
  expect(sent.join('')).not.toContain(a.executor)
  expect(sent.join('')).not.toContain(a.binding_id)
  expect(sent.join('')).toContain(a.turn_id)
  expect(await web.resolveExecutor(auth(a.turn_id))).toBeUndefined()
  expect(await web.resolveExecutor(auth(a.delegation_id))).toBeUndefined()
  expect(await web.resolveExecutor(auth(a.stage_id!))).toBe(a.executor)
  expect(await web.resolveExecutor(auth(b.stage_id!))).toBe(b.executor)
  await web.finish(a)
  expect(await web.resolveExecutor(auth(a.stage_id!))).toBeUndefined()
  const c = { ...task(), binding_id: a.binding_id }
  await web.dispatch(c)
  expect(tabs.size).toBe(2)
  expect(await web.resolveExecutor(auth(c.stage_id!))).toBe(c.executor)
  await web.finish(c)
  await web.finish(b)
  await pool.close()
})

test('a clicked send with no receipt is isolated after revocation and cannot be replayed', async () => {
  const { pool, driver, source, auth, states, sent, interrupt } = setup()
  const web = new WebDispatcher(pool, driver, source)
  const a = task()
  interrupt()
  await expect(web.dispatch(a)).rejects.toThrow()
  await web.stop(a)
  expect(await web.probe(a)).toBe('stopped')
  expect(states.get(a.binding_id)).toMatchObject({ pending: true })
  expect(await web.resolveExecutor(auth(a.stage_id!))).toBeUndefined()
  const b = { ...task(), binding_id: a.binding_id }
  await expect(web.dispatch(b)).rejects.toMatchObject({ code: 'PAGE_PENDING' })
  expect(sent).toHaveLength(1)
  await web.stop(b)
})

test('even a stopped browser cannot grant a second writer on an unconfirmed channel', async () => {
  const { pool, driver, source, auth } = setup()
  const web = new WebDispatcher(pool, driver, { ...source, probe: async () => 'unknown' })
  const a = task()
  await web.dispatch(a)
  await web.stop(a)
  expect(await web.probe(a)).toBe('unknown')
  expect(await web.resolveExecutor(auth(a.stage_id!))).toBeUndefined()
  await expect(pool.acquire(a)).rejects.toMatchObject({ code: 'PAGE_BUSY' })
})
