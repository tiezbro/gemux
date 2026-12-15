import { baseRef, batch, diff, filePath as path, outline, search, validDiff } from '../sandbox/queries.js'
import { z } from 'zod'
import { webPreferences, type WebPreferences } from '../browser/preferences.js'
import type { Mode } from '../config/schema.js'

/** Supplied only by the authenticated host adapter, never by a tool argument. */
export interface Actor {
  agent: string
  caller: string
  /** Originating host signal, never supplied by a model's tool arguments. */
  trigger?: 'manual' | 'auto'
  session_web?: WebPreferences
  approved_attachments?: string[]
  session_id?: string
  workspace?: string
  cwd?: string
  controller?: string
  branch_id?: string
  parent?: string
  scope?: string
  modes?: Mode[]
  disabled?: boolean
  delegation_id?: string
  requires?: string[]
}

export const id = z.string().regex(/^(?!.*[Tt][Uu][Rr][Nn]_[a-fA-F0-9]{32})[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/)
  .refine(key => !(key in Object.prototype))
const text = z.string().min(1)
const fingerprint = z.string().regex(/^sha256:[a-f0-9]{16}$/)
const positive = z.int().positive()

const plan = z.strictObject({
  version: positive,
  steps: z.array(z.strictObject({
    id, description: text, paths: z.array(path), depends_on: z.array(id).optional(), acceptance: text.optional(),
  })).min(1),
})
const review = z.strictObject({
  verdict: z.enum(['APPROVE', 'CHANGES_REQUESTED', 'COMMENT']),
  findings: z.array(z.strictObject({
    severity: z.enum(['BLOCKER', 'WARNING', 'NIT']), description: text, path: path.optional(),
    line: positive.optional(), recommendation: text.optional(),
  })),
})
export type Plan = z.infer<typeof plan>
export type Review = z.infer<typeof review>

const routing = { workspace: id.optional(), session_id: id.optional() }
export const northInputs = {
  delegate_turn: z.strictObject({
    action: z.enum(['start', 'resume', 'answer', 'finish_handoff', 'takeover', 'acknowledge', 'reject_conflict']).optional(),
    delegation_id: id.optional(), operation_id: id.optional(), ...routing,
    tool: id.optional(), args: z.record(z.string(), z.unknown()).optional(),
    receipt_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(), displayed: z.boolean().optional(),
    prompt: text.optional(), mode: z.enum(['readonly', 'patch', 'exec']).optional(),
    context_files: z.array(path).max(8).optional(), constraints: z.array(text).optional(),
    acceptance_criteria: z.array(text).optional(), verify_presets: z.array(id).optional(),
    question_id: id.optional(), answer: text.optional(), body: z.string().optional(),
    deadline: positive.optional(), plan: plan.optional(), review: review.optional(),
    satisfied: z.array(z.strictObject({ path, sha256: z.string().regex(/^sha256:[a-f0-9]{64}$/) })).optional(),
    web: webPreferences.optional(),
    attachments: z.array(path).max(8).optional(), isolated_worktree: z.boolean().optional(),
  }).refine(input => (input.action ?? 'start') !== 'start' || !!input.prompt),
  cross_review: z.strictObject({
    ...routing, delegation_id: id.optional(), source_delegation_id: id.optional(),
    base_ref: baseRef.optional(), paths: z.array(path).min(1).optional(),
    current_changes: z.boolean().optional(), focus_notes: text.optional(),
  }),
  reset_session: z.strictObject({ ...routing, operation_id: id, handoff_summary: text.optional() }),
}

const turn_id = z.string().regex(/^turn_[a-f0-9]{32}$/)
const mutation = { turn_id, operation_id: id }
const edit = z.strictObject({
  path, old_str: z.string(), new_str: z.string(), expected_sha256: fingerprint.optional(), create: z.boolean().optional(),
}).refine(item => item.create
  ? item.old_str === '' && item.expected_sha256 === undefined
  : item.old_str !== '' && item.expected_sha256 !== undefined)

export const southInputs = {
  claim_turn: z.strictObject({ turn_id, view: z.literal('snapshot').optional(), path: path.optional() }),
  code_search: z.strictObject({ turn_id, ...search.shape }),
  code_outline: z.strictObject({ turn_id, ...outline.shape }),
  batch_read: z.strictObject({ turn_id, ...batch.shape }),
  git_diff: z.strictObject({ turn_id, ...diff.shape }).refine(validDiff),
  safe_patch: z.strictObject({
    ...mutation, plan_version: positive, step_id: id, edits: z.array(edit).min(1), verify: id.optional(),
  }),
  rollback_turn: z.strictObject({
    ...mutation, snapshot_id: id.optional(), scope: z.literal('turn').optional(),
  }).refine(input => !!input.snapshot_id !== !!input.scope),
  scoped_exec: z.strictObject({
    ...mutation, preset: id,
    target: z.strictObject({ type: z.enum(['file', 'package', 'scope']), value: text }).optional(),
  }),
  submit_turn: z.strictObject({
    ...mutation, action: z.enum(['plan', 'clarify', 'handoff', 'verify', 'deliver', 'fail']),
    plan: plan.optional(), question: text.optional(), reason: text.optional(), body: z.string().optional(),
    summary: text.optional(), files_changed: z.array(path).optional(), notes: text.optional(), review: review.optional(),
  }),
}

export type NorthInputs = { [N in keyof typeof northInputs]: z.infer<typeof northInputs[N]> }
export type SouthInputs = { [N in keyof typeof southInputs]: z.infer<typeof southInputs[N]> }

export interface ToolHost {
  north<N extends keyof NorthInputs>(actor: Actor, name: N, input: NorthInputs[N], signal?: AbortSignal): Promise<unknown>
  south<N extends keyof SouthInputs>(executor: string, name: N, input: SouthInputs[N], signal?: AbortSignal): Promise<unknown>
  cancel(actor: Actor, id: string): Promise<unknown>
  status(actor: Actor, id: string): Promise<unknown>
}
