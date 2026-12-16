import { once } from 'node:events'
import { createServer } from 'node:net'
import { request, type OutgoingHttpHeaders } from 'node:http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { expect, onTestFinished, test } from 'vitest'
import { parseConfig } from '../src/config/schema.js'
import type { ToolHost } from '../src/mcp/contracts.js'
import { listenMcp } from '../src/mcp/server.js'
import { northInputs, southInputs } from '../src/mcp/contracts.js'

const turn_id = 'turn_' + '1'.repeat(32)

test('tool contracts accept a prompt alone, reject self-asserted authority and require explicit write intent', () => {
  expect(northInputs.delegate_turn.parse({ prompt: 'Explain' })).toEqual({ prompt: 'Explain' })
  expect(northInputs.delegate_turn.safeParse({ prompt: 'Explain', caller: 'owner' }).success).toBe(false)
  const step = { turn_id, operation_id: 'write', plan_version: 1, step_id: 'first' }
  const edits = [{ path: 'example.txt', old_str: 'a', new_str: 'b' }]
  expect(southInputs.safe_patch.safeParse({ ...step, edits }).success).toBe(false)
  expect(southInputs.safe_patch.safeParse({
    ...step, edits: [{ ...edits[0], expected_sha256: 'sha256:ca978112ca1bbdca' }],
  }).success).toBe(true)
  const rollback = { turn_id, operation_id: 'undo', scope: 'turn', snapshot_id: 'batch' }
  expect(southInputs.rollback_turn.safeParse(rollback).success).toBe(false)
})

test('only full hash evidence can establish a satisfied goal, and handoff can include a review', () => {
  const evidence = (digest: string) => ({
    prompt: 'Check outcome',
    plan: { version: 1, steps: [{ id: 'observe', description: 'Inspect', paths: [] }] },
    satisfied: [{ path: 'example.txt', sha256: 'sha256:' + digest }],
  })
  expect(northInputs.delegate_turn.safeParse(evidence('a'.repeat(16))).success).toBe(false)
  expect(northInputs.delegate_turn.safeParse(evidence('a'.repeat(64))).success).toBe(true)
  const report = {
    action: 'finish_handoff', delegation_id: 'demo', operation_id: 'review',
    review: { verdict: 'COMMENT', findings: [] },
  }
  expect(northInputs.delegate_turn.parse(report)).toEqual(report)
})

const secret = 'b'.repeat(64)
const northKey = 'n'.repeat(32)
const adminKey = 'a'.repeat(32)
const secondKey = 's'.repeat(32)
const executor = 'e'.repeat(32)
const origin = 'https://client.example'
const auth = (key: string) => ({ authorization: 'Bearer ' + key })

function settings(overrides: Partial<ToolHost> = {}) {
  const config = parseConfig({
    server: { mcp_secret: secret, admin_token: adminKey, allowed_origins: [origin] },
    workspaces: {},
    upstream_agents: [
      { id: 'agent', token: northKey, workspaces: [] },
      { id: 'other', token: secondKey, workspaces: [] },
    ],
  })
  const host: ToolHost = {
    async north(actor, name) { return {
      caller: actor.caller, name, delegation_id: 'task', binding_id: 'test',
      status: 'active', owner: 'developer', next_action: 'none',
    } },
    async south(credential, name) { return { matched: credential === executor, name, snapshot: {} } },
    async status(actor, id) { return { caller: actor.caller, id } },
    async cancel(actor, id) { return { caller: actor.caller, id, status: 'cancelled' } },
    ...overrides,
  }
  return { config, host }
}

async function fixture(overrides: Partial<ToolHost> = {}, resolveHost?: Parameters<typeof listenMcp>[0]['resolveHost']) {
  const { config, host } = settings(overrides)
  const server = await listenMcp({
    config: () => config, host, testLoopback: true,
    resolveHost: resolveHost ?? (agent => ({ agent, caller: agent, cwd: '/fixture' })),
  })
  onTestFinished(server.close)
  return { ...server, config }
}

async function connect(url: string, key: string) {
  const client = new Client({ name: 'fixture', version: '1' })
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: auth(key) } })
  onTestFinished(() => client.close())
  await client.connect(transport)
  expect(transport.protocolVersion).toBe('2025-11-25')
  expect(transport.sessionId).toBeTruthy()
  return { client, transport }
}

