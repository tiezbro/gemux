import { basename } from 'node:path'
import type { Mode, Preset, Workspace } from '../config/schema.js'
import { Verifier, type VerificationResult, type VerificationState } from '../gatekeeper/verifier.js'
import { assess, type Check } from '../gatekeeper/report.js'
import { usesWorktreeCheck } from '../gatekeeper/worktree-check.js'
import type { BoundCheck } from '../gatekeeper/host-check.js'
import type { Plan, Review, SouthInputs } from '../mcp/contracts.js'
import { Executor } from '../sandbox/executor.js'
import { Patcher, type JournalOwner, type PatchResult, type Snapshot } from '../sandbox/patcher.js'
import { PathGuard } from '../sandbox/path-guard.js'
import { inspect } from '../sandbox/read-source.js'
import { WorkspaceReader } from '../sandbox/reader.js'
import { redact } from '../sandbox/redactor.js'
import { appliedSteps, checkPlan, checkRevision, refuse, stepFor } from './plan.js'
import { ReviewGuard, ReviewProof } from './proof.js'
import { ReadEvidence, type Conflict, type Satisfied } from './conflicts.js'
import { conflictPaths, requireIndependent } from './handoff.js'

export type Role = 'developer' | 'repair' | 'reviewer' | 'upstream'
type Changes = Awaited<ReturnType<Patcher['netChanges']>>

/** Durable progress survives role changes. A claim, read rights and cursors do not. */
export interface Progress {
  plan?: Plan
  history?: Plan[]
  applied?: string[]
  satisfied?: Satisfied[]
  conflicts?: Conflict[]
  retried?: string[]
  patches?: { step_id: string, snapshot_id: string, paths: string[] }[]
  completed?: string[]
  pending_acceptance?: string[]
  upstream_checks?: { preset: string; version: string; operation_id: string; run_id?: string; tests?: Check['tests'] }[]
  preflight_satisfied?: { path: string; sha256: string }[]
  verification?: VerificationResult
  checkpoint?: VerificationState
  developer_checkpoint?: VerificationState
  upstream?: boolean
  correction_version?: string
  version?: string
  frozen?: string
  requested_body?: boolean
}

export interface TurnContext {
  delegation_id: string
  journal?: JournalOwner
  stage_id?: string
  role: Role
  mode: Mode
  workspace: Workspace
  /** Trusted host restrictions. Standalone test turns use the workspace policy. */
  execution?: { active: boolean; verify: boolean; check?: BoundCheck; runner?: import('../sandbox/runner.js').RunnerStatus }
  deadline: number
  prompt: string
  context_files?: string[]
  constraints?: string[]
  acceptance_criteria?: string[]
  preflight_satisfied?: { path: string, sha256: string }[]
  progress: Progress
  signal: AbortSignal
  authorize(action: 'read' | 'write' | 'exec'): void | Promise<void>
  save(progress: Progress): void
  record(snapshot: Snapshot): void
  review_paths?: string[]
  review_base?: string
  review_changes?: Changes
  review_current?: boolean
  findings?: Review['findings']
  protected_paths?: string[]
  status?(s: 'running' | 'verifying'): void
}

export interface TurnResult {
  reply: Record<string, unknown>
  event?: 'handoff' | 'clarify' | 'deliver' | 'fail' | 'blocked' | 'uncertain'
}

type Request = { [N in keyof SouthInputs]: [N, SouthInputs[N]] }[keyof SouthInputs]

function verificationEvent(result: VerificationResult, correction: boolean, role: Role, mayRepair: boolean): TurnResult['event'] {
  if (!result.cleanup_confirmed) return 'uncertain'
  if (result.accepted) return
  if (correction) return 'blocked'
  if (mayRepair) return
  const errors = result.verification_errors
  const codeOnly = errors.some(e => e.category === 'code') &&
    errors.every(e => e.category === 'code' || e.category === 'dependency')
  return role !== 'upstream' && codeOnly ? 'handoff' : 'blocked'
}

/** One instance per authenticated stage. Engine serializes calls and owns the operation log. */
export class Turn {
  private readonly reader: WorkspaceReader
  private readonly patcher: Patcher
  private readonly executor: Executor
  private readonly verifier: Verifier
  private readonly proof?: ReviewProof
  private readonly reads: ReadEvidence
  private baseline?: Awaited<ReturnType<WorkspaceReader['snapshot']>>
  private progress: Progress
  private deliveryOnly = false
  private readonly correctionPaths?: Set<string>

