import { execFileSync } from 'node:child_process'
import { request as tlsRequest } from 'node:https'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getRequestListener } from '@hono/node-server'
import { Hono } from 'hono'
import { expect, it, vi, type TestContext } from 'vitest'
import { openConsole } from '../src/control-web/server.js'

async function fixture(t: TestContext, stateDir = '') {
  stateDir ||= await mkdtemp(join(tmpdir(), 'gemux-control-'))
  t.onTestFinished(() => rm(stateDir, { recursive: true, force: true }))
  const shell = await openConsole({
    stateDir, status: () => ({ running: true }),
    api: new Hono()
      .get('/private', c => c.json({ marker: 'only after login' }))
      .post('/change', async c => c.json(await c.req.json())),
  })
  expect(shell.privatePort).toBeUndefined()
  const server = createServer(getRequestListener(shell.app.fetch, { overrideGlobalObjects: false }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  async function close() {
    if (!server.listening) return
    const done = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await Promise.all([done, shell.close()])
  }
  t.onTestFinished(close)
  const address = server.address()
  if (!address || typeof address === 'string') throw Error()
  const origin = 'http://127.0.0.1:' + address.port
  const api = origin + '/console-api'
  const login = join(stateDir, 'console-login')
  const code = (await readFile(login, 'utf8')).trim()
  const signIn = (data: object, headers = {}) => fetch(api + '/login', {
    method: 'POST', body: JSON.stringify(data), headers: { origin, 'content-type': 'application/json', ...headers },
  })
  return { origin, api, login, code, stateDir, signIn, close }
}

const initial = { username: 'admin', password: '888888' }
const change = { action: 'change-password', newPassword: 'a reasonable first passphrase' }
async function authorization(response: Response) {
  expect(response.status).toBe(200)
  const state = await response.json()
  const cookie = response.headers.get('set-cookie')!.split(';')[0]
  return { state, headers: { cookie, 'x-gemux-csrf': state.csrf } }
}

it('limits the default admin credential to first setup in the specific browser approved by the owner', async t => {
  const { signIn, code, api, login } = await fixture(t)
  expect((await signIn({ ...initial, password: '123456' })).status).toBe(401)
  const one = await authorization(await signIn(initial))
  const other = await authorization(await signIn(initial))
  const read = (headers: object) => fetch(api + '/private', { headers: { ...headers } })
  expect(one.state).toMatchObject({ authenticated: false, mustChangePassword: true, setupId: expect.any(String) })
  expect(one.state.setupId).not.toBe(other.state.setupId)
  expect((await read(one.headers)).status).toBe(401)
  expect((await signIn(change, one.headers)).status).toBe(409)
  const approval = { action: 'approve-setup', setupId: one.state.setupId, code }
  expect((await signIn({ ...approval, code: initial.password })).status).toBe(403)
  expect((await signIn(approval)).status).toBe(200)
  const info = await (await fetch(api + '/session', { headers: one.headers })).json()
  expect(info.mustChangePassword).toBe(true)
  expect(info.setupId).toBeUndefined()
  expect((await read(one.headers)).status).toBe(401)
  expect((await signIn(change, other.headers)).status).toBe(409)
  expect((await signIn(change, { cookie: one.headers.cookie })).status).toBe(403)
  expect((await signIn({ ...change, newPassword: initial.password }, one.headers)).status).toBe(400)
  const full = await authorization(await signIn(change, one.headers))
  expect(full.state.authenticated).toBe(true)
  expect(full.headers.cookie).not.toBe(one.headers.cookie)
  expect((await read(full.headers)).status).toBe(200)
  expect((await read(one.headers)).status).toBe(401)
  expect((await signIn(change, other.headers)).status).toBe(401)
  expect((await signIn(initial)).status).toBe(401)
  expect((await signIn({ ...initial, password: code })).status).toBe(401)
  expect((await signIn({ code })).status).toBe(401)
  const value = await readFile(login, 'utf8')
  expect(value).not.toContain(code)
  expect(value).not.toContain(change.newPassword)
  expect((await stat(login)).mode & 0o777).toBe(0o600)
})

it('serves the real console shell and a redacted session without opening operator routes', async t => {
  const { origin, api, login, code } = await fixture(t)
  expect((await stat(login)).mode & 0o777).toBe(0o600)
  expect(code.length).toBeGreaterThan(40)
  const root = await fetch(origin + '/?page=settings')
  expect(root.status).toBe(200)
  expect(root.headers.get('Content-Type')).toMatch(/^text\/html/)
  expect(root.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'")
  expect(await root.text()).toContain('app.js')
  expect((await fetch(origin + '/gemux.png')).headers.get('Content-Type')).toBe('image/png')
  const session = await fetch(api + '/session')
  expect(session.headers.get('Cache-Control')).toContain('no-store')
  expect(await session.json()).toEqual({ authenticated: false, canLogin: true, publicStatus: { running: true } })
  expect((await fetch(api + '/private')).status).toBe(401)
})

it('rotates admin access, keeps the current browser, invalidates all old cookies and survives restart', async t => {
  const f = await fixture(t)
  const start = await authorization(await f.signIn({ ...initial, password: f.code }))
  expect(start.state).toMatchObject({ mustChangePassword: true, authenticated: false })
  expect(start.state.setupId).toBeUndefined()
  expect((await f.signIn({ ...change, newPassword: f.code }, start.headers)).status).toBe(400)
  const first = await authorization(await f.signIn(change, start.headers))
  const valid = { ...initial, password: change.newPassword }
  const second = await authorization(await f.signIn(valid))
  const update = { ...change, currentPassword: valid.password, newPassword: '新密码 可以含有空格🔐' }
  const read = (cookie: string) => fetch(f.api + '/private', { headers: { cookie } })
  expect((await f.signIn(update)).status).toBe(401)
  expect((await f.signIn(update, { cookie: first.headers.cookie })).status).toBe(403)
  expect((await f.signIn({ ...update, currentPassword: 'not correct' }, first.headers)).status).toBe(400)
  expect((await f.signIn({ ...update, newPassword: valid.password }, first.headers)).status).toBe(400)
  expect((await read(second.headers.cookie)).status).toBe(200)
  const fresh = await authorization(await f.signIn(update, first.headers))
  expect(fresh.state.authenticated).toBe(true)
  expect(fresh.headers['x-gemux-csrf']).not.toBe(first.headers['x-gemux-csrf'])
  for (const old of [first, second]) expect((await read(old.headers.cookie)).status).toBe(401)
  expect((await read(fresh.headers.cookie)).status).toBe(200)
  await f.close()
  const restarted = await fixture(t, f.stateDir)
  for (const password of [initial.password, f.code, valid.password, restarted.code]) {
    expect((await restarted.signIn({ username: 'admin', password })).status).toBe(401)
  }
  const back = await authorization(await restarted.signIn({ ...initial, password: update.newPassword }))
  expect(back.state.authenticated).toBe(true)
  expect(back.state.mustChangePassword).toBeUndefined()
})

it('never lets two racing initializations commit twice', async t => {
  const { signIn, code } = await fixture(t)
  const begin = async () => authorization(await signIn({ ...initial, password: code }))
  const clients = await Promise.all([begin(), begin()])
  const responses = await Promise.all(clients.map((c, i) =>
    signIn({ ...change, newPassword: change.newPassword + i }, c.headers)))
  expect(responses.map(r => r.status).sort()).toEqual([200, 401])
  const winner = responses.findIndex(r => r.ok)
  expect((await signIn({ ...initial, password: change.newPassword + winner })).status).toBe(200)
  expect((await signIn({ ...initial, password: change.newPassword + (1 - winner) })).status).toBe(401)
})

it('accepts two full 128-code-point passwords together without truncating the last character', async t => {
  const { signIn, code } = await fixture(t)
  const start = await authorization(await signIn({ ...initial, password: code }))
  const currentPassword = '🔑'.repeat(128)
  const newPassword = '🔑'.repeat(127) + '🔐'
  const full = await authorization(await signIn({ ...change, newPassword: currentPassword }, start.headers))
  const submit = (value: string) => signIn({ ...change, currentPassword, newPassword: value }, full.headers)
  expect((await submit(newPassword + 'x')).status).toBe(400)
  expect((await submit(newPassword)).status).toBe(200)
  expect((await signIn({ ...initial, password: currentPassword })).status).toBe(401)
  expect((await signIn({ ...initial, password: newPassword })).status).toBe(200)
})

it('requires same-origin, a fresh login cookie and CSRF for writes, and revokes the session at logout', async t => {
  const { api, code, origin } = await fixture(t)
  const post = (action: string, data: object, extra: Record<string, string> = {}) =>
    fetch(api + action, { method: 'POST', body: JSON.stringify(data), headers: {
      'content-type': 'application/json', origin, ...extra,
    } })
  expect((await post('/login', { code }, { origin: 'http://unrelated.example' })).status).toBe(403)
  expect((await post('/login', { code }, { forwarded: '' })).status).toBe(403)
  expect((await post('/login', { code: 'wrong' })).status).toBe(401)
  const owner = await authorization(await post('/login', { ...initial, password: code }))
  const response = await post('/login', change, owner.headers)
  expect(response.status).toBe(200)
  const headers = response.headers.get('set-cookie') ?? ''
  expect(headers).toContain('HttpOnly')
  expect(headers).toContain('SameSite=Strict')
  expect(headers).not.toContain(code)
  const cookie = headers.split(';')[0]
  const { csrf } = await response.json()
  expect(csrf).toHaveLength(43)
  expect((await fetch(api + '/private', { headers: { cookie } })).status).toBe(200)
  expect((await post('/change', { valid: true }, { cookie })).status).toBe(403)
  const authenticated = { cookie, 'X-Gemux-CSRF': csrf }
  expect((await post('/change', {}, { ...authenticated, 'content-type': 'text/plain' })).status).toBe(415)
  expect(await (await post('/change', { valid: true }, authenticated)).json()).toEqual({ valid: true })
  expect((await post('/logout', {}, authenticated)).status).toBe(200)
  expect((await fetch(api + '/private', { headers: { cookie } })).status).toBe(401)
})

it('bounds login attempts and body sizes and rejects malformed origins before accepting a credential', async t => {
  const { origin, api, code } = await fixture(t)
  const login = (value: string, headers: Record<string, string> = {}) => fetch(api + '/login', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ ...initial, password:value }),
  })
  expect((await login(code)).status).toBe(403)
  expect((await login('x'.repeat(2048), { origin })).status).toBe(413)
  for (let i = 0; i < 5; ++i) expect((await login('bad', { origin })).status).toBe(401)
  expect((await login(code, { origin })).status).toBe(429)
})

