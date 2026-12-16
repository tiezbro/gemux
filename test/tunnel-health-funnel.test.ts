import { EventEmitter } from 'node:events'
import type { IncomingMessage } from 'node:http'
import https, { type RequestOptions } from 'node:https'
import { Readable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { TunnelHealth } from '../src/control/tunnel-health.js'
import { parseConfig } from '../src/config/schema.js'

const io = vi.hoisted(() => ({ lookup: vi.fn(), status: vi.fn() }))
vi.mock('node:dns', () => ({ lookup: io.lookup }))
vi.mock('../src/hosts/tailscale.js', () => ({ tailscaleStatus: io.status }))
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks() })

const name = 'desktop.demo.ts.net'
const site = 'https://' + name
const live = { state: 'online', dnsName: name, funnel: true }
const defaults = { answer: ['198.18.1.42'], origin: site, port: 8787, bind: '127.0.0.1', observed: true, code: 404 }

// Exercise the production DNS callback without opening a socket or invoking a CLI.
async function run(options: Partial<typeof defaults> = {}) {
  const { answer, origin, port, bind, observed, code } = { ...defaults, ...options }
  const addresses = answer.map(address => ({ address, family: 4 }))
  io.lookup.mockImplementation((_host, _opts, cb) => cb(null, addresses))
  const config = parseConfig({
    server: { public_host: bind, public_port: port, admin_token: 'a'.repeat(40), mcp_secret: 'c'.repeat(64) },
    bridge: { port: 8791, public_origin: origin },
    upstream_agents: [], workspaces: {},
  })
  const health = new TunnelHealth(config)
  const routes: string[] = []
  const get = vi.spyOn(https,'get').mockImplementation(((url: URL, opts: RequestOptions, receive: (res: IncomingMessage) => void) => {
    const req = new EventEmitter()
    queueMicrotask(() => opts.lookup!(url.hostname,{all:true},(err, result) => {
      if (err || !Array.isArray(result)) return void req.emit('error', err)
      routes.push(...result.map(r => r.address))
      if (observed) health.observe(url.pathname)
      receive(Object.assign(Readable.from([]),{statusCode:code,complete:true}) as IncomingMessage)
    }))
    return req
  }) as typeof https.get)
  await health.check()
  expect(get).toHaveBeenCalledTimes(1)
  expect(get.mock.calls[0][1]).toMatchObject({agent: false, rejectUnauthorized: true})
  expect(io.lookup).toHaveBeenCalledTimes(1)
  const online = health.online
  health.close()
  return { routes, online }
}

it('checks the configured local Funnel through its single Fake-IP answer', async () => {
  io.status.mockResolvedValue(live)
  expect(await run()).toEqual({routes:['198.18.1.42'], online:true})
  expect(io.status).toHaveBeenCalledWith({mcpPort:8787})
})

it.each([
  { state:'login' }, { funnel:false }, { funnel:undefined }, { dnsName:'other.demo.ts.net' },
  { mcpPort:8791 }, { funnelConflict:true },
])('does not trust a missing or different local mapping %o', async change => {
  io.status.mockResolvedValue({...live, ...change})
  expect(await run()).toEqual({routes:[], online:false})
})

it.each([
  {answer:['127.0.0.1']}, {answer:['100.64.0.1']}, {answer:['10.1.2.3']},
  {answer:['198.19.0.1','192.168.1.1']}, {origin:site+':8443'}, {origin:'https://desktop.invalid'},
  {bind:'0.0.0.0'},
])('does not apply the exception to unrelated routes %o', async options => {
  io.status.mockResolvedValue(live)
  expect(await run(options)).toEqual({routes:[], online:false})
  expect(io.status).not.toHaveBeenCalled()
})

it('still prefers normal public routes without consulting the local service', async () => {
  expect(await run({answer:['198.18.1.2','1.1.1.1']})).toEqual({routes:['1.1.1.1'],online:true})
  expect(io.status).not.toHaveBeenCalled()
})

it.each([{observed:false},{code:302}])('requires an anonymous empty return observed by this process %o', async options => {
  io.status.mockResolvedValue(live)
  expect(await run(options)).toEqual({routes:['198.18.1.42'],online:false})
})
