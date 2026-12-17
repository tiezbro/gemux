import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { answerListenerCheck } from '../hosts/listener-proof.js'
import { nativeActor } from '../hosts/native.js'
import { getRequestListener, type HttpBindings } from '@hono/node-server'
import { Hono } from 'hono'
import type { Config } from '../config/schema.js'
import { id, type Actor, type ToolHost } from './contracts.js'
import { controls } from '../control/api.js'
import type { TunnelHealth } from '../control/tunnel-health.js'
import { agentFor, bearer, matches } from './auth.js'
import { checkNorth } from './northbound.js'
import { checkSouth } from './southbound.js'
import { isConsolePath, checkLocalConsole, type WebConsole } from '../control-web/index.js'
import { Sessions, type NativeCall } from './protocol.js'

interface Options {
  stateDir?: string
  config: () => Config
  host: ToolHost
  console?: WebConsole
  tunnel?: TunnelHealth
  nativeCall?: NativeCall
  lifecycle?: (actor: Actor, id: string, archived: boolean) => Promise<void>
  resolveHost?: (agentId: string, request: Request) => Actor | Promise<Actor>
  resolveExecutor?: (request: Request) => Promise<string | undefined>
  testLoopback?: boolean | { data: number, control: number }
}

async function listen(
  app: Hono<{ Bindings: HttpBindings }>, hostname: string, port: number,
  guard: (request: IncomingMessage) => number | undefined,
  probe?: (request: IncomingMessage, response: ServerResponse) => boolean,
) {
  app.onError(() => new Response(null, { status: 500 }))
  const handle = getRequestListener(app.fetch, { overrideGlobalObjects: false })
  const http = createServer((request, response) => {
    if (request.method === 'HEAD' && probe?.(request, response)) return
    const status = guard(request)
    if (status) response.writeHead(status, { 'Content-Length': 0 }).end()
    else void handle(request, response)
  })
  http.listen(port, hostname)
  await once(http, 'listening')
  const address = http.address()
  if (!address || typeof address === 'string') throw new Error('Invalid HTTP address')
  const host = address.family === 'IPv6' ? '[' + address.address + ']' : address.address
  return {
    get listening() { return http.listening },
    url: 'http://' + host + ':' + address.port,
    async close() {
      const closed = once(http, 'close')
      http.close()
      http.closeAllConnections()
      await closed
    },
  }
}

