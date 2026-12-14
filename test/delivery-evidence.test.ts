import { createHash } from 'node:crypto'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { expect, it } from 'vitest'
import { change, fixture, parent, sibling } from './helpers/delegation.js'
import { deliveryHost } from './helpers/delivery-host.js'

const request = { delegation_id: 'read', prompt: 'Read the default value.' }

function receipt(body: string) {
  return {
    body, bytes: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex'),
    displayed: false, host_received: false,
  }
}

it('preserves the full UTF-8 receipt for the caller across lost, clipped and model-echoed display callbacks', async t => {
  const { engine, delegate, next, calls, south, store } = await fixture(t)
  const result = delegate(request)
  const wake = await next('developer')
  await south(wake, 'claim_turn', {})
  const body = '  初始值  \r\n\r\n    value=initial\n\n' + '🧪'.repeat(2200) + '\n'
  const deliver = { action: 'deliver', operation_id: 'deliver', body } as const
  await south(wake, 'submit_turn', deliver)
  const saved = await result
  expect(saved).toMatchObject({
    status: 'completed', next_action: 'none', result: { body, files_changed: [] },
    delivery: { ...receipt(body), source: 'original' },
  })
  const host = deliveryHost()
  host.display.mockReturnValueOnce(undefined)
  const { received, displayed } = host.receive(saved)
  expect(received).toMatchObject({
    delegation_id: request.delegation_id, bytes: Buffer.byteLength(body), sha256: receipt(body).sha256,
  })
  expect(displayed).toBeUndefined()
  const resume = { action: 'resume', delegation_id: 'read' } as const
  for (const other of [parent, sibling]) {
    await expect(engine.north(other, 'delegate_turn', resume)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  }
  await expect(south(wake, 'submit_turn', deliver)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  const replay = await delegate(resume)
  expect(replay).toEqual(saved)
  host.display.mockImplementationOnce(text => text.trimEnd())
  const clipped = host.receive(replay)
  expect(clipped.received.sha256).toBe(received.sha256)
  expect(clipped.displayed?.bytes).toBeLessThan(received.bytes)
  expect(clipped.displayed?.sha256).not.toBe(received.sha256)
  expect(host.provider).not.toHaveBeenCalled()
  const duplicate = await delegate(request)
  expect(duplicate).toEqual(saved)

  // An echoing model leaves the exact same bytes. Only the provider can
  // distinguish that retranscription from direct forwarding.
  host.display.mockImplementationOnce(host.provider)
  const echoed = host.receive(duplicate)
  expect(echoed.displayed).toEqual(echoed.received)
  expect(host.provider).toHaveBeenCalledExactlyOnceWith(body)
  expect(store.binding(wake.binding_id)?.completed).toBe(1)
  expect(store.events('read').filter(event => event.kind === 'delivery')).toHaveLength(1)
  expect(calls).toHaveLength(1)
})

it('persists and signs only the safe version of a report', async t => {
  const { delegate, next, south, store, calls } = await fixture(t)
  const result = delegate(request)
  const wake = await next('developer')
  await south(wake, 'claim_turn', {})
  const body = `password=sample-private-value\n${wake.turn_id}\n${wake.executor}\n`
  const safe = 'password=<REDACTED:SECRET>\n<REDACTED:TICKET>\n<REDACTED:SECRET>\n'
  const reply = await south(wake, 'submit_turn', { action: 'deliver', operation_id: 'report', body })
  const saved = await result
  expect(saved).toMatchObject({ delivery: { ...receipt(safe), source: 'redacted' }, result: { body: safe } })
  const evidence = JSON.stringify([reply, saved, store.delegation('read'), store.events('read'), store.turns('read')])
  for (const raw of ['sample-private-value', wake.turn_id, wake.executor]) expect(evidence).not.toContain(raw)
  expect(calls).toHaveLength(1)
})

it('asks once for missing text, then falls back to facts without inventing a host acknowledgment', async t => {
  const { delegate, next, south, calls } = await fixture(t)
  const result = delegate(request)
  const wake = await next('developer')
  await south(wake, 'claim_turn', {})
  const blank = { action: 'deliver', operation_id: 'blank', body: ' \t\n' } as const
  const missing = await south(wake, 'submit_turn', blank)
  expect(missing).toMatchObject({ accepted: false, next_action: 'supply_body', reason: 'BODY_REQUIRED' })
  expect(await south(wake, 'submit_turn', blank)).toEqual(missing)
  await south(wake, 'submit_turn', { action: 'deliver', operation_id: 'missing' })
  expect(await result).toMatchObject({
    status: 'completed', result: { files_changed: [] },
    delivery: { source: 'facts', body: expect.stringMatching(/\S/), host_received: false, displayed: false },
  })
  expect(calls).toHaveLength(1)
})

it.for([
  { reason: 'BODY_REQUIRED', report: {} },
  { reason: 'FILES_MISMATCH', report: { body: 'Changed both files.', files_changed: ['value.txt', 'other.txt'] } },
])('keeps verified code frozen for one body correction after $reason', async ({ reason, report }, t) => {
  const { delegate, next, south, develop, calls, store, checks } = await fixture(t)
  const started = delegate(change)
  const wake = await next('developer')
  await south(wake, 'claim_turn', {})
  const version = await develop(wake)
  expect(await south(wake, 'submit_turn', { action: 'deliver', operation_id: 'report', ...report }))
    .toMatchObject({
      accepted: false, next_action: 'supply_body', reason, version,
      files_changed: ['value.txt'], diff_stat: { added: 1, deleted: 1 },
    })
  const resume = { action: 'resume', delegation_id: change.delegation_id } as const
  const pending = await delegate(resume)
  expect(pending).toMatchObject({ status: 'active', verification: { accepted: true, version, round: 1 } })
  expect(pending).not.toHaveProperty('delivery.body')
  await expect(south(wake, 'submit_turn', { action: 'verify', operation_id: 'retry' }))
    .rejects.toMatchObject({ code: 'DELIVERY_ONLY' })
  const body = 'Updated value.txt.'
  await south(wake, 'submit_turn', { action: 'deliver', operation_id: 'corrected', body, files_changed: ['value.txt'] })
  const done = await started
  expect(done).toMatchObject({
    status: 'completed', verification: { accepted: true, version, round: 1 },
    result: { body, version, files_changed: ['value.txt'] }, delivery: { ...receipt(body), source: 'original' },
  })
  expect(await delegate(resume)).toEqual(done)
  expect(await checks()).toBe('value=done\n')
  expect(calls.map(w => w.role)).toEqual(['developer'])
  expect(store.events(change.delegation_id).filter(event => event.kind === 'delivery')).toHaveLength(1)
})

it('routes a real MCP sampling request to the same simulated provider as host rewrites', async t => {
  const host = deliveryHost()
  const server = new Server({ name: 'sampling-control', version: '1' })
  const [peer, client] = InMemoryTransport.createLinkedPair()
  t.onTestFinished(async () => {
    await host.client.close()
    await server.close()
  })
  await server.connect(peer)
  await host.client.connect(client)
  const content = { type: 'text', text: 'Repeat the answer' } as const
  const response = await server.createMessage({ messages: [{ role: 'user', content }], maxTokens: 16 })
  expect(response.content).toEqual(content)
  expect(host.provider).toHaveBeenCalledExactlyOnceWith(content.text)
})
