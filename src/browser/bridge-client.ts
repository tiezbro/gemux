import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { problem } from '../config/schema.js'
import type { Wake } from './dispatcher.js'
import type { ResolvedWebPreferences } from './preferences.js'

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
  /** The local end of the dedicated, authenticated SSH forward. */
  url: string
}

/** One instance per trusted browser host. Never expose this object to page code. */
export class BridgeClient {
  readonly #channel = nonce()
  readonly #key: string
  readonly #url: string

  constructor({ token, url }: BridgeClientOptions) {
    validateKey(token)
    if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/?$/.test(url) || !URL.canParse(url)) {
      throw problem('INVALID_BRIDGE_URL')
    }
    this.#url = new URL('/bridge', url).href
    this.#key = token
  }

  async #rpc<T>(op: string, job?: BridgeJob, extra?: object): Promise<T> {
    const clientNonce = nonce()
    const challenge = await fetch(this.#url, {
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
    if (op === 'active' && challenge.headers.get('x-gemux-page-settled') !== '1' && extra) {
      const { settled: _, ...legacy } = extra as { settled?: boolean }
      extra = legacy
    }
    const body = JSON.stringify({
      op, channel: this.#channel, stage_id: job?.stage_id, binding_id: job?.binding_id, ...extra,
    })
    const response = await fetch(this.#url, {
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

  /** Poll even during model generation to maintain exclusive host ownership. */
  poll(tabLimit?: number) { return this.#rpc<BridgeJob | null>('poll', undefined, { tabLimit }) }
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