it('rejects symlinked and over-permissive credentials', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'gemux-credential-'))
  t.onTestFinished(() => rm(stateDir, { recursive: true, force: true }))
  const opaque = join(stateDir, 'opaque')
  const login = join(stateDir, 'console-login')
  await writeFile(opaque, 'x'.repeat(43), { mode: 0o600 })
  await symlink(opaque, login)
  const start = () => openConsole({ stateDir, status: () => ({}), api: new Hono() })
  await expect(start()).rejects.toMatchObject({ code: 'ELOOP' })
  await rm(login)
  await writeFile(login, 'X'.repeat(43))
  await chmod(login, 0o644)
  await expect(start()).rejects.toMatchObject({ code: 'INVALID_CONSOLE_CREDENTIALS' })
})

it('requires dedicated TLS credentials when the LAN is enabled', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'gemux-lan-'))
  t.onTestFinished(() => rm(stateDir, { recursive: true, force: true }))
  const lan = { bind: '127.0.0.1', subnet: '127.0.0.0/8', port: 0, tls_port: 0 }
  await expect(openConsole({ stateDir, status: () => ({}), api: new Hono(), lan })).rejects.toMatchObject({ code: 'ENOENT' })
})

const serveHost = 'dev.test-only.ts.net:8443'
const serveUser = 'tailscale-user-login'
async function privateFixture(t: TestContext) {
  const stateDir = await mkdtemp(join(tmpdir(), 'gemux-serve-'))
  t.onTestFinished(() => rm(stateDir, { recursive: true, force: true }))
  const origin = 'https://' + serveHost
  const calls: string[] = []
  const web = await openConsole({
    stateDir, status: () => ({ running: true }),
    api: new Hono().get('/private', c => c.json({ ok: true })).post('/change', c => c.json({ changed: true })),
    connector: {
      revision: () => 'fixture', copy: async () => false,
      link: (site: string) => site === 'https://tools.example.test' ? site + '/mcp/' + 'a'.repeat(64) : undefined,
    },
    privateGateway: {
      port: 0, origin, async host(req, res, identity) {
        calls.push([req.method, req.url, identity].join(' '))
        res.end('host')
      },
    },
  })
  t.onTestFinished(() => web.close())
  expect(web.privatePort).toBeGreaterThan(0)
  const code = (await readFile(join(stateDir, 'console-login'), 'utf8')).trim()
  const request = (path: string, headers: Record<string, string[] | string | undefined> = {}, body?: object) =>
    new Promise<Response>((resolve, reject) => {
      const requestHeaders: Record<string, string[] | string | undefined> = {
        host: serveHost, [serveUser]: 'alice@example.test', 'content-type': 'application/json',
        'x-forwarded-for': '100.64.0.8', 'x-forwarded-proto': 'https', 'x-forwarded-host': serveHost, ...headers,
      }
      for (const name in requestHeaders) if (requestHeaders[name] === undefined) delete requestHeaders[name]
      const req = httpRequest({
        hostname: '127.0.0.1', port: web.privatePort, path, method: body ? 'POST' : 'GET',
        headers: requestHeaders,
      }, res => {
        let value = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { value += chunk })
        res.on('end', () => resolve(new Response(value || null, {
          status: res.statusCode, headers: { 'set-cookie': res.headers['set-cookie']?.[0] ?? '' },
        })))
      })
      req.on('error', reject)
      req.end(body && JSON.stringify(body))
    })
  return { request, origin, code, calls }
}

