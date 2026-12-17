import { z } from 'zod'
import { isTaskOption } from './preferences.js'
import { problem, type Workspace } from '../config/schema.js'
import { toolError } from '../mcp/results.js'
import { fixedChecks, type HostCheck } from '../gatekeeper/host-check.js'
import type { TurnDispatcher, Wake, WebContext } from './dispatcher.js'
import type { PageStore } from './pages.js'
import { hostStates, hostBlocks, type HostBlock, type BridgeJob, type BridgeReply } from './bridge-client.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HostPairs } from './host-pairs.js'
import type { ConnectorClaim } from '../hosts/connector-claim.js'
import { authenticatedHost, listenHost } from './bridge-http.js'

type EventKind = 'armed' | 'confirmed' | 'lost' | 'retired' | 'refused'
type Event = Pick<BridgeJob, 'stage_id' | 'binding_id' | 'delegation_id'> &
  { kind: EventKind; pageId?: string; chatId?: string }
interface ToolEvent {
  wake: BridgeJob
  pageId: string
  chatId: string
  tool: string
  args: Record<string, unknown>
  result: BridgeReply
}

export interface HostBridgeOptions {
  token: string
  maxTabs?: number
  capacity?: number
  checks?: readonly HostCheck[]
  pairs?: HostPairs
  onConnect?: () => void
  /** Private operational callbacks. Never forward IDs, page text or raw arguments to logs. */
  allowTool?: (event: Omit<ToolEvent, 'result'>) => boolean
  onTool?: (event: ToolEvent) => 'disconnect' | void | Promise<'disconnect' | void>
  onEvent?: (event: Event) => void
}

const host = { channel: z.string().regex(/^[a-f0-9]{64}$/) }
const stage = { ...host, stage_id: z.string().min(1).max(128), binding_id: z.string().min(1).max(128) }
const page = { ...stage, pageId: z.string().regex(/^[a-zA-Z0-9_.:-]{1,256}$/) }
const chat = { ...page, chatId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/) }
const heartbeat = z.strictObject({
  op: z.literal('heartbeat'), ...host, state: z.enum(hostStates),
  browserVersion: z.string().max(48).regex(/^\d+(\.\d+){1,5}$/).optional(),
  spaceName: z.string().min(1).max(100).regex(/^[^\x00-\x1f]+$/).optional(),
  accountVerifiedAt: z.int().positive().optional(),
})
const message = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('connector-request'), ...host }),
  z.strictObject({ op: z.literal('connector-claim'), ...host, id: z.string().regex(/^[a-f0-9]{24}$/) }),
  z.strictObject({ op:z.literal('clipboard-result'), ...host, id:z.string().regex(/^[a-f0-9]{24}$/), copied:z.boolean() }),
  z.strictObject({ op: z.literal('blocked'), ...host, reason: z.enum(hostBlocks) }),
  heartbeat,
  z.strictObject({ op: z.literal('bind-account'), ...host, account:z.string().regex(/^[a-f0-9]{64}$/) }),
  z.strictObject({ op: z.literal('poll'), ...host, clipboard:z.literal(true).optional(), tabLimit: z.int().min(1).max(4096).optional() }),
  z.strictObject({ op: z.literal('arm'), ...page }),
  z.strictObject({ op: z.literal('archived'), ...host, bindingIds: z.array(stage.binding_id).max(512), tabs: z.int().min(0).max(4096).optional() }),
  z.strictObject({ op: z.literal('confirm'), ...chat, mode: z.literal('task').optional() }),
  z.strictObject({ op: z.literal('active'), ...page, chatId: chat.chatId.optional(), settled: z.literal(true).optional() }),
  z.strictObject({ op: z.literal('fail'), ...stage, reason: z.string().max(64) }),
])

interface Flight {
  wake: Wake
  job: BridgeJob
  context: WebContext
  channel?: string
  pageId?: string
  chatId?: string
  receipt: Promise<void>
  settle: () => void
  busy: boolean
  lost: boolean
  claimStarted?: boolean
  reject: (error: Error) => void
  resolve: () => void
}

