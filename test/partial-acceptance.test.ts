import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { expect, it, type TestContext } from 'vitest'
import { caller, change, fixture, sibling } from './helpers/delegation.js'

const id = change.delegation_id
const device = 'Confirm the default value on the target device.'

async function withAcceptance(t: TestContext, review: 'off' | 'required' = 'off') {
  const f = await fixture(t, review)
  const source = JSON.parse(await readFile(f.file, 'utf8'))
  const ws = source.workspaces.example
  ws.gatekeeper.upstream_presets = ['caller-test', 'caller-check']
  await f.write('caller.cjs', await f.read('check.cjs'))
  ws.presets['caller-test'] = { ...ws.presets.check, args: ['caller.cjs'], usage: ['verify', 'manual'] }
  ws.presets['caller-check'] = { cmd: process.execPath, args: ['check.cjs'], kind: 'check', usage: ['manual'] }
  await writeFile(f.file, JSON.stringify(source))
  expect(await f.config.reload()).toBe(true)
  return f
}

it('requires the original caller to run the configured checks on the verified version in order', async t => {
  const { engine, delegate, next, south, takeover, develop, checks } = await withAcceptance(t)
  const started = delegate(change)
  const wake = await next('developer')
  expect(await south(wake, 'claim_turn', {})).toMatchObject({ capabilities: { manual_presets: [] } })
  const step = { operation_id: 'extra', preset: 'caller-test' }
  await expect(south(wake, 'scoped_exec', { ...step, operation_id: 'wrong-role' }))
    .rejects.toMatchObject({ code: 'EXEC_FORBIDDEN' })
  const version = await develop(wake)
  await expect(south(wake, 'submit_turn', { action: 'deliver', operation_id: 'fake', body: 'All passed' }))
    .rejects.toMatchObject({ code: 'ACCEPTANCE_REQUIRED' })
  await south(wake, 'submit_turn', { action: 'handoff', operation_id: 'transfer', reason: 'Run caller checks' })
  const pending = ['caller-test', 'caller-check']
  expect(await started).toMatchObject({ handoff: { pending_acceptance: pending, version } })
  expect(await takeover(id, 'claim_turn', {})).toMatchObject({
    pending_acceptance: pending,
    capabilities: { manual_presets: pending, verification: 'passed', submit_actions: [] },
  })
  await expect(engine.takeover(sibling, id, 'scoped_exec', step)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  const finish = { action: 'finish_handoff', delegation_id: id, operation_id: 'word', body: 'All passed' } as const
  await expect(delegate(finish)).rejects.toMatchObject({ code: 'ACCEPTANCE_REQUIRED' })
  await expect(takeover(id, 'scoped_exec', { ...step, operation_id: 'wrong-order', preset: 'caller-check' }))
    .rejects.toMatchObject({ code: 'EXEC_FORBIDDEN' })
  const first = await takeover(id, 'scoped_exec', step)
  expect(first).toMatchObject({
    status: 'passed', tests: { passed: 1 }, run_id: expect.any(String), pending_acceptance: ['caller-check'],
  })
  expect(await takeover(id, 'scoped_exec', step)).toEqual(first)
  await expect(takeover(id, 'scoped_exec', { ...step, operation_id: 'repeat' }))
    .rejects.toMatchObject({ code: 'EXEC_FORBIDDEN' })
  await expect(delegate({ ...finish, operation_id: 'too-early' })).rejects.toMatchObject({ code: 'ACCEPTANCE_REQUIRED' })
  expect(await takeover(id, 'scoped_exec', { operation_id: 'final', preset: 'caller-check' }))
    .toMatchObject({ status: 'passed', pending_acceptance: [] })
  expect(await delegate({ ...finish, operation_id: 'deliver' })).toMatchObject({
    status: 'completed', owner: 'upstream', verification: { round: 1, version },
    result: { version, upstream_checks: [{ preset: 'caller-test', version }, { preset: 'caller-check', version }] },
  })
  expect((await checks()).trim().split('\n')).toHaveLength(3)
})

it('rejects a stale caller report, protects the frozen entry point and never promotes the check to Gemini', async t => {
  const { delegate, next, south, takeover, develop, write, engine, checks } = await withAcceptance(t)
  await write('caller.cjs', 'console.log(JSON.stringify({ run_id: "old", passed: 1, failed: 0, skipped: 0 }))')
  await expect(delegate({ ...change, verify_presets: ['caller-test'] })).rejects.toMatchObject({ code: 'CONFIG_FORBIDDEN' })
  const started = delegate(change)
  const wake = await next('developer')
  await south(wake, 'claim_turn', {})
  await develop(wake)
  await south(wake, 'submit_turn', { action: 'handoff', operation_id: 'handoff', reason: 'Caller tests' })
  await started
  await takeover(id, 'claim_turn', {})
  const run = { preset: 'caller-test', operation_id: 'device' }
  expect(await takeover(id, 'scoped_exec', run)).toMatchObject({
    exit_code: 0, status: 'failed', verification_errors: [{ code: 'STALE_REPORT' }],
    pending_acceptance: ['caller-test', 'caller-check'],
  })
  await expect(delegate({ action: 'finish_handoff', delegation_id: id, operation_id: 'text', body: 'Success' }))
    .rejects.toMatchObject({ code: 'ACCEPTANCE_REQUIRED' })
  await write('caller.cjs', 'process.exit(0)')
  await expect(takeover(id, 'scoped_exec', { ...run, operation_id: 'replaced' }))
    .rejects.toMatchObject({ code: 'VERIFICATION_CHANGED' })
  expect((await checks()).trim().split('\n')).toHaveLength(1)
  await engine.cancel(caller, id)
})

it('keeps caller-only acceptance and mandatory review when preflight skips development', async t => {
  const { calls, delegate, takeover, write, checks, next, south } = await withAcceptance(t, 'required')
  const value = 'value=done\nunits=items\n'
  await write('value.txt', value)
  const ready = [{ path: 'value.txt', sha256: 'sha256:' + createHash('sha256').update(value).digest('hex') }]
  expect(await delegate({ ...change, satisfied: ready })).toMatchObject({
    status: 'waiting', owner: 'upstream', handoff: { fault: false, pending_acceptance: ['caller-test', 'caller-check'] },
  })
  expect(calls).toHaveLength(0)
  await takeover(id, 'claim_turn', {})
  for (const preset of ['caller-test', 'caller-check']) {
    expect(await takeover(id, 'scoped_exec', { preset, operation_id: preset })).toMatchObject({ status: 'passed' })
  }
  const done = delegate({ action: 'finish_handoff', delegation_id: id, operation_id: 'done', body: 'Verified' })
  const reviewer = await next('reviewer')
  expect(await south(reviewer, 'claim_turn', {})).toMatchObject({ review_paths: ['value.txt'] })
  await south(reviewer, 'batch_read', { items: [{ path: 'value.txt' }] })
  await south(reviewer, 'submit_turn', {
    action: 'deliver', operation_id: 'approve', body: 'Checked', review: { verdict: 'APPROVE', findings: [] },
  })
  expect(await done).toMatchObject({ status: 'completed', result: { files_changed: [], reason: 'ALREADY_SATISFIED' } })
  expect((await checks()).trim().split('\n')).toHaveLength(3)
})

it('refreshes the grant when the caller takes over before verification', async t => {
  const { delegate, next, south, takeover, edit, engine } = await withAcceptance(t)
  const started = delegate(change)
  const wake = await next('developer')
  await south(wake, 'claim_turn', {})
  await south(wake, 'submit_turn', { action: 'handoff', operation_id: 'handoff', reason: 'Caller must continue' })
  await started
  expect(await takeover(id, 'claim_turn', {})).toMatchObject({ capabilities: { manual_presets: [] } })
  await takeover(id, 'safe_patch', { operation_id: 'write', plan_version: 1, step_id: 'default',
    edits: [await edit(id, 'initial', 'done')] })
  expect(await takeover(id, 'submit_turn', { action: 'verify', operation_id: 'check' })).toMatchObject({
    accepted: true, next_action: 'scoped_exec', pending_acceptance: ['caller-test', 'caller-check'],
    capabilities: { tools: ['submit_turn', 'scoped_exec'], manual_presets: ['caller-test', 'caller-check'] },
  })
  expect(await delegate({ action: 'resume', delegation_id: id })).toMatchObject({
    handoff: { pending_acceptance: ['caller-test', 'caller-check'] }, status: 'waiting',
  })
  await engine.cancel(caller, id)
})

it('rechecks caller-only acceptance after a required review changes the verified version', { timeout: 15000 }, async t => {
  const { delegate, next, south, takeover, edit, develop, checks } = await withAcceptance(t, 'required')
  const started = delegate(change)
  const wake = await next('developer')
  await south(wake, 'claim_turn', {})
  const first = await develop(wake)
  await south(wake, 'submit_turn', { action: 'handoff', operation_id: 'handoff', reason: 'Caller tests' })
  await started
  await takeover(id, 'claim_turn', {})
  const submit = async (index: number) => {
    for (const preset of ['caller-test', 'caller-check']) {
      const reply = await takeover(id, 'scoped_exec', { operation_id: preset + index, preset })
      expect(reply).toMatchObject({ status: 'passed' })
    }
    const result = delegate({ action: 'finish_handoff', delegation_id: id, operation_id: 'finish' + index, body: 'Checked' })
    const reviewer = await next('reviewer', index)
    await south(reviewer, 'claim_turn', {})
    await south(reviewer, 'batch_read', { items: [{ path: 'value.txt' }] })
    await south(reviewer, 'submit_turn', {
      action: 'deliver', operation_id: 'review' + index, body: 'Reviewed',
      review: index === 1 ? { verdict: 'CHANGES_REQUESTED',
        findings: [{ severity: 'BLOCKER', path: 'value.txt', description: 'Change to fixed' }] }
        : { verdict: 'APPROVE', findings: [] },
    })
    return result
  }
  expect(await submit(1)).toMatchObject({ status: 'waiting', next_action: 'handoff_required' })
  await takeover(id, 'claim_turn', {})
  await takeover(id, 'safe_patch', { operation_id: 'correct', plan_version: 1, step_id: 'default',
    edits: [await edit(id, 'done', 'fixed')] })
  const updated = await takeover(id, 'submit_turn', { operation_id: 'recheck', action: 'verify' })
  expect(updated).toMatchObject({ pending_acceptance: ['caller-test', 'caller-check'], version: expect.not.stringMatching(first) })
  await expect(delegate({ action: 'finish_handoff', delegation_id: id, operation_id: 'stale', body: 'Previously checked' }))
    .rejects.toMatchObject({ code: 'ACCEPTANCE_REQUIRED' })
  expect(await submit(2)).toMatchObject({ status: 'completed', review: { approved: true } })
  expect((await checks()).trim().split('\n')).toHaveLength(6)
})

it('hands back only the outstanding device check after verification and preserves the checked version', async t => {
  const { delegate, next, south, develop, takeover, checks, read, calls } = await fixture(t)
  const started = delegate({ ...change, acceptance_criteria: ['Set the default value.', device] })
  const wake = await next('developer')
  await south(wake, 'claim_turn', {})
  const version = await develop(wake)
  const handoff = { action: 'handoff', operation_id: 'device', reason: 'Device unavailable', notes: device } as const
  expect(await south(wake, 'submit_turn', handoff)).toMatchObject({
    pending_acceptance: [device], completed: ['default'], files_changed: ['value.txt'],
    verification: { accepted: true, round: 1, version },
  })
  const waiting = await started
  expect(waiting).toMatchObject({
    status: 'waiting', owner: 'upstream', next_action: 'handoff_required', delivery: undefined,
    handoff: { fault: false, reason: handoff.reason, pending_acceptance: [device], completed: ['default'], version },
  })
  await expect(south(wake, 'submit_turn', handoff)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  expect(await takeover(id, 'claim_turn', {})).toMatchObject({
    pending_acceptance: [device], completed: ['default'], verification: { accepted: true, version },
    capabilities: { tools: ['submit_turn'], submit_actions: ['deliver'], verification: 'passed' },
  })
  await expect(takeover(id, 'rollback_turn', { operation_id: 'undo', scope: 'turn' }))
    .rejects.toMatchObject({ code: 'DELIVERY_ONLY' })
  await expect(takeover(id, 'submit_turn', { operation_id: 'again', action: 'verify' }))
    .rejects.toMatchObject({ code: 'DELIVERY_ONLY' })
  const finish = { action: 'finish_handoff', delegation_id: id, operation_id: 'finish', body: 'Device check passed.' } as const
  const done = await delegate(finish)
  expect(done).toMatchObject({ status: 'completed', owner: 'upstream', result: { version, body: finish.body } })
  expect(await delegate(finish)).toEqual(done)
  expect(await checks()).toBe('value=done\n')
  expect(await read('value.txt')).toBe('value=done\nunits=items\n')
  expect(calls.map(call => call.role)).toEqual(['developer'])
})

it('cannot turn an outstanding acceptance check into a successful delivery by submitting empty bodies', async t => {
  const { delegate, next, south, develop, takeover, checks } = await fixture(t)
  const started = delegate(change)
  const wake = await next('developer')
  await south(wake, 'claim_turn', {})
  await develop(wake)
  await south(wake, 'submit_turn', { action: 'handoff', operation_id: 'device', reason: device })
  expect(await started).toMatchObject({ handoff: { pending_acceptance: [device] } })
  await takeover(id, 'claim_turn', {})
  const empty = { action: 'finish_handoff', delegation_id: id, body: ' ' } as const
  expect(await delegate({ ...empty, operation_id: 'first' })).toMatchObject({ next_action: 'supply_body' })
  await expect(delegate({ ...empty, operation_id: 'second' })).rejects.toMatchObject({ code: 'BODY_REQUIRED' })
  expect(await delegate({ action: 'resume', delegation_id: id })).toMatchObject({
    status: 'waiting', next_action: 'handoff_required', handoff: { pending_acceptance: [device] },
  })
  expect(await delegate({ ...empty, operation_id: 'complete', body: 'Device check passed.' })).toMatchObject({
    status: 'completed', delivery: { source: 'original' },
  })
  expect(await checks()).toBe('value=done\n')
})

it('recovers the same redacted pending checks after a lost handoff claim without reopening edits', async t => {
  const { delegate, next, south, develop, takeover, checks, read } = await fixture(t)
  const started = delegate(change)
  const wake = await next('developer')
  await south(wake, 'claim_turn', {})
  await develop(wake)
  await south(wake, 'submit_turn', {
    action: 'handoff', operation_id: 'device', reason: 'Device unavailable',
    notes: '  ' + device + '\r\n\n Check login with password=sample-value ',
  })
  const waiting = await started
  const pending = [device, 'Check login with password=<REDACTED:SECRET>']
  expect(waiting).toMatchObject({ handoff: { pending_acceptance: pending } })
  const claim = await takeover(id, 'claim_turn', {})
  expect(claim).toMatchObject({ pending_acceptance: pending })
  expect(await delegate({ action: 'resume', delegation_id: id })).toEqual(waiting)
  expect(await takeover(id, 'claim_turn', {})).toEqual(claim)
  await expect(takeover(id, 'safe_patch', {
    operation_id: 'repeat', step_id: 'default', plan_version: 1,
    edits: [{ path: 'value.txt', old_str: 'done', new_str: 'changed', expected_sha256: 'sha256:0000000000000000' }],
  })).rejects.toMatchObject({ code: 'DELIVERY_ONLY' })
  expect(await read('value.txt')).toBe('value=done\nunits=items\n')
  expect(await checks()).toBe('value=done\n')
})

it('advertises a frozen handoff after verification and refuses to attach it to a different version', async t => {
  const { delegate, next, south, edit, write, read, engine } = await fixture(t)
  const started = delegate({ ...change, acceptance_criteria: [device] })
  const wake = await next('developer')
  await south(wake, 'claim_turn', {})
  await south(wake, 'safe_patch', {
    operation_id: 'apply', plan_version: 1, step_id: 'default', edits: [await edit(wake, 'initial', 'done')],
  })
  expect(await south(wake, 'submit_turn', { operation_id: 'check', action: 'verify' })).toMatchObject({
    accepted: true, capabilities: { tools: ['submit_turn'], submit_actions: ['handoff', 'deliver'] },
  })
  await expect(south(wake, 'submit_turn', { action: 'handoff', operation_id: 'blank', reason: ' ' }))
    .rejects.toMatchObject({ code: 'REASON_REQUIRED' })
  await write('other.txt', 'peer edit\n')
  await expect(south(wake, 'submit_turn', { action: 'handoff', operation_id: 'changed', reason: device }))
    .rejects.toMatchObject({ code: 'VERIFICATION_CHANGED' })
  expect(await read('other.txt')).toBe('peer edit\n')
  expect(await delegate({ action: 'resume', delegation_id: id })).toMatchObject({ status: 'active', owner: 'developer' })
  await engine.cancel(caller, id)
  expect(await started).toMatchObject({ status: 'cancelled' })
  expect(await read('other.txt')).toBe('peer edit\n')
})
