import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { test, expect, vi, type TestContext } from 'vitest'
import { startDaemon } from '../src/daemon.js'
import { createPiNorth } from '../src/hosts/pi-client.js'
import type { EgoSend } from '../src/browser/ego.js'
import type { PageSource } from '../src/browser/web.js'

async function fixture(t: TestContext, state: { login?: boolean; interrupted?: boolean; stalled?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'gemux-web-'))
  t.onTestFinished(() => rm(root, { recursive: true, force: true }))
  const paths = [join(root, 'left'), join(root, 'right')]
  const values = [randomUUID(), randomUUID()]
  for (const [index, path] of paths.entries()) {
    await mkdir(path)
    await writeFile(join(path, 'same.txt'), values[index])
  }
  const env = { HOST: 'p'.repeat(32), ADMIN: 'h'.repeat(32), SOUTH: 'b'.repeat(64) }
  const configPath = join(root, 'settings.yaml')
  await writeFile(configPath, JSON.stringify({
    server: { mcp_secret: '${SOUTH}', admin_token: '${ADMIN}' },
    upstream_agents: [{ id: 'pi', type: 'native', adapter: 'pi', workspaces: ['left', 'right'], token: '${HOST}' }],
    workspaces: { left: { root: paths[0] }, right: { root: paths[1] } },
  }))
  // Only the test channel has this private lookup table. It knows neither the
  // instructions nor the turn_id. A native Google connector is not simulated proof.
  const routes = new Map<string, { pageId: string, stage_id: string }>()
  const chats = new Map<string, string | undefined>()
  const sent: EgoSend[] = []
  const calls: { channel: string, ticket: string, page: string, stage: string }[] = []
  const source: PageSource = {
    async arm(stage) { routes.set(randomUUID(), stage) },
    async identify(request) {
      const route = routes.get(request.headers.get('fixture') ?? '')
      const chatId = route && chats.get(route.pageId)
      return route && chatId ? { ...route, chatId } : undefined
    },
    async probe() { return 'stopped' },
    async revoke({ stage_id }) {
      if (state.stalled) return new Promise<void>(() => {})
      for (const [key, route] of routes) if (route.stage_id === stage_id) routes.delete(key)
    },
  }
  const driver = {
    async open(chatId?: string) { const page = randomUUID(); chats.set(page, chatId); return page },
    async inspect(page: string) { if (state.login) return { status: 'blocked' as const, reason: 'login' as const }; return { status: 'ready' as const, chatId: chats.get(page) } },
    async close(page: string) { chats.delete(page) },
    async stop() {},
    async send(page: string, request: EgoSend) {
      await request.beforeSend()
      if (state.interrupted) throw Error('network')
      sent.push(request)
      const channel = [...routes.entries()].find(([, v]) => v.pageId === page)![0]
      calls.push({ channel, ticket: request.turn_id, page, stage: routes.get(channel)!.stage_id })
      const chat = chats.get(page) ?? randomUUID()
      chats.set(page, chat)
      return chat
    },
  }
  const daemon = await startDaemon({
    configPath, stateDir: join(root, 'state'), testLoopback: true, env,
    web: { source, driver, limits: () => ({ tabs: 2, concurrency: 2 }) },
  })
  t.onTestFinished(() => daemon.close())
  const pi = createPiNorth({ agent: 'pi', token: env.HOST, testLoopbackUrl: daemon.northUrl })
  const actors = paths.map(cwd => ({
    agent: 'pi', caller: 'operator', session_id: 'same-session', trigger: 'manual' as const,
    cwd, modes: ['readonly' as const],
  }))
  async function start(i: number, id: string) {
    return pi.north(actors[i], 'delegate_turn', { prompt: 'Identify file ' + i, delegation_id: id })
  }
  async function client(i: number) {
    const client = new Client({ name: 'page', version: '1' })
    t.onTestFinished(() => client.close())
    const transport = new StreamableHTTPClientTransport(new URL(daemon.southUrl), {
      requestInit: { headers: { fixture: calls[i].channel } },
    })
    await client.connect(transport)
    return (name: string, j = i, input = {}) => client.callTool({
      name, arguments: { turn_id: calls[j].ticket, ...input },
    })
  }
  const ready = (count: number) => vi.waitFor(() => expect(calls).toHaveLength(count), { timeout: 3000, interval: 15 })
  return { start, client, ready, daemon, actors, values, calls, chats, sent, pi }
}