export async function listenMcp(options: Options) {
  const { config, host, testLoopback } = options
  const { server } = config()
  const north = new Hono<{ Bindings: HttpBindings }>()
  const south = new Hono<{ Bindings: HttpBindings }>()
  // Process-local evidence only. A catalog request proves neither who the
  // connector is nor whether its user granted permission to call a tool.
  let catalog: { scope: string; at: number } | undefined
  const catalogScope = (cfg: Config) => createHash('sha256').update(JSON.stringify([
    cfg.server.mcp_secret, cfg.server.app_mention, cfg.bridge?.public_origin, cfg.tunnel.public_url,
  ])).digest('hex')
  const upstream = new Sessions('north', host, config)
  const downstream = new Sessions('south', host, config, options.nativeCall)
  north.route('/api', controls(config, host))
  north.notFound(() => new Response(null, { status: 404 }))
  // Only the native host can attest archive state. It is not a model tool.
  north.post('/upstream/lifecycle', async c => {
    const token = bearer(c.env.incoming)
    const agent = token && agentFor(config(), token)
    if (!agent || !agent.adapter || !options.lifecycle) return new Response(null, {status:403})
    const bytes = Number(c.req.header('content-length'))
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > 1024 ||
        c.req.header('content-type') !== 'application/json') return new Response(null, {status:400})
    try {
      const actor = nativeActor(agent, c.req.raw)
      const event = await c.req.json()
      const reference = id.parse(event.delegation_id)
      if (typeof event.archived !== 'boolean' || (actor.delegation_id && actor.delegation_id !== reference)) {
        return new Response(null, {status:400})
      }
      await options.lifecycle(actor, reference, event.archived)
      return new Response(null, {status:204})
    } catch { return new Response(null, {status:403}) }
  })
  north.all('/upstream/mcp', async c => {
    const token = bearer(c.env.incoming)
    const agent = token && agentFor(config(), token)
    if (!agent) return new Response(null, { status: 401 })
    // A bearer alone permits discovery. No tool can dispatch without a
    // trusted adapter binding a caller and a physical working directory.
    let actor: Actor
    try {
      actor = options.resolveHost
        ? await options.resolveHost(agent.id, c.req.raw)
        : agent.adapter === 'pi' || agent.adapter === 'stdio'
          ? nativeActor(agent, c.req.raw)
          : { agent: agent.id, caller: '', disabled: true }
    } catch {
      return new Response(null, { status: 403 })
    }
    if (actor?.agent !== agent.id || (options.resolveHost && !actor.caller) || actor.caller === '$admin') {
      return new Response(null, { status: 403 })
    }
    return upstream.handle(c.req.raw, c.env.incoming, actor)
  })
  if (options.console) north.route('/', options.console.app)
  south.all('/mcp/:secret', async c => {
    if (options.nativeCall) {
      // The path was authenticated by checkSouth. Initialization and catalog
      // discovery own no project. Every tool request carries its own ticket.
      if (c.req.raw.headers.has('authorization') || c.req.raw.headers.has('x-gemux-proof')) {
        return new Response(null, { status: 401 })
      }
      const current = config()
      let listed = false
      const reply = await downstream.handle(c.req.raw, c.env.incoming, current.server.mcp_secret, () => { listed = true })
      if (listed && reply.status === 200) {
        const scope = catalogScope(current)
        c.env.outgoing.once('finish', () => {
          if (c.env.outgoing.statusCode === 200 && scope === catalogScope(config())) catalog = { scope, at: Date.now() }
        })
      }
      return reply
    }
    // In web mode a stale or unproven channel cannot fall back to a bearer.
    if (c.req.raw.headers.has('x-gemux-proof')) return new Response(null, { status: 401 })
    const token = options.resolveExecutor
      ? await options.resolveExecutor(c.req.raw).catch(() => undefined)
      : bearer(c.env.incoming)
    const current = config()
    if (!token || matches(token, current.server.admin_token) || matches(token, current.server.mcp_secret) ||
        agentFor(current, token)) return new Response(null, { status: 401 })
    return downstream.handle(c.req.raw, c.env.incoming, token)
  })
  const ports = typeof testLoopback === 'object' ? testLoopback : { data: 0, control: 0 }
  let ready = false
  const data = await listen(
    south, testLoopback ? '127.0.0.1' : server.public_host, testLoopback ? ports.data : server.public_port,
    req => {
      if (!ready) return 404
      const status = checkSouth(req, config())
      if (status === 404 && req.method === 'GET') options.tunnel?.observe(req.url)
      return status
    },
    (req, res) => ready && !!options.stateDir && answerListenerCheck(req, res, 'public', config(), options.stateDir),
  )
  try {
    const control = await listen(north, '127.0.0.1', testLoopback ? ports.control : 8788, req =>
      options.console && isConsolePath(req.url) ? checkLocalConsole(req) : checkNorth(req, config()))
    ready = true
    let stopping: Promise<void> | undefined
    return {
      southUrl: data.url + '/mcp/' + server.mcp_secret,
      get catalogServedAt() { return catalog && catalog.scope === catalogScope(config()) ? catalog.at : undefined },
      get northRunning() { return ready && control.listening },
      get southRunning() { return ready && data.listening },
      northUrl: control.url + '/upstream/mcp',
      close() {
        ready = false
        return stopping ??= Promise.all([upstream.close(), downstream.close(), control.close(), data.close()])
          .then(() => undefined)
      },
    }
  } catch (error) {
    await data.close()
    throw error
  }
}
