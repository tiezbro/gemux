import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Config } from '../config/schema.js'

/** Compare the unparsed target. URL parsing loses dot segments and encoded path distinctions. */
export function checkSouth(req: IncomingMessage, { server }: Config) {
  if (!['GET', 'POST', 'DELETE'].includes(req.method ?? '')) return 404
  const match = /^\/mcp\/([a-f0-9]{64})$/.exec(req.url ?? '')
  if (!match || !timingSafeEqual(Buffer.from(match[1], 'hex'), Buffer.from(server.mcp_secret, 'hex'))) return 404
  const origin = req.headers.origin
  if (origin !== undefined && !server.allowed_origins.includes(origin)) return 403
}
