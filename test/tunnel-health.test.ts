import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import https, { type RequestOptions } from 'node:https'
import type { IncomingMessage } from 'node:http'
import type { LookupFunction } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi, type TestContext } from 'vitest'
import { ConfigManager } from '../src/config/manager.js'
import { Engine, type JobData, type TurnData } from '../src/core/engine.js'
import { startConsole } from '../src/control-web/index.js'
import { deploymentReport } from '../src/hosts/report.js'
import { TunnelHealth } from '../src/control/tunnel-health.js'
import { listenMcp } from '../src/mcp/server.js'
import { Store } from '../src/store/repositories.js'
import type { TunnelProcess } from '../src/hosts/cloudflared.js'

const site = 'https://connector.example.test'
const fields = { SOUTH: 'a'.repeat(64), ADMIN: 'b'.repeat(40) }

// Only the third-party edge is substituted. Use the real HTTP listeners, login,
// public connector rejection path and console diagnostics on ephemeral ports.
async function setup(t: TestContext, send?: (url: URL, signal: AbortSignal) => Promise<boolean>,
  processState?: () => TunnelProcess) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gemux-health-')))
  t.onTestFinished(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'gemux.yaml')
  const stateDir = join(root, 'state')
  await mkdir(join(root, 'sample'))
  await writeFile(path, JSON.stringify({
    server: { mcp_secret: '${SOUTH}', admin_token: '${ADMIN}' },
    bridge: { port: 8791, public_origin: site },
    tunnel: processState && { mode: 'cloudflared', token: '${TUNNEL}', public_url: site },
    upstream_agents: [], workspaces: { sample: { root: './sample' } },
  }))
  const config = await ConfigManager.open(path, { env: { ...fields, TUNNEL: 'x'.repeat(40) }, stateDir })
  const store = new Store<JobData, TurnData>(stateDir)
  const engine = new Engine({ config, store })
  const tunnel = new TunnelHealth(config.current, send)
  t.onTestFinished(async () => {
    tunnel.close()
    await engine.close()
    store.close()
    config.close()
  })
  const web = await startConsole({ config, store, engine, stateDir, tunnel,
    runtime: () => ({ tunnelProcess: processState?.() }) })
  t.onTestFinished(web.close)
  const bound = await listenMcp({
    config: () => config.current, host: engine, console: web, testLoopback: true, tunnel,
  })
  t.onTestFinished(bound.close)
  const origin = new URL(bound.northUrl).origin
  const api = origin + '/console-api/'
  const start = await fetch(api + 'login', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: (await readFile(join(stateDir, 'console-login'), 'utf8')).trim() }),
  })
  const login = await fetch(api + 'login', {
    method: 'POST', headers: { origin, 'content-type': 'application/json',
      cookie: start.headers.get('set-cookie')!.split(';')[0], 'x-gemux-csrf': (await start.json()).csrf },
    body: JSON.stringify({ action: 'change-password', newPassword: crypto.randomUUID() }),
  })
  expect(login.status).toBe(200)
  const cookie = login.headers.get('set-cookie')!.split(';')[0]
  const read = async (endpoint: string) => (await fetch(api + endpoint, { headers: { cookie } })).json()
  const check = async () => (await read('diagnostics')).checks.find((row: { id: string }) => row.id === 'tunnel')
  return { api, check, read,
    report: () => deploymentReport(config.current, stateDir, Number(new URL(origin).port)),
    overview: () => read('overview'), south: new URL(bound.southUrl).origin, tunnel }
}

it('refreshes a cold or expired report without an open dashboard, sharing the same probe across callers', async t => {
  vi.useFakeTimers({ toFake: ['performance'] })
  t.onTestFinished(() => { vi.useRealTimers() })
  const send = vi.fn(async (url: URL) => {
    const response = await fetch(f.south + url.pathname)
    return response.status === 404
  })
  const f = await setup(t, send)
  expect(await f.overview()).toMatchObject({ tunnelStatus: 'unknown' })
  expect(send).not.toHaveBeenCalled()
  const online = { tunnel: true, tunnelStatus: 'online' }
  expect(await f.report()).toMatchObject({ ...online, daemon: 'online' })
  vi.advanceTimersByTime(59_999)
  expect(await f.read('deployment')).toMatchObject(online)
  expect(send).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(1)
  expect(await f.overview()).toMatchObject({ tunnelStatus: 'unknown' })
  const [web, cli] = await Promise.all([f.read('deployment'), f.report()])
  expect(web).toMatchObject(online)
  expect(cli).toMatchObject(online)
  expect(send).toHaveBeenCalledTimes(2)
})

