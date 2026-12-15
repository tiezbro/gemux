import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { z } from 'zod'
import { problem } from '../config/schema.js'
import { id, type Actor, type ToolHost } from '../mcp/contracts.js'

interface PiConnection {
  agent: string
  token: string
  /** Disposable loopback port for tests only. */
  testLoopbackUrl?: string
}

const paths = z.array(z.string().min(1).max(4096).refine(path =>
  !/^(?:\/|[A-Za-z]:)|[\\\x00-\x1f]/.test(path) && !path.split('/').includes('..'))).max(100).optional()
const refusal = z.object({
  code: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
  started: z.boolean().nullable(), committed: z.boolean().nullable(), retryable: z.boolean(),
  next_action: z.string().regex(/^[a-z_]{1,64}$/),
  paths, reread: paths, missing: paths, matches: z.int().nonnegative().optional(),
  lines: z.array(z.int().positive()).max(20).optional(),
})

/** Only an explicit structured MCP refusal can safely be distinguished from a lost reply. */
export class NorthRefusal extends Error {
  constructor(readonly result: z.infer<typeof refusal>) {
    super('gemux: ' + result.code)
  }
}

/** Each call has its own immutable authenticated envelope, even when Pi runs calls in parallel. */
export function createPiNorth({ agent, token, testLoopbackUrl }: PiConnection): Pick<ToolHost, 'north'> & {
  setArchived(actor: Actor, delegationId: string, archived: boolean): Promise<void>
} {
  const address = testLoopbackUrl ?? 'http://127.0.0.1:8788/upstream/mcp'
  if (!id.safeParse(agent).success || !/^[\x21-\x7e]{32,4096}$/.test(token) ||
      !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/upstream\/mcp$/.test(address) ||
      !URL.canParse(address)) throw problem('INVALID_CONFIG')
  return {
    async setArchived(actor, delegationId, archived) {
      if (actor.agent !== agent || !actor.session_id || !id.safeParse(delegationId).success) throw problem('FORBIDDEN')
      const response = await fetch(new URL('/upstream/lifecycle',address), {
        method:'POST', redirect:'error', signal:AbortSignal.timeout(10_000),
        headers:{authorization:'Bearer ' + token, 'content-type':'application/json',
          'X-Gemux-Host':Buffer.from(JSON.stringify(actor)).toString('base64url')},
        body:JSON.stringify({delegation_id:delegationId, archived}),
      })
      if (response.status !== 204) throw problem('FORBIDDEN')
    },
    async north(actor, name, args, signal) {
      if (actor.agent !== agent || signal?.aborted) throw problem('ROUTE_DENIED')
      const nameOnWire = agent === 'omp' || agent === 'hermes' ? 'gemux-' + agent : 'gemux-pi'
      const client = new Client({ name: nameOnWire, version: '1' })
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
          const checked = refusal.safeParse(reply.structuredContent)
          if (checked.success) throw new NorthRefusal(checked.data)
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
