import { createHash } from 'node:crypto'
import { isTaskOption } from '../browser/preferences.js'
import { setTimeout as sleep } from 'node:timers/promises'
import type { BridgeArm, BridgeClient, BridgeJob } from '../browser/bridge-client.js'
import { appMention as mentionSchema, problem } from '../config/schema.js'

type Channel = Pick<BridgeClient, 'arm' | 'confirm' | 'active' | 'fail'>
type OpenJob = Pick<BridgeJob, 'binding_id' | 'chatId' | 'boundMode' | 'preferences' | 'appMention' | 'maxTabs'>
interface Receipt {
  chatId: string
  receipt: number
  /** Digest of the full submitted text, excluding only the verified application chip. */
  queryHash: string
  mode?: 'task'
}

export interface BrowserPort {
  open(job: OpenJob, scope: { deadline: number, signal?: AbortSignal }): Promise<string>
  send(pageId: string, input: {
    text: string
    deadline: number
    attachments?: BridgeArm['attachments']
    /** Revalidate after waiting for control, before exposing the ticket and before committing. */
    authorize(): Promise<void>
  }): Promise<Receipt>
  inspect(pageId: string, receipt: Receipt): Promise<void | { settled: boolean }>
  release(pageId: string, confirmed: boolean): Promise<void>
}

export interface BrowserJobOptions {
  bridge: Channel
  job: BridgeJob
  port: BrowserPort
  trace?: (entry: Record<string, unknown>) => void
  signal?: AbortSignal
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const short = (text: string) => digest(text).slice(0, 16)
const chat = /^[a-zA-Z0-9_-]{1,128}$/
const delayed = /^EGO_PAGE_(?:[A-Z0-9]+_)*(?:TIMED_OUT|UNRESPONSIVE)$/
const blocked = new Set(['PAGE_LOGIN', 'PAGE_APPROVAL', 'PAGE_DRAFT', 'PAGE_MISMATCH', 'PAGE_NOT_READY',
  'PAGE_CAPACITY', 'MODEL_UNAVAILABLE', 'WEB_UNAVAILABLE', 'ATTACHMENT_FORBIDDEN', 'ATTACHMENT_CHANGED'])

/** The host delivers a single wake. Only the native MCP exchange can claim, execute and deliver. */
export async function runGeminiHost({ bridge, port, job, trace, signal }: BrowserJobOptions) {
  let pageId: string | undefined, receipt: Receipt | undefined, confirmed = false
  const traceEvent = (event: string, extra: Record<string, unknown> = {}) => trace?.({
    time: new Date().toISOString(), stage: short(job.stage_id), binding: short(job.binding_id),
    page: pageId && short(pageId), chat: receipt && short(receipt.chatId), event, ...extra,
  })
  const checkDeadline = () => {
    if (signal?.aborted || !Number.isSafeInteger(job.deadline) || Date.now() >= job.deadline) throw problem('WEB_UNAVAILABLE')
  }
  try {
    checkDeadline()
    const { binding_id, chatId, boundMode, preferences, appMention, turn_id, deadline } = job
    if (!/^turn_[0-9a-f]{32}$/.test(turn_id) || !mentionSchema.safeParse(appMention).success ||
        (chatId !== undefined && !chat.test(chatId))) throw problem('PAGE_MISMATCH')
    if (!isTaskOption(preferences) || (boundMode !== undefined && boundMode !== 'task')) {
      throw problem('MODEL_UNAVAILABLE')
    }
    const id = pageId = await port.open({ binding_id, chatId, boundMode, preferences, appMention, maxTabs: job.maxTabs }, { deadline, signal })
    checkDeadline()
    const armed = await bridge.arm(job, id)
    const authorize = async () => {
      checkDeadline()
      if (!await bridge.active(job, id)) throw problem('WEB_UNAVAILABLE')
      checkDeadline()
    }
    await authorize()
    const text = 'Call claim_turn with turn_id="' + turn_id + '". Follow the task and use submit_turn to finish.'
    receipt = await port.send(id, { text, deadline, attachments: armed.attachments, authorize })
    checkDeadline()
    if ((receipt.mode !== undefined && receipt.mode !== 'task') ||
        !chat.test(receipt.chatId) || (chatId && chatId !== receipt.chatId) ||
        !Number.isSafeInteger(receipt.receipt) || receipt.receipt < 1 || receipt.queryHash !== digest(text)) {
      throw problem('PAGE_MISMATCH')
    }
    await bridge.confirm(job, id, receipt.chatId, receipt.mode ?? preferences.mode)
    confirmed = true
    traceEvent('confirmed')
    // A background tab may sleep after a proven send. Keep at most one
    // read-only inspection pending and continue checking the VM independently.
    let inspection: Promise<{error?: unknown; settled?: boolean}> | undefined
    let warned = false
    let settledReads = 0
    while (await bridge.active(job, id, receipt.chatId, settledReads >= 2 || undefined)) {
      checkDeadline()
      inspection ??= port.inspect(id, receipt).then(result => ({settled: result?.settled}), error => ({error}))
      const tick = sleep(Math.min(1500, Math.max(0, deadline - Date.now())), undefined, { signal })
      const result = await Promise.race([inspection, tick])
      if (result === undefined) continue
      inspection = undefined
      settledReads = result.settled === true ? settledReads + 1 : 0
      if ('error' in result) {
        const code = (result.error as {code?: string} | null)?.code
        if (typeof code !== 'string' || !delayed.test(code)) throw result.error
        if (!warned) traceEvent('inspection-delayed')
        warned = true
      } else warned = false
      await tick
    }
    // Only the VM can distinguish a committed delivery from cancellation or loss.
    traceEvent('inactive')
  } catch (error) {
    const code = (error as {code?: string} | null)?.code
    const challenge = code === 'PAGE_CAPTCHA' || code === 'PAGE_UNUSUAL_TRAFFIC'
    const reason = code && (blocked.has(code) || challenge) ? code : 'DISPATCH_FAILED'
    traceEvent('stopped', { reason })
    await bridge.fail(job, challenge ? 'PAGE_LOGIN' : reason).catch(() => {})
  } finally {
    if (pageId) await port.release(pageId, confirmed).catch(() => traceEvent('kept-page'))
  }
}