test('two real MCP clients discover disjoint strict tools and call their own host', async () => {
  const { northUrl, southUrl } = await fixture()
  const north = await connect(northUrl, northKey)
  const south = await connect(southUrl, executor)
  expect(north.client.getServerVersion()?.icons?.[0].src.startsWith('data:image/png;base64,')).toBe(true)
  expect(north.client.getServerVersion()?.icons).toEqual(south.client.getServerVersion()?.icons)
  const { tools } = await south.client.listTools()
  expect(tools.map(tool => tool.name).sort()).toEqual([
    'batch_read', 'claim_turn', 'code_outline', 'code_search', 'git_diff',
    'rollback_turn', 'safe_patch', 'scoped_exec', 'submit_turn',
  ])
  for (const { inputSchema } of tools) {
    expect(inputSchema.required?.[0]).toBe('turn_id')
    expect(inputSchema.additionalProperties).toBe(false)
  }
  expect((await north.client.listTools()).tools.map(tool => tool.name).sort()).toEqual([
    'cross_review', 'delegate_turn', 'reset_session',
  ])
  expect(await north.client.callTool({ name: 'delegate_turn', arguments: { prompt: 'Inspect' } }))
    .toMatchObject({ structuredContent: { caller: 'agent', name: 'delegate_turn' } })
  expect(await south.client.callTool({ name: 'claim_turn', arguments: { turn_id } }))
    .toMatchObject({ structuredContent: { matched: true, name: 'claim_turn' } })
})

// Preserve the exact request-target, Host and empty headers even if fetch would normalize them.
function raw(url: string, path: string, method = 'GET', headers: OutgoingHttpHeaders = {}, chunks: string[] = []) {
  return new Promise<{ status: number, text: string }>((resolve, reject) => {
    const req = request(url, { method, path, headers }, res => {
      let text = ''
      res.setEncoding('utf8').on('data', part => { text += part })
      res.on('end', () => resolve({ status: res.statusCode!, text }))
      res.on('error', reject)
    })
    req.on('error', reject)
    for (const chunk of chunks) req.write(chunk)
    req.end()
  })
}

test('the south listener hides wrong paths, encoded secrets and methods before all other checks', async () => {
  const { southUrl } = await fixture()
  const valid = new URL(southUrl).pathname
  const paths = [
    '/api/health', '/upstream/mcp', '/mcp/', '/mcp/' + 'a'.repeat(64), '/mcp/' + 'z'.repeat(64),
    valid.slice(0, -1), valid + '/', valid + '?test', '/mcp/%62' + secret.slice(1), '/x/..' + valid,
    '/mcp//' + secret, '/mcp/\\' + secret, '/mcp/%', '/mcp/' + secret.toUpperCase(),
  ]
  for (const path of paths) {
    expect(await raw(southUrl, path, 'POST', { origin: 'https://untrusted.example' })).toEqual({ status: 404, text: '' })
  }
  for (const method of ['OPTIONS', 'PUT', 'PATCH', 'HEAD', 'TRACE']) {
    expect(await raw(southUrl, valid, method, auth(executor))).toEqual({ status: 404, text: '' })
  }
  expect((await raw(southUrl, valid, 'POST', { origin: 'https://untrusted.example' })).status).toBe(403)
  expect((await raw(southUrl, valid, 'POST', { origin })).status).toBe(401)
})

test('north rejects even empty forwarding headers before routing, authentication or parsing', async () => {
  const { northUrl } = await fixture()
  for (const name of [
    'x-FORWARDED-for', 'Forwarded', 'X-Real-IP', 'X-Forwarded-Proto', 'X-Forwarded-Custom',
    'CF-Connecting-IP', 'True-Client-IP', 'Via', 'X-Client-IP', 'X-Original-URL',
  ]) {
    expect(await raw(northUrl, '/unrecognized', 'POST', { [name]: '' }, ['{'])).toEqual({ status: 403, text: '' })
  }
  for (const headers of [
    { host: 'untrusted.example' }, { host: '127.0.0.1:999' }, { origin: '' },
    { origin: 'https://client.example.invalid' },
  ]) {
    expect((await raw(northUrl, '/upstream/mcp', 'POST', { ...auth(northKey), ...headers })).status).toBe(403)
  }
  expect((await raw(northUrl, '/upstream/mcp/', 'POST', auth(northKey))).status).toBe(404)
  expect((await raw(northUrl, '/upstream/mcp', 'HEAD', auth(northKey))).status).toBe(404)
  expect((await raw(northUrl, '/upstream/mcp', 'POST', { origin })).status).toBe(401)
})

