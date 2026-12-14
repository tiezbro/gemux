import { z } from 'zod'
import type { Config } from '../config/schema.js'
import { sanitize } from '../core/delivery.js'

// Exceptions and SDK diagnostics may include paths, control credentials or raw arguments.
// Expose only explicit, typed recovery evidence. Unknown effects stay unknown.
const relativePaths = z.array(z.string()).transform(paths => paths.filter(path =>
  path.length > 0 && path.length <= 4096 && !/^(?:\/|[A-Za-z]:)|[\\\x00-\x1f]/.test(path) &&
  !path.split('/').includes('..')
).slice(0, 100)).optional()
const recovery = {
  matches: z.int().nonnegative().optional(),
  lines: z.array(z.int().positive()).max(20).optional(),
  reread: relativePaths,
  missing: relativePaths,
  paths: relativePaths,
}
const refusal = z.object({
  ...recovery,
  code: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
  details: z.object({
    started: z.boolean().optional(),
    committed: z.boolean().optional(),
    next_action: z.string().regex(/^[a-z_]{1,64}$/).optional(),
    retryable: z.boolean().optional(),
    ...recovery,
  }).optional(),
})

export function toolError(error: unknown) {
  const result = refusal.safeParse(error)
  const { code, details, ...evidence } = result.success ? result.data : { code: 'INTERNAL_ERROR', details: undefined }
  const reread = ['STALE_CURSOR', 'CAS_CONFLICT', 'MATCH_COUNT', 'STALE_READ', 'REVIEW_STALE'].includes(code)
  const scope = { ...evidence, ...details }
  if (!reread) delete scope.reread
  if (code !== 'REVIEW_INCOMPLETE') delete scope.missing
  if (!['CAS_CONFLICT', 'STALE_READ', 'REVIEW_STALE'].includes(code)) delete scope.paths
  return {
    code, started: null, committed: null, next_action: reread ? 'reread' : 'reconcile', retryable: false,
    ...scope,
  }
}

/** Apply the transport's own credential filter even to otherwise safe host data. */
export function publicResult(value: unknown, config: Config, executor?: string): Record<string, unknown> {
  const safe = sanitize(value, config, ...(executor ? [executor] : []))
  return safe && typeof safe === 'object' && !Array.isArray(safe) ? safe as Record<string, unknown> : { result: safe }
}
