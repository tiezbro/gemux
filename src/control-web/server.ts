import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer as httpServer, type IncomingMessage, type Server } from 'node:http'
import { createServer as httpsServer } from 'node:https'
import type { Socket } from 'node:net'
import { join } from 'node:path'
import { getRequestListener } from '@hono/node-server'
import { Hono } from 'hono'
import { privateFile } from './credentials.js'
import { assets, checkLocalConsole, lanGuard, type LanSettings } from './guard.js'
import { openSessions, sessions, type Mode, type WebEnv } from './sessions.js'
import type { localConnector } from './connector.js'

interface Settings {
  stateDir: string
  api: Hono
  status: () => object | Promise<object>
  lan?: LanSettings
  connector?: ReturnType<typeof localConnector>
}

const csp = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self'",
  "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
].join('; ')

// Source runs use the original assets. npm and built deployments use only
// the files staged by scripts/build.mjs, independent of the working directory.
function assetPath(name: string) {
  const source = new URL('.', import.meta.url).pathname.endsWith('/control-web/')
  if (!source) return new URL('./web/' + name, import.meta.url)
  return new URL(name === 'gemux.png' ? '../../assets/readme/gemux.png' : '../control-ui/' + name, import.meta.url)
}

type Guard = (req: IncomingMessage) => number | undefined

function application(options: Settings, auth: Awaited<ReturnType<typeof openSessions>>, mode: Mode, guard: Guard) {
  const app = new Hono<WebEnv>()
  app.onError(() => new Response(null, { status: 500 }))
  app.use('*', async (c, next) => {
    const denied = guard(c.env.incoming)
    if (denied) return new Response(null, { status: denied })
    c.header('Content-Security-Policy', csp)
    c.header('Cache-Control', 'no-store')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('X-Frame-Options', 'DENY')
    c.header('Cross-Origin-Resource-Policy', 'same-origin')
    await next()
  })
  for (const [file, mime] of assets) {
    app.get('/' + file, async c => {
      c.header('Content-Type', mime)
      return c.body(await readFile(assetPath(file)))
    })
  }
  app.get('/', async c => c.html(await readFile(assetPath('index.html'), 'utf8')))
  const lan = options.lan
  const loginUrl = mode === 'lan' && lan ? 'https://' + (lan.host ?? lan.bind) + ':' + lan.tls_port + '/' : undefined
  sessions(app, mode, auth, options.status, loginUrl, mode === 'loopback' ? options.connector : undefined)
  if (mode !== 'lan') app.route('/console-api', options.api)
  return app
}

async function listen(server: Server, hostname: string, port: number) {
  const sockets = new Set<Socket>()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  server.headersTimeout = 10_000
  server.requestTimeout = 20_000
  server.listen(port, hostname)
  await once(server, 'listening')
  return async () => {
    const closed = once(server, 'close')
    server.close()
    for (const socket of sockets) socket.destroy()
    await closed
  }
}

export async function openConsole(options: Settings) {
  const { stateDir, lan } = options
  const auth = await openSessions(stateDir)
  const app = application(options, auth, 'loopback', checkLocalConsole)
  const stops: Array<() => Promise<void>> = []
  let stopping: Promise<void> | undefined
  const close = () => stopping ??= Promise.all(stops.map(stop => stop())).then(() => undefined)

  if (lan) {
    const request = (secure: boolean) => {
      const guard = lanGuard(lan, secure)
      const server = application(options, auth, secure ? 'tls' : 'lan', guard)
      const listener = getRequestListener(server.fetch, { overrideGlobalObjects: false })
      return ((req, res) => {
        const denied = guard(req)
        if (denied) res.writeHead(denied, { 'Content-Length': 0 }).end()
        else void listener(req, res)
      }) satisfies import('node:http').RequestListener
    }
    const key = await privateFile(join(stateDir, 'console-key.pem'))
    const cert = await readFile(join(stateDir, 'console-cert.pem'))
    const secureServer = httpsServer({ key, cert, minVersion: 'TLSv1.2' }, request(true))
    try {
      stops.push(await listen(secureServer, lan.bind, lan.tls_port))
      stops.push(await listen(httpServer(request(false)), lan.bind, lan.port))
    } catch (error) {
      await close()
      throw error
    }
  }
  return { app, close }
}
