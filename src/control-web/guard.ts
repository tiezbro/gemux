import type { IncomingMessage } from 'node:http'
import { BlockList, isIPv4 } from 'node:net'
import type { Config } from '../config/schema.js'

export type LanSettings = NonNullable<Config['console']>
export const assets = new Map<string, string>([
  ['index.html', 'text/html; charset=utf-8'], ['console.css', 'text/css; charset=utf-8'],
  ['gemux.png', 'image/png'],
  ...['app.js', 'ui.js', 'settings.js', 'overview.js', 'connections.js']
    .map((name): [string, string] => [name, 'text/javascript; charset=utf-8']),
])

// Only approve original, unescaped targets. A normalized URL must never cause
// the console guard to admit a request intended for the old admin or MCP API.
export function isConsolePath(url = '') {
  const path = url.split('?', 1)[0]
  return path === '/' || (path.startsWith('/') && assets.has(path.slice(1))) ||
    /^\/console-api(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/.test(path)
}

const proxy = /^(?:(?:x-)?(?:forwarded|proxy)(?:-|$)|cf-|via$|true-client-ip$|client-ip$|x-(?:real-ip|client-ip|originating-ip|original-url|rewrite-url|proxyuser-ip|cluster-client-ip)$|fastly-client-ip$)/

function checkRequest(req: IncomingMessage, names: string[], secure: boolean) {
  if (Object.keys(req.headers).some(name => proxy.test(name))) return 403
  const hosts = req.headersDistinct.host
  if (hosts?.length !== 1 || !names.includes(hosts[0].toLowerCase())) return 403
  const expected = (secure ? 'https://' : 'http://') + hosts[0].toLowerCase()
  const origins = req.headersDistinct.origin
  if (origins && (origins.length !== 1 || origins[0] !== expected)) return 403
  if (!isConsolePath(req.url)) return 404
  const api = req.url!.startsWith('/console-api/')
  const read = req.method === 'GET' || req.method === 'HEAD'
  if (!api && !read) return 404
  if (api) {
    const site = req.headers['sec-fetch-site']
    if (site && site !== 'same-origin' && site !== 'none') return 403
    if (!read && (!origins || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method ?? ''))) return 403
  }
}

export function checkLocalConsole(req: IncomingMessage) {
  if (req.socket.remoteAddress !== '127.0.0.1') return 403
  const port = req.socket.localPort
  return checkRequest(req, ['127.0.0.1:' + port, 'localhost:' + port], false)
}

export function lanGuard(lan: LanSettings, tls: boolean) {
  const [address, bits] = lan.subnet.split('/')
  const allowed = new BlockList()
  allowed.addSubnet(address, Number(bits), 'ipv4')
  const port = tls ? lan.tls_port : lan.port
  const names = [lan.bind, lan.host?.toLowerCase()].filter(Boolean).map(name =>
    name + (port === (tls ? 443 : 80) ? '' : ':' + port))
  return (req: IncomingMessage) => {
    const ip = req.socket.remoteAddress
    if (!ip || !isIPv4(ip) || !allowed.check(ip, 'ipv4')) return 403
    if (req.url?.startsWith('/console-api/connector/')) return 404
    // LAN settings sessions can inspect task progress. The existing admin
    // cancellation capability stays on the loopback listener.
    if (req.url?.startsWith('/console-api/tasks/') && req.method !== 'GET' && req.method !== 'HEAD') return 404
    return checkRequest(req, names, tls)
  }
}
