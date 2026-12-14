import { createHash, randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { CreateMessageRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { vi } from 'vitest'
import { z } from 'zod'

const reply = z.object({ delegation_id: z.string(), delivery: z.object({ body: z.string() }) })

// One northbound client per delegation. MCP sampling and any simulated host
// rewrite use the same provider, independently of executor dispatches.
export function deliveryHost() {
  const client = new Client({ name: 'delivery-host', version: '1' }, { capabilities: { sampling: {} } })
  const provider = vi.fn((text: string) => text)
  client.setRequestHandler(CreateMessageRequestSchema, ({ params }) => {
    const content = params.messages.flatMap(message => message.content).find(part => part.type === 'text')
    return { model: 'fixture', role: 'assistant', content: { type: 'text', text: provider(content?.text ?? '') } }
  })

  // This sink simulates a display callback only. No host observation is sent
  // back to the daemon or inferred from its stored acknowledgment flags.
  const display = vi.fn((body: string): string | undefined => body)
  const receive = vi.fn((result: unknown) => {
    const { delegation_id, delivery: { body } } = reply.parse(result)
    const message_id = randomUUID()
    const observe = (text: string) => ({
      delegation_id, message_id, bytes: Buffer.byteLength(text),
      sha256: createHash('sha256').update(text).digest('hex'),
    })
    const received = observe(body)
    const shown = display(body)
    return { received, displayed: shown === undefined ? undefined : observe(shown) }
  })
  return { client, provider, receive, display }
}
