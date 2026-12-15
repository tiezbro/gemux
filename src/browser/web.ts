import { problem } from '../config/schema.js'
import type { TurnDispatcher, Wake, WebContext } from './dispatcher.js'
import { isTaskOption, resolveWebPreferences, selectWebPreferences, type WebOption } from './preferences.js'
import type { EgoSend } from './ego.js'
import type { BrowserPages, PageDriver, PageLease } from './pages.js'

type Stage = { stage_id: string; pageId: string }
type Session = Stage & { chatId: string }
type Observation = 'active' | 'stopped' | 'unknown'

/**
 * Supplied by a trusted execution channel, never by a model or a web page.
 * Optional adapter for authenticated transports. Native Task uses the confirmed
 * dispatch and the task ticket. For explicit adapters, identify authenticates
 * this individual incoming request independently of its arguments and timing.
 */
export interface PageSource {
  arm(stage: Readonly<Stage>, signal: AbortSignal): Promise<void>
  identify(request: Request): Promise<Session | undefined>
  revoke(stage: Readonly<Stage>): Promise<void>
  probe(stage: Readonly<Stage>): Promise<Observation>
  probeStage?(key: { delegation_id: string; binding_id: string; stage_id: string }): Promise<Observation>
}

export interface WebDriver extends PageDriver {
  available?(pageId: string): Promise<WebOption[]>
  send(pageId: string, input: EgoSend): Promise<string>
  stop(pageId: string): Promise<void>
}

interface Flight {
  wake: Wake
  control: AbortController
  sent?: Promise<void>
  page?: PageLease
  stage?: Stage
  confirmed?: string
  clicked?: boolean
}

export class WebDispatcher implements TurnDispatcher {
  private readonly live = new Map<string, Flight>()
  private readonly revoked = new WeakMap<Wake, Observation>()

  constructor(
    private readonly pool: BrowserPages,
    private readonly driver: WebDriver,
    private readonly source?: PageSource,
  ) {}

  get nativeDelivery() { return !this.source }
  get capacity() { return this.pool.capacity }
  archive(binding: string) { return this.pool.archive(binding) }
  unarchive(binding: string) { return this.pool.unarchive(binding) }

  dispatch(wake: Wake, context?: WebContext) {
    if (!wake.stage_id || this.live.has(wake.stage_id)) throw problem('INVALID_STAGE')
    const flight: Flight = { wake, control: new AbortController() }
    this.live.set(wake.stage_id, flight)
    return flight.sent = this.send(flight, wake.stage_id, context).catch(error => {
      if (flight.clicked) throw problem('SEND_UNCONFIRMED')
      const code = (error as { code?: string })?.code
      const known = ['PAGE_LOGIN', 'PAGE_APPROVAL', 'PAGE_DRAFT', 'PAGE_CAPACITY', 'PAGE_PENDING',
        'PAGE_NOT_READY', 'PAGE_MISMATCH', 'PAGE_ARCHIVED', 'INVALID_WEB_PREFERENCES', 'MODEL_UNAVAILABLE', 'ATTACHMENT_CHANGED',
        'ATTACHMENT_TOO_LARGE', 'ATTACHMENT_FORBIDDEN', 'CONFIG_REVOKED', 'ROUTE_CHANGED']
      throw problem(code && known.includes(code) ? code : 'WEB_UNAVAILABLE')
    })
  }

  private async send(flight: Flight, stage_id: string, context?: WebContext) {
    const { wake, control: { signal } } = flight
    const request = context ? context.preferences : resolveWebPreferences()
    if (!isTaskOption(request)) throw problem('INVALID_WEB_PREFERENCES')
    const page = flight.page = await this.pool.acquire(wake)
    signal.throwIfAborted()
    const stage = flight.stage = Object.freeze({ stage_id, pageId: page.pageId })
    const selected = this.driver.available
      ? selectWebPreferences(request, await this.driver.available(page.pageId), 'before_send')
      : request
    await context?.authorize()
    await this.source?.arm(stage, signal)
    signal.throwIfAborted()
    const attachments = await context?.attachments?.()
    signal.throwIfAborted()
    const chat = await this.driver.send(page.pageId, {
      turn_id: wake.turn_id, appMention: context?.appMention ?? '@gemux', signal,
      mode: selected.mode, model: selected.model, attachments,
      checkAuthorization: context?.authorize,
      beforeSend: async () => {
        signal.throwIfAborted()
        await context?.authorize()
        signal.throwIfAborted()
        await page.markSending()
        flight.clicked = true
      },
    })
    if (!flight.clicked) throw problem('SEND_UNCONFIRMED')
    await page.bind(chat)
    signal.throwIfAborted()
    flight.confirmed = chat
  }

  /** Never look at the request body, its turn_id, or the last active tab. */
  async resolveExecutor(request: Request) {
    const proof = await this.source?.identify(request)
    if (!proof) return
    const flight = this.live.get(proof.stage_id)
    if (!flight?.clicked || flight.stage?.pageId !== proof.pageId ||
        flight.control.signal.aborted || flight.wake.deadline <= Date.now()) return
    // An authenticated first call can race the page's send receipt.
    if (!flight.confirmed) await flight.sent
    if (this.live.get(proof.stage_id) === flight && flight.confirmed && proof.chatId === flight.confirmed &&
        !flight.control.signal.aborted && Date.now() < flight.wake.deadline) return flight.wake.executor
  }

  async nativeCall(wake: Wake, tool: string, _args: Record<string, unknown>, invoke: () => Promise<unknown>) {
    const flight = this.live.get(wake.stage_id ?? '')
    if (!flight?.clicked || flight.wake !== wake || this.source) throw problem('FORBIDDEN')
    if (!flight.confirmed) await flight.sent
    if (!flight.confirmed || flight.control.signal.aborted || Date.now() >= wake.deadline) throw problem('FORBIDDEN')
    const value = await invoke()
    if (flight.control.signal.aborted && tool !== 'submit_turn') throw problem('FORBIDDEN')
    return value
  }

  private retire(wake: Wake) {
    const flight = wake.stage_id && this.live.get(wake.stage_id)
    if (!flight || flight.wake !== wake) return
    this.live.delete(wake.stage_id!)
    flight.control.abort()
    return flight
  }

  async finish(wake: Wake) {
    const flight = this.retire(wake)
    if (!flight) return
    if (flight.stage) await this.source?.revoke(flight.stage)
    await flight.page?.release()
  }

  async stop(wake: Wake) {
    const flight = this.retire(wake)
    if (!flight) return
    // Disable local admission first. A page click, a closed tab and a
    // rejected send promise are not independent stop acknowledgements.
    await flight.sent?.catch(() => undefined)
    const { stage, page } = flight
    if (stage) await this.source?.revoke(stage)
    if (flight.clicked && page) await this.driver.stop(page.pageId).catch(() => {})
    const evidence = stage && this.source ? await this.source.probe(stage) : 'stopped'
    if (evidence === 'stopped') await page?.release()
    this.revoked.set(wake, evidence)
  }

  async probe(wake: Wake): Promise<Observation> {
    return this.revoked.get(wake) ?? 'unknown'
  }

  async probeStage(key: Parameters<NonNullable<PageSource['probeStage']>>[0]): Promise<Observation> {
    return this.source?.probeStage?.(key) ?? 'unknown'
  }
}
