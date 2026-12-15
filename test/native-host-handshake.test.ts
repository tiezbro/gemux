import { createServer } from 'node:http'
import { once } from 'node:events'
import { expect, test } from 'vitest'
import { createPiNorth } from '../src/hosts/pi-client.js'

test.each(['omp', 'hermes', 'pi'])('%s identifies itself during native MCP initialization', async agent => {
  let client: string | undefined
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk
    if (raw) client = JSON.parse(raw).params?.clientInfo?.name
    response.writeHead(403).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('loopback listener unavailable')
    const remote = createPiNorth({ agent, token: 't'.repeat(40),
      testLoopbackUrl: `http://127.0.0.1:${address.port}/upstream/mcp` })
    await expect(remote.north({ agent, caller: 'test', trigger: 'manual' }, 'delegate_turn',
      { prompt: 'Check native identity.' })).rejects.toThrow()
    expect(client).toBe('gemux-' + agent)
  } finally {
    server.close()
    server.closeAllConnections()
  }
})
