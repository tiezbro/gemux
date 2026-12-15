import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { TurnDispatcher } from '../browser/dispatcher.js'
import type { Turn, TurnContext, TurnResult } from './turn.js'
import type { AuditEvent, Delegation, Operation, Store, Turn as Ticket } from '../store/repositories.js'
import type { JobData, TurnData } from './engine.js'

type Ledger = Store<JobData, TurnData>

function stopped(events: AuditEvent[], stage: string) {
  return events.some(event => event.phase === 'event' && event.stage_id === stage && event.kind === 'stopped')
}

function unconfirmedProcess(data: JobData, events: AuditEvent[]) {
  const { checkpoint, verification } = data.progress
  return !!checkpoint?.started || verification?.cleanup_confirmed === false ||
    checkpoint?.checks.some(check => check.execution?.cleanup_confirmed === false) ||
    events.some(event => {
      if (event.phase !== 'result') return false
      const result = event.data as TurnResult | undefined
      return result?.event === 'uncertain' || result?.reply?.cleanup_confirmed === false
    })
}

/** Opening the store invalidates old credentials. It cannot prove old side effects stopped. */
export function reconcileStartup(store: Ledger) {
  const unresolved = new Set(store.pending().map(op => op.delegation_id))
  for (const { delegation_id, version, status, data, writer } of store.delegations()) {
    const terminal = ['failed', 'cancelled', 'completed'].includes(status)
    if (!unresolved.has(delegation_id)) {
      if (terminal && writer) {
        const last = store.turns(delegation_id).at(-1)
        const events = store.events(delegation_id)
        if (!unconfirmedProcess(data, events) &&
            (!last || (last.status === 'done' && !last.data.requires_receipt) || stopped(events, last.stage_id))) {
          store.releaseWriter(delegation_id)
          continue
        }
      } else if (status !== 'active') continue
    }
    if (status === 'recovering') continue
    store.transaction(() => {
      store.audit({ delegation_id, kind: 'interrupted', data: { status, next_action: data.next_action } })
      store.updateDelegation(delegation_id, version, {
        status: 'recovering', data: { ...data, next_action: 'reconcile' },
      })
    })
  }
}

interface Recovery {
  row: Delegation<JobData>
  store: Ledger
  dispatcher?: TurnDispatcher
  signal?: AbortSignal
  stage(): Promise<Turn>
  authorize: TurnContext['authorize']
  clean<T>(value: T): T
}

export interface RestartAction {
  action: 'queue' | 'wait' | 'handoff' | 'reconcile' | 'deliver' | 'fail'
  reply?: Record<string, unknown>
}

