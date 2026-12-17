import { randomBytes } from 'node:crypto'
import { getCookie, setCookie } from 'hono/cookie'
import { bodyLimit } from 'hono/body-limit'
import type { Context, Hono } from 'hono'
import type { HttpBindings } from '@hono/node-server'
import { matches } from '../mcp/auth.js'
import { consoleAccount, nonce } from './credentials.js'
import type { localConnector } from './connector.js'

export type Mode = 'loopback' | 'lan' | 'tls' | 'serve'
export type WebEnv = { Bindings: HttpBindings }
type Session = {
  origin: string, ip: string, csrf: string, end: number, last: number,
  serveUser?: string,
  revision: number, setupId?: string,
  confirmation?: { challenge: string; revision: string; expires: number },
}
const idle = 30 * 60_000
const maxAge = 8 * 60 * 60
const base = '/console-api'

// Sessions remain bound to a listener origin and peer. Sharing the registry
// lets a local owner approve exactly one pending browser and revoke every
// browser, including those on the other listener, on credential rotation.
export async function openSessions(dir: string) {
  return { account: await consoleAccount(dir), sessions: new Map<string, Session>() }
}

/** The plaintext LAN app has no login
 * handler, no session cookies, and never receives the business API routes. */
export function sessions(
  app: Hono<WebEnv>, mode: Mode, auth: Awaited<ReturnType<typeof openSessions>>, status: () => object | Promise<object>, loginUrl?: string,
  connector?: ReturnType<typeof localConnector>,
) {
  const secure = mode === 'tls' || mode === 'serve'
  const name = secure ? '__Host-gemux' : 'gemux-local'
  const path = secure ? '/' : base + '/'
  const cookies = { httpOnly: true, sameSite: 'Strict' as const, secure, path }
  const { sessions, account } = auth
  const failures = new Map<string, number[]>()
  const address = (c: Context<WebEnv>) =>
    (mode === 'serve' && c.req.header('x-forwarded-for')) || c.env.incoming.socket.remoteAddress!
  const serveUser = (c: Context<WebEnv>) => mode === 'serve' ? c.req.header('tailscale-user-login') : undefined
  const origin = (c: Context<WebEnv>) => (secure ? 'https://' : 'http://') + c.req.header('host')!.toLowerCase()

  function lookup(c: Context<WebEnv>) {
    const id = getCookie(c, name)
    if (!id) return
    const session = sessions.get(id)
    if (!session || session.ip !== address(c) || session.origin !== origin(c) || session.serveUser !== serveUser(c)) return
    const now = Date.now()
    if (session.revision !== account.revision || session.end <= now || now - session.last >= idle) {
      sessions.delete(id)
      return
    }
    return session
  }

  async function state(session?: Session) {
    const changing = !!session && account.initial
    return {
      authenticated: !!session && !changing, mustChangePassword: changing || undefined,
      setupId: session?.setupId, canLogin: mode !== 'lan', loginUrl, csrf: session?.csrf,
      localCopy: session && !changing && connector && mode === 'loopback' ? true : undefined,
      publicStatus: await status(),
    }
  }

  app.get(base + '/session', async c => c.json(await state(mode === 'lan' ? undefined : lookup(c))))
  if (mode === 'lan') return
  app.use(base + '/*', async (c, next) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      if (!/^application\/json(?:\s*;|$)/i.test(c.req.header('content-type') || '') ||
          c.req.header('content-encoding')) return c.json({ code: 'JSON_REQUIRED' }, 415)
    }
    await next()
  })
  function issue(c: Context<WebEnv>, pending = false) {
    const now = Date.now()
    sessions.delete(getCookie(c, name) ?? '')
    for (const [key, old] of sessions) {
      if (old.revision !== account.revision || old.end <= now || now - old.last >= idle) sessions.delete(key)
    }
    if (sessions.size >= 64) sessions.delete(sessions.keys().next().value!)
    const session: Session = {
      revision: account.revision, ip: address(c), origin: origin(c), serveUser: serveUser(c),
      csrf: nonce(), last: now, end: now + maxAge * 1000,
      setupId: pending ? randomBytes(12).toString('hex') : undefined,
    }
    const id = nonce()
    sessions.set(id, session)
    setCookie(c, name, id, { ...cookies, maxAge })
    return session
  }

  function attempt(key: string) {
    const now = Date.now()
    for (const [id, entries] of failures) if (now - entries.at(-1)! >= 60_000) failures.delete(id)
    const times = failures.get(key)?.filter(t => now - t < 60_000) ?? []
    if (times.length >= 5 || failures.size >= 1024) return false
    failures.set(key, [...times, now])
    return true
  }

  // Both reverse proxies already allow POST /login. Never route credential
  // changes through config preview, YAML, snapshots or the business ledger.
  // A rotation carries two passwords of up to 128 Unicode code points.
  app.use(base + '/login', bodyLimit({ maxSize: 2048, onError: c => c.json({ code: 'TOO_LARGE' }, 413) }))
  app.post(base + '/login', async c => {
    const body = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ code: 'INVALID_REQUEST' }, 400)
    const limited = () => {
      c.header('Retry-After', '60')
      return c.json({ code: 'RATE_LIMITED' }, 429)
    }
    const ip = address(c)
    if (body.action === 'approve-setup') {
      if (mode !== 'loopback') return c.json({ code: 'FORBIDDEN' }, 403)
      if (!attempt('owner-' + ip)) return limited()
      if (typeof body.setupId !== 'string' || !(account.ownsSetup(body.code) || account.acceptsProof(body.setupId, body.proof))) {
        return c.json({ code: 'FORBIDDEN' }, 403)
      }
      const target = [...sessions.values()].find(item => item.setupId === body.setupId)
      if (!target || target.end <= Date.now() || Date.now() - target.last >= idle) return c.json({ code: 'NOT_FOUND' }, 404)
      delete target.setupId
      failures.delete('owner-' + ip)
      return c.json({ approved: true })
    }
    if (body.action === 'change-password') {
      const current = lookup(c)
      if (!current) return c.json({ code: 'UNAUTHORIZED' }, 401)
      if (!matches(c.req.header('x-gemux-csrf') ?? '', current.csrf)) return c.json({ code: 'FORBIDDEN' }, 403)
      if (current.setupId) return c.json({ code: 'SETUP_PENDING' }, 409)
      const next = body.newPassword
      if (typeof next !== 'string' || !next.trim() || [...next].length < 8 || [...next].length > 128) {
        return c.json({ code: 'INVALID_PASSWORD' }, 400)
      }
      if (!account.initial) {
        const key = 'change-' + ip
        if (!attempt(key)) return limited()
        if (!await account.verify(body.currentPassword)) return c.json({ code: 'WRONG_PASSWORD' }, 400)
        failures.delete(key)
        if (matches(next, body.currentPassword)) return c.json({ code: 'PASSWORD_UNCHANGED' }, 400)
      } else if (account.ownsSetup(next)) return c.json({ code: 'PASSWORD_UNCHANGED' }, 400)
      if (!await account.change(next, () => lookup(c) === current)) return c.json({ code: 'UNAUTHORIZED' }, 401)
      sessions.clear()
      failures.clear()
      return c.json(await state(issue(c)))
    }
    if (body.action !== undefined) return c.json({ code: 'INVALID_REQUEST' }, 400)
    if (!attempt(ip)) return limited()
    const revision = account.revision
    // The well-known password can only request setup. No browser receives
    // operator access until ownership is proven and a new password is saved.
    const pending = account.initial && body.password === '888888'
    if (body.username !== 'admin' ||
        !(pending || account.ownsSetup(body.password) || await account.verify(body.password)) ||
        revision !== account.revision) return c.json({ code: 'UNAUTHORIZED' }, 401)
    if (!pending) failures.delete(ip)
    return c.json(await state(issue(c, pending)))
  })
  app.use(base + '/*', async (c, next) => {
    const session = lookup(c)
    if (!session || (account.initial && c.req.path !== base + '/logout')) return c.json({ code: 'UNAUTHORIZED' }, 401)
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD' &&
        !matches(c.req.header('x-gemux-csrf') ?? '', session.csrf)) return c.json({ code: 'FORBIDDEN' }, 403)
    session.last = Date.now()
    await next()
  })
  app.use(base + '/*', bodyLimit({ maxSize: 1024 * 1024, onError: c => c.json({ code: 'TOO_LARGE' }, 413) }))
  // Only this explicit, authenticated POST can return the address. Never
  // include it in session state, diagnostics, normal configuration or errors.
  if (connector) {
    app.post(base + '/connector/link', async c => {
      const body = await c.req.json().catch(() => null)
      if (typeof body?.origin !== 'string' || Object.keys(body).length !== 1) {
        return c.json({ code: 'INVALID_REQUEST' }, 400)
      }
      if (!lookup(c)) return c.json({ code: 'UNAUTHORIZED' }, 401)
      const link = connector.link(body.origin)
      return link ? c.json({ link }) : c.json({ code: 'CONFIG_CONFLICT' }, 409)
    })
  }
  // These operations are never mounted on the LAN, even over TLS. A challenge
  // permits one confirmation on this session, for this configuration only.
  if (mode === 'loopback' && connector) {
    app.post(base + '/connector/prepare', async c => {
      const body = await c.req.json().catch(() => null)
      const session = lookup(c)
      if (!session || !body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) {
        return c.json({ code: 'FORBIDDEN' }, 403)
      }
      const revision = connector.revision()
      if (!revision) return c.json({ code: 'CONFIG_CONFLICT' }, 409)
      const challenge = nonce()
      session.confirmation = { challenge, revision, expires: Date.now() + 60_000 }
      return c.json({ challenge })
    })
    app.post(base + '/connector/copy', async c => {
      const body = await c.req.json().catch(() => null)
      const session = lookup(c)
      const pending = session?.confirmation
      if (session) delete session.confirmation
      if (!pending || pending.expires <= Date.now() || body?.confirmed !== true ||
          typeof body.challenge !== 'string' || Object.keys(body).length !== 2 ||
          !matches(body.challenge, pending.challenge)) return c.json({ code: 'FORBIDDEN' }, 403)
      const copied = await connector.copy(pending.revision)
      if (copied === undefined) return c.json({ code: 'CONFIG_CONFLICT' }, 409)
      return c.json({ copied })
    })
  }
  app.post(base + '/logout', async c => {
    sessions.delete(getCookie(c, name) ?? '')
    setCookie(c, name, '', { ...cookies, maxAge: 0 })
    return c.json(await state())
  })
}
