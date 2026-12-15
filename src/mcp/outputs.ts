import { delegationState, nextAction } from '../core/states.js'
import { z } from 'zod'
import type { NorthInputs, SouthInputs } from './contracts.js'

type Tool = keyof NorthInputs | keyof SouthInputs

// Require the facts that distinguish each response. Optional evidence can grow
// without breaking clients that already consume the stable fields.
const text = z.string()
const flag = z.boolean()
const paths = z.array(text)
const item = z.looseObject({})
const rows = z.array(item)
const delivery = z.looseObject({
  body: text, sha256: text.regex(/^[a-f0-9]{64}$/), bytes: z.int().nonnegative(),
  source: z.enum(['original', 'redacted', 'facts']), host_received: flag, displayed: flag,
})
const delegation = z.looseObject({
  delegation_id: text, binding_id: text.optional(),
  status: delegationState,
  owner: z.enum(['developer', 'reviewer', 'repair', 'upstream']),
  next_action: nextAction, result: item.optional(), delivery: delivery.optional(),
  verification: item.optional(), review: item.optional(), error: item.optional(),
})
const terminalFailure = z.looseObject({
  delegation_id: text, status: z.enum(['failed', 'cancelled', 'recovering']),
  next_action: text, error: z.looseObject({ code: text }),
})
export const northResult = z.union([delegation, terminalFailure])
const updated = z.looseObject({
  operation_id: text, snapshot_id: text.optional(), snapshot_ids: paths, changed: paths, hashes: item,
})
const page = { cursor: text.optional(), incomplete: flag }
const files = z.looseObject({ ...page, files: rows })
const capabilities = z.strictObject({
  tools: paths, submit_actions: paths, manual_presets: paths, quick_presets: paths,
  manual_targets: z.record(text, z.strictObject({
    files: paths.optional(), packages: paths.optional(), scopes: paths.optional(),
  })),
  // Keep the emitted SDK declaration in a stable order across clean checkouts.
  verification: z.enum({
    not_required: 'not_required', unavailable: 'unavailable', ready: 'ready', passed: 'passed',
  } as const),
})
const submit = z.union([
  z.looseObject({ plan_version: z.int().positive(), plan: item }),
  z.looseObject({ accepted: flag, verification_errors: rows }),
  z.looseObject({ accepted: z.literal(false), next_action: z.literal('supply_body'), reason: text }),
  z.looseObject({ body: text, files_changed: paths, source: z.enum(['original', 'redacted', 'facts']) }),
  z.looseObject({ question: text, next_action: z.literal('needs_input') }),
  z.looseObject({ reason: text, files_changed: paths }),
])

export const outputs = {
  delegate_turn: z.union([northResult, z.looseObject({ delegation_id: text, takeover_result: item })]),
  cross_review: northResult,
  reset_session: z.looseObject({
    status: z.enum(['unchanged', 'registered', 'applied']), binding_id: text.optional(), page_cleanup: text,
  }),
  claim_turn: z.looseObject({
    snapshot: item, prompt: text.optional(), mode: text.optional(),
    capabilities: capabilities.optional(), allowed_write_globs: paths.optional(),
    allowed_write_paths: paths.optional(), verify_presets: paths.optional(),
  }),
  code_search: z.looseObject({ ...page, matches: rows }),
  code_outline: files,
  git_diff: files,
  batch_read: z.looseObject({ ...page, items: rows }),
  safe_patch: updated,
  rollback_turn: updated,
  scoped_exec: z.looseObject({
    preset: text, started: flag, reason: text, exit_code: z.int().nullable(),
    duration_ms: z.number(), cleanup_confirmed: flag, output: text, truncated: flag,
  }),
  submit_turn: submit,
} satisfies Record<Tool, z.ZodType>

// The SDK also validates structuredContent when isError is true.
const failure = z.looseObject({
  code: text, started: flag.nullable(), committed: flag.nullable(), next_action: text, retryable: flag,
})

export function outputSchema(name: Tool) {
  return { ...z.toJSONSchema(z.union([outputs[name], failure])), type: 'object' as const }
}