test('session IDs cannot replace bearer authentication or move between principals', async () => {
  const { northUrl, southUrl, config } = await fixture()
  const north = await connect(northUrl, northKey)
  const south = await connect(southUrl, executor)
  const northSession = { 'mcp-session-id': north.transport.sessionId! }
  const southSession = { 'mcp-session-id': south.transport.sessionId! }
  const remove = async (url: string, headers: Record<string, string>) =>
    (await fetch(url, { method: 'DELETE', headers })).status
  for (const token of [secret, adminKey, executor, 'invalid']) {
    expect(await remove(northUrl, { ...northSession, ...auth(token) })).toBe(401)
  }
  for (const token of [secret, adminKey, northKey]) {
    expect(await remove(southUrl, { ...southSession, ...auth(token) })).toBe(401)
  }
  expect(await remove(northUrl, northSession)).toBe(401)
  expect(await remove(southUrl, southSession)).toBe(401)
  expect(await remove(northUrl, { ...northSession, ...auth(secondKey) })).toBe(404)
  expect(await remove(southUrl, { ...southSession, ...auth('different') })).toBe(404)
  expect(await remove(northUrl, { ...southSession, ...auth(northKey) })).toBe(404)
  await south.client.ping()
  await north.client.ping()
  config.upstream_agents[0].token = 'r'.repeat(32)
  expect(await remove(northUrl, { ...northSession, ...auth(northKey) })).toBe(401)
})

test('authenticated host context is re-resolved, and request headers cannot rebind the caller', async () => {
  let actor = { agent: 'agent', caller: 'child' }
  const { northUrl } = await fixture({}, () => ({ ...actor, cwd: '/fixture' }))
  const { client, transport } = await connect(northUrl, northKey)
  const args = { name: 'delegate_turn', arguments: { prompt: 'Inspect' } }
  expect(await client.callTool(args)).toMatchObject({ structuredContent: { caller: 'child' } })
  const headers = { ...auth(northKey), 'mcp-session-id': transport.sessionId!, 'x-caller': 'child' }
  actor = { agent: 'agent', caller: 'parent' }
  expect((await fetch(northUrl, { method: 'DELETE', headers })).status).toBe(404)
  actor = { agent: 'other', caller: 'child' }
  expect((await fetch(northUrl, { method: 'DELETE', headers })).status).toBe(403)
  actor = { agent: 'agent', caller: '$admin' }
  expect((await fetch(northUrl, { method: 'DELETE', headers })).status).toBe(403)
})

test('only independent local admin credentials authorize health, status and cancel', async () => {
  const { northUrl, southUrl } = await fixture()
  const endpoints = [
    ['GET', '/api/health', { ok: true }],
    ['GET', '/api/status/job', { caller: '$admin', id: 'job' }],
    ['POST', '/api/cancel/job', { caller: '$admin', id: 'job', status: 'cancelled' }],
  ] as const
  for (const [method, path, expected] of endpoints) {
    for (const key of [northKey, executor, secret]) {
      expect((await raw(northUrl, path, method, auth(key))).status).toBe(401)
    }
    expect((await raw(southUrl, path, method, auth(adminKey))).status).toBe(404)
    expect((await raw(northUrl, path, method, { ...auth(adminKey), forwarded: '' })).status).toBe(403)
    const result = await raw(northUrl, path, method, auth(adminKey))
    expect(result.status).toBe(200)
    expect(JSON.parse(result.text)).toEqual(expected)
  }
  for (const path of ['/api/exec', '/api/cancel/%6aob', '/api/cancel', '/api/status/job', '/api/cancel/job/']) {
    expect((await raw(northUrl, path, 'POST', auth(adminKey))).status).toBe(404)
  }
})

