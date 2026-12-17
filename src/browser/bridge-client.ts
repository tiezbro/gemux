import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { request } from 'node:https'
import { privateOrigin, problem } from '../config/schema.js'
import { copySealedConnector, type ConnectorRequest } from '../hosts/connector-claim.js'
import { privateHosts } from '../hosts/host-pair.js'
import type { Wake } from './dispatcher.js'
import type { ResolvedWebPreferences } from './preferences.js'

export const hostStates = ['ready','handback','unavailable','login','captcha','unusual_traffic','account_mismatch'] as const
export type HostState = typeof hostStates[number]
export const hostBlocks = ['PAGE_LOGIN', 'PAGE_CAPTCHA', 'PAGE_UNUSUAL_TRAFFIC', 'EGO_SPACE_MISSING', 'EGO_SPACE_NOT_OWNED'] as const
export type HostBlock = typeof hostBlocks[number]

export type BridgeJob = Omit<Wake, 'executor' | 'stage_id'> & {
  stage_id: string
  chatId?: string
  maxTabs?: number
  boundMode?: 'task'
  preferences: ResolvedWebPreferences
  appMention: string
}
type ClipboardDelivery = { clipboard:string; id:string; until:number }
export interface BridgeReply {
  isError: boolean
  structuredContent: Record<string, unknown>
}
export interface BridgeArm {
  attachments?: Array<{ name: string; mimeType: string; base64: string }>
}

export function validateKey(key: string) {
  if (!/^[\x21-\x7e]{32,4096}$/.test(key)) throw problem('INVALID_BRIDGE_TOKEN')
}

export function nonce() { return randomBytes(32).toString('hex') }

// Domain separation prevents reflecting the host challenge, an answer, or a
// transport proof back as a signed request. Nonces are never used as secrets.
export function sign(key: string, domain: string, body: string | Buffer) {
  return createHmac('sha256', key).update(domain).update('\n').update(body).digest('hex')
}

export function validMac(expected: string, actual: unknown) {
  return typeof actual === 'string' && /^[a-f0-9]{64}$/.test(actual) &&
    timingSafeEqual(Buffer.from(expected), Buffer.from(actual))
}

export interface BridgeClientOptions {
  /** Host-only secret. Keep it out of the browser process, page and MCP protocol. */
  token: string
  /** A separate, explicitly opted-in Tailscale Serve endpoint. */
  remote?: boolean
  /** Required for remote clients. Persisted by the approved pairing flow. */
  nodeId?: string
  url: string
}

type Send = (url: string, options: {
  method?: 'POST'; headers: Record<string, string>; signal: AbortSignal; redirect: 'error'; body?: string
}) => Promise<Pick<Response, 'ok' | 'headers' | 'text'>>

// Resolve once for the whole challenge and reply. Dial the local Tailscale
// client's IP directly, retaining the pinned name for TLS and Serve routing.
async function privateTransport(origin: string, nodeId: string): Promise<Send> {
  const hosts = (await privateHosts()).filter(host => host.origin === origin || host.nodeId === nodeId)
  if (!hosts.length) throw problem('HOST_UNREACHABLE')
  if (hosts.length !== 1 || hosts[0].origin !== origin || hosts[0].nodeId !== nodeId) throw problem('DEVICE_MISMATCH')
  const { ip } = hosts[0]
  return async (url, { method = 'GET', headers, body, signal }) => {
    const { host, hostname, pathname } = new URL(url)
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({
        agent: false, hostname: ip, servername: hostname, rejectUnauthorized: true,
        port: 8443, path: pathname, method, signal,
        headers: { ...headers, host, ...(body && { 'content-length': Buffer.byteLength(body) }) },
      }, resolve)
      req.on('error', () => reject(problem('HOST_UNREACHABLE')))
      req.end(body)
    })
    // A signed application refusal uses 403. Never follow a redirect.
    if (res.statusCode !== 200 && res.statusCode !== 403) {
      res.destroy()
      throw problem('BRIDGE_AUTH')
    }
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const chunk of res) {
      bytes += chunk.length
      if (bytes > (body ? 16 * 1024 * 1024 : 64)) throw problem('BRIDGE_AUTH')
      chunks.push(chunk)
    }
    if (!res.complete) throw problem('HOST_UNREACHABLE')
    const fields = new Headers()
    for (const [key, value] of Object.entries(res.headers)) {
      if (key.startsWith('x-gemux-') && typeof value === 'string') fields.set(key, value)
    }
    return { ok: res.statusCode === 200, headers: fields, text: async () => Buffer.concat(chunks).toString('utf8') }
  }
}

