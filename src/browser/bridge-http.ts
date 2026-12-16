import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { nonce, sign, validMac, validateKey } from './bridge-client.js'
import { problem } from '../config/schema.js'
import { toolError } from '../mcp/results.js'

const limit = 16 * 1024 * 1024
const proofLifetime = 30_000
const untrusted = /^(?:origin|referer|via|true-client-ip|cf-.+|x-real-ip|(?:x-)?(?:proxy|forwarded)(?:-.+)?)$/

function deny(response: ServerResponse, status = 403) {
  response.writeHead(status, { 'Content-Length': 0, Connection: 'close' }).end()
}

type Handler = (body: unknown) => Promise<unknown>

// Both transports use the same single-use challenge. Resolve the credential
// again after reading a body so an in-flight request can't survive revocation.
export function authenticatedHost(handle: (body: unknown, key: string) => Promise<unknown>) {
  const challenges = new Map<string, number>()
  return async (req: IncomingMessage, res: ServerResponse, credential: () => string | undefined) => {
    const key = credential()
    if (!key) return deny(res)
    const now = Date.now()
    const auth = req.headers['x-gemux-auth']
    res.setHeader('Cache-Control', 'no-store')
    if (req.method === 'GET') {
      const challenge = req.headers['x-gemux-client']
      if (typeof challenge !== 'string' || !/^[0-9a-f]{64}$/.test(challenge) ||
          !validMac(sign(key, 'hello', challenge), auth)) return deny(res)
      for (const [id, expiry] of challenges) {
        if (expiry > now) break
        challenges.delete(id)
      }
      if (challenges.size >= 1024) return deny(res, 429)
      const ticket = nonce()
      challenges.set(ticket, now + proofLifetime)
      res.writeHead(200, {
        'x-gemux-auth': sign(key, 'challenge:' + challenge, ticket), 'x-gemux-tab-limit': '1',
        'x-gemux-page-settled': '1', 'x-gemux-clipboard': '1',
      }).end(ticket)
      return
    }
    const ticket = req.headers['x-gemux-nonce']
    if (typeof ticket !== 'string') return deny(res)
    const expiry = challenges.get(ticket)
    // Consume before yielding to the body reader, even for malformed payloads.
    if (!challenges.delete(ticket) || !expiry || expiry <= now) return deny(res)
    const size = Number(req.headers['content-length'])
    if (req.headers['content-type'] !== 'application/json' || !Number.isSafeInteger(size) ||
        size <= 0 || size > limit || req.headers['transfer-encoding']) return deny(res, 413)
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    if (key !== credential() || body.length !== size || Date.now() >= expiry ||
        !validMac(sign(key, 'request:' + ticket, body), auth)) return deny(res)
    let result: string
    let status = 200
    try {
      const value = await handle(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)),key)
      result = JSON.stringify({ value })
    } catch (error) {
      status = 403
      result = JSON.stringify({ code: toolError(error).code })
    }
    res.writeHead(status, {
      'Content-Type': 'application/json', 'x-gemux-auth': sign(key, 'reply:' + ticket, result),
    }).end(result)
  }
}

export async function listenHost(key: string, port: number, handle: Handler, credential: () => string | undefined = () => key) {
  validateKey(key)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw problem('INVALID_BRIDGE_PORT')
  const exchange = authenticatedHost(body => handle(body))
  async function serve(req: IncomingMessage, res: ServerResponse) {
    if (req.url !== '/bridge' || !['GET', 'POST'].includes(req.method ?? '')) return deny(res, 404)
    if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== '127.0.0.1:' + req.socket.localPort ||
        Object.keys(req.headersDistinct).some(name => untrusted.test(name) || req.headersDistinct[name]?.length !== 1)) {
      return deny(res)
    }
    await exchange(req,res,credential)
  }
  const server = createServer({ headersTimeout: 5000, requestTimeout: 30_000 }, (req, res) => {
    serve(req, res).catch(() => res.destroy())
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw problem('INVALID_BRIDGE_PORT')
  return {
    url: 'http://127.0.0.1:' + address.port,
    async close() {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    },
  }
}
