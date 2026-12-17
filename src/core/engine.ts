import type { DelegationState, NextAction, TurnState } from './states.js'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { TurnDispatcher, Wake } from '../browser/dispatcher.js'
import { resolveWebPreferences, type ResolvedWebPreferences } from '../browser/preferences.js'
import { readAttachments } from '../browser/attachments.js'
import type { ConfigManager } from '../config/manager.js'
import type { Mode } from '../config/schema.js'
import { southInputs, type Actor, type NorthInputs, type SouthInputs, type ToolHost } from '../mcp/contracts.js'
import { probeRunner } from '../sandbox/runner.js'
import { usesWorktreeCheck, worktreeCommand } from '../gatekeeper/worktree-check.js'
import { Patcher, type JournalOwner, type Snapshot } from '../sandbox/patcher.js'
import { PathGuard } from '../sandbox/path-guard.js'
import { consistent, readBatch } from '../sandbox/read-source.js'
import { sha256 } from '../sandbox/redactor.js'
import { callerKey, resolveRoute, type Route } from '../sandbox/router.js'
import type { Delegation, Store, Turn as Ticket } from '../store/repositories.js'
import { fault } from '../store/sqlite.js'
import { checkIdentifiers, checkLength, receipt, replayFailure, safeFailure, sanitize, signature, verifyReceipt, type Receipt } from './delivery.js'
import { conflictPaths, requireIndependent } from './handoff.js'
import { reconcileStartup, resumeInterrupted } from './recovery.js'
import { checkScope, correctionPaths, selectTarget, outcomeTarget, type Scope, type Target, type Report } from './review.js'
import { Scheduler } from './scheduler.js'
import { bindSession, resetSession } from './session.js'

import type { Turn, TurnContext, Progress } from './turn.js'

// Same validated input shape as the sandbox, with no usable southbound credential.
const localTurn = 'turn_' + '0'.repeat(32)
type Request = NorthInputs['delegate_turn']
type Row = Delegation<JobData>
type Ledger = Store<JobData, TurnData>

export interface JobData {
  autoInput?: boolean
  nativeReceived?: boolean
  agent?: string
  branch?: string
  owner: Wake['role'] | 'upstream'
  next_action: NextAction
  identity: string
  authority: string
  session: string
  workspace: string
  mode: Mode
  request: Request
  web?: ResolvedWebPreferences
  progress: Progress
  scope?: Scope
  review_progress?: Progress
  review?: Report
  candidate?: { delivery: Receipt; result: Record<string, unknown>; owner: JobData['owner'] }
  correction?: { version: string; paths: string[] }
  question?: string
  question_id?: string
  pause_version?: string
  handoff?: {
    reason: string; fault: boolean; version?: string; conflicts?: string[]; pending_acceptance?: string[]
    files_changed?: string[]; plan?: Progress['plan']; applied?: string[]; completed?: string[]
  }
  result?: Record<string, unknown>
  delivery?: Receipt
  deadline?: number
  error?: { code: string }
}

export interface TurnData {
  binding_id: string
  executor_hash: string
  requires_receipt?: boolean
  native_delivery?: boolean
  nativeRead?: boolean
  claimed?: boolean
}

interface Options {
  config: ConfigManager
  store: Ledger
  dispatcher?: TurnDispatcher
  capacity?: number
  protected_paths?: string[]
}

interface Job {
  id: string
  controller: string
  session: string
  project: string
  actor: Actor
  route: Route
  row: Row
  developer?: Turn
  target?: Target
  turn?: Turn
  wake?: Wake
  ticket?: Ticket<TurnData>
  timer?: NodeJS.Timeout
  control: AbortController
  serial: Promise<void>
  stopping?: Promise<void>
  reply?: (response: unknown) => void
}

function snapshot(row: Row) {
  const { delegation_id, binding_id, status, data: { owner, next_action, error } } = row
  const { progress, delivery, result, question, question_id, handoff } = row.data
  if (delivery) verifyReceipt(delivery)
  return { delegation_id, binding_id, status, owner, next_action, error, question, question_id, handoff, delivery, result, review: row.data.review, verification: progress.verification }
}

function reason(error: unknown) {
  const code = (error as { code?: unknown })?.code
  return typeof code === 'string' && /^[A-Z_]{2,64}$/.test(code) ? code : 'INTERNAL_ERROR'
}

function checkRequest(input: Request) {
  if (input.isolated_worktree || (input.action && input.action !== 'start' &&
      (input.attachments?.length || input.web))) throw fault('UNSUPPORTED')
  for (const text of [input.prompt, input.answer, input.body]) checkLength(text)
}

export class Engine implements ToolHost {
  private closed = false
  private readonly shutdown = new AbortController()
  private readonly unsubscribe: () => void
  private readonly store: Ledger
  private readonly scheduler: Scheduler<Job>
  private readonly jobs = new Map<string, Job>()
  private readonly order = new Map<string, string>()
  private admissions = Promise.resolve()

  constructor(private readonly options: Options) {
    this.store = options.store
    reconcileStartup(this.store)
    for (const row of this.store.delegations()) {
      // Recover the installation milestone independently of current network health
      // and the console's 200 most recent jobs. Older records lack nativeReceived.
      if (!this.receivedNative && row.status === 'completed' && row.data.delivery?.host_received &&
          (row.data.nativeReceived ?? this.nativeDelivery(row))) this.receivedNative = true
      if (!['completed', 'failed', 'cancelled'].includes(row.status)) {
        this.order.set(row.delegation_id, row.data.scope ? row.binding_id : row.data.identity)
      }
    }
    const { egolite } = options.config.current
    const upper = options.capacity ?? egolite.max_concurrency ?? egolite.max_tabs ?? Number.MAX_SAFE_INTEGER
    const capacity = () => Math.min(upper, options.dispatcher?.capacity ?? upper)
    this.scheduler = new Scheduler(capacity, job => this.reserve(job), job => {
      job.serial = this.start(job).catch(error => {
        if (!job.control.signal.aborted) this.end(job, 'failed', reason(error))
      })
    })
    this.unsubscribe = options.config.subscribe(event => {
      if (event.type !== 'applied') return
      for (const job of this.jobs.values()) {
        if (job.route.lease.revoked) void this.stop(job, 'CONFIG_REVOKED')
      }
    })
  }

  private observedClaim = false
  private receivedNative = false
  get setupComplete() { return this.receivedNative }
  get primaryLinked() { return this.observedClaim || this.receivedNative }

  private nativeDelivery(row: {delegation_id:string; data:JobData}) {
    return !row.data.handoff && row.data.owner !== 'upstream' &&
      this.store.turns(row.delegation_id).some(t => t.status === 'done' && t.data.native_delivery && t.data.claimed)
  }

  private get webEnabled() {
    return !!(this.options.dispatcher?.nativeCall || this.options.dispatcher?.resolveExecutor)
  }

  private save(job: Job, data: Partial<JobData>, status?: DelegationState) {
    job.row = this.store.updateDelegation(job.id, job.row.version, {
      status, data: { ...job.row.data, ...data },
    })
  }

  private authority(actor: Actor) {
    const grant = this.options.config.current.upstream_agents.find(agent => agent.id === actor.agent)
    if (!grant) throw fault('FORBIDDEN')
    const evidence = [grant.type, grant.token, actor.session_id, actor.cwd, actor.scope]
    if (actor.trigger !== undefined) evidence.push(actor.trigger, grant.adapter)
    return signature(evidence)
  }

  private owned(actor: Actor, id: string, admin = false, input?: Request) {
    const row = this.store.delegation(id)
    if (!row) throw fault('FORBIDDEN')
    if (admin && actor.agent === '$admin' && actor.caller === '$admin') return row
    if (actor.disabled || row.data.authority !== this.authority(actor) ||
        (input?.session_id && input.session_id !== row.data.session) ||
        (input?.workspace && input.workspace !== row.data.workspace) ||
        (input?.mode && input.mode !== row.data.mode) ||
        callerKey(actor, actor.session_id ?? row.data.session) !== row.caller ||
        (actor.workspace && row.data.workspace !== actor.workspace) ||
        (actor.modes && !actor.modes.includes(row.data.mode))) throw fault('FORBIDDEN')
    return row
  }