/** One instance per trusted browser host. Never expose this object to page code. */
export class BridgeClient {
  readonly #channel = nonce()
  readonly #key: string
  readonly #url: string
  readonly #peer?: { origin: string; nodeId: string }
  #route?: { until: number; send: Promise<Send> }

  constructor({ token, url, remote, nodeId }: BridgeClientOptions) {
    validateKey(token)
    if (remote ? !privateOrigin.safeParse(url).success : !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/?$/.test(url) || !URL.canParse(url)) {
      throw problem('INVALID_BRIDGE_URL')
    }
    if (remote) {
      if (typeof nodeId !== 'string' || !/^[a-f0-9]{64}$/.test(nodeId)) throw problem('DEVICE_MISMATCH')
      this.#peer = { origin: url, nodeId }
    }
    this.#url = new URL('/bridge', url).href
    this.#key = token
  }

  async #rpc<T>(op: string, job?: BridgeJob, extra?: object): Promise<T> {
    if (!this.#peer) return this.#exchange<T>(fetch, op, job, extra)
    // Coalesce status checks for concurrent pages. A failed exchange forces
    // fresh discovery on the next operation, never a replay of this one.
    const now = performance.now()
    if (!this.#route || now >= this.#route.until) {
      this.#route = { until: now + 5000, send: privateTransport(this.#peer.origin, this.#peer.nodeId) }
    }
    const route = this.#route
    try {
      return await this.#exchange<T>(await route.send, op, job, extra)
    } catch (error) {
      if (route === this.#route) this.#route = undefined
      throw error
    }
  }

  async #exchange<T>(send: Send, op: string, job?: BridgeJob, extra?: object): Promise<T> {
    const clientNonce = nonce()
    const challenge = await send(this.#url, {
      headers: { 'x-gemux-client': clientNonce, 'x-gemux-auth': sign(this.#key, 'hello', clientNonce) },
      redirect: 'error', signal: AbortSignal.timeout(10_000),
    })
    if (!challenge.ok) throw problem('BRIDGE_AUTH')
    const ticket = await challenge.text()
    if (!/^[a-f0-9]{64}$/.test(ticket) ||
        !validMac(sign(this.#key, 'challenge:' + clientNonce, ticket), challenge.headers.get('x-gemux-auth'))) {
      throw problem('BRIDGE_AUTH')
    }
    // An older peer validates an exact poll shape. Do not retry a poll that may have consumed a wake.
    if (op === 'poll' && challenge.headers.get('x-gemux-tab-limit') !== '1') extra = undefined
    if (op === 'poll' && extra && challenge.headers.get('x-gemux-clipboard') !== '1') {
      const { clipboard: _, ...legacy } = extra as { clipboard?: boolean }
      extra = legacy
    }
    if (op === 'active' && challenge.headers.get('x-gemux-page-settled') !== '1' && extra) {
      const { settled: _, ...legacy } = extra as { settled?: boolean }
      extra = legacy
    }
    const body = JSON.stringify({
      op, channel: this.#channel, stage_id: job?.stage_id, binding_id: job?.binding_id, ...extra,
    })
    const response = await send(this.#url, {
      method: 'POST', redirect: 'error', body, headers: {
        'content-type': 'application/json', 'x-gemux-nonce': ticket,
        'x-gemux-auth': sign(this.#key, 'request:' + ticket, body),
      },
      signal: AbortSignal.timeout(15_000),
    })
    const raw = await response.text()
    if (!validMac(sign(this.#key, 'reply:' + ticket, raw), response.headers.get('x-gemux-auth'))) {
      throw problem('BRIDGE_AUTH')
    }
    const reply = JSON.parse(raw)
    if (!response.ok || reply.code) throw problem(reply.code ?? 'BRIDGE_ERROR')
    return reply.value
  }

  #request?: ConnectorRequest

  async requestConnector() {
    if (!this.#peer) throw problem('FORBIDDEN')
    const result = await this.#rpc<ConnectorRequest>('connector-request')
    if (!result || typeof result.id !== 'string' || !/^[a-f0-9]{24}$/.test(result.id) ||
        typeof result.device !== 'string' || !/^[a-f0-9]{16}$/.test(result.device) ||
        !Number.isSafeInteger(result.until)) throw problem('INVALID_CONNECTOR')
    this.#request = { id: result.id, device: result.device, until: result.until }
    return { ...this.#request }
  }

  async copyConnector() {
    const claim = this.#request
    if (!this.#peer || !claim || claim.until <= Date.now()) throw problem('CONNECTOR_EXPIRED')
    this.#request = undefined
    const data = await this.#rpc<string | null>('connector-claim',undefined,{id:claim.id})
    if (claim.until <= Date.now()) throw problem('CONNECTOR_EXPIRED')
    if (data === null) {
      this.#request = claim
      return false
    }
    await copySealedConnector(data,this.#key,this.#channel,claim.id)
    return true
  }

  /** Poll even during model generation to maintain exclusive host ownership. */
  async poll(tabLimit?: number, acceptCopy = false): Promise<BridgeJob | null> {
    const clipboard = !!this.#peer && acceptCopy
    const result = await this.#rpc<BridgeJob | null | ClipboardDelivery>(
      'poll', undefined, { tabLimit, clipboard:clipboard || undefined })
    if (!result || !('clipboard' in result)) return result
    if (!clipboard) throw problem('CONNECTOR_EXPIRED')
    await this.#receiveClipboard(result)
    return null
  }

  async bindAccount(account: string): Promise<void> {
    if (!this.#peer || !/^[a-f0-9]{64}$/.test(account)) throw problem('DEVICE_MISMATCH')
    const result = await this.#rpc<{bound:boolean}>('bind-account',undefined,{account})
    if (result?.bound !== true) throw problem('DEVICE_MISMATCH')
  }

  /** Device presence never claims a job or accepts a clipboard delivery. */
  async heartbeat(state: HostState, details: {
    browserVersion?: string; spaceName?: string; accountVerifiedAt?: number
  } = {}): Promise<void> {
    if (!hostStates.includes(state)) throw problem('INVALID_REQUEST')
    try {
      const {browserVersion,spaceName,accountVerifiedAt} = details
      await this.#rpc<void>('heartbeat', undefined, { state,browserVersion,spaceName,accountVerifiedAt })
    } catch (error) {
      // Only an authenticated legacy refusal allows a downgrade. Old servers
      // use polls for readiness; while paused send a non-claiming notice.
      if ((error as {code?:string})?.code !== 'INVALID_REQUEST') throw error
      if (state === 'ready') return
      const legacy: Record<Exclude<HostState,'ready'>,HostBlock> = {
        handback:'EGO_SPACE_NOT_OWNED', unavailable:'EGO_SPACE_MISSING',
        login:'PAGE_LOGIN', captcha:'PAGE_CAPTCHA', unusual_traffic:'PAGE_UNUSUAL_TRAFFIC',
        account_mismatch:'PAGE_LOGIN',
      }
      await this.blocked(legacy[state])
    }
  }

  async #receiveClipboard(result: ClipboardDelivery) {
    if (!/^[a-f0-9]{24}$/.test(result.id) || !Number.isSafeInteger(result.until) ||
        result.until <= Date.now()) throw problem('CONNECTOR_EXPIRED')
    const copied = await copySealedConnector(result.clipboard,this.#key,this.#channel,result.id).then(()=>true,()=>false)
    await this.#rpc('clipboard-result',undefined,{id:result.id,copied})
  }
  blocked(reason: HostBlock) { return this.#rpc<void>('blocked', undefined, { reason }) }
  arm(job: BridgeJob, pageId: string) { return this.#rpc<BridgeArm>('arm', job, { pageId }) }
  archived(bindingIds: string[], tabs?: number) {
    return this.#rpc<string[]>('archived', undefined, { bindingIds, tabs })
  }
  confirm(job: BridgeJob, pageId: string, chatId: string, mode?: 'task') {
    return this.#rpc<void>('confirm', job, { pageId, chatId, mode })
  }
  active(job: BridgeJob, pageId: string, chatId?: string, settled?: boolean) {
    return this.#rpc<boolean>('active', job, { pageId, chatId, settled: settled || undefined })
  }
  fail(job: BridgeJob, reason: string) {
    return this.#rpc<void>('fail', job, { reason })
  }
}
