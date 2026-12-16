import { createHmac, randomBytes } from 'node:crypto'
import { request, type IncomingMessage, type ServerResponse } from 'node:http'
import { resolve } from 'node:path'
import type { Config } from '../config/schema.js'
import { matches } from '../mcp/auth.js'

type Listener = 'private' | 'public'

// Scope both directions to this state directory and the exact local and
// external addresses. No token, directory name or actual MCP URL is sent.
function proof(role: 'probe' | 'reply', kind: Listener, config: Config, stateDir: string, nonce: string) {
  const {server, bridge, tunnel} = config
  return createHmac('sha256',server.admin_token).update(JSON.stringify([
    'gemux-local-listener-v1',role,kind,nonce,resolve(stateDir),server.mcp_secret,
    server.public_host,server.public_port,bridge?.private_origin,bridge?.public_origin,tunnel.public_url,
  ])).digest('hex')
}

export function answerListenerCheck(req: IncomingMessage, res: ServerResponse, kind: Listener, config: Config, stateDir: string) {
  if (req.method !== 'HEAD' || req.url !== '/' || req.socket.remoteAddress !== '127.0.0.1' ||
    req.headers.host !== '127.0.0.1:' + req.socket.localPort || req.headers.origin ||
    req.headersDistinct['x-gemux-check']?.length !== 1) return false
  const check = /^([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(req.headers['x-gemux-check'] as string)
  if (!check || !matches(check[2],proof('probe',kind,config,stateDir,check[1]))) return false
  res.setHeader('x-gemux-response', proof('reply',kind,config,stateDir,check[1]))
  res.writeHead(204, {'cache-control':'no-store'}).end()
  return true
}

export function verifyListener(kind: Listener, config: Config, stateDir: string,
  port = kind === 'private' ? 8792 : config.server.public_port): Promise<boolean> {
  const nonce = randomBytes(32).toString('hex')
  return new Promise(resolveResult => {
    const req = request({
      hostname:'127.0.0.1', port, method:'HEAD', path:'/', agent:false, signal:AbortSignal.timeout(2500),
      headers:{'x-gemux-check':nonce+'.'+proof('probe',kind,config,stateDir,nonce)},
    }, res => {
      res.resume()
      const tag = res.headersDistinct['x-gemux-response']
      resolveResult(res.statusCode === 204 && tag?.length === 1 && matches(tag[0],proof('reply',kind,config,stateDir,nonce)))
    })
    req.on('error', () => resolveResult(false))
    req.end()
  })
}