  private async checkRoute(actor: Actor, row: Row) {
    const { workspace, session, mode, identity } = row.data
    const route = await resolveRoute(this.options.config, actor, { workspace, session_id: session, mode, delegation_id: row.delegation_id })
    try {
      if (route.identity !== identity) throw fault('FORBIDDEN')
    } finally { route.lease.close() }
  }

  private checkSession(identity: string) {
    if (!this.options.dispatcher?.archive) return
    const current = this.store.current(identity)
    if (current && this.store.pages.load(current.binding_id)?.archived) throw fault('PAGE_ARCHIVED')
  }

  async status(actor: Actor, id: string) {
    const row = this.owned(actor, id, true)
    const { delegation_id, status, data: { owner, next_action, error } } = row
    const summary = { delegation_id, status, owner, next_action, error }
    if (actor.agent === '$admin') return summary
    try { await this.checkRoute(actor, row) } catch { return summary }
    return snapshot(row)
  }

  /** Trusted host lifecycle callback. A transport disconnect is not an archive. */
  async setArchived(actor: Actor, id: string, archived: boolean) {
    const { dispatcher } = this.options
    if (!dispatcher?.archive || !dispatcher.unarchive || !actor.session_id) throw fault('UNSUPPORTED')
    await this.ordered(async () => {
      const row = this.owned(actor, id)
      await this.checkRoute(actor, row)
      if (this.closed || row.data.scope) throw fault('FORBIDDEN')
      const binding = this.store.current(row.data.identity)
      if (binding?.binding_id !== row.binding_id) throw fault('FORBIDDEN')
      if (!archived) return dispatcher.unarchive!(row.binding_id)
      await dispatcher.archive!(row.binding_id)
      // Also drain completed, single-use review pages left by a previous
      // host. Restoring a session must never restore these review bindings.
      for (const turn of this.store.turns(row.delegation_id)) {
        const key = turn.data.binding_id
        if (turn.role !== 'reviewer' || !turn.revoked || turn.status !== 'done' ||
            !turn.data.native_delivery || !key || key === row.binding_id) continue
        const page = this.store.pages.load(key)
        if (page?.chatId && !page.pending && !page.archived) await dispatcher.archive!(key)
      }
    })
  }

  /** In-process original host only. Match the exact stage that failed, then
   * revoke and obtain an independent stop receipt before transferring work. */
  async executorLost(actor: Actor, id: string, stage: string, cause: 'unreachable' | 'cannot_continue') {
    const row = this.owned(actor, id)
    if (!stage || (cause !== 'unreachable' && cause !== 'cannot_continue')) throw fault('INVALID_REQUEST')
    await this.checkRoute(actor, row)
    const job = this.jobs.get(id)
    if (this.closed || !job || job.stopping || job.ticket?.stage_id !== stage || job.wake?.stage_id !== stage ||
        !job.ticket.data.claimed || job.row.status !== 'active' || job.row.data.owner === 'upstream') {
      throw fault('INVALID_PHASE')
    }
    this.store.audit({ delegation_id: id, stage_id: stage, kind: 'host_reported_loss', data: { cause } })
    await this.stop(job, 'DISPATCH_FAILED')
  }

