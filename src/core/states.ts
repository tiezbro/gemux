import { z } from 'zod'

// A stage may be done while its delegation waits for a separate reviewer.
export const delegationState = z.enum([
  'queued', 'active', 'waiting', 'recovering', 'completed', 'failed', 'cancelled',
])
export const turnState = z.enum([
  'queued', 'running', 'verifying', 'done', 'needs_human', 'rate_limited', 'failed',
])
export const nextAction = z.enum([
  'none', 'reconcile', 'needs_input', 'needs_human', 'review_required', 'handoff_required', 'supply_body',
])
export type DelegationState = z.infer<typeof delegationState>
export type TurnState = z.infer<typeof turnState>
export type NextAction = z.infer<typeof nextAction>