const rpcHeaders = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
const cap = 16 * 1024 * 1024

test('south counts actual bytes in chunked requests and accepts exactly 16 MiB', async () => {
  const { southUrl } = await fixture()
  const { transport } = await connect(southUrl, executor)
  const path = new URL(southUrl).pathname
  const headers = { ...auth(executor), ...rpcHeaders, 'mcp-session-id': transport.sessionId! }
  const start = '{"jsonrpc":"2.0","method":"ping","id":"large","params":{"padding":"'
  const end = '"}}'
  const padding = cap - start.length - end.length
  const chunks = [start, 'é'.repeat(Math.floor(padding / 2)), ' '.repeat(padding % 2) + end]
  const exact = await raw(southUrl, path, 'POST', headers, chunks)
  expect(exact.status).toBe(200)
  expect(exact.text).toContain('"id":"large"')
  const oversized = [...chunks, ' ']
  expect((await raw(southUrl, path, 'POST', headers, oversized)).status).toBe(413)
  expect((await raw(southUrl, path, 'POST', auth(executor), oversized)).status).toBe(413)
  const declared = { ...headers, 'content-length': String(cap + 1) }
  expect((await raw(southUrl, path, 'POST', declared)).status).toBe(413)
  expect((await raw(southUrl, path + '/', 'POST', declared)).status).toBe(404)
  await transport.terminateSession()
})

test('invalid requests are protocol errors, refusals are safe tool errors, and verification failure is data', async () => {
  const { southUrl } = await fixture({
    async south(_credential, name) {
      if (name === 'submit_turn') return { accepted: false, verification_errors: [{ code: 'CHECK_FAILED' }] }
      if (name === 'code_outline') throw new Error('private failure ' + secret)
      throw Object.assign(new Error('private failure ' + adminKey), {
        code: 'CAS_CONFLICT',
        details: { started: false, committed: false, retryable: false, next_action: 'reread' },
      })
    },
  })
  const { client, transport } = await connect(southUrl, executor)
  for (const call of [
    { name: 'reset_session', arguments: {} },
    { name: 'constructor', arguments: {} },
    { name: 'claim_turn', arguments: { turn_id, [adminKey]: true } },
    { name: 'scoped_exec', arguments: { turn_id, operation_id: 'act', preset: 'check', args: ['anything'] } },
  ]) {
    await expect(client.callTool(call)).rejects.toMatchObject({ code: -32602 })
  }
  const failure = await client.callTool({ name: 'safe_patch', arguments: {
    turn_id, operation_id: 'edit', plan_version: 1, step_id: 'a',
    edits: [{ path: 'example', old_str: '', new_str: 'value', create: true }],
  } })
  expect(failure).toMatchObject({ isError: true, structuredContent: {
    code: 'CAS_CONFLICT', started: false, committed: false, next_action: 'reread', retryable: false,
  } })
  expect(JSON.stringify(failure)).not.toContain(adminKey)
  const unexpected = await client.callTool({ name: 'code_outline', arguments: { turn_id } })
  expect(unexpected).toMatchObject({ isError: true, structuredContent: { code: 'INTERNAL_ERROR', retryable: false } })
  expect(JSON.stringify(unexpected)).not.toContain(secret)
  const checked = await client.callTool({ name: 'submit_turn', arguments: { turn_id, operation_id: 'check', action: 'verify' } })
  expect(checked.isError).not.toBe(true)
  expect(checked.structuredContent).toEqual({ accepted: false, verification_errors: [{ code: 'CHECK_FAILED' }] })
  const invalid = await raw(southUrl, new URL(southUrl).pathname, 'POST',
    { ...rpcHeaders, ...auth(executor), 'mcp-session-id': transport.sessionId! }, ['{' + secret])
  expect(invalid.status).toBe(400)
  expect(JSON.parse(invalid.text)).toMatchObject({ error: { code: -32700 } })
  expect(invalid.text).not.toContain(secret)
})

async function reserve(port: number) {
  const listener = createServer(socket => socket.destroy())
  listener.listen(port, '127.0.0.1')
  await once(listener, 'listening')
  const address = listener.address()
  if (!address || typeof address === 'string') throw new Error('No local address')
  return {
    port: address.port,
    async close() { listener.close(); await once(listener, 'close') },
  }
}

