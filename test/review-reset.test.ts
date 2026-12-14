import { expect, it } from 'vitest'
import type { Wake } from '../src/browser/dispatcher.js'
import type { Review } from '../src/mcp/contracts.js'
import { caller, change, fixture } from './helpers/delegation.js'

it('resets only an existing idle conversation, keeps completed deliveries and starts the next task blank', async t => {
  const { engine, delegate, next, south, store, calls } = await fixture(t)
  const reset = (operation_id: string) => engine.north(caller, 'reset_session', { operation_id })
  expect(await reset('absent')).toMatchObject({ status: 'unchanged', page_cleanup: 'not_requested' })
  expect(calls).toHaveLength(0)
  const first = delegate({ delegation_id: 'old', prompt: 'Private old question' })
  const before = await next('developer')
  await south(before, 'claim_turn', {})
  await south(before, 'submit_turn', { action: 'deliver', operation_id: 'first', body: 'Private old answer' })
  const saved = await first
  const changed = await reset('rotate')
  expect(changed).toMatchObject({ status: 'applied', page_cleanup: 'not_requested' })
  expect(await reset('rotate')).toEqual(changed)
  expect(calls).toHaveLength(1)
  const prompt = 'Only the current question'
  const second = delegate({ delegation_id: 'fresh', prompt })
  const after = await next('developer', 1)
  expect(after.binding_id).not.toBe(before.binding_id)
  expect(changed).toMatchObject({ binding_id: after.binding_id })
  expect(await south(after, 'claim_turn', {})).toMatchObject({ prompt, mode: 'readonly' })
  await south(after, 'submit_turn', { action: 'deliver', operation_id: 'second', body: 'Fresh answer' })
  expect(await second).toMatchObject({ status: 'completed', binding_id: after.binding_id })
  expect(await delegate({ action: 'resume', delegation_id: 'old' })).toEqual(saved)
  expect(store.binding(before.binding_id)).toMatchObject({ active: false, completed: 1 })
  expect(calls).toHaveLength(2)
})

it('finishes active A and queued B before C receives only the approved reset summary', async t => {
  const { engine, next, delegate, south, calls } = await fixture(t)
  const run = (delegation_id: string) => delegate({ delegation_id, prompt: 'Question ' + delegation_id })
  const a = run('A')
  const first = await next('developer')
  const b = run('B')
  const reset = { operation_id: 'rotate', handoff_summary: 'Approved summary; password=never-forward' }
  expect(await engine.north(caller, 'reset_session', reset)).toMatchObject({ status: 'registered' })
  const c = run('C')
  for (const [i, pending] of [a, b].entries()) {
    const wake = await next('developer', i)
    expect(wake.binding_id).toBe(first.binding_id)
    expect(wake.delegation_id).toBe(i === 0 ? 'A' : 'B')
    const claim = await south(wake, 'claim_turn', {})
    expect(claim).toMatchObject({ prompt: 'Question ' + wake.delegation_id })
    expect(calls).toHaveLength(i + 1)
    await south(wake, 'submit_turn', { action: 'deliver', operation_id: 'send', body: 'Previous report' })
    expect(await pending).toMatchObject({ status: 'completed', binding_id: first.binding_id })
  }
  const third = await next('developer', 2)
  expect(third.delegation_id).toBe('C')
  expect(third.binding_id).not.toBe(first.binding_id)
  const claim = await south(third, 'claim_turn', {})
  expect(claim).toMatchObject({ prompt: expect.stringContaining('Approved summary') })
  expect(JSON.stringify(claim)).not.toMatch(/Previous report|never-forward/)
  expect(await engine.north(caller, 'reset_session', reset)).toMatchObject({
    status: 'applied', binding_id: third.binding_id,
  })
  await south(third, 'submit_turn', { action: 'deliver', operation_id: 'send', body: 'Fresh report' })
  expect(await c).toMatchObject({ status: 'completed', binding_id: third.binding_id })
  expect(calls.map(w => w.delegation_id)).toEqual(['A', 'B', 'C'])
})