it('keeps Serve sessions bound to the private origin, authenticated user and sending device', async t => {
  const { request, origin, code } = await privateFixture(t)
  const login = '/console-api/login'
  const link = '/console-api/connector/link'
  const target = { origin: 'https://tools.example.test' }
  const data = '/console-api/private'
  expect((await request('/?page=connect')).status).toBe(200)
  expect((await request(data)).status).toBe(401)
  expect((await request(link, { origin }, target)).status).toBe(401)
  const pending = await authorization(await request(login, { origin }, initial))
  expect((await request(link, { ...pending.headers, origin }, target)).status).toBe(401)
  expect(pending.state).toMatchObject({ mustChangePassword: true, authenticated: false })
  expect((await request(login, { origin }, { action: 'approve-setup', code, setupId: pending.state.setupId })).status).toBe(403)
  const owner = await authorization(await request(login, { origin }, { ...initial, password: code }))
  const changed = await request(login, { origin, ...owner.headers }, change)
  expect(changed.headers.get('set-cookie')).toMatch(/^__Host-gemux=.*Secure/)
  const { state, headers } = await authorization(changed)
  expect(state.authenticated).toBe(true)
  expect(state.localCopy).toBeUndefined()
  expect((await request(link, headers)).status).toBe(404)
  expect((await request(link, { cookie: headers.cookie, origin }, target)).status).toBe(403)
  expect((await request(link, { ...headers, origin: 'https://untrusted.test' }, target)).status).toBe(403)
  expect((await request(link, { ...headers, origin, [serveUser]: 'other' }, target)).status).toBe(401)
  expect((await request(link, { ...headers, origin }, target)).status).toBe(200)
  expect((await request(data, headers)).status).toBe(200)
  expect((await request(data, { ...headers, [serveUser]: 'bob@example.test' })).status).toBe(401)
  expect((await request(data, { ...headers, 'x-forwarded-for': '100.64.0.9' })).status).toBe(401)
  expect((await request('/console-api/change', headers, {})).status).toBe(403)
  expect((await request('/console-api/change', { cookie: headers.cookie, origin }, {})).status).toBe(403)
  expect((await request('/console-api/change', { ...headers, origin }, {})).status).toBe(200)
  for (const path of ['/console-api/connector/copy', '/console-api/tasks/task/cancel', '/upstream/mcp', '/api/health', '/mcp/demo']) {
    expect((await request(path, { ...headers, origin }, {})).status).toBe(404)
  }
})