test('failure to bind control releases the already bound data port', async () => {
  const blocker = await reserve(0)
  onTestFinished(blocker.close)
  const candidate = await reserve(0)
  await candidate.close()
  const { config, host } = settings()
  const startup = listenMcp({
    config: () => config, host, testLoopback: { data: candidate.port, control: blocker.port },
  })
  await expect(startup).rejects.toMatchObject({ code: 'EADDRINUSE' })
  const fresh = await reserve(candidate.port)
  await fresh.close()
})

async function initialize(url: string, credential: string) {
  const headers = { ...auth(credential), ...rpcHeaders }
  const response = await fetch(url, {
    method: 'POST', headers, body: JSON.stringify({
      jsonrpc: '2.0', id: 'init', method: 'initialize', params: {
        clientInfo: { name: 'test', version: '1' }, protocolVersion: '2025-11-25', capabilities: {},
      },
    }),
  })
  expect(response.status).toBe(200)
  expect(await response.text()).toContain('"protocolVersion":"2025-11-25"')
  const session = response.headers.get('mcp-session-id')
  expect(session).toBeTruthy()
  return { ...headers, 'mcp-session-id': session!, 'mcp-protocol-version': '2025-11-25' }
}

test('a session requires initialization, supports SSE, and stays closed after DELETE', async () => {
  const { northUrl } = await fixture()
  const headers = await initialize(northUrl, northKey)
  const list = () => fetch(northUrl, {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 1 }),
  })
  expect(await (await list()).text()).toContain('"code":-32600')
  const initialized = await fetch(northUrl, {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  })
  expect(initialized.status).toBe(202)
  expect(await (await list()).text()).toContain('delegate_turn')
  const badProtocol = await fetch(northUrl, { headers: { ...headers, 'mcp-protocol-version': secret } })
  expect(badProtocol.status).toBe(400)
  expect(await badProtocol.text()).not.toContain(secret)
  const stream = await fetch(northUrl, { headers })
  expect(stream.headers.get('content-type')).toContain('text/event-stream')
  expect((await fetch(northUrl, { headers })).status).toBe(409)
  expect((await fetch(northUrl, { method: 'DELETE', headers })).status).toBe(200)
  await stream.text()
  expect((await list()).status).toBe(404)
  const next = await connect(northUrl, northKey)
  expect(next.transport.sessionId).not.toBe(headers['mcp-session-id'])
  await next.client.ping()
})

test('losing the response does not cancel work, but an authenticated cancellation for request 0 does', async () => {
  let started!: (signal: AbortSignal) => void
  const running = new Promise<AbortSignal>(resolve => { started = resolve })
  const { northUrl } = await fixture({
    async north(_actor, _name, _input, signal) {
      started(signal!)
      await once(signal!, 'abort')
      return { status: 'cancelled' }
    },
  })
  const { transport, client } = await connect(northUrl, northKey)
  const headers = { ...auth(northKey), ...rpcHeaders, 'mcp-session-id': transport.sessionId! }
  const request = new AbortController()
  const response = fetch(northUrl, {
    method: 'POST', headers, signal: request.signal, body: JSON.stringify({
      jsonrpc: '2.0', method: 'tools/call', id: 0, params: { name: 'delegate_turn', arguments: { prompt: 'Wait' } },
    }),
  }).then(r => r.text()).catch(() => undefined)
  const signal = await running
  request.abort()
  await response
  await client.ping()
  expect(signal.aborted).toBe(false)
  await client.notification({ method: 'notifications/cancelled', params: { requestId: 0 } })
  await client.ping()
  expect(signal.aborted).toBe(true)
})

