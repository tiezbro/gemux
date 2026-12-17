import { createHmac, randomBytes } from 'node:crypto'
import { request, type IncomingMessage } from 'node:http'
import { resolve } from 'node:path'
import type { Config } from '../config/schema.js'
import { matches } from '../mcp/auth.js'
import { probeTimeoutMs } from '../control/tunnel-health.js'
import { version } from '../version.js'

const path = '/console-api/report'

// Keep admin credentials off the wire even if another process occupies the port.
// Authenticate both the challenge and exact reply for this instance.
function proof(config: Config, stateDir: string, challenge: string, reply?: string) {
  return createHmac('sha256', config.server.admin_token).update(JSON.stringify([
    'gemux-local-report-v1', resolve(stateDir), config.server.mcp_secret, challenge, reply,
  ])).digest('hex')
}

export async function answerReport(req: IncomingMessage, config: Config, stateDir: string,
  getReport: () => Promise<unknown>): Promise<Response> {
  const headers = req.headersDistinct['x-gemux-report']
  const check = headers?.length === 1 && /^(\d{13}-[a-f0-9]{64})\.([a-f0-9]{64})$/.exec(headers[0])
  if (req.method !== 'GET' || req.url !== path || req.socket.remoteAddress !== '127.0.0.1' ||
      req.headers.host !== '127.0.0.1:' + req.socket.localPort || req.headers.origin || !check ||
      Math.abs(Date.now() - Number(check[1].slice(0,13))) > 30_000 ||
      !matches(check[2], proof(config, stateDir, check[1]))) return new Response(null, {status:403})
  const text = JSON.stringify(await getReport())
  return new Response(text, {headers:{
    'Cache-Control':'no-store', 'Content-Type':'application/json',
    'X-Gemux-Response':proof(config, stateDir, check[1], text),
  }})
}

export function deploymentReport(config: Config, stateDir: string, port: number = config.server.control_port) {
  const challenge = Date.now() + '-' + randomBytes(32).toString('hex')
  const privateUrl = config.bridge?.private_origin
  const fallback = {
    daemon: 'unconfirmed', cliVersion: version, remote: !!privateUrl,
    managementUrl: privateUrl ?? 'http://127.0.0.1:' + config.server.control_port + '/',
    next: ['verify_service_and_state_directory', 'check_management_access'],
  }
  return new Promise<object>(finish => {
    const failed = () => finish(fallback)
    const req = request({
      hostname:'127.0.0.1', port, method:'GET', path, agent:false, signal:AbortSignal.timeout(probeTimeoutMs + 6_000),
      headers:{'x-gemux-report':challenge + '.' + proof(config, stateDir, challenge)},
    }, res => {
      const tags = res.headersDistinct['x-gemux-response']
      if (res.statusCode !== 200 || tags?.length !== 1) {
        res.destroy()
        return failed()
      }
      let text = ''
      res.setEncoding('utf8')
      res.on('data', chunk => {
        text += chunk
        if (text.length > 1_048_576) res.destroy()
      })
      res.on('error', failed)
      res.on('close', failed)
      res.on('end', () => {
        if (!res.complete || !matches(tags[0], proof(config, stateDir, challenge, text))) return failed()
        try { finish({...JSON.parse(text), daemon:'online'}) } catch { failed() }
      })
    })
    req.on('error',failed)
    req.end()
  })
}