  constructor(private readonly ctx: TurnContext) {
    const { workspace, protected_paths, delegation_id } = ctx
    this.progress = structuredClone(ctx.progress)
    if (ctx.role === 'upstream' && !this.progress.upstream) {
      // Never reopen a possibly running check. The old author's terminal
      // receipts remain available even when their last attempt was spent.
      const { checkpoint } = this.progress
      if (checkpoint && !checkpoint.result) refuse('RECOVERY_REQUIRED')
      this.progress.developer_checkpoint = checkpoint
      this.progress.checkpoint = undefined
      this.progress.upstream = true
      this.progress.correction_version = undefined
    }
    if (ctx.role === 'repair' || (ctx.role === 'upstream' && ctx.findings)) {
      const paths = ctx.findings?.flatMap(f => f.path && f.severity !== 'NIT' ? [f.path] : [])
      this.correctionPaths = new Set(paths)
      if (!this.progress.correction_version) {
        // A caller that only supplied the outstanding acceptance checks has
        // not started its own verification round yet.
        const prior = this.progress.checkpoint?.result ??
          (ctx.role === 'upstream' ? this.progress.developer_checkpoint?.result : undefined)
        if (!prior?.accepted || !this.correctionPaths.size) refuse('REPAIR_SCOPE')
        if (!prior.remaining && ctx.role === 'repair') refuse('VERIFICATION_EXHAUSTED')
        this.progress.correction_version = prior.version
        this.progress.version = undefined
        this.progress.verification = undefined
        this.progress.requested_body = false
        this.progress.preflight_satisfied = undefined
      }
    }
    this.deliveryOnly = !!this.progress.verification?.accepted || !!this.progress.requested_body
    if (ctx.progress.plan) this.progress.plan = checkPlan(ctx.progress.plan)
    const guard = ctx.role === 'reviewer' ? new ReviewGuard(ctx)
      : new PathGuard(workspace.root, { ...workspace, protected_paths })
    this.reads = new ReadEvidence(guard)
    this.reader = new WorkspaceReader(guard, {
      onRead: (path, hash) => this.reads.hashes.set(path, hash),
    })
    if (guard instanceof ReviewGuard) this.proof = new ReviewProof(guard, ctx, this.reader)
    this.executor = new Executor(guard, workspace, ctx.execution?.check, ctx.execution?.runner)
    this.verifier = new Verifier(this.executor, () => this.changes())
    this.patcher = new Patcher(guard, {
      delegation_id, journal: ctx.journal, retention: workspace.snapshot_retention,
      authorize: () => this.authorize('write'), record: snapshot => ctx.record(snapshot),
    })
  }

  async version(): Promise<string> {
    if (this.proof) return this.proof.version()
    await this.reads.check(this.progress.satisfied)
    return this.verifier.version(this.progress.frozen)
  }

  async changes(): Promise<Changes> {
    return this.patcher.netChanges()
  }

  async finish(): Promise<void> {
    await this.patcher.finish()
  }

  async recover(operation_id: string, step_id?: string): Promise<PatchResult> {
    const result = await this.patcher.recover(operation_id)
    this.applyReceipt(result, step_id)
    return result
  }

  /** Recovery may only reconcile a recorded verification, never initiate a new one. */
  async resumeVerification(operation_id: string): Promise<TurnResult> {
    if (this.progress.checkpoint?.operation_id !== operation_id) refuse('OPERATION_CONFLICT')
    return this.verify(operation_id)
  }

  private async authorize(action: 'read' | 'write' | 'exec') {
    const { role, mode, signal, deadline } = this.ctx
    if (action !== 'read' && (mode === 'readonly' || role === 'reviewer')) refuse('FORBIDDEN')
    if (action === 'write' && mode !== 'patch') refuse('FORBIDDEN')
    await this.ctx.authorize(action)
    if (signal.aborted) refuse('CANCELLED')
    if (Date.now() >= deadline) refuse('DEADLINE_EXPIRED')
  }

  private get callerChecks() {
    return this.ctx.mode === 'readonly' ? [] : this.ctx.workspace.gatekeeper.upstream_presets ?? []
  }