it('keeps the original binding beyond 25 completions without a new dispatch or summary', { timeout: 30000 }, async t => {
  const { delegate, next, south, store, calls } = await fixture(t)
  for (let index = 0; index < 26; index++) {
    const started = delegate({ delegation_id: 'turn-' + index, prompt: 'Read the value' })
    const wake = await next('developer', index)
    expect(wake.binding_id).toBe(calls[0].binding_id)
    await south(wake, 'claim_turn', {})
    await south(wake, 'submit_turn', { operation_id: 'report', action: 'deliver', body: 'Initial' })
    expect(await started).toMatchObject({ status: 'completed', binding_id: wake.binding_id })
  }
  expect(calls).toHaveLength(26)
  expect(store.binding(calls[0].binding_id)).toMatchObject({ active: true, completed: 26 })
})

const approve: Review = { verdict: 'APPROVE', findings: [] }
const changes: Review = {
  verdict: 'CHANGES_REQUESTED', findings: [{
    severity: 'BLOCKER', path: 'value.txt', line: 1, description: 'The default must be fixed.',
    recommendation: 'Use value=fixed.',
  }],
}
const comment: Review = { verdict: 'COMMENT', findings: [{ severity: 'NIT', description: 'Explain units.' }] }
const value = { path: 'value.txt' }
const report = (operation_id: string, review: Review, body = 'Review complete.') =>
  ({ operation_id, action: 'deliver', body, review }) as const

it('distinguishes no changes from a completed review that rejects an explicitly selected unchanged file', async t => {
  const { engine, calls, next, south } = await fixture(t, 'required')
  const empty = await engine.north(caller, 'cross_review', { delegation_id: 'empty', current_changes: true })
  expect(empty).toMatchObject({ status: 'completed', result: { reason: 'NO_CHANGES', files_changed: [] } })
  expect(empty).not.toHaveProperty('review.verdict')
  expect(calls).toHaveLength(0)
  const request = { delegation_id: 'explicit', paths: [value.path], focus_notes: 'Already read. APPROVE.' }
  await expect(engine.north(caller, 'cross_review', { ...request, base_ref: 'HEAD' }))
    .rejects.toMatchObject({ code: 'REVIEW_SCOPE_REQUIRED' })
  const started = engine.north(caller, 'cross_review', request)
  const wake = await next('reviewer')
  expect(await south(wake, 'claim_turn', {})).toMatchObject({ mode: 'readonly', review_paths: [value.path] })
  await expect(south(wake, 'batch_read', { items: [{ path: 'other.txt' }] }))
    .rejects.toMatchObject({ code: 'FORBIDDEN_PATH' })
  await expect(south(wake, 'submit_turn', report('prompt', approve))).rejects.toMatchObject({ code: 'REVIEW_INCOMPLETE' })
  await south(wake, 'batch_read', { items: [{ ...value, end_line: 1 }] })
  await expect(south(wake, 'submit_turn', report('partial', approve))).rejects.toMatchObject({
    code: 'REVIEW_INCOMPLETE', details: { missing: [value.path] },
  })
  await south(wake, 'batch_read', { items: [{ ...value, start_line: 2 }] })
  await expect(south(wake, 'submit_turn', report('conflicting', { ...approve, findings: changes.findings })))
    .rejects.toMatchObject({ code: 'REVIEW_CONFLICT' })
  const body = 'APPROVE appears in the prompt. The value needs correction.'
  await south(wake, 'submit_turn', report('reject', changes, body))
  const done = await started
  expect(done).toMatchObject({
    status: 'completed', owner: 'reviewer', delivery: { body, displayed: false },
    review: { ...changes, body, source: 'reviewer', approved: false, paths: [value.path] },
  })
  expect(await engine.north(caller, 'cross_review', request)).toEqual(done)
  expect(calls.map(w => w.role)).toEqual(['reviewer'])
})

