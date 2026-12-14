import type { Config } from '../config/schema.js'
import { toolError } from '../mcp/results.js'
import { redact, sha256 } from '../sandbox/redactor.js'
import { fault } from '../store/sqlite.js'

/** Stable across JSON key order, while preserving the order of lists and requests. */
export function signature(value: unknown) {
  return sha256(JSON.stringify(value, (_, part: unknown) =>
    part && typeof part === 'object' && !Array.isArray(part)
      ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : part))
}

export function sanitize<T>(value: T, config: Config, ...ephemeral: string[]): T {
  const secrets = [
    config.server.mcp_secret, config.server.admin_token, config.tunnel.token, config.egolite.account,
    ...config.upstream_agents.map(agent => agent.token), ...ephemeral,
  ]
  function mask(part: string) {
    let text = redact(part).replace(/turn_[a-f0-9]{32}/gi, '<REDACTED:TICKET>')
    for (const secret of secrets) if (secret) text = text.replaceAll(secret, '<REDACTED:SECRET>')
    return text
  }
  return JSON.parse(JSON.stringify(value, (_, part: unknown) => {
    if (typeof part === 'string') return mask(part)
    if (!part || typeof part !== 'object' || Array.isArray(part)) return part
    return Object.fromEntries(Object.entries(part).map(([key, child]) => [mask(key), child]))
  })) as T
}

export function checkLength(text?: string) {
  if (text && Buffer.byteLength(text) > 65536) throw fault('PROMPT_TOO_LARGE')
}

export type Receipt = ReturnType<typeof receipt>

export function receipt(result: Record<string, unknown>, raw?: string) {
  const body = result.body
  if (typeof body !== 'string' || !body.trim()) throw fault('BODY_REQUIRED')
  const source = result.source === 'facts' ? 'facts' : raw === body ? 'original' : 'redacted'
  return {
    body, source, sha256: sha256(body), bytes: Buffer.byteLength(body),
    host_received: false, displayed: false,
  }
}

export function verifyReceipt(delivery: Receipt) {
  if (Buffer.byteLength(delivery.body) !== delivery.bytes || sha256(delivery.body) !== delivery.sha256) {
    throw fault('DAMAGED_RECEIPT')
  }
}

// Scrubbing an identifier or a file path could alias two distinct operations.
// Reject it before any request intent, snapshot or binding is created.
const identifiers = new Set([
  'id', 'workspace', 'path', 'paths', 'depends_on', 'preset', 'verify', 'verify_presets', 'context_files',
  'attachments', 'approved_attachments',
])

export function checkIdentifiers(value: unknown, clean: (text: string) => string, field = '') {
  if (Array.isArray(value)) {
    for (const item of value) checkIdentifiers(item, clean, field)
  } else if (value && typeof value === 'object') {
    for (const [key, part] of Object.entries(value)) checkIdentifiers(part, clean, key)
  } else if (typeof value === 'string' && field !== 'turn_id' &&
      (field.endsWith('_id') || identifiers.has(field)) && clean(value) !== value) {
    throw fault('FORBIDDEN')
  }
}

interface Failure {
  error: string
  details?: Record<string, unknown>
}

export function safeFailure(error: unknown): Failure {
  const { code, ...evidence } = toolError(error)
  if (code === 'MATCH_COUNT') {
    evidence.started ??= false
    evidence.committed ??= false
  }
  if (code === 'CAS_CONFLICT') evidence.committed ??= false
  const details = Object.fromEntries(Object.entries(evidence).filter(([, value]) => value != null))
  return { error: code, details }
}

export function replayFailure({ error, details }: Failure) {
  return Object.assign(fault(error), details, { details })
}