test('transport credentials never reach result bodies or admin responses', async () => {
  const values = [secret, adminKey, northKey, secondKey, turn_id, executor]
  const body = 'Before ' + values.join(' ') + ' after'
  const { southUrl, northUrl } = await fixture({
    async south() { return { body, snapshot: {} } },
    async status() { return { body: 'Before ' + [secret, adminKey, northKey, secondKey, turn_id].join(' ') } },
    async cancel() { throw Object.assign(new Error(body), { code: 'FORBIDDEN' }) },
  })
  const { client } = await connect(southUrl, executor)
  const result = await client.callTool({ name: 'claim_turn', arguments: { turn_id } })
  const serialized = JSON.stringify(result)
  expect(serialized).toContain('Before')
  expect(serialized).toContain('after')
  for (const credential of values) expect(serialized).not.toContain(credential)
  const status = await raw(northUrl, '/api/status/job', 'GET', auth(adminKey))
  expect(status.text).toContain('Before')
  const cancel = await raw(northUrl, '/api/cancel/job', 'POST', auth(adminKey))
  expect(cancel.status).toBe(403)
  for (const credential of values) expect(status.text + cancel.text).not.toContain(credential)
})

test('recovery receipts preserve the approved reread scope and match locations', async () => {
  const { southUrl } = await fixture({
    async south(_credential, name) {
      if (name === 'code_search') throw Object.assign(new Error(), { code: 'STALE_CURSOR', reread: ['example'] })
      throw Object.assign(new Error(), { code: 'MATCH_COUNT', details: { matches: 2, lines: [1, 4] } })
    },
  })
  const { client } = await connect(southUrl, executor)
  const stale = await client.callTool({ name: 'code_search', arguments: { turn_id, pattern: 'a', cursor: 'old' } })
  expect(stale.structuredContent).toMatchObject({ code: 'STALE_CURSOR', reread: ['example'], next_action: 'reread' })
  const mismatch = await client.callTool({ name: 'safe_patch', arguments: {
    turn_id, operation_id: 'edit', plan_version: 1, step_id: 'a',
    edits: [{ path: 'example', old_str: 'a', new_str: 'b', expected_sha256: 'sha256:ca978112ca1bbdca' }],
  } })
  expect(mismatch.structuredContent).toMatchObject({ code: 'MATCH_COUNT', matches: 2, lines: [1, 4] })
})

test('clients receive actionable descriptions for the plan and verification protocol', async () => {
  const { northUrl, southUrl } = await fixture()
  for (const [url, token] of [[northUrl, northKey], [southUrl, executor]]) {
    const { client } = await connect(url, token)
    const { tools } = await client.listTools()
    for (const tool of tools) expect(tool.description, tool.name).toBeTruthy()
    const submit = tools.find(tool => tool.name === 'submit_turn')
    if (url === southUrl) expect(submit?.description).toMatch(/plan.*verify.*deliver/)
  }
})

test('scope evidence survives refusal without disclosing absolute names or another caller’s files', async () => {
  const { southUrl } = await fixture({
    async south(_credential, name) {
      const details = { missing: ['src/needed.ts', '/private/file', '../outside'], paths: ['src/a.ts'] }
      if (name === 'claim_turn') throw Object.assign(new Error(), { code: 'FORBIDDEN', details })
      const code = name === 'safe_patch' ? 'CAS_CONFLICT' : 'REVIEW_INCOMPLETE'
      throw Object.assign(new Error(), { code, details })
    },
  })
  const { client } = await connect(southUrl, executor)
  const declined = await client.callTool({ name: 'claim_turn', arguments: { turn_id } })
  expect(declined.structuredContent).not.toHaveProperty('missing')
  expect(declined.structuredContent).not.toHaveProperty('paths')
  const review = await client.callTool({ name: 'submit_turn', arguments: {
    turn_id, operation_id: 'report', action: 'deliver', body: 'Report',
  } })
  expect(review.structuredContent).toMatchObject({ code: 'REVIEW_INCOMPLETE', missing: ['src/needed.ts'] })
  expect(review.structuredContent).not.toHaveProperty('paths')
  const conflict = await client.callTool({ name: 'safe_patch', arguments: {
    turn_id, operation_id: 'edit', plan_version: 1, step_id: 'a',
    edits: [{ path: 'src/a.ts', old_str: 'a', new_str: 'b', expected_sha256: 'sha256:ca978112ca1bbdca' }],
  } })
  expect(conflict.structuredContent).toMatchObject({ code: 'CAS_CONFLICT', paths: ['src/a.ts'] })
  expect(conflict.structuredContent).not.toHaveProperty('missing')
})