it('dispatches only the four non-browser Host operations from an identified Serve request', async t => {
  const { request, calls, origin } = await privateFixture(t)
  for (const path of ['/host/discover', '/bridge']) expect((await request(path)).status).toBe(200)
  for (const path of ['/host/pair', '/bridge']) expect((await request(path, {}, {})).status).toBe(200)
  for (const path of ['/host/pair', '/host/discover?x=1', '/host/%64iscover', '/bridge/', '/host/../bridge', '/host/']) {
    expect((await request(path)).status).toBe(404)
  }
  expect((await request('/host/discover', {}, {})).status).toBe(404)
  for (const headers of [
    { [serveUser]: undefined }, { [serveUser]: '' }, { [serveUser]: ['a', 'b'] }, { [serveUser]: 'a,b' },
    { host: 'unrelated.ts.net:8443' }, { 'x-forwarded-proto': 'http' }, { 'x-forwarded-for': '100.64.0.8, 100.64.0.9' },
    { 'x-forwarded-host': 'other.test' }, { 'x-real-ip': '127.0.0.1' }, { forwarded: 'bogus' },
  ]) {
    expect((await request('/', headers)).status).toBe(403)
    expect((await request('/bridge', headers)).status).toBe(403)
  }
  expect((await request('/host/pair', { origin }, {})).status).toBe(403)
  expect((await request('/bridge', { origin })).status).toBe(403)
  expect((await request('/console-api/session', { origin: 'https://dev.test-only.ts.net' })).status).toBe(403)
  expect(calls).toEqual([
    'GET /host/discover alice@example.test', 'GET /bridge alice@example.test',
    'POST /host/pair alice@example.test', 'POST /bridge alice@example.test',
  ])
})