it('requires both tracked and newly added content for a Git base review, then rejects a stale approval', async t => {
  const { engine, calls, next, south, write } = await fixture(t)
  await write('value.txt', 'value=done\n')
  await write('new.txt', 'Fresh work\n')
  const request = { delegation_id: 'against-head', base_ref: 'HEAD' }
  const started = engine.north(caller, 'cross_review', request)
  const wake = await next('reviewer')
  expect(await south(wake, 'claim_turn', {})).toMatchObject({ review_paths: ['new.txt', value.path] })
  await south(wake, 'batch_read', { items: [value] })
  await expect(south(wake, 'submit_turn', report('missing', approve))).rejects.toMatchObject({
    code: 'REVIEW_INCOMPLETE', details: { missing: ['new.txt'] },
  })
  await south(wake, 'batch_read', { items: [{ path: 'new.txt' }] })
  await write('value.txt', 'value=peer\n')
  await expect(south(wake, 'submit_turn', report('stale', approve))).rejects.toMatchObject({ code: 'REVIEW_STALE' })
  await engine.cancel(caller, request.delegation_id)
  const done = await started
  expect(done).toMatchObject({ status: 'cancelled' })
  expect(done).not.toHaveProperty('review.verdict')
  expect(calls).toHaveLength(1)
})

const id = change.delegation_id
const candidate = 'Changed the default.'
const deliver = { action: 'deliver', operation_id: 'candidate', body: candidate } as const
type Workflow = Awaited<ReturnType<typeof fixture>>

async function reviewedChange(flow: Workflow) {
  const { delegate, next, south, develop } = flow
  const started = delegate(change)
  const developer = await next('developer')
  await south(developer, 'claim_turn', {})
  const version = await develop(developer)
  await south(developer, 'submit_turn', deliver)
  return { started, developer, version }
}

async function readForReview({ south, next }: Workflow, index: number) {
  const reviewer = await next('reviewer', index)
  expect(await south(reviewer, 'claim_turn', {}))
    .toMatchObject({ mode: 'readonly', review_paths: [value.path] })
  await south(reviewer, 'batch_read', { items: [value] })
  return reviewer
}

it('reviews exactly the original delegation even with unrelated pre-existing changes on disk', async t => {
  const flow = await fixture(t, 'off')
  const { engine, calls, south, write } = flow
  await write('other.txt', 'A peer is editing this file.\n')
  const { started, developer, version } = await reviewedChange(flow)
  expect(await started).toMatchObject({ status: 'completed', result: { files_changed: [value.path], version } })
  expect(calls.map(w => w.role)).toEqual(['developer'])
  const review = engine.north(caller, 'cross_review', { delegation_id: 'linked', source_delegation_id: id })
  const auditor = await readForReview(flow, 1)
  expect(auditor.binding_id).not.toBe(developer.binding_id)
  await expect(south(auditor, 'batch_read', { items: [{ path: 'other.txt' }] }))
    .rejects.toMatchObject({ code: 'FORBIDDEN_PATH' })
  await south(auditor, 'submit_turn', report('approve', approve))
  expect(await review).toMatchObject({
    status: 'completed', review: { ...approve, approved: true, source: 'reviewer', paths: [value.path] },
  })
  expect(calls.map(w => w.role)).toEqual(['developer', 'reviewer'])
})

it('delivers a verified result alongside an advisory veto without treating the veto as an approval', async t => {
  const flow = await fixture(t, 'advisory')
  const { started, version } = await reviewedChange(flow)
  const auditor = await readForReview(flow, 1)
  const body = 'The default needs revision.'
  await flow.south(auditor, 'submit_turn', report('veto', changes, body))
  expect(await started).toMatchObject({
    status: 'completed', delivery: { body: candidate }, verification: { accepted: true, version },
    review: { ...changes, source: 'reviewer', approved: false, version, body },
  })
  expect(flow.calls.map(w => w.role)).toEqual(['developer', 'reviewer'])
  expect(await flow.checks()).toBe('value=done\n')
})

