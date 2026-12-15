import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { id, type Actor } from '../mcp/contracts.js'
import type { Agent } from '../config/schema.js'

// Dedicated host credentials are held by the host extension, never by the
// model. This envelope is accepted only after loopback and bearer checks.
export const evidence = z.strictObject({
  agent: id, caller: id, controller: id.optional(), parent: id.optional(),
  session_id: id, branch_id: id.optional(), delegation_id: id.optional(),
  cwd: z.string().max(4096).regex(/^[^\x00-\x1f]+$/).refine(isAbsolute),
  trigger: z.enum(['manual', 'auto']),
  approved_attachments: z.array(z.string().min(1).max(4096)).max(8).optional(),
  modes: z.array(z.enum(['readonly', 'patch', 'exec'])).min(1).max(3),
})

export function nativeActor(agent: Agent, request: Request): Actor {
  const raw = request.headers.get('X-Gemux-Host')
  if (agent.type !== 'native' || !agent.adapter || !agent.enabled || !raw ||
      raw.length > 8192 || !/^[a-zA-Z0-9_-]+$/.test(raw)) throw new Error('FORBIDDEN')
  const bytes = Buffer.from(raw, 'base64url')
  if (bytes.toString('base64url') !== raw) throw new Error('FORBIDDEN')
  const actor = evidence.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
  if (actor.agent !== agent.id) throw new Error('FORBIDDEN')
  return actor
}
