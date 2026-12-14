import { once } from 'node:events'
import { createServer, type IncomingMessage } from 'node:http'
import { nativeActor } from '../hosts/native.js'
import { getRequestListener, type HttpBindings } from '@hono/node-server'
import { Hono } from 'hono'
import type { Config } from '../config/schema.js'
import type { Actor, ToolHost } from './contracts.js'
import { controls } from '../control/api.js'
import { agentFor, bearer, matches } from './auth.js'
import { checkNorth } from './northbound.js'
import { checkSouth } from './southbound.js'
import { Sessions } from './protocol.js'

interface Options {
  config: () => Config
  host: ToolHost
  resolveHost?: (agentId: string, request: Request) => Actor | Promise<Actor>
  resolveExecutor?: (request: Request) => Promise<string | undefined>
  testLoopback?: boolean | { data: number, control: number }
}

async function listen(
  app: Hono<{ Bindings: HttpBindings }>, hostname: string, port: number,
  guard: (request: IncomingMessage) => number | undefined,
) {
  app.onError(() => new Response(null, { status: 500 }))
  const handle = getRequestListener(app.fetch, { overrideGlobalObjects: false })
  const http = createServer((request, response) => {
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
  const upstream = new Sessions('north', host, config)
  const downstream = new Sessions('south', host, config)
  north.route('/api', controls(config, host))
  north.notFound(() => new Response(null, { status: 404 }))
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
        : agent.adapter === 'pi'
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
  south.all('/mcp/:secret', async c => {
    // In web mode a stale or unproven channel cannot fall back to a bearer.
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
    req => ready ? checkSouth(req, config()) : 404,
  )
  try {
    const control = await listen(north, '127.0.0.1', testLoopback ? ports.control : 8788, req => checkNorth(req, config()))
    ready = true
    let stopping: Promise<void> | undefined
    return {
      southUrl: data.url + '/mcp/' + server.mcp_secret,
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
