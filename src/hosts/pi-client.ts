import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { problem } from '../config/schema.js'
import { id, type ToolHost } from '../mcp/contracts.js'

interface PiConnection {
  agent: string
  token: string
  /** Disposable loopback port for tests only. */
  testLoopbackUrl?: string
}

/** Only an explicit structured MCP refusal can safely be distinguished from a lost reply. */
export class NorthRefusal extends Error {}

/** Each call has its own immutable authenticated envelope, even when Pi runs calls in parallel. */
export function createPiNorth({ agent, token, testLoopbackUrl }: PiConnection): Pick<ToolHost, 'north'> {
  const address = testLoopbackUrl ?? 'http://127.0.0.1:8788/upstream/mcp'
  if (!id.safeParse(agent).success || !/^[\x21-\x7e]{32,4096}$/.test(token) ||
      !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/upstream\/mcp$/.test(address) ||
      !URL.canParse(address)) throw problem('INVALID_CONFIG')
  return {
    async north(actor, name, args, signal) {
      if (actor.agent !== agent || signal?.aborted) throw problem('ROUTE_DENIED')
      const client = new Client({ name: 'gemux-pi', version: '1' })
      const transport = new StreamableHTTPClientTransport(new URL(address), {
        requestInit: { headers: {
          authorization: 'Bearer ' + token,
          'X-Gemux-Host': Buffer.from(JSON.stringify(actor)).toString('base64url'),
        } },
        fetch: (url, init) => fetch(url, { ...init, redirect: 'error' }),
      })
      try {
        await client.connect(transport, { signal, timeout: 10_000 })
        // The SDK's one-minute default would cancel queued jobs. Let the engine
        // enforce its execution deadline and the host retain explicit cancellation.
        const reply = await client.callTool({ name, arguments: args }, undefined, { signal, timeout: 2_147_483_647 })
        if (reply.isError) {
          const value = reply.structuredContent
          const code = value && typeof value === 'object' && 'code' in value ? value.code : undefined
          if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) {
            throw new NorthRefusal('gemux: ' + code)
          }
          throw problem('MCP_TOOL_ERROR')
        }
        if (!reply.structuredContent) throw problem('INVALID_RESULT')
        return reply.structuredContent
      } finally {
        if (transport.sessionId) await transport.terminateSession().catch(() => {})
        await client.close().catch(() => {})
      }
    },
  }
}
