import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BridgeClient, nonce, sign } from '../src/browser/bridge-client.js'

const io = vi.hoisted(() => ({ hosts: vi.fn(), request: vi.fn() }))
vi.mock('../src/hosts/host-pair.js', () => ({ privateHosts: io.hosts }))
vi.mock('node:https', () => ({ request: io.request }))

const url = 'https://dev.example.ts.net:8443'
const peer = { origin: url, ip: '100.64.0.3', nodeId: nonce() }
const options = { url, token: nonce(), remote: true, nodeId: peer.nodeId }
const posts: string[] = []
let fault: 'challenge' | 'reply' | 'lost' | 'redirect' | 'denied' | 'legacy' | undefined

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(() => { throw Error('unexpected DNS transport') }))
  posts.length = 0
  fault = undefined
  io.hosts.mockReset().mockResolvedValue([peer])
  io.request.mockReset().mockImplementation(({ headers, method }, receive) => {
    const req = new EventEmitter()
    return Object.assign(req, { end(body?: string) {
      const get = method === 'GET'
      const ticket = get ? nonce() : headers['x-gemux-nonce']
      if (get) {
        expect(headers['x-gemux-auth']).toBe(sign(options.token, 'hello', headers['x-gemux-client']))
      } else {
        posts.push(body!)
        expect(Number(headers['content-length'])).toBe(Buffer.byteLength(body!))
        expect(headers['x-gemux-auth']).toBe(sign(options.token, 'request:' + ticket, body!))
        if (fault === 'lost') return req.emit('error', Error('disconnected'))
      }
      const legacy = !get && fault === 'legacy' && JSON.parse(body!).op === 'heartbeat'
      const denied = !get && fault === 'denied'
      const raw = get ? ticket : legacy ? '{"code":"INVALID_REQUEST"}' : denied ? '{"code":"BRIDGE_IN_USE"}' : '{"value":null}'
      const domain = get ? 'challenge:' + headers['x-gemux-client'] : 'reply:' + ticket
      const bad = get ? fault === 'challenge' : fault === 'reply'
      receive(Object.assign(Readable.from([Buffer.from(raw)]), {
        complete: true, statusCode: fault === 'redirect' ? 302 : denied || legacy ? 403 : 200,
        headers: {
          'x-gemux-auth': bad ? nonce() : sign(options.token, domain, raw),
          'x-gemux-tab-limit': fault === 'denied' ? undefined : '1', location: 'https://elsewhere.example.test/',
        },
      }))
    } })
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('requires a pinned private node and rejects a renamed or replaced peer before dialing', async () => {
  for (const nodeId of [undefined, '', 'bad-id']) {
    expect(() => new BridgeClient({ ...options, nodeId })).toThrow()
  }
  const client = new BridgeClient(options)
  io.hosts.mockResolvedValue([{ ...peer, nodeId: nonce() }, { ...peer, origin: 'https://other.example.ts.net:8443' }])
  await expect(client.poll()).rejects.toMatchObject({ code: 'DEVICE_MISMATCH' })
  expect(io.request).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})

it('uses only the pinned private address for both signed requests with Serve Host and TLS name', async () => {
  const client = new BridgeClient(options)
  await expect(client.poll(7)).resolves.toBeNull()
  expect(io.request).toHaveBeenCalledTimes(2)
  for (const [target] of io.request.mock.calls) {
    expect(target).toMatchObject({
      hostname: peer.ip, port: 8443, path: '/bridge', agent: false,
      servername: 'dev.example.ts.net', rejectUnauthorized: true,
      headers: { host: 'dev.example.ts.net:8443' },
    })
  }
  expect(JSON.parse(posts[0])).toMatchObject({ op: 'poll', tabLimit: 7 })
  expect(fetch).not.toHaveBeenCalled()
})

it('coalesces concurrent peer checks and expires cached identity before the next lease', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'Date'] })
  const client = new BridgeClient(options)
  await Promise.all([client.poll(), client.poll()])
  expect(io.hosts).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(20_000)
  io.hosts.mockResolvedValue([])
  await expect(client.poll()).rejects.toMatchObject({ code: 'HOST_UNREACHABLE' })
  expect(io.request).toHaveBeenCalledTimes(4)
  io.hosts.mockResolvedValue([peer])
  await expect(client.poll()).resolves.toBeNull()
})

it('respects an older peer’s capabilities and returns its authenticated refusal', async () => {
  fault = 'denied'
  await expect(new BridgeClient(options).poll(7,true)).rejects.toMatchObject({ code: 'BRIDGE_IN_USE' })
  expect(posts).toHaveLength(1)
  expect(JSON.parse(posts[0])).not.toHaveProperty('tabLimit')
  expect(JSON.parse(posts[0])).not.toHaveProperty('clipboard')
})

it('never replays a lost POST and refreshes the private IP on the next operation', async () => {
  const client = new BridgeClient(options)
  fault = 'lost'
  await expect(client.poll()).rejects.toMatchObject({ code: 'HOST_UNREACHABLE' })
  expect(posts).toHaveLength(1)
  fault = undefined
  const ip = 'fd7a:115c:a1e0::3'
  io.hosts.mockResolvedValue([{ ...peer, ip }])
  await expect(client.poll()).resolves.toBeNull()
  expect(io.request.mock.calls.map(([o]) => o.hostname)).toEqual([peer.ip, peer.ip, ip, ip])
})

it.each(['challenge', 'redirect', 'reply'] as const)('rejects an invalid %s without fallback', async failure => {
  fault = failure
  await expect(new BridgeClient(options).poll()).rejects.toMatchObject({ code: 'BRIDGE_AUTH' })
  expect(io.request).toHaveBeenCalledTimes(failure === 'reply' ? 2 : 1)
  expect(fetch).not.toHaveBeenCalled()
})

it('only falls back to blocked on a signed legacy handback refusal, never a work poll', async () => {
  const client = new BridgeClient(options)
  fault = 'legacy'
  await client.heartbeat('handback')
  const [{channel}] = posts.map(p=>JSON.parse(p))
  expect(posts.map(p=>JSON.parse(p))).toEqual([
    {op:'heartbeat',state:'handback',channel}, {op:'blocked',channel,reason:'EGO_SPACE_NOT_OWNED'},
  ])
  fault = 'denied'
  await expect(client.heartbeat('handback')).rejects.toMatchObject({code:'BRIDGE_IN_USE'})
  expect(posts).toHaveLength(3)
})

it('sends only status metadata on a heartbeat and never requests a clipboard with the resident poll', async () => {
  const client = new BridgeClient(options)
  const details = {browserVersion:'0.6.5.30',spaceName:'gemux',accountVerifiedAt:Date.now()}
  await client.heartbeat('ready',{...details,privateField:'must not escape'} as typeof details)
  await client.poll(7)
  const [heartbeat,poll] = posts.map(p=>JSON.parse(p))
  expect(heartbeat).toEqual({op:'heartbeat',state:'ready',channel:poll.channel,...details})
  expect(poll).toEqual({op:'poll',channel:heartbeat.channel,tabLimit:7})
})

it('falls back to explicit polls alone for a ready legacy peer', async () => {
  fault='legacy'
  const client=new BridgeClient(options)
  await client.heartbeat('ready')
  expect(posts.map(p=>JSON.parse(p).op)).toEqual(['heartbeat'])
  await client.poll(7)
  expect(posts.map(p=>JSON.parse(p).op)).toEqual(['heartbeat','poll'])
})
