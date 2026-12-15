import { expect, it } from 'vitest'
import { caller, change, fixture, parent, sibling } from './helpers/delegation.js'
import { northInputs } from '../src/mcp/contracts.js'

const id = change.delegation_id
const handback = { action: 'finish_handoff', operation_id: 'finish', delegation_id: id, body: 'Updated.' } as const

it('lets only the original caller close a still-conflicted handoff without overwriting or delivering', async t => {
  const { engine, delegate, next, south, takeover, edit, disconnect, store, write, read } = await fixture(t)
  const refuse = northInputs.delegate_turn.parse({ action: 'reject_conflict', delegation_id: id })
  const started = delegate(change)
  const wake = await next('developer')
  await south(wake, 'claim_turn', {})
  await expect(delegate(refuse)).rejects.toMatchObject({ code: 'INVALID_PHASE' })
  await south(wake, 'safe_patch', {
    operation_id: 'first', step_id: 'default', plan_version: 1, edits: [await edit(wake, 'initial', 'done')],
  })
  const original = await read('value.txt')
  const peer = 'value=peer\nunits=items\n'
  await write('value.txt', peer)
  disconnect(wake)
  expect(await started).toMatchObject({ status: 'waiting', handoff: { conflicts: ['value.txt'] } })
  await takeover(id, 'claim_turn', {})
  await expect(takeover(id, 'submit_turn', { action: 'verify', operation_id: 'conflict-check' }))
    .rejects.toMatchObject({ code: 'HANDOFF_CONFLICT' })
  for (const other of [parent, sibling, { ...caller, branch_id: 'other' }]) {
    await expect(engine.north(other, 'delegate_turn', refuse)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  }
  await write('value.txt', original)
  await expect(delegate(refuse)).rejects.toMatchObject({ code: 'INVALID_PHASE' })
  expect(store.delegation(id)?.writer).toBe(true)
  await write('value.txt', peer)
  const result = await delegate(refuse)
  expect(result).toMatchObject({ status: 'cancelled', error: { code: 'HANDOFF_CONFLICT' }, next_action: 'none' })
  expect(result).not.toHaveProperty('delivery.body')
  expect(await delegate(refuse)).toEqual(result)
  expect(await read('value.txt')).toBe(peer)
  expect(store.delegation(id)?.writer).toBe(false)
  expect(store.events(id).filter(e => e.kind === 'finished')).toHaveLength(1)
})

it('transfers an unwritten plan only to its caller and requires evidence for the handback', async t => {
  const { delegate, next, south, takeover, edit, read, checks, stopped, engine, calls, store } = await fixture(t)
  const started = delegate(change)
  const wake = await next('developer')
  expect(await south(wake, 'claim_turn', {})).toMatchObject({ plan: change.plan })
  const pass = { action: 'handoff', operation_id: 'pass', reason: 'Missing adapter' } as const
  expect(await south(wake, 'submit_turn', pass)).toMatchObject({ files_changed: [], plan: change.plan })
  expect(await started).toMatchObject({
    status: 'waiting', next_action: 'handoff_required', owner: 'upstream',
    handoff: { reason: pass.reason, fault: false },
  })
  expect(stopped).toEqual([wake])
  expect(await read('value.txt')).toBe('value=initial\nunits=items\n')
  expect(store.snapshots(id)).toEqual([])
  for (const other of [parent, sibling]) {
    await expect(engine.takeover(other, id, 'claim_turn', {})).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(engine.north(other, 'delegate_turn', handback)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  }
  expect(await takeover(id, 'claim_turn', {})).toMatchObject({ role: 'upstream', plan: change.plan })
  await expect(delegate({ ...handback, operation_id: 'unverified' }))
    .rejects.toMatchObject({ code: 'VERIFICATION_REQUIRED' })
  const patch = {
    operation_id: 'commit', plan_version: 1, step_id: 'default', edits: [await edit(id, 'initial', 'done')],
  }
  await expect(south(wake, 'safe_patch', patch)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  expect(await takeover(id, 'safe_patch', patch)).toMatchObject({ changed: ['value.txt'] })
  const verify = { action: 'verify', operation_id: 'verify' } as const
  expect(await takeover(id, 'submit_turn', verify)).toMatchObject({ accepted: true, round: 1 })
  const done = await delegate(handback)
  expect(done).toMatchObject({
    status: 'completed', owner: 'upstream', result: { body: handback.body, files_changed: ['value.txt'] },
  })
  expect(await delegate(handback)).toEqual(done)
  await expect(delegate({ ...handback, body: 'Replaced.' })).rejects.toMatchObject({ code: 'OPERATION_CONFLICT' })
  expect(await engine.status(caller, id)).toEqual(done)
  expect(await checks()).toBe('value=done\n')
  expect(await read('value.txt')).toBe('value=done\nunits=items\n')
  expect(store.snapshots(id)).toHaveLength(1)
  expect(calls.map(w => w.role)).toEqual(['developer'])
})

it('retains exclusive ownership when the writer might still be running after a disconnect', async t => {
  const { delegate, next, south, unconfirmed, disconnect, takeover, store, calls, read } = await fixture(t)
  const started = delegate(change)
  const wake = await next('developer')
  await south(wake, 'claim_turn', {})
  unconfirmed.add(wake)
  disconnect(wake)
  expect(await started).toMatchObject({
    status: 'recovering', next_action: 'reconcile', error: { code: 'STOP_UNCONFIRMED' },
  })
  expect(store.delegation(id)?.writer).toBe(true)
  await expect(takeover(id, 'claim_turn', {})).rejects.toMatchObject({ code: 'INVALID_PHASE' })
  await expect(south(wake, 'claim_turn', {})).rejects.toMatchObject({ code: 'FORBIDDEN' })
  expect(await read('value.txt')).toBe('value=initial\nunits=items\n')
  expect(calls).toHaveLength(1)
})

it('distinguishes explicit cancellation from a connection failure before the first edit', async t => {
  const { engine, next, stopped, south, takeover, calls, store, edit, read } = await fixture(t)
  const cancel = new AbortController()
  const started = engine.north(caller, 'delegate_turn', change, cancel.signal)
  const wake = await next('developer')
  await south(wake, 'claim_turn', {})
  const patch = {
    operation_id: 'change', plan_version: 1, step_id: 'default', edits: [await edit(wake, 'initial', 'done')],
  }
  cancel.abort()
  expect(await started).toMatchObject({ status: 'cancelled', next_action: 'none', error: { code: 'CANCELLED' } })
  expect(stopped).toEqual([wake])
  expect(store.delegation(id)?.writer).toBe(false)
  await expect(south(wake, 'safe_patch', patch)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await expect(takeover(id, 'claim_turn', {})).rejects.toMatchObject({ code: 'INVALID_PHASE' })
  expect(await read('value.txt')).toBe('value=initial\nunits=items\n')
  expect(calls).toHaveLength(1)
})

it('continues only the missing step after the patch reply is lost, even with a revised plan for the same file', async t => {
  const { delegate, next, south, disconnect, takeover, edit, read, checks, store, calls } = await fixture(t)
  const units = { id: 'units', depends_on: ['default'], description: 'Set units', paths: ['value.txt'] }
  const plan = { version: 1, steps: [...change.plan.steps, units] }
  const request = { ...change, plan }
  const started = delegate(request)
  const wake = await next('developer')
  await south(wake, 'claim_turn', {})
  const first = {
    operation_id: 'first', step_id: 'default', plan_version: 1, edits: [await edit(wake, 'initial', 'done')],
  }
  // Lose the reply at the dispatch boundary after the real write commits.
  await south(wake, 'safe_patch', first).then(() => disconnect(wake))
  const pending = await started
  expect(pending).toMatchObject({
    status: 'waiting', owner: 'upstream', next_action: 'handoff_required',
    handoff: { fault: true, plan, applied: ['default'], completed: [], files_changed: ['value.txt'] },
  })
  expect(await delegate(request)).toEqual(pending)
  expect(await read('value.txt')).toBe('value=done\nunits=items\n')
  expect(store.operation(id, first.operation_id)).toMatchObject({ finished: true })
  expect(store.snapshots(id)).toHaveLength(1)
  await expect(south(wake, 'safe_patch', first)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  expect(await takeover(id, 'claim_turn', {})).toMatchObject({ plan, applied: ['default'], completed: [] })
  await expect(takeover(id, 'safe_patch', first)).rejects.toMatchObject({ code: 'OPERATION_CONFLICT' })

  const revised = { version: 2, steps: [plan.steps[0], { ...units, description: 'Use metric units' }] }
  expect(await takeover(id, 'submit_turn', { action: 'plan', operation_id: 'revise', plan: revised }))
    .toMatchObject({ plan_version: 2, plan: revised })
  const second = { step_id: 'units', edits: [await edit(id, 'items', 'meters')] }
  await expect(takeover(id, 'safe_patch', { ...second, operation_id: 'old-plan', plan_version: 1 }))
    .rejects.toMatchObject({ code: 'STALE_PLAN' })
  const patch = { ...second, operation_id: 'second', plan_version: 2 }
  const committed = await takeover(id, 'safe_patch', patch)
  expect(await takeover(id, 'safe_patch', patch)).toEqual(committed)
  await expect(takeover(id, 'safe_patch', { ...patch, edits: first.edits }))
    .rejects.toMatchObject({ code: 'OPERATION_CONFLICT' })
  expect(store.snapshots(id).map(s => s.operation_id)).toEqual(['first', 'second'])
  expect(await takeover(id, 'submit_turn', { action: 'verify', operation_id: 'verify' }))
    .toMatchObject({ accepted: true, round: 1 })
  expect(await delegate(handback)).toMatchObject({
    status: 'completed', owner: 'upstream',
    result: { files_changed: ['value.txt'], diff_stat: { added: 2, deleted: 2 } },
  })
  expect(await read('value.txt')).toBe('value=done\nunits=meters\n')
  expect(await checks()).toBe('value=done\n')
  expect(calls.map(w => w.role)).toEqual(['developer'])
})

it('protects a peer edit and its dependent steps while allowing a previously planned independent step', async t => {
  const { engine, delegate, next, south, disconnect, takeover, edit, read, write, store, calls } = await fixture(t)
  const plan = { version: 1, steps: [
    ...change.plan.steps,
    { id: 'derived', description: 'Export the value', paths: ['export.txt'], depends_on: ['default'] },
    { id: 'separate', description: 'Update a label', paths: ['other.txt'] },
  ] }
  const started = delegate({ ...change, plan })
  const wake = await next('developer')
  await south(wake, 'claim_turn', {})
  await south(wake, 'safe_patch', {
    operation_id: 'first', step_id: 'default', plan_version: 1, edits: [await edit(wake, 'initial', 'done')],
  })
  const peer = 'value=peer\nunits=items\n'
  await write('value.txt', peer)
  disconnect(wake)
  expect(await started).toMatchObject({
    status: 'waiting', owner: 'upstream', next_action: 'handoff_required',
    handoff: { fault: true, conflicts: ['value.txt'] },
  })
  await takeover(id, 'claim_turn', {})
  const refusal = { code: 'HANDOFF_CONFLICT' }
  await expect(takeover(id, 'safe_patch', {
    plan_version: 1, step_id: 'default', operation_id: 'overwrite', edits: [await edit(id, 'peer', 'done')],
  })).rejects.toMatchObject(refusal)
  await expect(takeover(id, 'safe_patch', {
    plan_version: 1, step_id: 'derived', operation_id: 'dependent',
    edits: [{ path: 'export.txt', create: true, old_str: '', new_str: 'done' }],
  })).rejects.toMatchObject(refusal)
  await expect(read('export.txt')).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(takeover(id, 'rollback_turn', { operation_id: 'erase', scope: 'turn' })).rejects.toMatchObject(refusal)
  expect(await takeover(id, 'safe_patch', {
    plan_version: 1, step_id: 'separate', operation_id: 'independent',
    edits: [await edit(id, 'untouched', 'label', 'other.txt')],
  })).toMatchObject({ changed: ['other.txt'] })
  await expect(takeover(id, 'submit_turn', { action: 'verify', operation_id: 'verify' }))
    .rejects.toMatchObject(refusal)
  expect(await read('value.txt')).toBe(peer)
  expect(await read('other.txt')).toBe('label\n')
  expect(store.snapshots(id).map(s => s.operation_id)).toEqual(['first', 'independent'])
  expect(await engine.status(caller, id)).not.toHaveProperty('delivery.body')
  expect(calls.map(w => w.role)).toEqual(['developer'])
})