it('keeps the signed report online when the HTTPS deadline expires and recovers on manual check', async t => {
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  const timer = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => timeout(ms === 6000 ? 60 : ms))
  t.onTestFinished(() => { timer.mockRestore() })
  let slow = true
  const f = await setup(t, async (url, signal) => {
    f.tunnel.observe(url.pathname)
    if (slow) await once(signal, 'abort')
    return true
  })
  const result = await f.report()
  expect(result).toMatchObject({ daemon: 'online', tunnel: false, tunnelStatus: 'timeout' })
  expect(result).toHaveProperty('next', expect.not.arrayContaining(['check_https']))
  expect(result).toHaveProperty('topology.gemini', expect.arrayContaining([expect.objectContaining({id:'https',status:'off'})]))
  slow = false
  expect(await f.check()).toMatchObject({status:'ok'})
  expect(await f.report()).toMatchObject({tunnel:true, tunnelStatus:'online'})
})

it('verifies the configured external HTTPS route all the way back to this process without sending credentials', async t => {
  let sent: URL | undefined
  const f = await setup(t, async url => {
    sent = url
    const result = await fetch(f.south + url.pathname)
    return result.status === 404 && (await result.text()) === ''
  })
  expect((await fetch(f.api + 'diagnostics')).status).toBe(401)
  expect((await fetch(f.api + 'overview')).status).toBe(401)
  expect(sent).toBeUndefined()
  expect(await f.check()).toMatchObject({ status: 'ok', detail: expect.stringContaining(site) })
  expect(sent!.origin).toBe(site)
  expect(sent!.pathname).toMatch(/^\/mcp\/[a-f0-9]{64}$/)
  expect(sent!.href).not.toContain(fields.SOUTH)
  expect(JSON.stringify(await f.overview())).not.toContain(sent!.pathname)
  expect(await f.overview()).toMatchObject({ tunnel: true, tasks: [] })
})

it('uses strict HTTPS for one unauthenticated GET and refuses redirects even after the south server saw a probe', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gemux-probe-'))
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const pem = join(dir, 'cert.pem'), key = join(dir, 'key.pem')
  execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-keyout', key,
    '-out', pem, '-subj', '/CN=connector.example.test', '-days', '1'], { stdio: 'ignore' })
  const ca = await readFile(pem)
  const requests: IncomingMessage[] = []
  let trusted = true, redirect = false, body = '', target: string
  const edge = https.createServer({ cert: ca, key: await readFile(key) }, async (req, res) => {
    requests.push(req)
    const local = await fetch(target + req.url)
    if (redirect) res.writeHead(302, { Location: '/next' }).end()
    else res.writeHead(local.status, { 'Transfer-Encoding': 'chunked' }).end(body)
  })
  edge.listen(0, '127.0.0.1')
  await once(edge, 'listening')
  t.onTestFinished(() => { edge.close() })
  const addr = edge.address()
  if (typeof addr !== 'object' || !addr) throw Error('missing TLS test address')
  const send = https.get
  // Test-only routing to the local TLS fixture, retaining SNI / name checks.
  const intercept = vi.spyOn(https, 'get').mockImplementation(((url: URL, options: RequestOptions,
    receive: (res: IncomingMessage) => void) => {
    return send(url, { ...options, port: addr.port, ca: trusted ? ca : undefined, family: 4,
      lookup: (_h, _o, cb) => cb(null, '127.0.0.1', 4) }, receive)
  }) as typeof https.get)
  t.onTestFinished(() => { intercept.mockRestore() })
  const f = await setup(t)
  target = f.south
  expect(await f.check()).toMatchObject({ status: 'ok' })
  expect(requests).toHaveLength(1)
  expect(requests[0].method).toBe('GET')
  expect(Object.keys(requests[0].headers).sort()).toEqual(['cache-control', 'connection', 'host'])
  trusted = false
  const other = await setup(t)
  target = other.south
  expect(await other.check()).toMatchObject({ status: 'blocked' })
  expect(requests).toHaveLength(1)
  trusted = true
  redirect = true
  const redirected = await setup(t)
  target = redirected.south
  expect(await redirected.check()).toMatchObject({ status: 'blocked' })
  expect(requests).toHaveLength(2)
  redirect = false
  body = 'custom edge error page'
  const altered = await setup(t)
  target = altered.south
  expect(await altered.check()).toMatchObject({ status: 'blocked' })
  expect(requests).toHaveLength(3)
})

it('never contacts an unconfigured, conflicting, cleartext or local target', async () => {
  const send = vi.fn(async () => true)
  const off = { mode: 'off' as const }
  const health = [
    new TunnelHealth({ tunnel: off }, send),
    new TunnelHealth({ bridge: { port: 8791, public_origin: site },
      tunnel: { ...off, public_url: 'https://other.example.test' } }, send),
    ...['http://unsafe.example.test', 'https://127.0.0.1', 'https://[::1]', 'https://localhost',
      'https://169.254.169.254', 'https://192.168.1.1', 'https://10.1.1.1', 'https://name.local']
      .map(public_url => new TunnelHealth({ tunnel: { ...off, public_url } }, send)),
  ]
  for (const check of health) {
    await check.check(true)
    expect(check.online).toBe(false)
  }
  expect(send).not.toHaveBeenCalled()
})