test('one endpoint isolates two host worktrees even when both executor tickets are valid', async t => {
  const { start, ready, client, calls, values, daemon } = await fixture(t)
  const first = start(0, 'one')
  await ready(1)
  const second = start(1, 'two')
  await ready(2)
  const [left, right] = await Promise.all([client(0), client(1)])
  for (const [call, wrong] of [[right, 0], [left, 1]] as const) {
    const reply = await call('claim_turn', wrong)
    expect(reply.isError).toBe(true)
    expect(JSON.stringify(reply)).not.toMatch(/Identify file|same\.txt|left|right/)
  }
  for (const [i, call] of [[1, right], [0, left]] as const) {
    const claim = await call('claim_turn')
    expect(claim.structuredContent).toMatchObject({ prompt: 'Identify file ' + i })
    const file = await call('batch_read', i, { items: [{ path: 'same.txt' }] })
    expect(file.structuredContent).toMatchObject({ items: [{ text: values[i] }] })
    expect((await call('submit_turn', i, { operation_id: 'done', action: 'deliver', body: values[i] })).isError).toBe(false)
  }
  expect(await first).toMatchObject({ status: 'completed', result: { body: values[0] } })
  expect(await second).toMatchObject({ status: 'completed', result: { body: values[1] } })
  expect((await fetch(daemon.southUrl, { method: 'POST', headers: { fixture: calls[0].channel } })).status).toBe(401)
})

test('only the host approves an attachment and sends it once using the requested Task model', async t => {
  const { actors, daemon, sent, calls, ready, client, values } = await fixture(t)
  const args = {
    delegation_id: 'attachment', prompt: 'read the attachment', attachments: ['same.txt'],
    web: { model: 'hydrogen' as const },
  }
  await expect(daemon.engine.north(actors[0], 'delegate_turn', args))
    .rejects.toMatchObject({ code: 'ATTACHMENT_FORBIDDEN' })
  expect(calls).toHaveLength(0)
  const actor = { ...actors[0], approved_attachments: ['same.txt'] }
  const pending = daemon.engine.north(actor, 'delegate_turn', args)
  await ready(1)
  expect(sent[0]).toMatchObject({ mode: 'task', model: 'hydrogen', appMention: '@gemux' })
  expect(sent[0]).not.toHaveProperty('thinking')
  expect(sent[0]).not.toHaveProperty('allow_chat_fallback')
  expect(sent[0].attachments?.[0].buffer.toString()).toBe(values[0])
  const call = await client(0)
  await call('claim_turn')
  await call('submit_turn', 0, { action: 'deliver', operation_id: 'done', body: 'ack' })
  await expect(pending).resolves.toMatchObject({ status: 'completed' })
})