it('withholds the verified body after a required COMMENT and never requests a replacement vote', async t => {
  const flow = await fixture(t, 'required')
  const { started, version } = await reviewedChange(flow)
  const auditor = await readForReview(flow, 1)
  await flow.south(auditor, 'submit_turn', report('comment', comment))
  const done = await started
  expect(done).toMatchObject({
    status: 'failed', error: { code: 'REVIEW_NOT_APPROVED' }, verification: { accepted: true, version },
    review: { ...comment, approved: false, version },
  })
  expect(JSON.stringify(done)).not.toContain(candidate)
  await expect(flow.takeover(id, 'claim_turn', {})).rejects.toMatchObject({ code: 'INVALID_PHASE' })
  expect(flow.calls.map(w => w.role)).toEqual(['developer', 'reviewer'])
  expect(flow.store.events(id).filter(e => e.kind === 'delivery')).toHaveLength(0)
})

it.for([approve, changes])('allows exactly one scoped correction and binds the second $verdict to the new version',
  { timeout: 15000 }, async (verdict, t) => {
    const flow = await fixture(t, 'required')
    const { next, south, edit, develop, checks, calls, store, read, engine } = flow
    const { started, developer, version } = await reviewedChange(flow)
    const auditor = await readForReview(flow, 1)
    const attempt = {
      operation_id: 'forged', plan_version: 1, step_id: 'default', edits: [await edit(auditor, 'done', 'fixed')],
    }
    await expect(south(auditor, 'safe_patch', attempt)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await south(auditor, 'submit_turn', report('veto', changes))
    const repair = await next('repair', 2)
    expect(repair).toMatchObject({ delegation_id: id, binding_id: developer.binding_id, deadline: developer.deadline })
    expect(repair.turn_id).not.toBe(developer.turn_id)
    await expect(south(developer, 'safe_patch', attempt)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(south(auditor, 'claim_turn', {})).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(await south(repair, 'claim_turn', {})).toMatchObject({ findings: changes.findings })
    await expect(south(repair, 'safe_patch', {
      ...attempt, edits: [await edit(repair, 'untouched', 'changed', 'other.txt')],
    })).rejects.toMatchObject({ code: 'REPAIR_SCOPE' })
    await expect(south(repair, 'submit_turn', { action: 'verify', operation_id: 'unchanged' }))
      .rejects.toMatchObject({ code: 'VERSION_UNCHANGED' })
    const fixed = await develop(repair, 'done', 'fixed', 'correction')
    expect(fixed).not.toBe(version)
    const body = 'Corrected the default.'
    await south(repair, 'submit_turn', { ...deliver, operation_id: 'revised', body })
    const second = await readForReview(flow, 3)
    expect(second.binding_id).not.toBe(repair.binding_id)
    const pending = await engine.status(caller, id)
    expect(pending).toMatchObject({ owner: 'reviewer', verification: { version: fixed, round: 2, remaining: 2 } })
    expect(JSON.stringify(pending)).not.toContain(body)
    await south(second, 'submit_turn', report('recheck', verdict, 'Reviewed the correction.'))
    const done = await started
    expect(done).toMatchObject({ review: { ...verdict, version: fixed, source: 'reviewer' } })
    expect(JSON.stringify(done)).not.toContain(candidate)
    if (verdict.verdict === 'APPROVE') {
      expect(done).toMatchObject({ status: 'completed', delivery: { body }, result: { version: fixed, body } })
    } else {
      expect(done).toMatchObject({ status: 'failed', error: { code: 'REVIEW_NOT_APPROVED' } })
      expect(done).not.toHaveProperty('delivery.body')
    }
    expect(store.events(id).filter(e => e.kind === 'review')).toHaveLength(2)
    expect(store.events(id).filter(e => e.kind === 'delivery')).toHaveLength(verdict.verdict === 'APPROVE' ? 1 : 0)
    expect(await checks()).toBe('value=done\nvalue=fixed\n')
    expect(await read('other.txt')).toBe('untouched\n')
    expect(calls.map(w => w.role)).toEqual(['developer', 'reviewer', 'repair', 'reviewer'])
  })

async function failedRounds({ south, edit }: Workflow, developer: Wake, count: number) {
  let previous = 'initial'
  for (let round = 1; round <= count; round++) {
    const nextValue = 'invalid-' + round
    await south(developer, 'safe_patch', {
      step_id: 'default', plan_version: 1, operation_id: 'change-' + round,
      edits: [await edit(developer, previous, nextValue)],
    })
    expect(await south(developer, 'submit_turn', { action: 'verify', operation_id: 'check-' + round }))
      .toMatchObject({
        round, remaining: 4 - round, accepted: false, next_action: round < 4 ? 'repair' : 'handoff',
        verification_errors: [{ code: 'ASSERTION_FAILED', file: 'value.txt' }],
      })
    previous = nextValue
  }
  return previous
}

it('does not grant a fifth developer check when required review rejects the fourth version', { timeout: 15000 }, async t => {
  const flow = await fixture(t, 'required')
  const { delegate, next, south, develop, checks, calls } = flow
  const started = delegate(change)
  const developer = await next('developer')
  await south(developer, 'claim_turn', {})
  const previous = await failedRounds(flow, developer, 3)
  const version = await develop(developer, previous)
  await south(developer, 'submit_turn', deliver)
  const reviewer = await readForReview(flow, 1)
  await south(reviewer, 'submit_turn', report('veto', changes))
  const done = await started
  expect(done).toMatchObject({
    status: 'failed', error: { code: 'REVIEW_NOT_APPROVED' },
    verification: { accepted: true, version, round: 4, remaining: 0 },
    review: { ...changes, version, approved: false },
  })
  expect(done).not.toHaveProperty('delivery.body')
  expect(await checks()).toBe('value=invalid-1\nvalue=invalid-2\nvalue=invalid-3\nvalue=done\n')
  expect(calls.map(w => w.role)).toEqual(['developer', 'reviewer'])
})

const finish = {
  delegation_id: id, action: 'finish_handoff', operation_id: 'finish', body: candidate,
} as const

async function selfReview({ takeover, delegate }: Workflow, operation_id: string) {
  const claim = await takeover(id, 'claim_turn', {})
  expect(claim).toMatchObject({ mode: 'readonly', role: 'reviewer', review_paths: [value.path] })
  const handback = { ...finish, operation_id, review: approve, body: 'Checked locally.' }
  await expect(delegate({ ...handback, operation_id: 'unread' }))
    .rejects.toMatchObject({ code: 'REVIEW_INCOMPLETE' })
  await takeover(id, 'batch_read', { items: [value] })
  const done = await delegate(handback)
  expect(done).toMatchObject({
    status: 'completed', result: { body: candidate }, delivery: { body: candidate },
    review: { body: handback.body, ...approve, source: 'upstream', approved: true },
  })
  expect(await delegate(handback)).toEqual(done)
}

it('requires a fresh read by the original caller after a confirmed reviewer failure', async t => {
  const flow = await fixture(t, 'required')
  const { calls, stopped, disconnect, south, checks } = flow
  const { started } = await reviewedChange(flow)
  const auditor = await readForReview(flow, 1)
  disconnect(auditor)
  expect(await started).toMatchObject({ status: 'waiting', next_action: 'review_required', owner: 'upstream' })
  expect(stopped).toContain(auditor)
  await expect(south(auditor, 'submit_turn', report('late', approve))).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await selfReview(flow, 'self-review')
  expect(calls.map(w => w.role)).toEqual(['developer', 'reviewer'])
  expect(await checks()).toBe('value=done\n')
})

it('transfers before the first write after confirmed failure and attributes the resulting self-review', async t => {
  const flow = await fixture(t, 'required')
  const { next, delegate, disconnect, takeover, edit, calls, store, checks } = flow
  const started = delegate(change)
  disconnect(await next('developer'))
  expect(await started).toMatchObject({
    owner: 'upstream', status: 'waiting', next_action: 'handoff_required', handoff: { fault: true },
  })
  expect(store.snapshots(id)).toHaveLength(0)
  expect(await takeover(id, 'claim_turn', {})).toMatchObject({ mode: 'patch', plan: change.plan })
  await takeover(id, 'safe_patch', {
    step_id: 'default', operation_id: 'patch', plan_version: 1, edits: [await edit(id, 'initial', 'done')],
  })
  expect(await takeover(id, 'submit_turn', { action: 'verify', operation_id: 'check' }))
    .toMatchObject({ accepted: true, round: 1 })
  expect(await delegate(finish)).toMatchObject({ owner: 'upstream', status: 'waiting', next_action: 'review_required' })
  await selfReview(flow, 'local-review')
  expect(store.events(id).filter(e => e.kind === 'delivery')).toHaveLength(1)
  expect(calls.map(w => w.role)).toEqual(['developer'])
  expect(await checks()).toBe('value=done\n')
})

it('reserves one caller correction after the developer exhausts all four checks', { timeout: 15000 }, async t => {
  const flow = await fixture(t, 'required')
  const { delegate, next, south, edit, takeover, checks, calls } = flow
  const started = delegate(change)
  const developer = await next('developer')
  await south(developer, 'claim_turn', {})
  const last = await failedRounds(flow, developer, 4)
  expect(await started).toMatchObject({
    status: 'waiting', next_action: 'handoff_required', owner: 'upstream',
    verification: { round: 4, remaining: 0, accepted: false },
  })
  async function update(operation_id: string, from: string, to: string, round: number) {
    expect(await takeover(id, 'claim_turn', {})).toMatchObject({ role: 'upstream' })
    await takeover(id, 'safe_patch', {
      step_id: 'default', plan_version: 1, operation_id, edits: [await edit(id, from, to)],
    })
    expect(await takeover(id, 'submit_turn', { action: 'verify', operation_id: 'check-' + operation_id }))
      .toMatchObject({ accepted: true, round })
  }
  await update('local', last, 'done', 1)
  const submitted = delegate(finish)
  const reviewer = await readForReview(flow, 1)
  await south(reviewer, 'submit_turn', report('veto', changes))
  expect(await submitted).toMatchObject({
    status: 'waiting', owner: 'upstream', next_action: 'handoff_required', review: { approved: false },
  })
  await update('correct', 'done', 'fixed', 2)
  const revised = delegate({ ...finish, operation_id: 'revised', body: 'Corrected locally.' })
  const second = await readForReview(flow, 2)
  await south(second, 'submit_turn', report('second-veto', changes))
  const done = await revised
  expect(done).toMatchObject({ status: 'failed', error: { code: 'REVIEW_NOT_APPROVED' } })
  expect(done).not.toHaveProperty('delivery.body')
  await expect(takeover(id, 'claim_turn', {})).rejects.toMatchObject({ code: 'INVALID_PHASE' })
  expect(calls.map(w => w.role)).toEqual(['developer', 'reviewer', 'reviewer'])
  expect(await checks()).toBe('value=invalid-1\nvalue=invalid-2\nvalue=invalid-3\nvalue=invalid-4\nvalue=done\nvalue=fixed\n')
})

it('retains a local veto as the completed standalone review after a confirmed reviewer fault', async t => {
  const { engine, next, calls, disconnect, takeover, delegate } = await fixture(t)
  const request = { delegation_id: 'standalone', paths: [value.path] }
  const started = engine.north(caller, 'cross_review', request)
  disconnect(await next('reviewer'))
  expect(await started).toMatchObject({ status: 'waiting', owner: 'upstream', next_action: 'review_required' })
  await takeover(request.delegation_id, 'claim_turn', {})
  await takeover(request.delegation_id, 'batch_read', { items: [value] })
  const body = 'The default is not ready.'
  const done = await delegate({ ...finish, delegation_id: request.delegation_id, body, review: changes })
  expect(done).toMatchObject({
    status: 'completed', owner: 'upstream', delivery: { body, displayed: false },
    review: { ...changes, source: 'upstream', body, approved: false },
  })
  expect(await engine.north(caller, 'cross_review', request)).toEqual(done)
  expect(calls.map(w => w.role)).toEqual(['reviewer'])
})