it('distinguishes the right process from an edge 404, an old path or a different south listener', async t => {
  let sent = ''
  const other = await setup(t, async () => true)
  const f = await setup(t, async url => {
    sent = url.pathname
    const status = await fetch(other.south + sent)
    return status.status === 404
  })
  expect(await f.check()).toMatchObject({ status: 'blocked' })
  expect(await f.report()).toMatchObject({tunnelStatus:'failed', tunnel:false, next:expect.arrayContaining(['check_https'])})
  expect((await fetch(f.south + sent)).status).toBe(404)
  expect(await f.overview()).toMatchObject({ tunnel: false })
  expect(await other.check()).toMatchObject({ status: 'blocked' })
})

it('deduplicates checks, keeps the UI responsive, expires old positives and ignores replay on refresh', async t => {
  vi.useFakeTimers({ toFake: ['performance'] })
  t.onTestFinished(() => { vi.useRealTimers() })
  let unlock!: () => void
  const waiting = new Promise<void>(resolve => { unlock = resolve })
  const paths: string[] = []
  const f = await setup(t, async url => {
    paths.push(url.pathname)
    await waiting
    const res = await fetch(f.south + paths[0])
    return res.status === 404
  })
  await f.read('hosts')
  expect(await f.overview()).toMatchObject({ tunnel: false, tunnelStatus: 'checking' })
  unlock()
  expect(await Promise.all([f.check(), f.check()])).toMatchObject([{ status: 'ok' }, { status: 'ok' }])
  expect(paths).toHaveLength(1)
  vi.advanceTimersByTime(61_000)
  expect(f.tunnel.online).toBe(false)
  expect(await f.check()).toMatchObject({ status: 'blocked' })
  expect(paths).toHaveLength(2)
  expect(paths[1]).not.toBe(paths[0])
})

it('aborts pending checks on shutdown without turning a late callback into a success', async t => {
  const f = await setup(t, async (url, signal) => {
    f.tunnel.observe(url.pathname)
    await once(signal, 'abort')
    return true
  })
  expect(await f.overview()).toMatchObject({ tunnel: false })
  await f.read('hosts')
  f.tunnel.close()
  expect(await f.check()).toMatchObject({ status: 'blocked' })
  expect(f.tunnel.online).toBe(false)
})

it('reports a failed managed process even while a previous route check remains fresh', async t => {
  let status: TunnelProcess = 'running'
  const f = await setup(t, async url => {
    const response = await fetch(f.south + url.pathname)
    return response.status === 404
  }, () => status)
  expect(await f.check()).toMatchObject({ status: 'ok' })
  status = 'exited'
  expect(await f.overview()).toMatchObject({ tunnel: false, tunnelProcess: 'exited' })
  expect(await f.check()).toMatchObject({ status: 'blocked', detail: expect.stringContaining('进程已退出') })
  status = 'missing'
  expect(await f.check()).toMatchObject({ status: 'blocked', detail: expect.stringContaining('未找到') })
  expect(JSON.stringify(await f.overview())).not.toContain('x'.repeat(40))
})

it('filters non-public DNS answers at connection time and does not reuse pooled sockets', async t => {
  let route: LookupFunction | undefined
  const transport = vi.spyOn(https, 'get').mockImplementation(((_url: URL, options: RequestOptions) => {
    route = options.lookup
    throw Error('stop before connecting')
  }) as typeof https.get)
  t.onTestFinished(() => { transport.mockRestore() })
  const f = await setup(t)
  expect(await f.check()).toMatchObject({ status: 'blocked' })
  expect(transport.mock.calls[0][1]).toMatchObject({ agent: false, rejectUnauthorized: true })
  expect(route).toBeDefined()
  // Numeric input to dns.lookup is resolved entirely in process.
  const permitted = (address: string) => new Promise(resolve => {
    route!(address, { all: true }, (err, answer) => resolve(!err && Array.isArray(answer) && answer[0]?.address === address))
  })
  for (const address of ['127.0.0.1', '169.254.169.254', '10.1.1.1', '192.168.1.7', '100.64.1.1',
    '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1', '2001:db8::1']) {
    expect(await permitted(address)).toBe(false)
  }
  expect(await permitted('1.1.1.1')).toBe(true)
  expect(await permitted('2606:4700:4700::1111')).toBe(true)
})

it('bounds a slow connection check without classifying timeout as a broken route', async t => {
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  const timer = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => timeout(ms === 6000 ? 50 : ms))
  t.onTestFinished(() => { timer.mockRestore() })
  const f = await setup(t, async (url, signal) => {
    f.tunnel.observe(url.pathname)
    await once(signal, 'abort')
    return true
  })
  expect(await f.overview()).toMatchObject({ tunnel: false })
  expect(await f.check()).toMatchObject({ status: 'off', detail: expect.stringContaining('超时') })
  expect(timer).toHaveBeenCalledWith(6000)
})