  // Only executions performed by the original caller against the current
  // verified tree can clear an obligation. Free-form notes never name tools.
  pendingChecks() {
    const { version, upstream_checks } = this.progress
    return this.callerChecks.filter(name =>
      !version || !upstream_checks?.some(item => item.preset === name && item.version === version))
  }

  private presets(usage: 'manual' | 'quick') {
    const { execution, workspace, role, mode } = this.ctx
    if (role === 'reviewer' || mode === 'readonly' ||
        !workspace.trusted || !workspace.enabled || !workspace.modes.includes('exec') ||
        (execution && execution.active !== true) || (usage === 'quick' && mode !== 'patch')) return []
    if (this.deliveryOnly) return role === 'upstream' && usage === 'manual' && this.progress.verification?.accepted
      ? this.pendingChecks() : []
    if (this.correctionPaths) return []
    return Object.keys(workspace.presets).filter(name => !this.callerChecks.includes(name) &&
      workspace.presets[name].usage.includes(usage) && !execution?.runner?.blocked?.[name])
  }

  private async authorizePreset(usage: 'manual' | 'quick', preset: string) {
    await this.authorize('exec')
    if (!this.presets(usage).includes(preset)) refuse('EXEC_FORBIDDEN')
  }

  private async authorizeVerification() {
    const { execution, workspace, mode } = this.ctx
    if ((execution && execution.verify !== true) || !workspace.modes.includes(mode) ||
        (this.callerChecks.length && (!workspace.modes.includes('exec') || execution?.active === false ||
          this.callerChecks.some(name => execution?.runner?.blocked?.[name])))) {
      refuse('VERIFICATION_UNAVAILABLE')
    }
    await this.authorize('exec')
  }