const lifetime = 20_000
const unsent = new Set(['PAGE_LOGIN', 'PAGE_APPROVAL', 'PAGE_DRAFT', 'PAGE_MISMATCH', 'PAGE_NOT_READY',
  'WEB_UNAVAILABLE', 'MODEL_UNAVAILABLE', 'ATTACHMENT_CHANGED', 'ATTACHMENT_FORBIDDEN', 'PAGE_CAPACITY'])

/**
 * VM side of the dedicated browser host channel. Only the paired process can
 * observe a wake. It reserves a concrete tab before sending, confirms the chat
 * from the sent message, and reports its lifecycle. Native tool invocations
 * travel separately through the original MCP request.
 */
export class HostBridge implements TurnDispatcher {
  private readonly live = new Map<string, Flight>()
  private readonly retired = new WeakSet<Wake>()
  private readonly pages: PageStore
  private readonly checks: ReturnType<typeof fixedChecks>
  readonly #key: string
  private readonly options: Omit<HostBridgeOptions, 'token'>
  private endpoint?: Awaited<ReturnType<typeof listenHost>>
  private channel?: string
  private seen = 0
  private managedTabs?: number
  private watch?: NodeJS.Timeout
  private hostLimit?: number
  private lastBlock?: HostBlock
  get blockReason() { return this.lastBlock }
  readonly nativeDelivery = true

  constructor({ token, pages, ...options }: HostBridgeOptions & { pages: PageStore }) {
    this.#key = token
    this.options = options
    this.pages = pages
    this.checks = fixedChecks(options.checks ?? [])
    for (const n of [options.capacity, options.maxTabs]) {
      if (n !== undefined && (!Number.isSafeInteger(n) || n < 1)) throw problem('INVALID_CAPACITY')
    }
  }

  private acceptsClipboard = false
  get copyChallenge() {
    const device = this.devices?.current
    if (this.connected && this.acceptsClipboard && this.channel && device && !device.local)
      return this.connector?.challenge(this.channel,device.id)
  }

  async copyConnector(device: string, challenge: string) {
    if (!this.channel || !this.connector || this.devices?.current?.id !== device || this.copyChallenge !== challenge)
      throw problem('CONNECTOR_UNAVAILABLE')
    return this.connector.copy(this.channel,device,challenge)
  }

  private connector?: ConnectorClaim
  attachConnector(connector: ConnectorClaim) { this.connector = connector }
  private readonly exchange = authenticatedHost((body,key) => this.request(body,key))

  get devices() { return this.options.pairs?.snapshot() }
  get lastHeartbeat() { return this.seen || undefined }

  changeDevice(input: unknown) {
    const pairs = this.options.pairs
    if (!pairs) throw problem('NO_REMOTE_HOST')
    const previous = this.devices?.current?.id
    const snapshot = pairs.change(input, () => !this.live.size)
    if (previous !== snapshot.current?.id) this.resetChannel()
    return snapshot
  }

  private resetChannel() {
    this.connector?.clear()
    this.seen = 0
    this.lastBlock = undefined
    this.expire()
  }