  async north<N extends keyof NorthInputs>(
    actor: Actor, name: N, args: NorthInputs[N], signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.closed || signal?.aborted) throw fault('CANCELLED')
    if (this.webEnabled &&
        this.options.config.current.upstream_agents.find(a => a.id === actor.agent)?.type === 'mock') {
      throw fault('ROUTE_DENIED')
    }
    checkIdentifiers([actor, args], text => this.clean(undefined, text))
    if (name === 'reset_session') {
      const input = args as NorthInputs['reset_session']
      checkLength(input.handoff_summary)
      const request = this.clean(undefined, input)
      checkLength(request.handoff_summary)
      return this.ordered(async () => {
        const route = await resolveRoute(this.options.config, actor, request)
        try {
          if (this.closed || signal?.aborted) throw fault('CANCELLED')
          this.checkSession(route.identity)
          return resetSession(this.store, route, request, signature(input))
        } finally { route.lease.close() }
      })
    }
    if (name === 'cross_review') {
      const scope = args as Scope
      checkScope(scope)
      checkLength(scope.focus_notes)
      const target = this.clean(undefined, scope)
      checkLength(target.focus_notes)
      const request: Request = {
        delegation_id: target.delegation_id, session_id: target.session_id, workspace: target.workspace,
        prompt: target.focus_notes ?? 'Review the selected work.', mode: 'readonly',
      }
      return (await this.ordered(() => this.admit(actor, request, signature(scope), signal, target))).answer
    }
    if (name !== 'delegate_turn') throw fault('UNSUPPORTED')
    const input = args as Request
    checkRequest(input)
    if (input.web && !this.webEnabled) throw fault('UNSUPPORTED')
    if (input.action && input.action !== 'start') {
      if (!input.delegation_id || (actor.delegation_id && actor.delegation_id !== input.delegation_id)) {
        throw fault('INVALID_REQUEST')
      }
      if (input.action === 'reject_conflict') return this.rejectConflict(actor, input.delegation_id, input)
      if (input.action === 'takeover') {
        const { tool, args } = input
        if (!tool || !Object.hasOwn(southInputs, tool) || !args || Object.hasOwn(args, 'turn_id')) throw fault('INVALID_REQUEST')
        const result = await this.takeover(actor, input.delegation_id, tool as keyof SouthInputs, args, signal)
        return { delegation_id: input.delegation_id, takeover_result: result }
      }
      if (input.action === 'acknowledge') {
        const id = input.delegation_id
        const original = this.owned(actor, id, false, input)
        await this.checkRoute(actor, original)
        const saved = this.store.transaction(() => {
          const row = this.owned(actor, id, false, input)
          const delivery = row.data.delivery
          if (row.status !== 'completed' || !delivery || input.receipt_sha256 !== delivery.sha256) throw fault('FORBIDDEN')
          verifyReceipt(delivery)
          if (delivery.host_received && (!input.displayed || delivery.displayed)) return row
          const updated = { ...delivery, host_received: true, displayed: delivery.displayed || !!input.displayed }
          const nativeReceived = this.nativeDelivery(row)
          const saved = this.store.updateDelegation(id, row.version, {data:{...row.data, delivery: updated, nativeReceived}})
          this.store.audit({ delegation_id: id, kind: 'host_receipt', data: { displayed: updated.displayed } })
          return saved
        })
        if (saved.data.nativeReceived) this.receivedNative = true
        return snapshot(saved)
      }
      if (input.action === 'resume') {
        return (await this.ordered(() => this.resume(actor, input, signal))).answer
      }
      if (!input.operation_id) throw fault('INVALID_REQUEST')
    } else if (!input.prompt?.trim()) throw fault('INVALID_REQUEST')
    if (input.attachments?.length) {
      if (!this.webEnabled) throw fault('UNSUPPORTED')
      if (!input.attachments.every(file => actor.approved_attachments?.includes(file))) throw fault('ATTACHMENT_FORBIDDEN')
    }
    const request = this.clean(undefined, input)
    checkRequest(request)
    // Admission order is significant (including for a reset). Never hold this
    // queue while waiting for a developer or for a workspace lock.
    const digest = signature({ ...input, action: input.action ?? 'start' })
    const admission = this.ordered(() => request.action && request.action !== 'start'
      ? this.continue(actor, request, digest, signal)
      : this.admit(actor, request, digest, signal))
    return (await admission).answer
  }

  private ordered<T>(callback: () => Promise<T>) {
    const admission = this.admissions.then(callback)
    this.admissions = admission.then(() => {}, () => {})
    return admission
  }

  private attach(actor: Actor, row: Row, route: Route): Job {
    const { delegation_id: id, data } = row
    const job: Job = {
      id, row, actor, route, session: data.scope ? row.binding_id : data.identity, project: data.workspace,
      controller: signature([actor.agent, actor.controller ?? actor.caller]),
      control: new AbortController(), serial: Promise.resolve(),
    }
    this.jobs.set(id, job)
    this.order.set(id, job.session)
    return job
  }

  /** Only a durable pre-send refusal permits retrying the same delegation. */
  private async retryUnsent(actor: Actor, row: Row, signal?: AbortSignal) {
    const { delegation_id: id, data } = row
    const last = this.store.turns(id).at(-1)
    if (!this.webEnabled || !last?.revoked || last.data.claimed ||
        !this.store.events(id).some(e => e.stage_id === last.stage_id && e.kind === 'web_unsent') ||
        this.store.pages.load(row.binding_id)?.pending) throw fault('RECOVERY_REQUIRED')
    this.checkSession(data.identity)
    const route = await resolveRoute(this.options.config, actor, {
      workspace: data.workspace, mode: data.mode, session_id: data.session, delegation_id: id,
    })
    if (route.identity !== data.identity || this.closed || signal?.aborted ||
        this.store.delegation(id)?.version !== row.version || (data.deadline ?? 0) <= Date.now()) {
      route.lease.close()
      throw fault('RECOVERY_REQUIRED')
    }
    const job = this.attach(actor, row, route)
    this.save(job, { error: undefined, next_action: 'none' }, 'queued')
    const answer = this.awaitResult(job, signal)
    this.timer(job, data.deadline!)
    this.scheduler.add(job)
    return { answer }
  }

  /** Reconstruct state only in response to the original caller. A process restart
   * never schedules work itself and cannot restore a previous executor ticket. */
  private async resume(actor: Actor, input: Request, signal?: AbortSignal) {
    const id = input.delegation_id!
    const row = this.owned(actor, id, false, input)
    if (row.status === 'waiting' && row.data.next_action === 'needs_human') {
      return this.retryUnsent(actor, row, signal)
    }
    if (this.jobs.has(id) || !this.order.has(id)) return { answer: await this.status(actor, id) }
    const { workspace, session, mode, identity } = row.data
    const route = await resolveRoute(this.options.config, actor, { workspace, session_id: session, mode, delegation_id: row.delegation_id })
    if (route.identity !== identity || this.closed || signal?.aborted) {
      route.lease.close()
      throw fault('FORBIDDEN')
    }
    if (this.store.delegation(id)?.version !== row.version) {
      route.lease.close()
      return { answer: await this.status(actor, id) }
    }
    const job = this.attach(actor, row, route)
    const abort = () => { void this.stop(job, 'CANCELLED') }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      if (row.writer && !this.store.acquireWriter(id)) throw fault('WRITER_CONFLICT')
      const recovery = await this.serial(job, () => resumeInterrupted({
        store: this.store, row, dispatcher: this.options.dispatcher, stage: () => this.stage(job),
        signal: AbortSignal.any([job.control.signal, this.shutdown.signal, ...(signal ? [signal] : [])]),
        authorize: action => this.authorize(job, action), clean: value => this.clean(job, value),
      }))
      job.row = this.store.delegation(id)!
      if (job.control.signal.aborted || this.closed) {
        await job.stopping
        return { answer: snapshot(job.row) }
      }
      const { action, reply } = recovery
      const { data } = job.row
      if (action === 'reconcile') this.end(job, 'recovering', 'RECOVERY_REQUIRED')
      else if (action === 'fail') {
        const code = typeof reply?.code === 'string' ? reply.code : 'FAILED'
        await this.settle(job, code)
      } else {
        const expires = data.deadline ?? data.request.deadline
        if (expires) this.timer(job, expires)
        if (data.scope && action !== 'queue') job.target = await this.target(job)
        if (data.candidate) {
          verifyReceipt(data.candidate.delivery)
          if (data.candidate.delivery.body !== data.candidate.result.body) throw fault('DAMAGED_RECEIPT')
          const developer = await this.createTurn(job, data.candidate.owner)
          if (await developer.version() !== data.candidate.result.version) throw fault('VERSION_CHANGED')
          job.developer = developer
          job.target = await outcomeTarget(this.guard(job), await developer.changes(), data, data.candidate.result)
        }
        if (job.control.signal.aborted || this.closed || (expires && expires <= Date.now())) {
          throw fault('RECOVERY_REQUIRED')
        }
        if (action === 'queue') {
          if (!this.options.dispatcher) throw fault('NOT_CONNECTED')
          const answer = this.awaitResult(job, signal)
          this.scheduler.add(job)
          return { answer }
        }
        if (action === 'handoff') {
          await this.stage(job)
          await this.handoff(job, typeof reply?.reason === 'string' ? reply.reason : 'RESTARTED', !reply)
        } else if (action === 'deliver' && reply) {
          const turn = await this.stage(job)
          if (await turn.version() !== reply.version) throw fault('VERSION_CHANGED')
          const delivery = receipt(reply, reply.source === 'original' ? String(reply.body) : undefined)
          const answer = this.awaitResult(job, signal)
          await this.deliver(job, turn, reply, delivery)
          return { answer }
        }
      }
    } catch (error) {
      job.row = this.store.delegation(id)!
      if (this.jobs.has(id)) this.end(job, 'recovering', reason(error))
    } finally {
      signal?.removeEventListener('abort', abort)
    }
    return { answer: snapshot(job.row) }
  }

  private async continue(actor: Actor, request: Request, digest: string, signal?: AbortSignal) {
    const { delegation_id: id, operation_id } = request
    if (!id || !operation_id || signal?.aborted || this.closed) throw fault('INVALID_REQUEST')
    const row = this.owned(actor, id, false, request)
    await this.checkRoute(actor, row)
    const old = this.store.operation(id, operation_id)
    if (old) {
      if (old.signature !== digest) throw fault('OPERATION_CONFLICT')
      const prior = old.result as { error?: string; details?: Record<string, unknown> } | undefined
      if (prior?.error) throw replayFailure({ error: prior.error, details: prior.details })
      return { answer: snapshot(row) }
    }
    const job = this.jobs.get(id)
    if (!job || job.control.signal.aborted || row.status !== 'waiting') throw fault('INVALID_PHASE')
    await this.authorize(job, 'read')
    if (request.action === 'finish_handoff') {
      if (row.data.owner !== 'upstream') throw fault('INVALID_PHASE')
      const answer = this.awaitResult(job, signal)
      try {
        const response = await this.serial(job, async () => {
          // A read-only native host can return its answer through northbound
          // MCP alone. Never infer a successful write or review from a body.
          if (job.row.data.mode === 'readonly' && job.row.data.next_action === 'handoff_required' &&
              !job.turn) await this.invoke(job, 'claim_turn', { turn_id: localTurn })
          return this.invoke(job, 'submit_turn', {
            turn_id: localTurn, action: 'deliver', operation_id, body: request.body, review: request.review,
          }, digest)
        })
        if (response?.next_action === 'supply_body') job.reply?.({ ...snapshot(job.row), next_action: 'supply_body' })
        return { answer }
      } catch (error) {
        job.reply?.(snapshot(job.row))
        job.reply = undefined
        throw error
      }
    }
    if (request.action !== 'answer' || !request.answer?.trim() || !request.question_id ||
        row.data.next_action !== 'needs_input' || row.data.question_id !== request.question_id) throw fault('INVALID_PHASE')
    const prompt = [row.data.request.prompt, row.data.question, request.answer].join('\n\n')
    checkLength(prompt)
    this.store.transaction(() => {
      this.store.beginOperation({ delegation_id: id, operation_id, kind: 'answer', signature: digest })
      this.save(job, {
        request: { ...row.data.request, prompt }, question_id: undefined, question: undefined, next_action: 'none',
      }, 'queued')
      this.store.finishOperation(id, operation_id, { status: 'queued' })
    })
    const answer = this.awaitResult(job, signal)
    this.scheduler.add(job)
    return { answer }
  }

  private async admit(actor: Actor, request: Request, digest: string, signal?: AbortSignal, scope?: Scope) {
    if (this.closed || signal?.aborted) throw fault('CANCELLED')
    if (!this.options.dispatcher) throw fault('NOT_CONNECTED')
    if (actor.delegation_id && request.delegation_id && actor.delegation_id !== request.delegation_id) {
      throw fault('FORBIDDEN')
    }
    const id = actor.delegation_id ?? request.delegation_id ?? randomUUID()
    if (actor.cwd && !actor.disabled && actor.caller) await this.options.config.refreshFor(actor.agent, actor.cwd)
    const route = await resolveRoute(this.options.config, actor, { ...request, delegation_id: id })
    try {
      if (this.closed || signal?.aborted) throw fault('CANCELLED')
      const original = signature([digest, route.identity, route.mode])
      if (this.store.delegation(id)) {
        const row = this.owned(actor, id)
        if (row.signature !== original) throw fault('DELEGATION_CONFLICT')
        route.lease.close()
        return { answer: snapshot(row) }
      }
      if (request.deadline && request.deadline <= Date.now()) throw fault('TIMEOUT')
      const { identity, caller, tree_id, workspaceId: workspace, session, mode } = route
      if (mode !== 'readonly' && [...this.jobs.values()].some(holder =>
        holder.actor.agent === actor.agent && holder.row.writer && holder.row.tree_id === tree_id &&
        holder.actor.requires?.includes(id))) throw fault('WAIT_CYCLE')
      if (request.verify_presets?.some(key => !route.workspace.presets[key]?.usage.includes('verify') ||
          route.workspace.gatekeeper.upstream_presets?.includes(key))) {
        throw fault('CONFIG_FORBIDDEN')
      }
      if (scope?.source_delegation_id) {
        const source = this.owned(actor, scope.source_delegation_id)
        if (source.data.identity !== identity || source.data.scope || source.status !== 'completed') {
          throw fault('REVIEW_SOURCE_INVALID')
        }
      }
      const sessionKey = scope ? signature(['review', identity, id]) : identity
      this.checkSession(identity)
      const web = this.webEnabled
        ? resolveWebPreferences(request.web, actor.session_web, this.options.config.current.session_preferences?.[identity]?.web,
            route.lease.agent.web,
            route.workspace.web, this.options.config.current.egolite.web)
        : undefined
      const row = this.store.transaction(() => {
        const { binding_id, data, completed } = scope
          ? this.store.bind({ identity: sessionKey, tree_id })
          : bindSession(this.store, route)
        const summary = (data as { handoff_summary?: string } | null)?.handoff_summary
        if (summary && !completed) {
          request.prompt = summary + '\n\n' + request.prompt
          checkLength(request.prompt)
        }
        return this.store.createDelegation({
          delegation_id: id, binding_id, caller, signature: original,
          data: {
            authority: this.authority(actor), progress: { plan: request.plan },
            autoInput: actor.trigger === 'auto',
            agent: actor.agent, branch: route.branch && sanitize(route.branch, this.options.config.current),
            owner: scope ? 'reviewer' : 'developer', next_action: 'none',
            identity, session, workspace, mode, request, scope, web,
          },
        }).record
      })
      const job = this.attach(actor, row, route)
      const answer = this.awaitResult(job, signal)
      if (request.deadline) this.timer(job, request.deadline)
      this.scheduler.add(job)
      return { answer }
    } catch (error) {
      route.lease.close()
      throw error
    }
  }

  private awaitResult(job: Job, signal?: AbortSignal) {
    const cancel = () => { void this.stop(job, 'CANCELLED') }
    signal?.addEventListener('abort', cancel, { once: true })
    return new Promise<unknown>(resolve => {
      job.reply = response => {
        signal?.removeEventListener('abort', cancel)
        resolve(response)
      }
    })
  }

  private reserve(job: Job) {
    if (job.control.signal.aborted) return false
    try {
      job.route.lease.assertActive('dispatch')
    } catch (error) {
      if (reason(error) !== 'CONFIG_PAUSED') void this.stop(job, reason(error))
      return false
    }
    for (const [id, session] of this.order) {
      if (id === job.id) break
      if (session === job.session) return false
    }
    if (job.route.mode === 'readonly' && !job.row.data.scope) return true
    if (!this.store.acquireWriter(job.id)) return false
    job.row.writer = true
    return true
  }

  private timer(job: Job, deadline: number) {
    clearTimeout(job.timer)
    job.timer = setTimeout(() => {
      if (deadline > Date.now()) this.timer(job, deadline)
      else void this.stop(job, 'TIMEOUT')
    }, Math.min(deadline - Date.now(), 2147483647)).unref()
  }

  private guard(job: Job) {
    const { workspace } = job.route
    return new PathGuard(workspace.root, { ...workspace, protected_paths: this.options.protected_paths })
  }

  private async satisfied(job: Job) {
    const { satisfied, plan } = job.row.data.request
    if (!satisfied?.length) return false
    const paths = new Set(satisfied.map(item => item.path))
    if (paths.size !== satisfied.length || [...paths].some(path => path.startsWith('@')) ||
        plan?.steps.some(step => !step.paths.length || step.paths.some(path => !paths.has(path)))) return false
    const guard = this.guard(job)
    for (const { path, sha256 } of satisfied) {
      const files = await consistent(() => readBatch(guard, [path], 8 * 1024 * 1024))
      const source = files.get(path)
      if (!source || !('hash' in source) || 'sha256:' + source.hash !== sha256) return false
    }
    return true
  }

  private async preflight(job: Job, deadline: number) {
    if (!await this.satisfied(job)) return false
    this.save(job, { deadline }, 'active')
    this.timer(job, deadline)
    const turn = await this.createTurn(job, 'developer', true)
    job.turn = turn
    await this.invoke(job, 'claim_turn', { turn_id: localTurn })
    const verification = await this.invoke(job, 'submit_turn', {
      turn_id: localTurn, operation_id: randomUUID(), action: 'verify',
    })
    if (!this.jobs.has(job.id) || job.control.signal.aborted || job.row.status !== 'active') return true
    if (!verification?.accepted) {
      job.turn = undefined
      return false
    }
    if (!await this.satisfied(job)) throw fault('VERSION_CHANGED')
    if (turn.pendingChecks().length) {
      await this.handoff(job, 'ACCEPTANCE_REQUIRED', false)
      return true
    }
    const result = {
      reason: 'ALREADY_SATISFIED', body: 'The requested versions were already present. Fixed checks passed.',
      source: 'facts', files_changed: [], version: verification.version,
    }
    this.store.audit({ delegation_id: job.id, kind: 'preflight', data: result })
    await this.deliver(job, turn, result, receipt(result))
    return true
  }

  private async start(job: Job) {
    const { route, id: delegation_id, row: { data } } = job
    await route.recheck()
    route.lease.assertActive('dispatch')
    if (job.control.signal.aborted) return
    if (this.options.dispatcher?.archive && this.store.pages.load(job.row.binding_id)?.archived) {
      await this.settle(job, 'PAGE_ARCHIVED')
      return
    }
    const deadline = data.deadline ?? Math.min(data.request.deadline ?? Infinity,
      Date.now() + route.workspace.turn_timeout_sec * 1000)
    if (deadline <= Date.now()) throw fault('TIMEOUT')
    const executor = randomBytes(32).toString('hex')
    if (data.pause_version && job.turn && await job.turn.version() !== data.pause_version) throw fault('VERSION_CHANGED')
    job.turn = undefined
    const role = data.owner
    if (role === 'upstream') throw fault('INVALID_PHASE')
    if (data.mode === 'patch' && !data.deadline && data.request.satisfied?.length &&
        await this.preflight(job, deadline)) return
    if (role === 'reviewer' && !job.target) {
      job.target = await this.target(job)
      if (job.control.signal.aborted) return
      if (!job.target.review_paths.length) {
        this.save(job, { result: { reason: 'NO_CHANGES', files_changed: [] } })
        this.end(job, 'completed')
        return
      }
    }
    const binding_id = role === 'reviewer' && !data.scope
      ? this.store.bind({ identity: signature(['reviewer', delegation_id, randomUUID()]), tree_id: route.tree_id }).binding_id
      : job.row.binding_id
    const { turn_id, record } = this.store.transaction(() => {
      this.save(job, { deadline, pause_version: undefined }, 'active')
      const issued = this.store.issueTurn({
        delegation_id, role, expires_at: deadline, data: {
          binding_id, executor_hash: sha256(executor), native_delivery: this.options.dispatcher?.nativeDelivery, requires_receipt: data.web ? true : undefined,
        },
      })
      this.store.audit({ delegation_id, stage_id: issued.record.stage_id, kind: 'stage_started' })
      return issued
    })
    job.ticket = record
    const wake = Object.freeze({ delegation_id, binding_id, turn_id, role, deadline, executor, stage_id: record.stage_id })
    job.wake = wake
    this.timer(job, deadline)
    // A dispatcher may itself wait for the entire turn. Never await it under a job lock.
    const failed = (error: unknown) => {
      if (job.wake === wake) {
        void this.stop(job, this.webEnabled ? reason(error) : 'DISPATCH_FAILED')
      }
    }
    try {
      const files = role === 'developer' && data.request.attachments?.length &&
        !this.store.turns(job.id).some(t => t.data.claimed) ? data.request.attachments : undefined
      const web = data.web && {
        preferences: data.web,
        appMention: this.options.config.current.server.app_mention,
        authorize: () => this.authorize(job, 'read'),
        attachments: files?.length ? async () => {
          if (!files.every(file => job.actor.approved_attachments?.includes(file))) throw fault('ATTACHMENT_FORBIDDEN')
          await this.authorize(job, 'read')
          return readAttachments(this.guard(job), files, text => this.clean(job, text))
        } : undefined,
      }
      Promise.resolve(this.options.dispatcher!.dispatch(wake, web)).catch(failed)
    } catch (error) { failed(error) }
  }

  private journal(row: Row): JournalOwner {
    return {
      binding_id: row.binding_id,
      snapshots: id => this.store.snapshots(id),
      closed: () => this.store.delegations().filter(other =>
        other.tree_id === row.tree_id && !other.writer && ['completed', 'failed', 'cancelled'].includes(other.status)),
    }
  }

  private async target(job: Job): Promise<Target> {
    const guard = this.guard(job)
    const { scope } = job.row.data
    if (!scope) throw fault('REVIEW_SCOPE_REQUIRED')
    if (!scope.source_delegation_id) return selectTarget(guard, scope)
    const source = this.owned(job.actor, scope.source_delegation_id)
    const review_changes = await new Patcher(guard, {
      delegation_id: source.delegation_id, journal: this.journal(source),
    }).netChanges()
    const review_paths = review_changes.map(change => change.path).sort()
    if (signature(source.data.result?.files_changed ?? []) !== signature(review_paths)) throw fault('REVIEW_INCOMPLETE')
    return outcomeTarget(guard, review_changes, source.data, source.data.result)
  }

  private ticket(executor: string, token: string) {
    const ticket = this.store.turn(token)
    const job = ticket && this.jobs.get(ticket.delegation_id)
    if (!ticket || !job || job.control.signal.aborted ||
        ticket.stage_id !== job.ticket?.stage_id || ticket.data.binding_id !== job.wake?.binding_id ||
        ticket.role !== job.row.data.owner ||
        !timingSafeEqual(Buffer.from(sha256(executor)), Buffer.from(ticket.data.executor_hash))) throw fault('FORBIDDEN')
    return job
  }

  private async authorize(job: Job, action: 'read' | 'write' | 'exec') {
    await job.route.recheck()
    job.route.lease.assertActive(action)
    if (job.control.signal.aborted || this.closed || !this.jobs.has(job.id)) throw fault('CANCELLED')
    if (Date.now() >= (job.row.data.deadline ?? 0)) throw fault('TIMEOUT')
    if (action !== 'read' && (!job.row.writer || job.row.data.owner === 'reviewer')) throw fault('FORBIDDEN')
  }

  private updateTicket(job: Job, status: TurnState, changes: Partial<TurnData> = {}) {
    const current = job.ticket
    if (!current || job.control.signal.aborted) return
    job.ticket = this.store.updateTurn(current.stage_id, current.version, {
      status, data: { ...current.data, ...changes },
    })
  }

  private async stage(job: Job) {
    const { owner, next_action } = job.row.data
    job.turn ??= await this.createTurn(job, next_action === 'review_required' ? 'reviewer' : owner)
    return job.turn
  }

  private async createTurn(job: Job, role: JobData['owner'], preflight = false) {
    const { Turn } = await import('./turn.js')
    const { id: delegation_id, row: { data }, route: { workspace } } = job
    const { request } = data
    const { gatekeeper } = workspace
    const verify_presets = [...new Set([...gatekeeper.verify_presets, ...(request.verify_presets ?? [])])]
    // Real scripts require the scoped platform runner. Registered host
    // assertions can verify data without enabling arbitrary project scripts.
    const { agent } = job.route.lease
    const confined = agent.type === 'mock' && !this.webEnabled
    const policy = { ...workspace, gatekeeper: { ...gatekeeper, verify_presets } }
    const check = this.options.dispatcher?.verification?.(policy)
    const runner = !confined && check === undefined && policy.trusted && role !== 'reviewer' && data.mode !== 'readonly'
      && Object.values(policy.presets).some(preset => preset.cmd !== worktreeCommand) && policy.gatekeeper.verify_presets.every(name =>
        policy.presets[name]?.cmd !== 'gemux:assert') ? await probeRunner(policy, this.options.protected_paths) : undefined
    const ctx: TurnContext = {
      execution: {
        active: (confined || !!runner?.available) && agent.modes.includes('exec') && job.actor.modes?.includes('exec') !== false,
        verify: confined || !!check || !!runner?.available || usesWorktreeCheck(policy), check: check ?? undefined, runner,
      },
      delegation_id, journal: this.journal(job.row), stage_id: job.ticket?.stage_id,
      ...job.target, role, findings: data.correction && role !== 'reviewer' &&
        !(role === 'upstream' && data.progress.pending_acceptance?.length) ? data.review?.findings : undefined,
      mode: role === 'reviewer' ? 'readonly' : data.mode,
      workspace: policy,
      prompt: request.prompt!, deadline: data.deadline!,
      protected_paths: this.options.protected_paths,
      context_files: role === 'reviewer' ? undefined : request.context_files, constraints: request.constraints,
      acceptance_criteria: request.acceptance_criteria,
      preflight_satisfied: preflight ? request.satisfied : undefined,
      signal: AbortSignal.any([job.control.signal, this.shutdown.signal]), progress: structuredClone(role === 'reviewer' ? data.review_progress ?? {} : data.progress),
      authorize: action => this.authorize(job, action),
      status: status => this.updateTicket(job, status),
      save: progress => {
        const clean = this.clean(job, progress)
        if (role === 'reviewer') return this.save(job, { review_progress: clean })
        const { handoff } = job.row.data
        if (role === 'upstream' && handoff && gatekeeper.upstream_presets?.length) {
          return this.save(job, { progress: clean, handoff: { ...handoff, pending_acceptance: clean.pending_acceptance } })
        }
        this.save(job, { progress: clean })
      },
      record: snapshot => {
        const prior = this.store.snapshots(delegation_id).find(item => item.snapshot_id === snapshot.snapshot_id)
        this.store.saveSnapshot({ ...snapshot, stage_id: prior ? prior.stage_id : job.ticket?.stage_id })
      },
    }
    return new Turn(ctx)
  }

  private clean<T>(job: Job | undefined, value: T) {
    const credentials = [...this.jobs.values()].flatMap(active => active.wake ? [active.wake.executor] : [])
    return sanitize(value, this.options.config.current, job?.route.lease.agent.token ?? '', ...credentials)
  }

  private serial<T>(job: Job, run: () => Promise<T>) {
    const result = job.serial.then(run)
    job.serial = result.then(() => {}, () => {})
    return result
  }

  /** The ticket selects an existing immutable dispatch, never a path supplied by the model. */
  async nativeSouth<N extends keyof SouthInputs>(name: N, input: SouthInputs[N], signal: AbortSignal) {
    const ticket = this.store.turn(input.turn_id)
    const wake = ticket && this.jobs.get(ticket.delegation_id)?.wake
    const dispatcher = this.options.dispatcher
    if (!wake || wake.stage_id !== ticket?.stage_id || !dispatcher?.nativeCall) throw fault('FORBIDDEN')
    const response = await dispatcher.nativeCall(wake, name, input, () => this.south(wake.executor, name, input, signal))
    if (name === 'claim_turn') this.observedClaim = true
    return response
  }

  async south<N extends keyof SouthInputs>(
    executor: string, name: N, input: SouthInputs[N], signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.closed || signal?.aborted) throw fault('CANCELLED')
    const job = this.ticket(executor, input.turn_id)
    const cancel = () => { void this.stop(job, 'CANCELLED') }
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      return await this.serial(job, () => {
        this.ticket(executor, input.turn_id)
        return this.invoke(job, name, input)
      })
    } finally {
      signal?.removeEventListener('abort', cancel)
    }
  }

  async takeover<N extends keyof SouthInputs>(
    actor: Actor, id: string, name: N, args: Omit<SouthInputs[N], 'turn_id'>, signal?: AbortSignal,
  ): Promise<unknown> {
    const row = this.owned(actor, id)
    const job = this.jobs.get(id)
    if (!job || job.wake || row.data.owner !== 'upstream' || row.status !== 'waiting') throw fault('INVALID_PHASE')
    await this.checkRoute(actor, row)
    const parsed = southInputs[name].safeParse({ ...args, turn_id: localTurn })
    if (!parsed.success) throw fault('INVALID_REQUEST')
    const input = parsed.data as SouthInputs[N]
    if ('action' in input && input.action !== 'plan' && input.action !== 'verify') throw fault('INVALID_PHASE')
    const cancel = () => { void this.stop(job, 'CANCELLED') }
    if (signal?.aborted) { cancel(); throw fault('CANCELLED') }
    signal?.addEventListener('abort', cancel, { once:true })
    try {
      return await this.serial(job, () => {
        if (signal?.aborted || job.control.signal.aborted) throw fault('CANCELLED')
        if (job.row.data.owner !== 'upstream' || job.row.status !== 'waiting') throw fault('INVALID_PHASE')
        return this.invoke(job, name, input)
      })
    } finally {
      signal?.removeEventListener('abort', cancel)
    }
  }

  private async invoke<N extends keyof SouthInputs>(
    job: Job, name: N, input: SouthInputs[N], digest?: string,
  ) {
    await this.authorize(job, 'read')
    checkIdentifiers(input, text => this.clean(job, text))
    const turn = await this.stage(job)
    const { id: delegation_id, ticket } = job
    const { correction, owner, next_action, handoff } = job.row.data
    if (owner === 'upstream' && handoff && 'operation_id' in input && next_action !== 'review_required') {
      const conflicts = await conflictPaths(this.guard(job), this.store.snapshots(job.id) as Snapshot[])
      if (conflicts.length || handoff.conflicts?.length) this.save(job, { handoff: { ...handoff, conflicts } })
      requireIndependent(job.row.data.progress, conflicts, input)
    }
    if (correction && owner !== 'reviewer' && next_action !== 'review_required') {
      const postCheck = owner === 'upstream' && job.row.data.progress.verification?.accepted &&
        'preset' in input && turn.pendingChecks().includes(input.preset)
      if (name === 'rollback_turn' || (name === 'scoped_exec' && !postCheck) ||
          ('edits' in input && input.edits.some(edit => !correction.paths.includes(edit.path)))) {
        throw fault('REPAIR_SCOPE')
      }
      if ('action' in input && input.action === 'verify' && await turn.version() === correction.version) {
        throw fault('VERSION_UNCHANGED')
      }
    }
    const operation_id = 'operation_id' in input ? input.operation_id : undefined
    if (operation_id) {
      const { turn_id: _, ...args } = input
      const operation = this.store.beginOperation({
        delegation_id, stage_id: ticket?.stage_id, operation_id, kind: name,
        signature: digest ?? signature([job.row.caller, ticket?.stage_id, name, args]),
        data: {
          action: 'action' in input ? input.action : undefined, version: job.row.data.progress.version,
          step_id: 'step_id' in input ? input.step_id : undefined, verify: 'verify' in input ? input.verify : undefined,
        },
      })
      if (!operation.fresh) {
        if (!operation.record.finished) throw fault('RECOVERY_REQUIRED')
        const result = operation.record.result as {
          error?: string; details?: Record<string, unknown>; reply?: Record<string, unknown>
        }
        if (result.error) throw replayFailure({ error: result.error, details: result.details })
        return result.reply
      }
    }
    let response: Awaited<ReturnType<Turn['call']>>
    try {
      response = await turn.call(name, input)
    } catch (error) {
      const code = reason(error)
      if (code === 'RECOVERY_REQUIRED') {
        this.revoke(job, 'failed')
        this.end(job, 'recovering', code)
      } else if (operation_id) {
        const failure = this.clean(job, safeFailure(error))
        this.store.finishOperation(delegation_id, operation_id, failure)
        throw replayFailure(failure)
      }
      throw error
    }
    const { event } = response
    const reply = this.clean(job, response.reply)
    this.store.transaction(() => {
      if (operation_id) this.store.finishOperation(delegation_id, operation_id, { reply, event })
      if (name === 'claim_turn') this.updateTicket(job, 'running', { claimed: true })
      if (name === 'batch_read' && ticket?.data.native_delivery && ticket.data.claimed &&
          !ticket.data.nativeRead && Array.isArray(reply.items) &&
          reply.items.some(item => typeof item.text === 'string' && !item.error)) {
        this.updateTicket(job, ticket.status, { nativeRead: true })
      }
      if (event && !job.control.signal.aborted) this.revoke(job, event === 'deliver' ? 'done' : 'failed')
    })
    if (!event) return reply
    if (event === 'uncertain') this.end(job, 'recovering', 'RECOVERY_REQUIRED')
    else if (!job.control.signal.aborted) {
      try {
        if (event === 'deliver') {
          if (job.wake && this.options.dispatcher?.finish) await this.confirmStop(job, true)
          await this.authorize(job, 'read')
          const delivery = receipt(reply, 'body' in input ? input.body : undefined)
          await this.deliver(job, turn, reply, delivery)
        } else if (event === 'handoff') {
          await this.confirmStop(job)
          await this.handoff(job, typeof reply.reason === 'string' ? reply.reason : 'HANDOFF_REQUESTED', false)
        } else if (event === 'clarify') {
          await this.confirmStop(job)
          const question = reply.question
          if (typeof question !== 'string' || !question.trim()) throw fault('INVALID_QUESTION')
          const pause_version = await turn.version()
          this.save(job, {
            question, question_id: randomUUID(), pause_version, next_action: 'needs_input',
          }, 'waiting')
          if (job.row.writer) {
            this.store.releaseWriter(job.id)
            job.row.writer = false
          }
          this.pause(job)
        } else {
          await this.confirmStop(job)
          await this.settle(job, event.toUpperCase())
        }
      } catch (error) {
        this.end(job, 'recovering', reason(error))
        throw error
      }
    }
    return reply
  }

  private async complete(job: Job, turn: Turn, result: Record<string, unknown>, delivery: Receipt) {
    if (turn.pendingChecks().length) throw fault('ACCEPTANCE_REQUIRED')
    if (result.reason === 'ALREADY_SATISFIED' && !await this.satisfied(job)) throw fault('VERSION_CHANGED')
    if (job.row.data.mode !== 'readonly') {
      if (await turn.version() !== result.version) throw fault('VERSION_CHANGED')
      await turn.changes()
    }
    await this.authorize(job, 'read')
    await turn.finish()
    this.store.transaction(() => {
      this.store.countCompleted(job.row.binding_id)
      this.save(job, { delivery, result, candidate: undefined, next_action: 'none', error: undefined }, 'completed')
      this.store.audit({
        delegation_id: job.id, kind: 'delivery',
        data: { bytes: delivery.bytes, sha256: delivery.sha256, source: delivery.source },
      })
    })
    this.end(job, 'completed')
  }

  private next(job: Job, owner: Wake['role']) {
    job.wake = undefined
    job.turn = undefined
    this.save(job, { owner, next_action: 'none' }, 'queued')
    this.scheduler.remove(job)
    this.scheduler.add(job)
  }

  private async deliver(job: Job, turn: Turn, result: Record<string, unknown>, delivery: Receipt) {
    const { data } = job.row
    const { workspace } = job.route
    if (data.owner === 'reviewer' || data.next_action === 'review_required') {
      return this.acceptReport(job, turn, result, delivery)
    }
    if (workspace.review === 'off' || data.mode === 'readonly') return this.complete(job, turn, result, delivery)
    if (data.correction?.version === result.version) throw fault('VERSION_UNCHANGED')
    const target = await outcomeTarget(this.guard(job), await turn.changes(), data, result)
    if (!target.review_paths.length) {
      if (workspace.review === 'required') return this.settle(job, 'REVIEW_SCOPE_REQUIRED')
      return this.complete(job, turn, result, delivery)
    }
    job.developer = turn
    job.target = target
    this.save(job, { candidate: { result, delivery, owner: data.owner }, review_progress: {} })
    if (data.handoff?.fault) this.fallbackReview(job)
    else this.next(job, 'reviewer')
  }

  private fallbackReview(job: Job) {
    job.turn = undefined
    this.save(job, { owner: 'upstream', next_action: 'review_required', review_progress: {} }, 'waiting')
    this.pause(job)
  }

  private async acceptReport(job: Job, turn: Turn, result: Record<string, unknown>, delivery: Receipt) {
    const { candidate, owner, scope, progress, correction } = job.row.data
    const review = southInputs.submit_turn.shape.review.parse(result.review)
    if (!review || !job.target || typeof result.version !== 'string') throw fault('REVIEW_INCOMPLETE')
    if (await turn.version() !== result.version) throw fault('VERSION_CHANGED')
    const report: Report = {
      ...review, source: owner === 'upstream' ? 'upstream' : 'reviewer',
      approved: review.verdict === 'APPROVE' && !review.findings.some(item => item.severity === 'BLOCKER'),
      body: delivery.body, version: progress.version ?? result.version, scope_version: result.version,
      paths: job.target.review_paths, coverage: result.coverage,
    }
    this.store.audit({ delegation_id: job.id, kind: 'review', data: report })
    this.save(job, { review: report })
    // A standalone review is itself a report, even if the reviewed work was rejected.
    if (scope) return this.complete(job, turn, result, delivery)
    if (!candidate || !job.developer) throw fault('REVIEW_SOURCE_INVALID')
    const developer = job.developer
    verifyReceipt(candidate.delivery)
    if (await developer.version() !== candidate.result.version) throw fault('VERSION_CHANGED')
    await developer.changes()
    this.save(job, { owner: candidate.owner })
    if (report.approved || job.route.workspace.review === 'advisory') {
      return this.complete(job, developer, candidate.result, candidate.delivery)
    }
    const paths = correctionPaths(report)
    const upstream = candidate.owner === 'upstream'
    if (correction || !paths || !progress.version || job.row.data.mode !== 'patch' ||
        (!upstream && !progress.verification?.remaining)) return this.settle(job, 'REVIEW_NOT_APPROVED')
    await this.authorize(job, 'write')
    const guard = this.guard(job)
    for (const path of paths) await guard.write(path)
    job.target = undefined
    job.developer = undefined
    job.turn = undefined
    job.wake = undefined
    this.save(job, {
      candidate: undefined, correction: { version: progress.version, paths },
      progress: { ...progress, version: undefined, verification: undefined, requested_body: false },
    })
    if (upstream) {
      this.save(job, { owner: 'upstream', next_action: 'handoff_required' }, 'waiting')
      this.pause(job)
    } else this.next(job, 'repair')
  }

  private async handoff(job: Job, cause: string, failed: boolean) {
    await this.authorize(job, 'read')
    if (job.row.data.owner === 'upstream') throw fault('INVALID_PHASE')
    if (job.row.data.owner === 'reviewer') {
      if (!failed) throw fault('INVALID_PHASE')
      this.fallbackReview(job)
      return
    }
    const version = await job.turn?.version()
    const conflicts = await conflictPaths(this.guard(job), this.store.snapshots(job.id) as Snapshot[])
    const files_changed = conflicts.length ? undefined : (await job.turn?.changes())?.map(file => file.path)
    const { plan, applied, completed, pending_acceptance } = job.row.data.progress
    this.save(job, {
      owner: 'upstream', next_action: 'handoff_required',
      handoff: { reason: cause, fault: failed, version, conflicts, files_changed, plan, applied, completed, pending_acceptance },
    }, 'waiting')
    job.turn = undefined
    this.pause(job)
  }

  private async confirmStop(job: Job, delivered = false) {
    const wake = job.wake
    job.wake = undefined
    if (!wake) return
    // A late stop or probe must not grant another writer. During shutdown
    // allow a synchronous acknowledgement, but keep no indefinite network wait.
    // The grant is already revoked. Allow bounded read-only cleanup even
    // when the business deadline itself was the reason for stopping.
    const remaining = this.closed ? 0 : Math.max(1000, Math.min(wake.deadline - Date.now(), 2147483647))
    let expire!: () => void
    const timeout = new Promise<never>((_, reject) => { expire = () => reject(fault('STOP_UNCONFIRMED')) })
    const timer = setTimeout(expire, Math.max(remaining, 0))
    this.shutdown.signal.addEventListener('abort', expire, { once: true })
    const { dispatcher } = this.options
    try {
      if (delivered && dispatcher?.finish) {
        await Promise.race([dispatcher.finish(wake), timeout])
      } else {
        await Promise.race([dispatcher?.stop?.(wake), timeout])
        if (!dispatcher?.probe ||
            await Promise.race([dispatcher.probe(wake), timeout]) !== 'stopped') throw fault('STOP_UNCONFIRMED')
      }
      const stage_id = this.store.turns(job.id).at(-1)?.stage_id
      this.store.audit({ delegation_id: job.id, stage_id, kind: 'stopped' })
    } catch {
      throw fault('STOP_UNCONFIRMED')
    } finally {
      clearTimeout(timer)
      this.shutdown.signal.removeEventListener('abort', expire)
    }
  }

  private pause(job: Job) {
    this.scheduler.remove(job)
    job.reply?.(snapshot(job.row))
    job.reply = undefined
  }

  private revoke(job: Job, status: TurnState) {
    if (!job.ticket) return
    if (this.store.turn(job.wake!.turn_id)) this.updateTicket(job, status)
    this.store.revokeTurn(job.ticket.stage_id)
    job.ticket = undefined
  }

  /** End only this caller's blocked handoff. An old checkpoint cannot prove a current conflict. */
  private async rejectConflict(actor: Actor, id: string, input: Request) {
    const prior = this.owned(actor, id, false, input)
    await this.checkRoute(actor, prior)
    const job = this.jobs.get(id)
    const closedConflict = (row: Row) => row.status === 'cancelled' && row.data.error?.code === 'HANDOFF_CONFLICT'
    if (!job) {
      const row = this.owned(actor, id, false, input)
      if (closedConflict(row)) return snapshot(row)
      throw fault('INVALID_PHASE')
    }
    return this.serial(job, async () => {
      const row = this.owned(actor, id, false, input)
      if (closedConflict(row)) return snapshot(row)
      if (job.stopping || job.wake || job.ticket || row.status !== 'waiting' ||
          row.data.owner !== 'upstream' || row.data.next_action !== 'handoff_required' ||
          !row.data.handoff?.conflicts?.length || row.data.delivery) throw fault('INVALID_PHASE')
      await this.authorize(job, 'read')
      const paths = await conflictPaths(this.guard(job), this.store.snapshots(id) as Snapshot[])
      if (job.stopping || !paths.some(path => row.data.handoff!.conflicts!.includes(path))) throw fault('INVALID_PHASE')
      await this.settle(job, 'HANDOFF_CONFLICT', 'cancelled')
      return snapshot(this.store.delegation(id)!)
    })
  }

  async cancel(actor: Actor, id: string) {
    const row = this.owned(actor, id, true)
    const job = this.jobs.get(id)
    if (job) await this.stop(job, 'CANCELLED')
    else if (this.order.has(id)) this.cancelStored(row)
    return this.status(actor, id)
  }

  private cancelStored(row: Row) {
    const { delegation_id: id, writer } = row
    const last = this.store.turns(id).at(-1)
    const stopped = !last || last.revoked && ((last.status === 'done' && !last.data.requires_receipt) ||
      this.store.events(id).some(event => event.stage_id === last.stage_id && event.kind === 'stopped'))
    const safe = stopped && ['queued', 'waiting'].includes(row.status) &&
      !this.store.pending().some(op => op.delegation_id === id)
    this.store.transaction(() => {
      this.store.audit({
        delegation_id: id, kind: safe ? 'cancelled' : 'interrupted', data: { status: 'cancelled' },
      })
      this.store.updateDelegation(id, row.version, {
        status: safe ? 'cancelled' : 'recovering',
        data: { ...row.data, error: { code: 'CANCELLED' }, next_action: safe ? 'none' : 'reconcile' },
      })
    })
    if (safe) {
      if (writer) this.store.releaseWriter(id)
      this.order.delete(id)
    }
  }

  private stop(job: Job, code: string) {
    if (job.stopping) return job.stopping
    job.control.abort()
    if (job.ticket) this.store.revokeTurn(job.ticket.stage_id)
    job.stopping = job.serial.then(async () => {
      if (!this.jobs.has(job.id)) return
      if (job.row.status === 'recovering') {
        if (code === 'CANCELLED') {
          this.cancelStored(this.store.delegation(job.id)!)
          job.row = this.store.delegation(job.id)!
        }
        this.end(job, 'recovering', code)
        return
      }
      if (job.wake) {
        try {
          await this.confirmStop(job)
        } catch {
          this.end(job, 'recovering', 'STOP_UNCONFIRMED')
          return
        }
      }
      if (code === 'SEND_UNCONFIRMED' || code === 'PAGE_PENDING') {
        this.end(job, 'recovering', code)
        return
      }
      if (['PAGE_LOGIN', 'PAGE_APPROVAL', 'PAGE_DRAFT'].includes(code) && !this.closed &&
          job.ticket && job.row.data.owner === 'developer' && !job.ticket.data.claimed &&
          !this.store.turns(job.id).some(t => t.data.claimed)) {
        const stage_id = job.ticket.stage_id
        this.store.transaction(() => {
          this.store.audit({ delegation_id: job.id, stage_id, kind: 'web_unsent', data: { code } })
          this.save(job, { error: { code }, next_action: 'needs_human' }, 'waiting')
        })
        clearTimeout(job.timer)
        if (job.row.writer) this.store.releaseWriter(job.id)
        job.route.lease.close()
        this.jobs.delete(job.id)
        this.pause(job)
        return
      }
      // A configured bridge can retire an unsent wake before a browser connects.
      // The stop receipt above is still mandatory. A pending send cannot transfer.
      const unclaimed = (code === 'NOT_CONNECTED' || code === 'NO_NATIVE_CLAIM') && job.ticket?.data.native_delivery &&
        !job.ticket.data.claimed && !this.store.pages.load(job.ticket.data.binding_id)?.pending
      if ((code === 'DISPATCH_FAILED' || unclaimed) && !this.closed) {
        job.control = new AbortController()
        job.ticket = undefined
        job.stopping = undefined
        try {
          await this.handoff(job, code, true)
        } catch (error) {
          this.end(job, 'recovering', reason(error))
        }
        return
      }
      await this.settle(job, code)
    })
    return job.stopping
  }

  /** A cancelled or failed task can own committed changes. Mark its journal
   * closed only after a confirmed stop and before releasing the reservation. */
  private async settle(job: Job, code: string, status: 'failed' | 'cancelled' = code === 'CANCELLED' ? 'cancelled' : 'failed') {
    if (job.row.writer && this.store.snapshots(job.id).length) {
      if (this.store.pending().some(op => op.delegation_id === job.id) ||
          job.row.data.progress.verification?.cleanup_confirmed === false) {
        return this.end(job, 'recovering', 'RECOVERY_REQUIRED')
      }
      if (!job.route.lease.revoked && !this.options.config.paused) {
        try {
          await job.route.recheck()
          const patcher = new Patcher(this.guard(job), {
            delegation_id: job.id, journal: this.journal(job.row), retention: job.route.workspace.snapshot_retention,
          })
          await patcher.finish()
        } catch (error) {
          return this.end(job, 'recovering', reason(error))
        }
      }
    }
    this.end(job, status, code)
  }

  private end(job: Job, status: DelegationState, code?: string) {
    clearTimeout(job.timer)
    if (job.row.status !== status) this.store.transaction(() => {
      if (status === 'completed') this.store.countCompleted(job.row.binding_id)
      this.save(job, {
        error: code ? { code } : undefined,
        next_action: status === 'recovering' ? 'reconcile' : 'none',
      }, status)
    })
    if (status !== 'recovering') this.store.audit({ delegation_id: job.id, kind: 'finished', data: { status } })
    if (job.row.writer && status !== 'recovering') this.store.releaseWriter(job.id)
    job.wake = undefined
    job.route.lease.close()
    this.jobs.delete(job.id)
    if (status !== 'recovering') this.order.delete(job.id)
    this.scheduler.remove(job)
    if (code === 'CONFIG_REVOKED') {
      job.reply?.({ delegation_id: job.id, status, error: { code }, next_action: 'none' })
    } else job.reply?.(snapshot(job.row))
  }

  async close() {
    this.closed = true
    this.shutdown.abort()
    this.unsubscribe()
    this.scheduler.close()
    await this.admissions
    await Promise.all([...this.jobs.values()].map(async job => {
      if (job.row.status !== 'waiting' || job.wake || job.reply) return this.stop(job, 'CANCELLED')
      clearTimeout(job.timer)
      job.control.abort()
      await job.serial
      job.route.lease.close()
      this.jobs.delete(job.id)
    }))
  }
}