it('only accepts a canonical private Tailscale HTTPS origin on 8443', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'gemux-serve-origin-'))
  t.onTestFinished(() => rm(stateDir, { recursive: true, force: true }))
  for (const origin of [
    'https://example.test:8443', 'http://' + serveHost, 'https://user@' + serveHost,
    'https://dev.test-only.ts.net', 'https://' + serveHost + '/path', 'https://*.ts.net:8443', 'https://dev.ts.net:8443',
  ]) {
    await expect(openConsole({
      stateDir, status: () => ({}), api: new Hono(), privateGateway: { origin, port: 0 },
    })).rejects.toMatchObject({ code: 'INVALID_PRIVATE_GATEWAY' })
  }
})

async function freePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  const done = once(server, 'close')
  server.close()
  await done
  if (!address || typeof address === 'string') throw new Error()
  return address.port
}

it('presents aggregate LAN status and permits real YAML edits only over authenticated TLS', async t => {
  const { Store } = await import('../src/store/repositories.js')
  const { Engine } = await import('../src/core/engine.js')
  const { ConfigManager } = await import('../src/config/manager.js')
  const { startConsole } = await import('../src/control-web/index.js')
  const dir = await mkdtemp(join(tmpdir(), 'gemux-web-'))
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const stateDir = join(dir, 'state')
  await mkdir(stateDir, { mode: 0o700 })
  const pem = join(stateDir, 'console-cert.pem')
  const key = join(stateDir, 'console-key.pem')
  execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-keyout', key,
    '-out', pem, '-subj', '/CN=localhost', '-days', '1'], { stdio: 'ignore' })
  await chmod(key, 0o600)
  const ca = await readFile(pem)
  const codeFile = join(stateDir, 'console-login')
  const yaml = join(dir, 'gemux.yaml')
  const root = join(dir, 'fixture')
  await mkdir(root)
  await writeFile(yaml, [
    '# keep this comment', 'server:', '  mcp_secret: ${SOUTH}', '  admin_token: ${ADMIN}',
    'upstream_agents:', '  - id: pi', '    token: ${PI}', '    workspaces: [demo]', 'workspaces:',
    '  demo:', '    root: ./fixture', '    trusted: false', '',
  ].join('\n'))
  const env = { SOUTH: 'b'.repeat(64), ADMIN: 'r'.repeat(40), PI: 'v'.repeat(40) }
  const config = await ConfigManager.open(yaml, { stateDir, env })
  t.onTestFinished(() => config.close())
  const store = new Store<import('../src/core/engine.js').JobData, import('../src/core/engine.js').TurnData>(stateDir)
  const engine = new Engine({ config, store })
  t.onTestFinished(async () => { await engine.close(); store.close() })
  const port = await freePort()
  const tlsPort = await freePort()
  // The production schema rejects loopback as a LAN binding. Keep the test
  // local by exercising the underlying listener with an isolated network.
  const { createConsoleApi, publicStatus } = await import('../src/control/console.js')
  const options = { stateDir, config, store, engine }
  const local = await startConsole(options)
  await local.close()
  const lan = { bind: '127.0.0.1', subnet: '127.0.0.0/8', port, tls_port: tlsPort }
  const { localConnector } = await import('../src/control-web/connector.js')
  const listener = await openConsole({
    stateDir, lan, status: () => publicStatus(options), api: createConsoleApi(options), connector: localConnector(config),
  })
  t.onTestFinished(() => listener.close())
  const code = (await readFile(codeFile, 'utf8')).trim()
  const origin = 'https://127.0.0.1:' + tlsPort
  const plain = 'http://127.0.0.1:' + port
  const session = await fetch(plain + '/console-api/session')
  const snapshot = await session.json()
  expect(snapshot).toMatchObject({ canLogin: false, authenticated: false, loginUrl: origin + '/',
    publicStatus: { connected: false, active: 0, queued: 0, completed: 0 } })
  expect(JSON.stringify(snapshot)).not.toContain(root)
  const blocked = await fetch(plain + '/console-api/login', { method: 'POST', headers: {
    'content-type': 'application/json', origin: plain,
  }, body: JSON.stringify({ code }) })
  expect(blocked.status).toBe(404)
  expect(blocked.headers.get('set-cookie')).toBeNull()
  expect((await fetch(plain + '/console-api/connector/link', { method: 'POST', headers: {
    'content-type': 'application/json', origin: plain,
  }, body: JSON.stringify({origin: plain}) })).status).toBe(404)
  const request = async (path: string, headers: Record<string, string> = {}, payload?: object) =>
    new Promise<{ status: number, cookie?: string, body: string }>((resolve, reject) => {
      const req = tlsRequest(origin + path, {
        ca, servername: 'localhost', method: payload ? 'POST' : 'GET',
        headers: { origin, 'content-type': 'application/json', ...headers },
      }, res => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { body += chunk })
        res.on('end', () => resolve({ status: res.statusCode!, body, cookie: res.headers['set-cookie']?.[0] }))
      })
      req.on('error', reject)
      req.end(payload && JSON.stringify(payload))
    })
  for (const path of ['/api/health', '/upstream/mcp', '/mcp/demo', '/console-login', '/.env', '/console-api/../api/health']) {
    expect((await request(path)).status).toBe(404)
  }
  expect((await request('/', { 'x-forwarded-for': '127.0.0.1' })).status).toBe(403)
  expect((await request('/', { host: 'remote.example' })).status).toBe(403)
  expect((await request('/console-api/config')).status).toBe(401)
  expect((await request('/console-api/connector/prepare', {}, {})).status).toBe(404)
  expect((await request('/console-api/connector/copy', {}, {})).status).toBe(404)
  const candidate = await request('/console-api/login', {}, initial)
  const setup = JSON.parse(candidate.body)
  expect(setup).toMatchObject({ authenticated: false, mustChangePassword: true, setupId: expect.any(String) })
  expect((await request('/console-api/login', {}, { action: 'approve-setup', code, setupId: setup.setupId })).status).toBe(403)
  expect((await request('/console-api/login', {
    cookie: candidate.cookie!.split(';')[0], 'x-gemux-csrf': setup.csrf,
  }, change)).status).toBe(409)
  const owner = await request('/console-api/login', {}, { ...initial, password: code })
  const auth = await request('/console-api/login', {
    cookie: owner.cookie!.split(';')[0], 'x-gemux-csrf': JSON.parse(owner.body).csrf,
  }, change)
  expect(auth.status).toBe(200)
  expect(auth.cookie).toMatch(/^__Host-gemux=.*Secure/)
  const cookie = auth.cookie!.split(';')[0]
  expect((await fetch(plain + '/console-api/config', { headers: { cookie } })).status).toBe(404)
  const { csrf } = JSON.parse(auth.body)
  const view = await request('/console-api/config', { cookie })
  expect(view.status).toBe(200)
  for (const privateValue of [code, ...Object.values(env)]) expect(view.body).not.toContain(privateValue)
  const { revision } = JSON.parse(view.body)
  const edit = { revision, changes: [{ path: ['server', 'pause_new'], value: true }] }
  const headers = { cookie, 'x-gemux-csrf': csrf }
  expect((await request('/console-api/connector/prepare', headers, {})).status).toBe(404)
  expect((await request('/console-api/connector/copy', headers, {})).status).toBe(404)
  // TLS may request a browser copy, but no address has been configured.
  expect((await request('/console-api/connector/link', headers, {origin})).status).toBe(409)
  // A settings session on the LAN must not inherit the loopback admin's
  // authority to interrupt a delegation. This also must not reveal task IDs.
  const blockedCancel = await request('/console-api/tasks/job/cancel', headers, {})
  expect(blockedCancel.status).toBe(404)
  expect(blockedCancel.body).toBe('')
  expect((await request('/api/cancel/job', headers, {})).status).toBe(404)
  expect((await request('/upstream/mcp', headers, {})).status).toBe(404)
  expect((await request('/console-api/config/preview', headers, edit)).status).toBe(200)
  expect(config.current.server.pause_new).toBe(false)
  expect((await request('/console-api/config/apply', headers, edit)).status).toBe(200)
  expect(config.current.server.pause_new).toBe(true)
  expect(await readFile(yaml, 'utf8')).toContain('# keep this comment')
  expect((await request('/console-api/logout', headers, {})).status).toBe(200)
  expect((await request('/console-api/config', headers)).status).toBe(401)
}, 20000)