  /** Only mounted by the protected Serve gateway. No MCP or admin proxy. */
  async remote(req: IncomingMessage, res: ServerResponse, identity: string) {
    const pairs = this.options.pairs
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Type', 'application/json')
    try {
      if (!pairs || !identity || req.headers.origin || req.headers.referer) throw problem('FORBIDDEN')
      if (req.url === '/host/discover' && req.method === 'GET') {
        res.end(JSON.stringify({ service:'gemux', protocol:1, deferredAccount:true }))
        return
      }
      if (req.url === '/host/pair' && req.method === 'POST' && req.headers['content-type'] === 'application/json') {
        const bytes = Number(req.headers['content-length'])
        if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > 1024 || req.headers['transfer-encoding']) throw problem('INVALID_REQUEST')
        const parts: Buffer[] = []
        for await (const part of req) parts.push(part)
        const body = Buffer.concat(parts)
        if (body.length !== bytes) throw problem('INVALID_REQUEST')
        const before = pairs.keyFor(identity)
        const reply = pairs.offer(identity, JSON.parse(body.toString('utf8')), () => !this.live.size)
        if (before !== pairs.keyFor(identity)) this.resetChannel()
        res.end(JSON.stringify(reply))
        return
      }
      if (req.url === '/bridge' && (req.method === 'GET' || req.method === 'POST')) {
        await this.exchange(req,res,() => pairs.keyFor(identity))
        return
      }
    } catch (e) {
      if (res.headersSent) return void res.destroy()
      if (e instanceof Error && 'code' in e && e.code === 'STAGE_BUSY') {
        res.writeHead(503).end()
        return
      }
    }
    res.writeHead(403).end()
  }

  get hostTabLimit() { return this.connected ? this.hostLimit : undefined }
  private get tabLimit() {
    const configured = this.options.maxTabs
    return configured === undefined ? this.hostTabLimit : Math.min(configured, this.hostTabLimit ?? Infinity)
  }
  get capacity() { return Math.min(this.options.capacity ?? 6, this.tabLimit ?? Infinity) }
  get tabCount() { return this.connected ? this.managedTabs : undefined }
  get activeSlots() { return this.live.size }
  private presence?: z.infer<typeof heartbeat>
  private polledAt = 0
  get online() { return !!this.endpoint && !!this.channel && Date.now() - this.seen < lifetime }
  get state() { return this.online ? this.presence?.state ?? 'unknown' : 'offline' }
  get waitingForHandback() { return this.state === 'handback' }
  get connected() { return this.online && this.polledAt > 0 && Date.now() - this.polledAt < lifetime }
  get browserEvidence() {
    if (!this.presence || !this.online) return
    const { browserVersion, spaceName, accountVerifiedAt } = this.presence
    return { browserVersion, spaceName, accountVerifiedAt }
  }
  get url() { return this.endpoint?.url }

  async listen({ port }: { port: number }) {
    if (this.endpoint) throw problem('BRIDGE_IN_USE')
    const pairs = this.options.pairs
    this.endpoint = await listenHost(this.#key, port, body => this.request(body), () =>
      !pairs || pairs.acceptsLegacy ? this.#key : pairs.localKey)
    this.watch = setInterval(() => this.expire(), 1000)
    this.watch.unref()
    return this.endpoint.url
  }

  async close() {
    this.connector?.clear()
    clearInterval(this.watch)
    const endpoint = this.endpoint
    this.endpoint = undefined
    this.expire()
    await endpoint?.close()
  }

  async archive(key: string) { this.pages.save(key, { ...this.pages.load(key), archived: true }) }
  async unarchive(key: string) { this.pages.save(key, { ...this.pages.load(key), archived: false }) }

  verification(workspace: Workspace) {
    // A misconfigured host assertion must not fall through to a script.
    return this.checks(workspace) ?? (this.options.checks?.length ? null : undefined)
  }

  dispatch(wake: Wake, context?: WebContext) {
    const { stage_id, binding_id } = wake
    const prior = this.pages.load(binding_id)
    if (!stage_id || !context || this.live.has(stage_id) || !this.connected ||
        this.live.size >= this.capacity || prior?.pending || prior?.archived) {
      this.retired.add(wake)
      throw problem(prior?.pending ? 'PAGE_PENDING' : prior?.archived ? 'PAGE_ARCHIVED' :
        !this.connected ? 'NOT_CONNECTED' : 'PAGE_CAPACITY')
    }
    if (prior?.mode === 'chat' || !isTaskOption(context.preferences)) {
      this.retired.add(wake)
      throw problem('MODEL_UNAVAILABLE')
    }
    const job: BridgeJob = {
      binding_id, stage_id, turn_id: wake.turn_id, deadline: wake.deadline, role: wake.role,
      delegation_id: wake.delegation_id, chatId: prior?.chatId, boundMode: prior?.mode, preferences: context.preferences,
      appMention: context.appMention, maxTabs: this.tabLimit,
    }
    // Keep the dispatch promise alive to signal execution loss, including
    // after a write has committed but before the host receives its reply.
    return new Promise<void>((resolve, reject) => {
      let settle!: () => void
      const receipt = new Promise<void>(done => { settle = done })
      this.live.set(stage_id, { wake, job, context, resolve, reject, receipt, settle, lost: false, busy: false })
    })
  }

  private notify(flight: Flight, kind: EventKind) {
    const { stage_id, binding_id, delegation_id } = flight.job
    this.options.onEvent?.({ kind, stage_id, binding_id, delegation_id,
      pageId: flight.pageId, chatId: flight.chatId })
  }

  private lose(flight: Flight, reason: string, unclaimed = false) {
    if (flight.lost || !this.live.has(flight.job.stage_id)) return
    flight.lost = true
    flight.settle()
    // A page reserved without a send receipt must never be retried.
    const code = unclaimed ? 'NO_NATIVE_CLAIM' : flight.pageId && !flight.chatId ? 'SEND_UNCONFIRMED'
      : !flight.pageId && unsent.has(reason) ? reason : 'DISPATCH_FAILED'
    flight.reject(problem(code))
    this.notify(flight, 'lost')
  }

  private stopPolling() {
    this.polledAt = 0
    this.acceptsClipboard = false
    this.connector?.cancelResident()
    // Already assigned work retains its own deadline. A queued wake that
    // was never sent must not be picked up after control returns.
    for (const flight of this.live.values()) {
      if (!flight.channel) this.lose(flight, 'WEB_UNAVAILABLE')
    }
  }

  private expire() {
    if (!this.online && this.channel) {
      this.presence = undefined
      this.polledAt = 0
      this.channel = undefined
      this.managedTabs = undefined
      this.hostLimit = undefined
      this.acceptsClipboard = false
      this.connector?.cancelResident()
      for (const flight of this.live.values()) this.lose(flight, 'DISPATCH_FAILED')
    } else if (this.polledAt && !this.connected) this.stopPolling()
  }

  async finish(wake: Wake) {
    const flight = wake.stage_id ? this.live.get(wake.stage_id) : undefined
    await this.stop(wake)
    // Review pages are per attempt. Only a completed, confirmed review can
    // retire here. A clarification or transport interruption is not a finish.
    if (wake.role === 'reviewer' && flight?.wake === wake && flight.chatId) {
      const page = this.pages.load(wake.binding_id)
      if (!page?.pending && page?.chatId === flight.chatId) await this.archive(wake.binding_id)
    }
  }

  async stop(wake: Wake) {
    const id = wake.stage_id
    const flight = id && this.live.get(id)
    if (!flight || flight.wake !== wake) return
    this.live.delete(flight.job.stage_id)
    // Engine revokes the stage and serializes in-flight work before calling
    // stop. Only the VM has execution authority. The retired dispatch can
    // no longer enter nativeCall, even if the page is still generating.
    this.retired.add(wake)
    flight.settle()
    flight.resolve()
    this.notify(flight, 'retired')
  }

  async probe(wake: Wake) {
    return this.retired.has(wake) ? 'stopped' as const : 'unknown' as const
  }

  private current(flight: Flight) {
    return this.online && !flight.lost && flight.channel === this.channel &&
      this.live.get(flight.job.stage_id) === flight && Date.now() < flight.wake.deadline
  }

  private heartbeat(msg: z.infer<typeof heartbeat>) {
    if (this.channel && this.channel !== msg.channel) throw problem('BRIDGE_IN_USE')
    this.presence = msg
    this.channel = msg.channel
    this.seen = Date.now()
    this.lastBlock = undefined
    // Device health carries no wake or clipboard capability. The normal
    // executor poll must independently establish and renew its lease.
    if (msg.state !== 'ready') this.stopPolling()
  }

  private poll(channel: string, tabLimit?: number, clipboardKey?: string) {
    if (this.channel && this.channel !== channel) throw problem('BRIDGE_IN_USE')
    if (this.presence && this.presence.state !== 'ready') return null
    const first = !this.connected
    this.lastBlock = undefined
    this.polledAt = this.seen = Date.now()
    this.channel = channel
    if (tabLimit !== undefined) this.hostLimit = tabLimit
    if (first) this.options.onConnect?.()
    this.acceptsClipboard = !!clipboardKey
    if (clipboardKey) {
      const device = this.devices?.current
      const copy = device && !device.local && this.connector?.dispatch(channel,device.id,clipboardKey)
      if (copy) return copy
    }
    for (const flight of this.live.values()) {
      if (flight.channel || flight.lost || Date.now() >= flight.wake.deadline) continue
      flight.channel = channel
      return flight.job
    }
    return null
  }

  private async request(body: unknown, remoteKey?: string) {
    const parsed = message.safeParse(body)
    if (!parsed.success) throw problem('INVALID_REQUEST')
    const msg = parsed.data
    this.expire()
    const pairs = this.options.pairs
    if (msg.op === 'bind-account') {
      if (!remoteKey || !pairs) throw problem('FORBIDDEN')
      pairs.bindAccount(remoteKey,msg.account)
      return {bound:true}
    }
    if (pairs?.awaitingAccount) {
      if (msg.op === 'heartbeat') return this.heartbeat({
        ...msg, state:msg.state === 'ready' ? 'login' : msg.state, accountVerifiedAt:undefined,
      })
      if (msg.op !== 'blocked') throw problem('ACCOUNT_REQUIRED')
    }
    if (msg.op === 'connector-request' || msg.op === 'connector-claim') {
      const device = this.devices?.current
      if (!remoteKey || !device || device.local || !this.connector) throw problem('FORBIDDEN')
      return msg.op === 'connector-request' ? this.connector.start(msg.channel,device.id) :
        this.connector.take(msg.channel,device.id,msg.id,remoteKey)
    }
    if (msg.op === 'blocked') {
      if (this.channel && this.channel !== msg.channel) throw problem('BRIDGE_IN_USE')
      // A notice is not authority to revoke another job or force a handoff.
      if (this.live.size) throw problem('STAGE_BUSY')
      this.lastBlock = msg.reason
      this.seen = 0
      this.expire()
      return
    }
    if (msg.op === 'heartbeat') return this.heartbeat(msg)
    if (msg.op === 'poll') return this.poll(msg.channel, msg.tabLimit, msg.clipboard && remoteKey)
    if (msg.op === 'clipboard-result') {
      const device = this.devices?.current
      if (!remoteKey || !device || device.local || !this.connector || msg.channel !== this.channel) throw problem('FORBIDDEN')
      return this.connector.acknowledge(msg.channel,device.id,msg.id,msg.copied)
    }
    if (msg.op === 'archived') {
      if (msg.channel !== this.channel) throw problem('FORBIDDEN')
      this.seen = Date.now()
      if (msg.tabs !== undefined) this.managedTabs = msg.tabs
      return msg.bindingIds.filter(id => this.pages.load(id)?.archived)
    }
    const flight = this.live.get(msg.stage_id)
    if (!flight || !this.current(flight) || flight.channel !== msg.channel ||
        flight.job.binding_id !== msg.binding_id) {
      if (msg.op === 'active') return false
      throw problem('FORBIDDEN')
    }
    if (msg.op === 'fail') return this.lose(flight, msg.reason)
    const { binding_id } = flight.job
    if (msg.op === 'active') {
      if (flight.pageId !== msg.pageId || flight.chatId !== msg.chatId ||
          (!flight.chatId && this.pages.load(binding_id)?.archived)) return false
      await flight.context.authorize()
      if (msg.settled && flight.chatId && flight.job.role === 'developer' && !flight.claimStarted && this.current(flight)) {
        this.lose(flight, 'NO_NATIVE_CLAIM', true)
        return false
      }
      return this.current(flight)
    }
    if (flight.busy) throw problem('STAGE_BUSY')
    flight.busy = true
    try {
      await flight.context.authorize()
      if (!this.current(flight)) throw problem('FORBIDDEN')
      if (msg.op === 'arm') {
        if (flight.pageId || this.pages.load(binding_id)?.archived) throw problem('PAGE_PENDING')
        const attachments = await flight.context.attachments?.()
        await flight.context.authorize()
        if (!this.current(flight) || this.pages.load(binding_id)?.archived) throw problem('FORBIDDEN')
        if ([...this.live.values()].some(f => f.pageId === msg.pageId)) throw problem('PAGE_CONFLICT')
        this.pages.save(binding_id, { archived: false, pending: true, chatId: flight.job.chatId, mode: flight.job.boundMode })
        flight.pageId = msg.pageId
        this.notify(flight, 'armed')
        return { attachments: attachments?.map(({name,mimeType,buffer}) => ({ name, mimeType, base64: buffer.toString('base64') })) }
      }
      if (msg.pageId !== flight.pageId) throw problem('FORBIDDEN')
      if (msg.op === 'confirm') {
        if (flight.chatId || (flight.job.chatId && msg.chatId !== flight.job.chatId)) throw problem('PAGE_MISMATCH')
        if ([...this.live.values()].some(f => f.chatId === msg.chatId)) throw problem('PAGE_CONFLICT')
        const state = this.pages.load(binding_id)
        if (!state?.pending) throw problem('PAGE_PENDING')
        this.pages.save(binding_id, { archived: state.archived, chatId: msg.chatId, mode: msg.mode ?? flight.job.preferences.mode })
        flight.chatId = msg.chatId
        flight.settle()
        this.notify(flight, 'confirmed')
        return
      }
    } catch (error) {
      if (!flight.lost) this.notify(flight, 'refused')
      throw error
    } finally {
      flight.busy = false
    }
  }

  async nativeCall(wake: Wake, tool: string, args: Record<string, unknown>, invoke: () => Promise<unknown>) {
    const flight = this.live.get(wake.stage_id ?? '')
    if (!flight?.pageId || flight.wake !== wake || !this.current(flight)) throw problem('FORBIDDEN')
    // The first claim can arrive during the browser's send receipt. Never release
    // project data while the ticket exists only in an editor or unconfirmed tab.
    if (!flight.chatId) await flight.receipt
    if (!flight.chatId || !this.current(flight)) throw problem('FORBIDDEN')
    const event = { wake: { ...flight.job }, tool, args, pageId: flight.pageId, chatId: flight.chatId }
    if (this.options.allowTool && !this.options.allowTool(event)) throw problem('FORBIDDEN')
    // Set this synchronously before the first await in the native operation.
    // A page heartbeat must never race an in-flight claim into a second writer.
    if (tool === 'claim_turn') flight.claimStarted = true
    let value: unknown
    try {
      value = await invoke()
    } catch (error) {
      this.notify(flight, 'refused')
      await this.options.onTool?.({ ...event, result: { isError: true, structuredContent: toolError(error) } })
      throw error
    }
    if (this.options.onTool && await this.options.onTool({ ...event,
      result: { isError: false, structuredContent: value as Record<string,unknown> },
    }) === 'disconnect') {
      this.lose(flight, 'DISPATCH_FAILED')
      throw problem('ACK_LOST')
    }
    if (!this.current(flight) && (flight.lost || tool !== 'submit_turn' || !this.retired.has(wake))) {
      throw problem('FORBIDDEN')
    }
    return value
  }
}