  /** Inspect without establishing a baseline. Every actual edit freezes the suite independently. */
  private async availableVerification() {
    if (this.ctx.role === 'reviewer' || this.ctx.mode === 'readonly') return 'not_required'
    if (this.deliveryOnly) return 'passed'
    try {
      await this.authorizeVerification()
      const frozen = await this.verifier.freeze()
      return this.progress.frozen && this.progress.frozen !== frozen ? 'unavailable' : 'ready'
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'VERIFICATION_UNAVAILABLE') return 'unavailable'
      throw error
    }
  }

  private async manualTargets(presets: string[]) {
    const result: Record<string, NonNullable<Preset['targets']>> = {}
    for (const name of presets) {
      const targets = this.ctx.workspace.presets[name].targets
      if (!targets) continue
      const visible = { ...targets }
      for (const kind of ['files', 'packages'] as const) {
        if (!targets[kind]) continue
        const paths: string[] = []
        for (const path of targets[kind]) {
          if (path.startsWith('@')) continue
          const entry = await inspect(this.executor.guard, path).catch(() => undefined)
          if (kind === 'files' ? entry?.stat.isFile() : entry?.stat.isDirectory()) paths.push(path)
        }
        visible[kind] = paths
      }
      result[name] = visible
    }
    return result
  }

  private get canHandOffAcceptance() {
    const { verification, requested_body, pending_acceptance } = this.progress
    return (this.ctx.role === 'developer' || this.ctx.role === 'repair') &&
      verification?.accepted && !requested_body && (!pending_acceptance || this.callerChecks.length > 0)
  }

  private async capabilities() {
    const { mode, role, workspace } = this.ctx
    const tools: (keyof SouthInputs)[] = ['submit_turn']
    const submit_actions: SouthInputs['submit_turn']['action'][] = []
    const verification = await this.availableVerification()
    const verify = verification === 'ready'
    const allowed_write_paths: string[] = []
    if (verify && this.correctionPaths) {
      const locked = this.lockedEntries()
      for (const path of this.correctionPaths) {
        if (locked.has(path.normalize('NFKC').toLowerCase())) continue
        const guard = this.executor.guard
        const valid = await guard.write(path).catch(() => guard.write(path, true)).catch(() => undefined)
        if (valid) allowed_write_paths.push(path)
      }
    }
    const allowed_write_globs = verify && mode === 'patch' && !this.correctionPaths ? workspace.allowed_write_globs : []
    const manual_presets = this.presets('manual')
    const manual_targets = await this.manualTargets(manual_presets)
    const quick_presets = allowed_write_globs.length ? this.presets('quick') : []
    if (!this.deliveryOnly) {
      tools.push('claim_turn', 'code_search', 'code_outline', 'batch_read', 'git_diff')
      if (role !== 'upstream') submit_actions.push('clarify', 'fail')
      if (role !== 'reviewer') {
        submit_actions.push('plan')
        if (role !== 'upstream') submit_actions.push('handoff')
        if (verify) submit_actions.push('verify')
        if (allowed_write_paths.length || allowed_write_globs.length) {
          tools.push('safe_patch')
          if (!this.correctionPaths) tools.push('rollback_turn')
        }
      }
    }
    if (manual_presets.length) tools.push('scoped_exec')
    if (this.canHandOffAcceptance) submit_actions.push('handoff')
    if ((this.deliveryOnly && !this.pendingChecks().length) || mode === 'readonly') submit_actions.push('deliver')
    return {
      allowed_write_globs, allowed_write_paths,
      ...(usesWorktreeCheck(this.ctx.workspace)
        ? { verification_scope: 'Worktree change integrity only. Application tests are separate.' } : {}),
      ...(this.callerChecks.length && this.deliveryOnly ? { pending_acceptance: this.pendingChecks() } : {}),
      verify_presets: verify ? workspace.gatekeeper.verify_presets : [],
      capabilities: { tools, submit_actions, manual_presets, manual_targets, quick_presets, verification },
    }
  }

  private async claim({ view, path }: SouthInputs['claim_turn']): Promise<TurnResult> {
    if (view) {
      if (!this.baseline) refuse('CLAIM_REQUIRED')
      return { reply: { snapshot: await this.reader.snapshot({ path }) } }
    }
    if (path) refuse('INVALID_REQUEST')
    const { prompt, role, mode, deadline, workspace, constraints, acceptance_criteria,
      review_paths, findings, context_files } = this.ctx
    if (!this.baseline) {
      await this.proof?.start()
      const context_paths = this.proof ? context_files?.filter(p => review_paths?.includes(p)) : context_files
      const snapshot = await this.reader.snapshot({ context_paths })
      this.reads.observe(snapshot.excerpts)
      await this.proof?.observe(snapshot.excerpts, this.reads.hashes)
      this.baseline = snapshot
    }
    const { plan, applied, completed, verification: previous } = this.progress
    const grant = await this.capabilities()
    // Keep the durable result unchanged while updating advice for the current grant.
    const verification = previous?.repairable &&
      (!grant.capabilities.tools.includes('safe_patch') || !await this.mayRepair(previous))
      ? { ...previous, repairable: false, next_action: role === 'upstream' ? 'reconcile' : 'handoff' } : previous
    return { reply: structuredClone({
      prompt: redact(prompt), role, mode, deadline, constraints, acceptance_criteria,
      review_paths, findings, plan, applied, completed, verification, snapshot: this.baseline,
      review_base: this.ctx.review_base, review_current: this.ctx.review_current,
      satisfied: this.progress.satisfied, conflicts: this.progress.conflicts,
      pending_acceptance: this.progress.pending_acceptance,
      ...grant, review: workspace.review,
    }) }
  }

  private save(update: Partial<Progress>) {
    const next = { ...this.progress, ...update }
    this.ctx.save(structuredClone(next))
    this.progress = next
  }

  private plan(input?: Plan): TurnResult {
    const { plan: previous, history = [], completed = [] } = this.progress
    if (!input) refuse('PLAN_REQUIRED')
    if (input.version !== (previous?.version ?? 0) + 1) refuse('STALE_PLAN')
    const plan = checkPlan(input)
    if (previous) checkRevision(previous, plan, this.progress)
    if (this.progress.conflicts?.length) {
      const replan = this.progress.conflicts.find(c => c.next_action === 'replan' && c.plan_version === previous?.version)
      const step = plan.steps.find(s => s.id === replan?.step_id)
      if (!replan || !step?.acceptance?.trim() || this.reads.hashes.get(replan.paths[0]) !== replan.current) {
        refuse('STEP_CONFLICT')
      }
    }
    this.save({ plan, history: previous ? [...history, previous] : history })
    return { reply: structuredClone({ plan_version: plan.version, plan, completed }) }
  }

  private async freeze() {
    await this.authorizeVerification()
    const frozen = await this.verifier.freeze()
    if (!this.progress.frozen) this.save({ frozen })
    else if (this.progress.frozen !== frozen) refuse('VERIFICATION_CHANGED')
    return frozen
  }

  private lockedEntries() {
    const { gatekeeper, presets } = this.ctx.workspace
    const paths = this.verifier.protectedPaths()
    if ([...gatekeeper.verify_presets, ...this.callerChecks].some(id =>
      ['npm', 'pnpm', 'yarn'].includes(basename(presets[id].cmd)))) {
      paths.push('package.json')
    }
    return new Set(paths.map(path => path.normalize('NFKC').toLowerCase()))
  }

  private async mayRepair(result: VerificationResult) {
    if (!result.repairable || this.correctionPaths || this.ctx.mode !== 'patch') return false
    await this.authorize('write')
    const locked = this.lockedEntries()
    for (const error of result.verification_errors) {
      if (error.category !== 'code') continue
      if (!error.file || locked.has(error.file.normalize('NFKC').toLowerCase()) ||
          !await this.executor.guard.write(error.file).catch(() => undefined)) return false
    }
    return true
  }

  private async patch(input: SouthInputs['safe_patch']): Promise<TurnResult> {
    await this.authorize('write')
    if (this.correctionPaths && input.edits.some(e => !this.correctionPaths!.has(e.path))) refuse('REPAIR_SCOPE')
    const step = stepFor(this.progress, input)
    const conflict = this.progress.conflicts?.find(item => item.step_id === step.id)
    if (conflict) {
      if (conflict.next_action === 'reconcile') refuse('STEP_CONFLICT')
      if (!await this.reads.confirm(input, conflict)) {
        this.isolate(conflict)
        refuse('CAS_CONFLICT', { committed: false, next_action: 'reconcile', paths: step.paths })
      }
    }
    await this.freeze()
    const { operation_id, step_id, edits } = input
    const locked = this.lockedEntries()
    if (edits.some(edit => locked.has(edit.path.normalize('NFKC').toLowerCase()))) refuse('FORBIDDEN_PATH')
    if (input.verify) await this.authorizePreset('quick', input.verify)
    const { patches = [] } = this.progress
    const depends_on = patches.filter(p => step.depends_on?.includes(p.step_id)).map(p => p.snapshot_id)
    const result = await this.patcher.patch({ operation_id, edits, depends_on }, this.reads.hashes)
      .catch(async (error: NodeJS.ErrnoException) => {
        if (!['CAS_CONFLICT', 'EEXIST', 'ENOENT'].includes(error.code ?? '')) throw error
        if (conflict || this.progress.retried?.includes(step_id)) {
          this.isolate({ ...input, paths: step.paths, next_action: 'reconcile' })
          refuse('CAS_CONFLICT', { committed: false, next_action: 'reconcile', paths: step.paths })
        }
        const proof = await this.reads.compare(input, step.paths)
        if (!proof) throw error
        if ('sha256' in proof) this.save({ satisfied: [...this.progress.satisfied ?? [], proof] })
        else this.save({ conflicts: [...this.progress.conflicts ?? [], proof] })
        const next_action = 'next_action' in proof ? proof.next_action : 'already_satisfied'
        refuse('CAS_CONFLICT', { committed: false, next_action, paths: step.paths, reread: step.paths })
      })
    this.applyReceipt(result, step_id)
    if (!input.verify) return { reply: { ...result } }
    // The files have already committed. An unavailable quick check cannot erase the receipt.
    try {
      await this.authorizePreset('quick', input.verify)
    } catch {
      return { reply: { ...result, quick: { started: false, reason: 'EXEC_FORBIDDEN' } } }
    }
    const { mode, deadline, signal } = this.ctx
    const quick = await this.executor.run({ usage: 'quick', preset: input.verify, mode, deadline, signal })
      .catch(() => ({ started: null, reason: 'EXEC_UNKNOWN', cleanup_confirmed: false }))
    return { reply: { ...result, quick }, event: quick.cleanup_confirmed ? undefined : 'uncertain' }
  }

  private applyReceipt(result: PatchResult, step_id?: string) {
    const { snapshot_id, snapshot_ids, changed } = result
    if (!changed.length) return
    const previous = this.progress.patches ?? []
    let patches
    if (snapshot_id) {
      if (!step_id) refuse('RECOVERY_REQUIRED')
      if (previous.some(p => p.snapshot_id === snapshot_id)) return
      patches = [...previous, { step_id, snapshot_id, paths: [...changed] }]
    } else {
      patches = previous.filter(p => !snapshot_ids.includes(p.snapshot_id))
      if (patches.length === previous.length) return
    }
    for (const path of changed) this.reads.forget(path)
    this.save({
      patches, applied: appliedSteps(this.progress.plan, patches),
      conflicts: this.progress.conflicts?.filter(item => item.step_id !== step_id),
      retried: step_id && this.progress.conflicts?.some(item => item.step_id === step_id)
        ? [...this.progress.retried ?? [], step_id] : this.progress.retried,
      version: undefined, verification: undefined, completed: [], requested_body: false,
    })
  }

  private isolate({ step_id, operation_id, plan_version, paths }: Conflict) {
    const others = this.progress.conflicts?.filter(item => item.step_id !== step_id) ?? []
    this.save({ conflicts: [...others, { step_id, operation_id, plan_version, paths, next_action: 'reconcile' }] })
  }

  private async rollback({ operation_id, scope, snapshot_id }: SouthInputs['rollback_turn']): Promise<TurnResult> {
    const result = await this.patcher.rollback({ operation_id, scope, snapshot_id })
    this.applyReceipt(result)
    return { reply: { ...result } }
  }

  private async execute({ preset, target, operation_id }: SouthInputs['scoped_exec']): Promise<TurnResult> {
    await this.authorizePreset('manual', preset)
    const { mode, deadline, signal, workspace } = this.ctx
    const version = this.progress.version
    if (this.deliveryOnly) {
      if (target || this.pendingChecks()[0] !== preset) refuse('EXEC_FORBIDDEN')
      if (!version || await this.version() !== version) refuse('VERIFICATION_CHANGED')
      await this.authorize('exec')
    }
    const result = await this.executor.run({ usage: 'manual', preset, target, mode, deadline, signal })
    if (!result.cleanup_confirmed) return { reply: { ...result }, event: 'uncertain' }
    if (!this.deliveryOnly || !version) return { reply: { ...result } }
    const { status, tests, errors } = await assess(this.executor.guard, workspace.presets[preset], result)
    if (await this.version() !== version) refuse('VERIFICATION_CHANGED')
    await this.authorize('exec')
    if (status === 'passed') this.save({
      upstream_checks: [...this.progress.upstream_checks ?? [], { preset, version, operation_id, run_id: result.run_id, tests }],
      pending_acceptance: this.pendingChecks().slice(1),
    })
    return { reply: { ...result, version, status, tests, verification_errors: errors, pending_acceptance: this.pendingChecks() } }
  }

  private async requirePlan(exact: boolean) {
    const { plan, applied = [], satisfied = [] } = this.progress
    if (this.ctx.mode !== 'patch' || !plan) return
    const actual = new Set((await this.changes()).map(item => item.path))
    const ready = this.ctx.preflight_satisfied ?? this.progress.preflight_satisfied ?? []
    for (const item of ready) {
      if ('sha256:' + (await this.reads.current(item.path))?.hash !== item.sha256) refuse('VERIFICATION_CHANGED')
      actual.add(item.path)
    }
    for (const item of satisfied) actual.add(item.path)
    // Two distinct steps can share a file (for example a contingent repair).
    // A failed check can diagnose the first, but success needs every receipt.
    const missing = plan.steps.filter(step => step.paths.some(path => !actual.has(path)) ||
      (exact && step.paths.length && !applied.includes(step.id) &&
       !satisfied.some(item => item.step_id === step.id) &&
       !step.paths.every(path => ready.some(item => item.path === path))))
    if (missing.length) refuse('PLAN_INCOMPLETE', { missing: missing.map(step => step.id) })
  }

  private async verify(operation_id: string): Promise<TurnResult> {
    await this.authorizeVerification()
    await this.reads.check(this.progress.satisfied)
    await this.requirePlan(false)
    const frozen = await this.freeze()
    if (this.progress.correction_version && await this.version() === this.progress.correction_version) {
      refuse('VERSION_UNCHANGED')
    }
    const { delegation_id, deadline, signal, mode } = this.ctx
    this.ctx.status?.('verifying')
    try {
      const result = await this.verifier.verify({
        operation_id, delegation_id, frozen, deadline, signal, mode,
        state: this.progress.checkpoint, authorize: () => this.authorizeVerification(),
        checkpoint: checkpoint => this.save({ checkpoint }),
      })
      const mayRepair = await this.mayRepair(result)
      const event = verificationEvent(result, !!this.correctionPaths, this.ctx.role, mayRepair)
      const verification: VerificationResult = event
        ? { ...result, repairable: false, next_action: event === 'handoff' ? 'handoff' : 'reconcile' } : result
      const { accepted, version } = verification
      await this.reads.check(this.progress.satisfied)
      if (accepted) await this.requirePlan(true)
      this.deliveryOnly = accepted
      this.save({
        verification, version: accepted ? version : undefined,
        ...(this.callerChecks.length ? {
          pending_acceptance: accepted ? this.callerChecks : undefined, upstream_checks: undefined,
          preflight_satisfied: accepted ? this.ctx.preflight_satisfied : undefined,
        } : {}),
        completed: accepted ? [...this.progress.applied ?? [], ...this.progress.satisfied?.map(s => s.step_id) ?? []] : [],
      })
      const grant = accepted ? await this.capabilities() : undefined
      return { event, reply: structuredClone({
        ...verification, ...grant,
        ...(accepted && this.pendingChecks().length
          ? { next_action: this.ctx.role === 'upstream' ? 'scoped_exec' : 'handoff' } : {}),
      }) }
    } finally {
      this.ctx.status?.('running')
    }
  }

  private async submit(input: SouthInputs['submit_turn']): Promise<TurnResult> {
    const { action, reason, question, summary, notes } = input
    if (this.proof && !['deliver', 'fail', 'clarify'].includes(action)) refuse('FORBIDDEN')
    switch (action) {
      case 'plan': return this.plan(input.plan)
      case 'verify': return this.verify(input.operation_id)
      case 'deliver': return this.deliver(input)
      case 'clarify':
        if (!question?.trim()) refuse('QUESTION_REQUIRED')
        return { event: action, reply: { question: redact(question), next_action: 'needs_input' } }
      case 'fail':
      case 'handoff': {
        if (!reason?.trim()) refuse('REASON_REQUIRED')
        if (action === 'handoff' && this.ctx.role === 'upstream') refuse('FORBIDDEN')
        const { plan, applied, completed, patches, verification } = this.progress
        const changes = this.ctx.mode === 'patch' ? await this.changes() : []
        if (action === 'handoff' && this.canHandOffAcceptance) {
          if (await this.version() !== verification?.version) refuse('VERIFICATION_CHANGED')
          const pending = redact(notes?.trim() || reason.trim()).split(/\r?\n/).map(line => line.trim()).filter(Boolean)
          if (!this.callerChecks.length) this.save({ pending_acceptance: pending })
        }
        return { event: action, reply: structuredClone({
          reason: redact(reason), summary: summary && redact(summary), notes: notes && redact(notes),
          plan, applied, completed, patches, verification, pending_acceptance: this.progress.pending_acceptance,
          files_changed: changes.map(change => change.path),
          hashes: Object.fromEntries(changes.map(change => [change.path, change.sha256])),
        }) }
      }
    }
  }

  private async diffStat(changes: Changes) {
    const seen = new Set<string>()
    let cursor: string | undefined, added = 0, deleted = 0
    if (changes.length) do {
      const page = await this.reader.gitDiff({ view: 'turn', cursor }, changes)
      for (const file of page.files) {
        if (file.error) refuse(file.error)
        // Each page repeats the counts for a diff that spans multiple pages.
        if (seen.has(file.path)) continue
        seen.add(file.path)
        added += file.added
        deleted += file.deleted
      }
      cursor = page.cursor
    } while (cursor)
    return { added, deleted }
  }

  private async deliver({ body, review, files_changed: declared }: SouthInputs['submit_turn']): Promise<TurnResult> {
    if (this.proof) {
      if (!body?.trim()) refuse('BODY_REQUIRED')
      const report = await this.proof.report(review)
      const safe = redact(body)
      return { event: 'deliver', reply: {
        ...report, body: safe, source: body === safe ? 'original' : 'redacted', files_changed: [],
      } }
    }
    const readonly = this.ctx.mode === 'readonly'
    if (!readonly && !this.progress.verification?.accepted) refuse('VERIFICATION_REQUIRED')
    if (this.pendingChecks().length) refuse('ACCEPTANCE_REQUIRED')
    await this.requirePlan(true)
    if (review) refuse('FORBIDDEN')
    const changes = readonly ? [] : await this.changes()
    const files_changed = changes.map(change => change.path).sort()
    const diff_stat = await this.diffStat(changes)
    const version = await this.version()
    if (!readonly && this.progress.version !== version) refuse('VERIFICATION_CHANGED')
    const evidence = { version, files_changed, diff_stat, satisfied: structuredClone(this.progress.satisfied),
      ...(this.callerChecks.length ? { upstream_checks: structuredClone(this.progress.upstream_checks) } : {}) }
    const mismatch = declared && JSON.stringify(declared.toSorted()) !== JSON.stringify(files_changed)
    if (!body?.trim() || mismatch) {
      const reason = mismatch ? 'FILES_MISMATCH' : 'BODY_REQUIRED'
      if (!this.progress.requested_body) {
        this.deliveryOnly = true
        this.save({ requested_body: true })
        return { reply: { ...evidence, accepted: false, next_action: 'supply_body', reason } }
      }
      // Local checks cannot stand in for a missing report from the original caller.
      if (this.progress.pending_acceptance?.length || this.callerChecks.length) refuse(reason)
      const facts = readonly ? 'Read-only task. No usable response body was provided.'
        : 'Fixed checks passed. Changed files: ' + (files_changed.join(', ') || 'none') + '.'
      return { event: 'deliver', reply: { ...evidence, reason, body: facts, source: 'facts' } }
    }
    const safe = redact(body)
    return { event: 'deliver', reply: {
      body: safe, source: safe === body ? 'original' : 'redacted',
      ...(this.progress.preflight_satisfied ? { reason: 'ALREADY_SATISFIED' } : {}),
      ...evidence,
    } }
  }

  async call<N extends keyof SouthInputs>(name: N, input: SouthInputs[N]): Promise<TurnResult> {
    await this.authorize('read')
    const [tool, args] = [name, input] as Request
    if (this.deliveryOnly && this.baseline) {
      const reclaim = tool === 'claim_turn' && !args.view && !args.path &&
        this.ctx.role === 'upstream' && this.progress.pending_acceptance
      const submit = tool === 'submit_turn' &&
        (args.action === 'deliver' || (args.action === 'handoff' && this.canHandOffAcceptance))
      const callerCheck = tool === 'scoped_exec' && this.ctx.role === 'upstream' && this.pendingChecks().length
      if (!reclaim && !submit && !callerCheck) refuse('DELIVERY_ONLY')
    }
    if (tool === 'claim_turn') return this.claim(args)
    if (!this.baseline) refuse('CLAIM_REQUIRED')
    if (this.progress.patches?.length && (tool === 'safe_patch' || tool === 'scoped_exec')) {
      const paths = await conflictPaths(this.executor.guard, await this.patcher.snapshots())
      requireIndependent(this.progress, paths, args, 'STEP_CONFLICT')
    }
    if (this.progress.conflicts?.length && !(tool === 'submit_turn' && ['plan', 'fail', 'clarify', 'handoff'].includes(args.action))) {
      const affected = this.progress.conflicts.filter(c => tool !== 'safe_patch' || c.step_id !== args.step_id)
      requireIndependent(this.progress, affected.flatMap(c => c.paths), args, 'STEP_CONFLICT')
    }
    if (this.correctionPaths && !this.deliveryOnly && (tool === 'scoped_exec' || tool === 'rollback_turn')) refuse('REPAIR_SCOPE')
    if (tool === 'submit_turn') return this.submit(args)
    if (tool === 'safe_patch') return this.patch(args)
    if (tool === 'rollback_turn') return this.rollback(args)
    if (tool === 'scoped_exec') return this.execute(args)
    if (tool === 'code_search') {
      const { turn_id, ...query } = args
      return { reply: await this.reader.search(query) }
    }
    if (tool === 'code_outline') {
      const { turn_id, ...query } = args
      return { reply: await this.reader.outline(query) }
    }
    if (tool === 'git_diff') {
      const { turn_id, ...query } = args
      if (this.proof) return { reply: await this.proof.diff(query) }
      const changes = query.view === 'turn' ? await this.changes() : undefined
      return { reply: await this.reader.gitDiff(query, changes) }
    }
    if (tool === 'batch_read') {
      const { turn_id, ...query } = args
      const reply = await this.reader.batchRead(query)
      this.reads.observe(reply.items)
      await this.proof?.observe(reply.items, this.reads.hashes, query.items)
      return { reply }
    }
    refuse('FORBIDDEN')
  }
}