it('keeps the combined north listener separate from both MCP credential domains and the legacy admin route', async t => {
  const { Store } = await import('../src/store/repositories.js')
  const { Engine } = await import('../src/core/engine.js')
  const { ConfigManager } = await import('../src/config/manager.js')
  const { startConsole } = await import('../src/control-web/index.js')
  const { listenMcp } = await import('../src/mcp/server.js')
  const dir = await mkdtemp(join(tmpdir(), 'gemux-north-'))
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const stateDir = join(dir, 'state')
  const root = join(dir, 'fixture')
  await mkdir(root)
  const env = { GEMUX_MCP_SECRET: 'c'.repeat(64), GEMUX_ADMIN_TOKEN: 'd'.repeat(32),
    GEMUX_AGENT_TOKEN: 'h'.repeat(32), GEMUX_WORKSPACE_ROOT: root }
  const yaml = join(dir, 'gemux.yaml')
  const source = await readFile('gemux.example.yaml', 'utf8')
  await writeFile(yaml, source + '\nbridge: {port: 8792, public_origin: https://stable.example.test}\n')
  const config = await ConfigManager.open(yaml, { stateDir, env })
  t.onTestFinished(() => config.close())
  const store = new Store<import('../src/core/engine.js').JobData, import('../src/core/engine.js').TurnData>(stateDir)
  const engine = new Engine({ config, store })
  t.onTestFinished(async () => { await engine.close(); store.close() })
  const clipboard: string[] = []
  const web = await startConsole({ stateDir, config, store, engine, writeClipboard: async value => {
    clipboard.push(value)
    if (clipboard.length > 1) throw new Error('clipboard failure: ' + value)
  } })
  t.onTestFinished(() => web.close())
  const listeners = await listenMcp({ config: () => config.current, host: engine, testLoopback: true, console: web })
  t.onTestFinished(() => listeners.close())
  const { origin } = new URL(listeners.northUrl)
  const auth = { authorization: 'Bearer ' + env.GEMUX_ADMIN_TOKEN }
  expect((await fetch(origin + '/api/health', { headers: auth })).status).toBe(200)
  expect((await fetch(origin + '/console-api/config', { headers: auth })).status).toBe(401)
  expect((await fetch(origin + '/?page=settings')).status).toBe(200)
  for (const resource of ['console.css', 'app.js', 'i18n.js', 'status.js', 'ui.js', 'settings.js', 'overview.js', 'connections.js', 'connector-copy.js', 'gemux.png']) {
    expect((await fetch(origin + '/' + resource)).status).toBe(200)
  }
  expect((await fetch(origin + '/console-api/%2e%2e/api/health')).status).toBe(401)
  const code = (await readFile(join(stateDir, 'console-login'), 'utf8')).trim()
  const owner = await authorization(await fetch(origin + '/console-api/login', {
    method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ ...initial, password: code }),
  }))
  expect(owner.state.localCopy).toBeUndefined()
  const login = await fetch(origin + '/console-api/login', {
    method: 'POST', headers: { 'content-type': 'application/json', origin, ...owner.headers }, body: JSON.stringify(change),
  })
  expect(login.status).toBe(200)
  const cookie = login.headers.get('set-cookie')!.split(';')[0]
  const state = await login.json()
  expect(state.localCopy).toBe(true)
  const copyHeaders = { origin, cookie, 'x-gemux-csrf': state.csrf, 'content-type': 'application/json' }
  const direct = (body: object) => fetch(origin + '/console-api/connector/link', {
    method: 'POST', headers: copyHeaders, body: JSON.stringify(body),
  })
  const target = { origin:'https://stable.example.test' }
  expect((await direct({})).status).toBe(400)
  expect((await direct({origin:'https://changed.example.test'})).status).toBe(409)
  const delivered = await direct(target)
  expect(delivered.headers.get('cache-control')).toBe('no-store')
  expect((await delivered.json()).link === target.origin + '/mcp/' + env.GEMUX_MCP_SECRET).toBe(true)
  expect(clipboard).toEqual([])
  const post = async (step: string, data: object, headers: Record<string, string> = copyHeaders) => {
    const response = await fetch(origin + '/console-api/connector/' + step, {
      method: 'POST', headers, body: JSON.stringify(data),
    })
    const raw = await response.text()
    expect(raw.includes(env.GEMUX_MCP_SECRET)).toBe(false)
    expect(raw.includes('/mcp/')).toBe(false)
    return { status: response.status, data: JSON.parse(raw || '{}') }
  }
  expect((await post('prepare', {}, { origin, cookie, 'content-type': 'application/json' })).status).toBe(403)
  expect((await post('prepare', {}, { ...copyHeaders, 'x-forwarded-for': '127.0.0.1' })).status).toBe(403)
  expect((await post('copy', { confirmed: true })).status).toBe(403)
  const first = (await post('prepare', {})).data
  expect(first.challenge).toHaveLength(43)
  expect((await post('copy', { challenge: first.challenge, confirmed: false })).status).toBe(403)
  expect(clipboard).toEqual([])
  const expiring = (await post('prepare', {})).data
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(Date.now() + 61_000)
    expect((await post('copy', { challenge: expiring.challenge, confirmed: true })).status).toBe(403)
  } finally { vi.useRealTimers() }
  const secondLogin = await fetch(origin + '/console-api/login', {
    method: 'POST', headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ ...initial, password: change.newPassword }),
  })
  const secondHeaders = { ...copyHeaders, cookie: secondLogin.headers.get('set-cookie')!.split(';')[0],
    'x-gemux-csrf': (await secondLogin.json()).csrf }
  const { challenge } = (await post('prepare', {})).data
  const confirm = { challenge, confirmed: true }
  expect((await post('copy', confirm, secondHeaders)).status).toBe(403)
  expect(clipboard).toEqual([])
  const copies = await Promise.all([post('copy', confirm), post('copy', confirm)])
  expect(copies.map(c => c.status).sort()).toEqual([200, 403])
  expect(copies.find(c => c.status === 200)?.data).toEqual({ copied: true })
  expect(clipboard).toEqual(['https://stable.example.test/mcp/' + env.GEMUX_MCP_SECRET])
  const attempt = (await post('prepare', {})).data
  expect((await post('copy', { challenge: attempt.challenge, confirmed: true })).data).toEqual({ copied: false })
  const stale = (await post('prepare', {})).data
  await writeFile(yaml, source)
  expect(await config.reload()).toBe(true)
  expect((await post('copy', { challenge: stale.challenge, confirmed: true })).status).toBe(409)
  expect((await post('prepare', {})).status).toBe(409)
  expect((await direct(target)).status).toBe(409)
  expect(clipboard).toHaveLength(2)
  expect((await fetch(origin + '/console-api/config', { headers: { cookie } })).status).toBe(200)
  expect((await fetch(origin + '/api/health', { headers: { cookie } })).status).toBe(401)
  expect((await fetch(listeners.northUrl, { method: 'POST', headers: { cookie } })).status).toBe(401)
  expect((await fetch(listeners.southUrl, { method: 'POST', headers: { cookie } })).status).toBe(401)
  for (const header of ['x-forwarded-for', 'cf-connecting-ip', 'x-real-ip', 'forwarded', 'x-proxyuser-ip']) {
    expect((await fetch(origin + '/console-api/session', { headers: { cookie, [header]: '' } })).status).toBe(403)
  }
})

it('lets the developer machine approve only the selected first-login browser without sharing its owner secret', async t => {
  const { approveSetup } = await import('../src/control-web/credentials.js')
  const { origin, stateDir, signIn, api } = await fixture(t)
  const one = await authorization(await signIn(initial))
  const other = await authorization(await signIn(initial))
  const port = Number(new URL(origin).port)
  await expect(approveSetup(stateDir, 'invalid', port)).rejects.toThrow()
  await approveSetup(stateDir, one.state.setupId, port)
  expect((await signIn(change, other.headers)).status).toBe(409)
  expect((await fetch(api + '/private', { headers: one.headers })).status).toBe(401)
  expect((await signIn(change, one.headers)).status).toBe(200)
  await expect(approveSetup(stateDir, other.state.setupId, port)).rejects.toThrow()
})