// One read-only inquiry under the old deadline. Persist its intent first so a second
// crash cannot turn the caller's retries into a polling or dispatch loop.
async function confirmStop(
  { row: { delegation_id, data }, store, dispatcher, signal }: Recovery,
  events: AuditEvent[], ticket: Ticket<TurnData>,
) {
  const { stage_id, data: { binding_id } } = ticket
  const deadline = Math.min(ticket.expires_at, data.deadline ?? 0)
  if (signal?.aborted || deadline <= Date.now()) return false
  if (stopped(events, stage_id)) return true
  if (!dispatcher?.probeStage || events.some(e => e.stage_id === stage_id && e.kind === 'restart_probe')) return false
  store.audit({ delegation_id, stage_id, kind: 'restart_probe' })
  let abort!: () => void
  const cancelled = new Promise<'unknown'>(resolve => { abort = () => resolve('unknown') })
  const timer = setTimeout(abort, Math.min(deadline - Date.now(), 2_147_483_647))
  signal?.addEventListener('abort', abort, { once: true })
  let confirmed = false
  try {
    const state = await Promise.race([dispatcher.probeStage({ delegation_id, binding_id, stage_id }), cancelled])
    confirmed = state === 'stopped' && !signal?.aborted && Date.now() < deadline
  } catch {
    // A failed inquiry gives no evidence of inactivity.
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
  store.audit({ delegation_id, stage_id, kind: confirmed ? 'stopped' : 'stop_unconfirmed' })
  return confirmed
}

async function resolvePending(ctx: Recovery, pending: Operation) {
  const { operation_id, delegation_id, kind } = pending
  const { action, step_id, verify } = (pending.data ?? {}) as {
    action?: string, step_id?: string, verify?: string
  }
  if (kind === 'submit_turn' && action === 'verify') {
    const { checkpoint } = ctx.row.data.progress
    if (!checkpoint || checkpoint.operation_id !== operation_id) return false
    await ctx.authorize('exec')
    const response = await (await ctx.stage()).resumeVerification(operation_id)
    if (response.event === 'uncertain' || response.reply.cleanup_confirmed !== true) return false
    ctx.store.finishOperation(delegation_id, operation_id, ctx.clean(response))
    return true
  }
  if (kind === 'rollback_turn' || (kind === 'safe_patch' && step_id && !verify)) {
    await ctx.authorize('write')
    const turn = await ctx.stage()
    let result
    try {
      result = { reply: await turn.recover(operation_id, step_id) }
    } catch (error) {
      const failure = error as { code?: string, compensated?: boolean }
      if (failure?.compensated !== true || !failure.code || !/^[A-Z_]{2,64}$/.test(failure.code)) throw error
      result = { error: failure.code }
    }
    await turn.changes()
    ctx.store.finishOperation(delegation_id, operation_id, ctx.clean(result))
    return true
  }
  return false
}

// Issuing a ticket and marking it active are atomic. A queued review must still
// refer to the settled author's exact result, never to an issued review ticket.
function unsentReview(row: Delegation<JobData>, events: AuditEvent[], last?: Ticket<TurnData>) {
  const { owner, candidate, handoff, scope, progress, deadline } = row.data
  if (owner !== 'reviewer' || !candidate || candidate.owner === 'reviewer' || scope || handoff?.fault ||
      !row.writer || !deadline || !progress.verification?.accepted || !progress.version ||
      progress.verification.version !== progress.version || candidate.result.version !== progress.version) return false
  if (!last) {
    return candidate.result.reason === 'ALREADY_SATISFIED' &&
      events.some(e => e.phase === 'event' && e.kind === 'preflight' && isDeepStrictEqual(e.data, candidate.result))
  }
  if (!last.revoked) return false
  const local = candidate.owner === 'upstream'
  if (local) {
    if (!handoff || (last.status !== 'done' && !stopped(events, last.stage_id))) return false
  } else if (last.role !== candidate.owner || last.status !== 'done') return false
  const source = events.findLast(e => e.phase === 'result' && e.kind === 'submit_turn' &&
    e.stage_id === (local ? undefined : last.stage_id))
  const response = source?.data as TurnResult | undefined
  return response?.event === 'deliver' && isDeepStrictEqual(response.reply, candidate.result)
}

/** Called only under engine admission after verifying the original caller, grant and route. */
export async function resumeInterrupted(ctx: Recovery): Promise<RestartAction> {
  const { row, store } = ctx
  const { delegation_id, data } = row
  const hold = { action: 'reconcile' } as const
  if (ctx.signal?.aborted) return hold
  const pending = store.pending().filter(op => op.delegation_id === delegation_id)
  let events = store.events(delegation_id)
  const last = store.turns(delegation_id).at(-1)
  if (data.error?.code === 'SEND_UNCONFIRMED' || data.error?.code === 'PAGE_PENDING' ||
      (last && store.pages.load(last.data.binding_id)?.pending)) return hold
  if (unconfirmedProcess(data, events)) return hold
  const blockedReview = row.status === 'recovering' && data.owner === 'reviewer' && data.candidate &&
    data.error?.code === 'RECOVERY_REQUIRED' && last?.role !== 'reviewer'
  if (row.status === 'queued' || blockedReview) {
    if (data.owner === 'upstream' || pending.length) return hold
    if (data.candidate) {
      if (!unsentReview(row, events, last)) return hold
      // Engine verifies the receipt and rehydrates the physical review scope before scheduling.
      await ctx.authorize('read')
    } else if (last) {
      const question = events.findLast(e => e.phase === 'result' && e.stage_id === last.stage_id)
      if (!last.revoked || !stopped(events, last.stage_id) || !data.pause_version || !question ||
          (question.data as TurnResult | undefined)?.event !== 'clarify' ||
          !events.some(e => e.phase === 'result' && e.kind === 'answer' && e.event_id > question.event_id)) return hold
      // The engine rechecks the paused version when its scheduler acquires the writer.
      await ctx.stage()
    }
    if (Math.min(data.deadline ?? Infinity, data.request.deadline ?? Infinity) <= Date.now()) {
      return { action: 'fail', reply: { code: 'TIMEOUT' } }
    }
    const current = store.delegation(delegation_id)
    if (current?.status === 'cancelled') return { action: 'fail', reply: { code: 'CANCELLED' } }
    if (current?.version !== row.version || current.status !== row.status || ctx.signal?.aborted) return hold
    if (blockedReview) {
      store.updateDelegation(delegation_id, row.version, {
        status: 'queued', data: { ...data, next_action: 'none', error: undefined },
      })
    }
    return { action: 'queue' }
  }
  // Native effects are confined to this daemon. Opening the exclusive store
  // revoked its old tickets. A pending journal, ambiguous send or unconfirmed
  // process must still be reconciled and never grants another writer.
  const drainedNative = last?.data.native_delivery && last.revoked && !pending.length
  if (drainedNative && !stopped(events, last.stage_id)) {
    const entry = { delegation_id, stage_id:last.stage_id, kind:'stopped', data:{ retired_on_restart:true } }
    store.audit(entry)
    events = store.events(delegation_id)
  }
  if (!data.deadline || data.deadline <= Date.now()) {
    return data.deadline && !pending.length && last?.revoked && stopped(events,last.stage_id)
      ? { action:'fail', reply:{code:'TIMEOUT'} } : hold
  }
  await ctx.authorize('read')
  if (!last || !last.revoked) return hold
  const upstream = data.owner === 'upstream'
  if (!upstream && last.role !== data.owner) return hold
  const stage = upstream ? undefined : last.stage_id
  let result = events.findLast(e =>
    e.phase === 'result' && e.stage_id === stage && e.kind !== 'reset_session')
  let response = result?.data as TurnResult | undefined
  if ((last.status !== 'done' || last.data.requires_receipt) && !await confirmStop(ctx, events, last)) return hold
  const interrupted = events.findLast(e => e.phase === 'event' && e.kind === 'interrupted')
  const before = interrupted?.data as { status?: string, next_action?: string } | undefined
  const original = row.status === 'recovering' ? before?.status : row.status
  if (original === 'cancelled' || original === 'failed') {
    if (pending.length) return hold
    return { action: 'fail', reply: { code: original === 'cancelled' ? 'CANCELLED' : 'FAILED' } }
  }
  const next_action = original === 'waiting' && row.status === 'recovering' ? before?.next_action : data.next_action
  if (upstream && original === 'waiting' && response?.event === 'deliver') {
    // Local developer and local reviewer share the same caller and have no ticket.
    // A saved candidate or rejected report can already have consumed this receipt.
    const { reply } = response
    if (next_action === 'review_required' && !reply.review) {
      if (!data.candidate || !isDeepStrictEqual(data.candidate.result, reply)) return hold
      response = undefined
    } else if (next_action === 'handoff_required' && reply.review) {
      const { review, correction } = data
      if (!review || review.approved || correction?.version !== review.version ||
          review.scope_version !== reply.version || review.body !== reply.body) return hold
      response = undefined
    }
  }
  if (response?.event === 'deliver') {
    if (pending.length || result?.kind !== 'submit_turn' || (!upstream && last.status !== 'done') ||
        !response.reply?.body || !response.reply.version) return hold
    return { action: 'deliver', reply: response.reply }
  }
  if (!upstream && last.status === 'done') return hold
  if (pending.length) {
    const [op] = pending
    if (response?.event || pending.length !== 1 || op.stage_id !== stage || (!upstream && !last.data.claimed) ||
        !row.writer || !store.acquireWriter(delegation_id) || !await resolvePending(ctx, op)) return hold
    result = store.events(delegation_id).findLast(e => e.phase === 'result' && e.operation_id === op.operation_id)
    response = result?.data as TurnResult | undefined
  }
  if (response?.event === 'blocked' || response?.event === 'fail') {
    return { action: 'fail', reply: { code: response.event.toUpperCase() } }
  }
  if (response?.event === 'handoff' && !upstream) return { action: 'handoff', reply: response.reply }
  if (response?.event === 'clarify') {
    if (pending.length || upstream || result?.kind !== 'submit_turn') return hold
    const question = response.reply?.question
    if (typeof question !== 'string' || !question.trim()) return hold
    const turn = await ctx.stage()
    if (row.status === 'waiting') {
      if (!data.pause_version || !data.question_id || question !== data.question) return hold
    } else {
      await turn.changes()
      const pause_version = await turn.version()
      store.updateDelegation(delegation_id, row.version, {
        status: 'waiting', data: {
          ...data, question, pause_version, question_id: randomUUID(), next_action: 'needs_input', error: undefined,
        },
      })
    }
    if (row.writer) store.releaseWriter(delegation_id)
    return { action: 'wait' }
  }
  if (upstream) {
    if (original !== 'waiting' || (next_action !== 'review_required' && next_action !== 'handoff_required')) return hold
    if (row.status !== 'waiting') {
      const latest = store.delegation(delegation_id)!
      store.updateDelegation(delegation_id, latest.version, {
        status: 'waiting', data: { ...latest.data, next_action, error: undefined },
      })
    }
    return { action: 'wait' }
  }
  return { action: 'handoff' }
}