test('registered bearer alone cannot identify a caller or select a conversation', async () => {
  let dispatched = 0
  for (const resolveHost of [undefined,
    () => ({ agent: 'agent', caller: 'child', session_id: 'original' }),
    () => ({ agent: 'agent', caller: 'child', cwd: '/fixture' }),
  ]) {
    const { config, host } = settings({ async north() { dispatched++; return {} } })
    const server = await listenMcp({ config: () => config, host, testLoopback: true, resolveHost })
    onTestFinished(server.close)
    const { client } = await connect(server.northUrl, northKey)
    const result = await client.callTool({ name: 'delegate_turn', arguments: { prompt: 'Inspect', session_id: 'chosen' } })
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({ code: resolveHost ? 'FORBIDDEN' : 'NOT_CONNECTED' })
  }
  expect(dispatched).toBe(0)
})

test('read constraints apply at discovery and malformed success records never reach the client', async () => {
  const { southUrl } = await fixture({ async south() { return { items: 'broken', note: 'untrusted-body' } } })
  const { client } = await connect(southUrl, executor)
  const { tools } = await client.listTools()
  for (const tool of tools) expect(tool.outputSchema?.type).toBe('object')
  expect(tools.find(t => t.name === 'code_search')?.inputSchema.properties?.pattern).toMatchObject({ maxLength: 4096 })
  expect(southInputs.code_search.safeParse({ turn_id, pattern: 'x', context: 101 }).success).toBe(false)
  expect(southInputs.git_diff.safeParse({ turn_id, base_ref: '../outside' }).success).toBe(false)
  expect(southInputs.code_outline.safeParse({ turn_id, glob: 'x'.repeat(513) }).success).toBe(false)
  expect(southInputs.batch_read.safeParse({ turn_id, items: [{ path: 'a' }], cursor: 'x'.repeat(257) }).success).toBe(false)
  expect(southInputs.submit_turn.safeParse({ turn_id, operation_id: 'test-' + turn_id, action: 'verify' }).success).toBe(false)
  const result = await client.callTool({ name: 'batch_read', arguments: { turn_id, items: [{ path: 'a' }] } })
  expect(result).toMatchObject({ isError: true, structuredContent: { code: 'INVALID_RESULT', retryable: false } })
  expect(JSON.stringify(result)).not.toContain('untrusted-body')
})

test('only the enrolled Pi host can supply native context and a session cannot change its worktree', async () => {
  const { host } = settings()
  const config = parseConfig({
    server: { mcp_secret: secret, admin_token: adminKey },
    workspaces: {},
    upstream_agents: [{ id: 'pi', type: 'native', adapter: 'pi', token: northKey, workspaces: [] }],
  })
  const { northUrl, close } = await listenMcp({ config: () => config, host, testLoopback: true })
  onTestFinished(close)
  const evidence = { agent: 'pi', caller: 'pi-owner', cwd: '/fixture', trigger: 'manual', session_id: 'one', modes: ['readonly'] }
  const headers = (extra = {}) => ({
    ...auth(northKey), 'X-Gemux-Host': Buffer.from(JSON.stringify({ ...evidence, ...extra })).toString('base64url'),
  })
  for (const bad of [{ cwd: 'relative' }, { agent: 'other' }, { workspace: 'spoof' }, { trigger: undefined }]) {
    expect((await fetch(northUrl, { method: 'POST', headers: headers(bad) })).status).toBe(403)
  }
  const client = new Client({ name: 'native-transport', version: '1' })
  const transport = new StreamableHTTPClientTransport(new URL(northUrl), { requestInit: { headers: headers() } })
  onTestFinished(() => client.close())
  await client.connect(transport)
  expect(await client.callTool({ name: 'delegate_turn', arguments: { prompt: 'inspect' } }))
    .toMatchObject({ structuredContent: { caller: 'pi-owner' } })
  for (const change of [{ cwd: '/other' }, { trigger: 'auto' }, { session_id: 'two' }]) {
    const reply = await fetch(northUrl, { method: 'DELETE', headers: {
      ...headers(change), 'Mcp-Session-Id': transport.sessionId!,
    } })
    expect(reply.status).toBe(404)
  }
  await transport.terminateSession()
})
