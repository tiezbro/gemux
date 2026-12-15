import type { IncomingMessage } from 'node:http'
import type { Config } from '../config/schema.js'

const proxyHeaders = new Set([
  'cf-connecting-ip', 'cf-connecting-ipv6', 'cf-ray', 'true-client-ip', 'via',
  'x-real-ip', 'x-client-ip', 'client-ip', 'x-originating-ip', 'x-original-url',
  'x-rewrite-url', 'x-proxyuser-ip', 'x-cluster-client-ip', 'fastly-client-ip',
])

/** Reject forwarded traffic even when the field is empty or the target is unknown. */
export function checkNorth(req: IncomingMessage, { server }: Config) {
  for (const name of Object.keys(req.headers)) {
    if (proxyHeaders.has(name) || /^(?:x-)?(?:forwarded|proxy)(?:-|$)/.test(name)) return 403
  }
  const { remoteAddress, localPort } = req.socket
  const hosts = req.headersDistinct.host
  if (remoteAddress !== '127.0.0.1' || hosts?.length !== 1 ||
      !['127.0.0.1:' + localPort, 'localhost:' + localPort].includes(hosts[0].toLowerCase())) return 403
  const origin = req.headers.origin
  if (origin !== undefined && !server.allowed_origins.includes(origin)) return 403
  if ((req.method === 'GET' || req.method === 'POST') && /^\/api\/[a-z]+(?:\/[A-Za-z0-9_.-]+)?$/.test(req.url ?? '')) return
  if (req.url === '/upstream/lifecycle' && req.method === 'POST') return
  if (req.url !== '/upstream/mcp' || !['GET', 'POST', 'DELETE'].includes(req.method ?? '')) return 404
}