test('authenticated archive drains the page, unarchive waits until the next delegation to reopen', async t => {
  const { daemon, start, ready, actors, client, chats, pi } = await fixture(t)
  const first = start(0, 'archivable')
  await ready(1)
  const one = await client(0)
  await one('claim_turn')
  const chat = [...chats.values()][0]
  await expect(daemon.engine.setArchived(actors[1], 'archivable', true)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await expect(pi.setArchived(actors[1], 'archivable', true)).rejects.toMatchObject({code:'FORBIDDEN'})
  await pi.setArchived(actors[0], 'archivable', true)
  expect(chats.size).toBe(1)
  await one('submit_turn', 0, { action: 'deliver', operation_id: 'first', body: 'ready' })
  expect(await first).toMatchObject({ status: 'completed' })
  expect(chats.size).toBe(0)
  await expect(daemon.engine.north(actors[0], 'delegate_turn', { prompt: 'new', delegation_id: 'too-early' }))
    .rejects.toMatchObject({ code: 'PAGE_ARCHIVED' })
  await expect(daemon.engine.north(actors[0], "reset_session", { operation_id: "reset" })).rejects.toMatchObject({ code: "PAGE_ARCHIVED" })
  await pi.setArchived(actors[0], 'archivable', false)
  expect(chats.size).toBe(0)
  const second = start(0, 'restored')
  await ready(2)
  expect([...chats.values()]).toEqual([chat])
  const two = await client(1)
  await two('claim_turn')
  await two('submit_turn', 1, { action: 'deliver', operation_id: 'second', body: 'done' })
  expect(await second).toMatchObject({ status: 'completed' })
})

test('an unsent login challenge returns to the original host and only its explicit resume can retry', async t => {
  const state = { login: true }
  const { daemon, actors, calls, ready, client, start } = await fixture(t, state)
  expect(await start(0, 'login')).toMatchObject({ status: 'waiting', next_action: 'needs_human' })
  expect(calls).toHaveLength(0)
  state.login = false
  const pending = daemon.engine.north(actors[0], 'delegate_turn', { action: 'resume', delegation_id: 'login' })
  await ready(1)
  const one = await client(0)
  await one('claim_turn')
  await one('submit_turn', 0, { action: 'deliver', operation_id: 'done', body: 'done' })
  expect(await pending).toMatchObject({ status: 'completed' })
})

test('a lost send receipt never authorizes a takeover or a duplicate send on resume', async t => {
  const { start, actors, daemon } = await fixture(t, { interrupted: true })
  expect(await start(0, 'lost')).toMatchObject({ status: 'recovering', next_action: 'reconcile' })
  expect(await daemon.engine.north(actors[0], 'delegate_turn', { action: 'resume', delegation_id: 'lost' }))
    .toMatchObject({ status: 'recovering', next_action: 'reconcile' })
})

test('losing a stage revocation receipt cannot hang delivery or free a new writer', async t => {
  const { actors, ready, daemon, client } = await fixture(t, { stalled: true })
  const pending = daemon.engine.north(actors[0], 'delegate_turn', {
    prompt: 'inspect', delegation_id: 'revoking', deadline: Date.now() + 1100,
  })
  await ready(1)
  const call = await client(0)
  await call('claim_turn')
  const delivered = call('submit_turn', 0, { operation_id: 'deliver', action: 'deliver', body: 'original' })
  const result = await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve('stalled'), 1800))])
  expect(result).toMatchObject({ status: 'recovering', next_action: 'reconcile' })
  expect((await delivered).isError).toBe(true)
})

test('a readonly upstream handback needs no private in-process tool call and cannot change owner', async t => {
  const { actors, start, ready, client, daemon, calls } = await fixture(t)
  const result = start(0, 'transfer')
  await ready(1)
  const one = await client(0)
  await one('claim_turn')
  await one('submit_turn', 0, { action: 'handoff', operation_id: 'handoff', reason: 'Device check remaining' })
  expect(await result).toMatchObject({ owner: 'upstream', next_action: 'handoff_required' })
  const args = { action: 'finish_handoff' as const, operation_id: 'finish', delegation_id: 'transfer', body: 'Checked.' }
  await expect(daemon.engine.north(actors[1], 'delegate_turn', args)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  const response = await daemon.engine.north(actors[0], 'delegate_turn', args)
  expect(response).toMatchObject({ owner: 'upstream', status: 'completed', result: { body: 'Checked.' } })
  expect(await daemon.engine.north(actors[0], 'delegate_turn', args)).toEqual(response)
  expect(calls).toHaveLength(1)
})

test('only an authenticated original host can report a confirmed loss of its live page', async t => {
  const { actors, start, client, ready, daemon, calls } = await fixture(t)
  const pending = start(0, 'failure')
  await ready(1)
  const one = await client(0)
  await one('claim_turn')
  await expect(daemon.engine.executorLost(actors[1], 'failure', calls[0].stage, 'unreachable')).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await expect(daemon.engine.executorLost(actors[0], 'failure', calls[0].stage, 'slow' as 'unreachable'))
    .rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  await daemon.engine.executorLost(actors[0], 'failure', calls[0].stage, 'unreachable')
  expect(await pending).toMatchObject({ owner: 'upstream', next_action: 'handoff_required', handoff: { fault: true } })
  expect(calls.length).toBe(1)
  await expect(daemon.engine.executorLost(actors[0], 'failure', calls[0].stage, 'unreachable'))
    .rejects.toMatchObject({ code: 'INVALID_PHASE' })
})
