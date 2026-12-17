import { randomBytes } from 'node:crypto'
import { lookup } from 'node:dns'
import https from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { privateOrigin, type Config } from '../config/schema.js'
import { connectorOrigin } from '../control-web/connector.js'
import { tailscaleStatus } from '../hosts/tailscale.js'

export type TunnelStatus = 'unconfigured' | 'unknown' | 'checking' | 'timeout' | 'online' | 'failed'
export const probeTimeoutMs = 6_000

type Probe = (url: URL, signal: AbortSignal) => Promise<boolean>
type Target = Pick<Config, 'bridge' | 'tunnel'> & Partial<Pick<Config, 'server'>>

// The console cannot choose a target. Reject private, link-local and
// special-use addresses at connection time, without a second DNS lookup.
const excluded = new BlockList()
for (const [base, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) excluded.addSubnet(base, bits)
const publicV6 = new BlockList()
publicV6.addSubnet('2000::', 3, 'ipv6')
for (const [base, bits] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) excluded.addSubnet(base, bits, 'ipv6')

const fakeIP = new BlockList()
fakeIP.addSubnet('198.18.0.0', 15)

function publicLookup(funnelPort: number | undefined, signal: AbortSignal): LookupFunction {
  return (host, options, callback) => lookup(host, { all: true }, async (err, addresses) => {
    if (err) return callback(err, '')
    const routes = addresses.filter(({ address, family }) => family === 4 ? !excluded.check(address) :
      family === 6 && publicV6.check(address, 'ipv6') && !excluded.check(address, 'ipv6'))
    // A router may synthesize a single benchmarking address for a public
    // hostname. Accept that answer only for our own verified TLS forward.
    // Never re-resolve it or treat a MagicDNS / private address as public.
    if (!routes.length && funnelPort && addresses.length === 1 && addresses[0].family === 4 &&
        fakeIP.check(addresses[0].address) && !signal.aborted) {
      const local = await tailscaleStatus({mcpPort: funnelPort}).catch(() => undefined)
      if (local?.state === 'online' && local.dnsName === host && local.funnel === true &&
          !local.funnelConflict && (local.mcpPort ?? 8787) === funnelPort && !signal.aborted) routes.push(addresses[0])
    }
    if (!routes.length) return callback(new Error('NO_PUBLIC_ROUTE'), '')
    if (options.all) return callback(null, routes)
    callback(null, routes[0].address, routes[0].family)
  })
}

// Node's HTTPS client does not follow redirects. Do not inherit cookies,
// credentials, application headers, an agent or an existing connection.
const probe = (url: URL, signal: AbortSignal, funnelPort?: number) => new Promise<boolean>((resolve, reject) => {
  const req = https.get(url, {
    agent: false, signal, lookup: publicLookup(funnelPort, signal), rejectUnauthorized: true,
    headers: { 'Cache-Control': 'no-store' },
  }, response => {
    // A proxy may change framing. Require a complete, empty denial and
    // discard any unexpected response at the first byte.
    response.once('end', () => resolve(response.complete && response.statusCode === 404))
    response.once('close', () => resolve(false))
    response.once('error', () => resolve(false))
    response.once('data', () => { resolve(false); response.destroy() })
  })
  req.once('error', reject)
})

export class TunnelHealth {
  readonly #site?: string
  readonly #abort = new AbortController()
  #pending?: { path: string, observed: boolean }
  #request?: Promise<void>
  #result: TunnelStatus = 'unknown'
  #checkedAt = -Infinity

  readonly #send: Probe

  constructor(config: Target, send?: Probe) {
    const site = connectorOrigin(config)
    const funnelPort = config.server?.public_host === '127.0.0.1' && config.tunnel.mode === 'off' &&
      site && privateOrigin.safeParse(site + ':8443').success ? config.server.public_port : undefined
    this.#send = send ?? ((url, signal) => probe(url, signal, funnelPort))
    if (!site) return
    const host = new URL(site).hostname
    // IP literals bypass Node's lookup hook. A public TLS name is required.
    if (isIP(host) || host.startsWith('[') || !host.includes('.') ||
        /\.(?:local|localhost|internal|home\.arpa)\.?$/.test(host)) return
    this.#site = site
  }

  get status(): TunnelStatus {
    if (!this.#site || this.#abort.signal.aborted) return 'failed'
    if (this.#request) return 'checking'
    return performance.now() - this.#checkedAt < this.#ttl ? this.#result : 'unknown'
  }

  get #ttl() { return this.#result === 'online' ? 60_000 : 30_000 }

  get online() { return this.status === 'online' }

  // Called only on the raw rejection path. An ordinary public 404 does not
  // establish that the request reached this instance, even on the right domain.
  observe(path: string | undefined) {
    if (this.#pending && this.#pending.path === path) this.#pending.observed = true
  }

  async check(manual = false) {
    if (!this.#site || this.#abort.signal.aborted) return
    if (this.#request) return this.#request
    if (!manual && performance.now() - this.#checkedAt < this.#ttl) return
    const path = '/mcp/' + randomBytes(32).toString('hex')
    const attempt = this.#pending = { path, observed: false }
    const signal = AbortSignal.any([this.#abort.signal, AbortSignal.timeout(probeTimeoutMs)])
    this.#request = this.#send(new URL(path, this.#site), signal)
      .then(ok => {
        this.#result = signal.aborted ? 'timeout' : ok && attempt.observed ? 'online' : 'failed'
      }, error => {
        this.#result = signal.aborted || error?.code === 'ETIMEDOUT' ? 'timeout' :
          ['ECONNRESET', 'EAI_AGAIN'].includes(error?.code) ? 'unknown' : 'failed'
      })
      .finally(() => {
        this.#checkedAt = performance.now()
        this.#pending = undefined
        this.#request = undefined
      })
    return this.#request
  }

  close() { this.#abort.abort() }
}
