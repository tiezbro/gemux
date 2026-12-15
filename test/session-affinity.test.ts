import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect, vi, type TestContext } from 'vitest'
import type { TurnDispatcher, Wake } from '../src/browser/dispatcher.js'
import { ConfigManager } from '../src/config/manager.js'
import { Engine, type JobData, type TurnData } from '../src/core/engine.js'
import { Store } from '../src/store/repositories.js'
import { change, fixture as task } from './helpers/delegation.js'

const actor = { agent: 'host', caller: 'original', session_id: 'one', workspace: 'alpha' }

async function fixture(t: TestContext, dispatcher?: TurnDispatcher, capacity?: number, policy = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'multiplexer-'))
  const workspaces = { alpha: { root: join(dir, 'a'), trusted: true, ...policy }, beta: { root: join(dir, 'b'), trusted: true } }
  await Promise.all(Object.values(workspaces).map(({ root }) => mkdir(root)))
  const file = join(dir, 'example.yaml')
  await writeFile(file, JSON.stringify({
    server: { mcp_secret: '${SOUTH}', admin_token: '${ADMIN}' },
    upstream_agents: [{ id: actor.agent, token: '${HOST}', workspaces: Object.keys(workspaces) }],
    workspaces,
  }))
  const env = { SOUTH: 'a'.repeat(64), ADMIN: 'b'.repeat(32), HOST: 'c'.repeat(32) }
  const config = await ConfigManager.open(file, { env })
  const open = () => new Store<JobData, TurnData>(join(dir, 'state'))
  let store = open()
  let engine = new Engine({ config, store, dispatcher, capacity })
  const restart = async () => {
    await engine.close()
    store.close()
    store = open()
    engine = new Engine({ config, store, dispatcher, capacity })
    return engine
  }
  t.onTestFinished(async () => {
    await engine.close()
    store.close()
    config.close()
    await rm(dir, { recursive: true, force: true })
  })
  return { engine, config, file, workspaces, restart, store }
}

it('rejects unsupported, oversized and disconnected requests before admission', async t => {
  const { engine } = await fixture(t)
  const request = { delegation_id: 'alpha', prompt: 'read' }
  await expect(engine.north(actor, 'delegate_turn', { ...request, attachments: ['x'] }))
    .rejects.toMatchObject({ code: 'UNSUPPORTED' })
  await expect(engine.north(actor, 'delegate_turn', { ...request, prompt: '文'.repeat(21846) }))
    .rejects.toMatchObject({ code: 'PROMPT_TOO_LARGE' })
  await expect(engine.north(actor, 'delegate_turn', request)).rejects.toMatchObject({ code: 'NOT_CONNECTED' })
  await expect(engine.status(actor, request.delegation_id)).rejects.toMatchObject({ code: 'FORBIDDEN' })
})

function collector() {
  const calls: Wake[] = []
  return {
    calls,
    dispatch(wake: Wake) { calls.push(wake) },
    // This fixture only collects wakes and owns no external writer.
    async probe() { return 'stopped' as const },
    async receive(index: number) {
      await vi.waitFor(() => expect(calls.length).toBeGreaterThan(index), { timeout: 3000, interval: 10 })
      return calls[index]
    },
  }
}

it('serializes a conversation and a physical writer while serving another tree, without replaying a wake', async t => {
  const dispatcher = collector()
  const { engine } = await fixture(t, dispatcher, 3)
  const request = { delegation_id: 'A', prompt: 'inspect', mode: 'patch' } as const
  const started = engine.north(actor, 'delegate_turn', request)
  const a = await dispatcher.receive(0)
  expect(a.turn_id).toMatch(/^turn_[a-f0-9]{32}$/)
  expect(a.executor).toMatch(/^[a-f0-9]{64}$/)
  await expect(engine.north(actor, 'delegate_turn', request)).resolves.toMatchObject({ status: 'active' })
  await expect(engine.north(actor, 'delegate_turn', { ...request, prompt: 'changed' }))
    .rejects.toMatchObject({ code: 'DELEGATION_CONFLICT' })
  await expect(engine.status({ ...actor, caller: 'different' }, 'A')).rejects.toMatchObject({ code: 'FORBIDDEN' })
  const second = engine.north(actor, 'delegate_turn', { ...request, delegation_id: 'B', mode: 'readonly' })
  const other = { ...actor, session_id: 'two' }
  const third = engine.north(other, 'delegate_turn', { ...request, delegation_id: 'C' })
  const independent = { ...actor, workspace: 'beta' }
  const parallel = engine.north(independent, 'delegate_turn', { ...request, delegation_id: 'D' })
  const d = await dispatcher.receive(1)
  expect(d.delegation_id).toBe('D')
  await expect(engine.status(actor, 'B')).resolves.toMatchObject({ status: 'queued' })
  await expect(engine.status(other, 'C')).resolves.toMatchObject({ status: 'queued' })
  await engine.cancel(actor, 'A')
  expect(await started).toMatchObject({ status: 'cancelled' })
  await dispatcher.receive(3)
  expect(dispatcher.calls.find(w => w.delegation_id === 'B')?.binding_id).toBe(a.binding_id)
  expect(dispatcher.calls.find(w => w.delegation_id === 'C')?.binding_id).not.toBe(a.binding_id)
  await Promise.all([engine.cancel(actor, 'B'), engine.cancel(other, 'C'), engine.cancel(independent, 'D')])
  await Promise.all([second, third, parallel])
})

it('pairs a live ticket with its own executor and returns only the corresponding receipt', async t => {
  const dispatcher = collector()
  const { engine } = await fixture(t, dispatcher)
  const other = { ...actor, caller: 'different' }
  const start = engine.north(actor, 'delegate_turn', { delegation_id: 'left', prompt: 'inspect left' })
  const right = engine.north(other, 'delegate_turn', { delegation_id: 'right', prompt: 'inspect right' })
  const a = await dispatcher.receive(0)
  const b = await dispatcher.receive(1)
  const claim = { turn_id: a.turn_id }
  await expect(engine.south(b.executor, 'claim_turn', claim)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await engine.south(a.executor, 'claim_turn', claim)
  const answer = { ...claim, action: 'deliver', operation_id: 'receipt', body: 'The answer is 42.' } as const
  await engine.south(a.executor, 'submit_turn', answer)
  const result = await start
  expect(result).toMatchObject({ status: 'completed', result: { body: answer.body } })
  expect(await engine.north(actor, 'delegate_turn', { action: 'resume', delegation_id: 'left' })).toEqual(result)
  await expect(engine.south(a.executor, 'claim_turn', claim)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await engine.cancel(other, 'right')
  await right
})

it('resumes clarification once with the original binding and a new executor', async t => {
  const dispatcher = collector()
  const { engine } = await fixture(t, dispatcher)
  const delegation_id = 'question'
  const start = engine.north(actor, 'delegate_turn', { delegation_id, prompt: 'Which module?' })
  const first = await dispatcher.receive(0)
  const claim = { turn_id: first.turn_id }
  await engine.south(first.executor, 'claim_turn', claim)
  await engine.south(first.executor, 'submit_turn', {
    ...claim, operation_id: 'ask', action: 'clarify', question: 'Which directory?',
  })
  const pending = await start as { question_id: string }
  expect(pending).toMatchObject({ status: 'waiting', next_action: 'needs_input', question_id: expect.any(String) })
  await expect(engine.south(first.executor, 'claim_turn', claim)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  const answer = {
    delegation_id, action: 'answer', operation_id: 'respond', question_id: pending.question_id, answer: 'src',
  } as const
  const resumed = engine.north(actor, 'delegate_turn', answer)
  const next = await dispatcher.receive(1)
  expect(next.binding_id).toBe(first.binding_id)
  expect(next.executor).not.toBe(first.executor)
  await expect(engine.north(actor, 'delegate_turn', { ...answer, answer: 'test' }))
    .rejects.toMatchObject({ code: 'OPERATION_CONFLICT' })
  await engine.south(next.executor, 'claim_turn', { turn_id: next.turn_id })
  await engine.south(next.executor, 'submit_turn', {
    turn_id: next.turn_id, operation_id: 'done', action: 'deliver', body: 'Confirmed.',
  })
  expect(await engine.north(actor, 'delegate_turn', answer)).toEqual(await resumed)
  expect(dispatcher.calls).toHaveLength(2)
})

it('requires the original caller after a voluntary handoff and never dispatches a second developer', async t => {
  const dispatcher = { ...collector(), stop: vi.fn() }
  const { engine } = await fixture(t, dispatcher)
  const delegation_id = 'transfer'
  const result = engine.north(actor, 'delegate_turn', { delegation_id, prompt: 'inspect' })
  const wake = await dispatcher.receive(0)
  const { turn_id } = wake
  await engine.south(wake.executor, 'claim_turn', { turn_id })
  await engine.south(wake.executor, 'submit_turn', {
    turn_id, action: 'handoff', operation_id: 'pass', reason: 'Missing capability',
  })
  expect(await result).toMatchObject({ status: 'waiting', next_action: 'handoff_required', owner: 'upstream' })
  expect(dispatcher.stop).toHaveBeenCalledOnce()
  await expect(engine.south(wake.executor, 'claim_turn', { turn_id })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await expect(engine.takeover({ ...actor, caller: 'other' }, delegation_id, 'claim_turn', {}))
    .rejects.toMatchObject({ code: 'FORBIDDEN' })
  await engine.takeover(actor, delegation_id, 'claim_turn', {})
  const handback = { delegation_id, action: 'finish_handoff', operation_id: 'end', body: 'Checked.' } as const
  const done = await engine.north(actor, 'delegate_turn', handback)
  expect(done).toMatchObject({ status: 'completed', owner: 'upstream', result: { body: handback.body } })
  expect(await engine.north(actor, 'delegate_turn', handback)).toEqual(done)
  expect(dispatcher.calls).toHaveLength(1)
})

it('applies a reset after every earlier admission including a queued one', async t => {
  const dispatcher = collector()
  const { engine } = await fixture(t, dispatcher)
  const reset = { operation_id: 'rotate' }
  await expect(engine.north(actor, 'reset_session', reset)).resolves.toMatchObject({ status: 'unchanged' })
  const run = (delegation_id: string) => engine.north(actor, 'delegate_turn', { delegation_id, prompt: 'read' })
  const first = run('first')
  const before = await dispatcher.receive(0)
  const second = run('second')
  const pending = { operation_id: 'rotate-again' }
  await expect(engine.north(actor, 'reset_session', pending)).resolves.toMatchObject({ status: 'registered' })
  const third = run('third')
  await engine.cancel(actor, 'first')
  await first
  expect((await dispatcher.receive(1)).binding_id).toBe(before.binding_id)
  await engine.cancel(actor, 'second')
  await second
  const after = await dispatcher.receive(2)
  expect(after.binding_id).not.toBe(before.binding_id)
  await expect(engine.north(actor, 'reset_session', pending)).resolves.toMatchObject({
    status: 'applied', binding_id: after.binding_id,
  })
  await engine.cancel(actor, 'third')
  await third
})

it('does not let a result query widen the original session or subtree', async t => {
  const dispatcher = collector()
  const { engine, workspaces } = await fixture(t, dispatcher)
  await mkdir(join(workspaces.alpha.root, 'scope'))
  const limited = { ...actor, scope: 'scope' }
  const delegation_id = 'limited'
  const start = engine.north(limited, 'delegate_turn', { delegation_id, prompt: 'read' })
  await dispatcher.receive(0)
  const resume = { action: 'resume', delegation_id } as const
  for (const target of [{ session_id: 'someone' }, { workspace: 'beta' }]) {
    await expect(engine.north(limited, 'delegate_turn', { ...resume, ...target }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' })
  }
  await expect(engine.status(actor, delegation_id)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await engine.cancel(limited, delegation_id)
  await start
})

it('declines only an evidenced wait cycle and honours the caller deadline while queued', async t => {
  const dispatcher = collector()
  const { engine } = await fixture(t, dispatcher)
  const controller = { ...actor, requires: ['dependent'] }
  const request = { mode: 'patch', prompt: 'inspect' } as const
  const first = engine.north(controller, 'delegate_turn', { ...request, delegation_id: 'parent' })
  await dispatcher.receive(0)
  const child = { ...actor, session_id: 'two', caller: 'child', controller: actor.caller, parent: actor.caller }
  await expect(engine.north(child, 'delegate_turn', { ...request, delegation_id: 'dependent' }))
    .rejects.toMatchObject({ code: 'WAIT_CYCLE' })
  await expect(engine.north(child, 'delegate_turn', {
    ...request, delegation_id: 'other', deadline: Date.now() + 200,
  })).resolves.toMatchObject({ status: 'failed', error: { code: 'TIMEOUT' } })
  expect(dispatcher.calls).toHaveLength(1)
  await engine.cancel(controller, 'parent')
  await first
})

it('puts a review in a separate readonly binding after the writer releases the same tree', async t => {
  const dispatcher = collector()
  const { engine, workspaces } = await fixture(t, dispatcher)
  await writeFile(join(workspaces.alpha.root, 'notes.txt'), 'Ready')
  const writer = engine.north(actor, 'delegate_turn', { delegation_id: 'writer', mode: 'patch', prompt: 'update' })
  const development = await dispatcher.receive(0)
  const review = engine.north(actor, 'cross_review', { delegation_id: 'audit', paths: ['notes.txt'] })
  await vi.waitFor(async () => expect(await engine.status(actor, 'audit')).toMatchObject({ status: 'queued' }))
  expect(dispatcher.calls).toHaveLength(1)
  await engine.cancel(actor, 'writer')
  await writer
  const auditor = await dispatcher.receive(1)
  expect(auditor.role).toBe('reviewer')
  expect(auditor.binding_id).not.toBe(development.binding_id)
  await engine.cancel(actor, 'audit')
  await review
})

it('releases a single dispatch slot for required review while withholding the developer body', async t => {
  const dispatcher = collector()
  const { engine, workspaces } = await fixture(t, dispatcher, 1, {
    allowed_write_globs: ['app.js'], review: 'required',
    presets: { syntax: { cmd: process.execPath, args: ['syntax.cjs'], usage: ['verify'] } },
    gatekeeper: { verify_presets: ['syntax'] },
  })
  await writeFile(join(workspaces.alpha.root, 'syntax.cjs'),
    "new (require('node:vm').Script)(require('node:fs').readFileSync('app.js','utf8'))")
  const delegation_id = 'review'
  const start = engine.north(actor, 'delegate_turn', { delegation_id, mode: 'patch', prompt: 'create' })
  const dev = await dispatcher.receive(0)
  const { turn_id } = dev
  await engine.south(dev.executor, 'claim_turn', { turn_id })
  await engine.south(dev.executor, 'submit_turn', {
    turn_id, action: 'plan', operation_id: 'plan',
    plan: { version: 1, steps: [{ id: 'one', description: 'create', paths: ['app.js'] }] },
  })
  await engine.south(dev.executor, 'safe_patch', {
    turn_id, operation_id: 'write', plan_version: 1, step_id: 'one',
    edits: [{ path: 'app.js', old_str: '', new_str: 'const x = 42', create: true }],
  })
  await expect(engine.south(dev.executor, 'submit_turn', {
    turn_id, operation_id: 'check', action: 'verify',
  })).resolves.toMatchObject({ accepted: true })
  await engine.south(dev.executor, 'submit_turn', {
    turn_id, operation_id: 'done', action: 'deliver', body: 'I created it.',
  })
  const pending = await engine.status(actor, delegation_id)
  expect(pending).toMatchObject({ owner: 'reviewer' })
  expect(JSON.stringify(pending)).not.toContain('I created it.')
  const audit = await dispatcher.receive(1)
  expect(audit.binding_id).not.toBe(dev.binding_id)
  await expect(engine.south(dev.executor, 'claim_turn', { turn_id })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  const reviewer = { turn_id: audit.turn_id }
  await engine.south(audit.executor, 'claim_turn', reviewer)
  await engine.south(audit.executor, 'batch_read', { ...reviewer, items: [{ path: 'app.js' }] })
  await engine.south(audit.executor, 'submit_turn', {
    ...reviewer, operation_id: 'audited', action: 'deliver', body: 'Looks good.',
    review: { verdict: 'APPROVE', findings: [] },
  })
  await expect(start).resolves.toMatchObject({
    status: 'completed', result: { body: 'I created it.' },
    review: { verdict: 'APPROVE', body: 'Looks good.', approved: true },
  })
})

it('checks an independently satisfied target in the actual workspace before skipping development', async t => {
  const dispatcher = collector()
  const { engine, workspaces } = await fixture(t, dispatcher, 1, {
    allowed_write_globs: ['app.js'],
    presets: { syntax: { cmd: process.execPath, args: ['--check', 'app.js'], usage: ['verify'] } },
    gatekeeper: { verify_presets: ['syntax'] },
  })
  await writeFile(join(workspaces.alpha.root, 'app.js'), '')
  const result = await engine.north(actor, 'delegate_turn', {
    delegation_id: 'preflight', mode: 'patch', prompt: 'ensure an empty app.js', deadline: Date.now() + 1500,
    plan: { version: 1, steps: [{ id: 'app', description: 'ensure empty app', paths: ['app.js'] }] },
    satisfied: [{ path: 'app.js', sha256: 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' }],
  })
  expect(result).toMatchObject({
    status: 'completed', result: { reason: 'ALREADY_SATISFIED', files_changed: [] },
    verification: { accepted: true, round: 1 },
  })
  expect(dispatcher.calls).toHaveLength(0)
})

it('reports a conflicting writer on transfer without overwriting the changed file', async t => {
  let disconnect!: () => void
  const dispatcher = {
    ...collector(),
    dispatch(wake: Wake) {
      this.calls.push(wake)
      return new Promise<void>((_, reject) => { disconnect = () => reject(new Error('lost')) })
    },
    probe: async () => 'stopped' as const,
  }
  const { engine, workspaces } = await fixture(t, dispatcher, 1, {
    allowed_write_globs: ['*.js'],
    presets: { syntax: { cmd: process.execPath, args: ['syntax.cjs'], usage: ['verify'] } },
    gatekeeper: { verify_presets: ['syntax'] },
  })
  await writeFile(join(workspaces.alpha.root, 'syntax.cjs'),
    "new (require('node:vm').Script)(require('node:fs').readFileSync('app.js','utf8'))")
  const delegation_id = 'peer'
  const start = engine.north(actor, 'delegate_turn', { delegation_id, mode: 'patch', prompt: 'update' })
  const { executor, turn_id } = await dispatcher.receive(0)
  await engine.south(executor, 'claim_turn', { turn_id })
  await engine.south(executor, 'submit_turn', {
    turn_id, action: 'plan', operation_id: 'plan', plan: { version: 1, steps: [
      { id: 'app', description: 'create', paths: ['app.js'] },
      { id: 'copy', description: 'copy', paths: ['copy.js'], depends_on: ['app'] },
      { id: 'extra', description: 'other', paths: ['extra.js'] },
    ] },
  })
  const create = (step_id: string) => ({
    plan_version: 1, operation_id: step_id, step_id,
    edits: [{ path: step_id + '.js', old_str: '', new_str: 'const x = 42', create: true }],
  })
  await engine.south(executor, 'safe_patch', { turn_id, ...create('app') })
  await writeFile(join(workspaces.alpha.root, 'app.js'), 'const y = 21')
  disconnect()
  await expect(start).resolves.toMatchObject({ status: 'waiting', handoff: { conflicts: ['app.js'] } })
  await engine.takeover(actor, delegation_id, 'claim_turn', {})
  await expect(engine.takeover(actor, delegation_id, 'safe_patch', create('copy')))
    .rejects.toMatchObject({ code: 'HANDOFF_CONFLICT' })
  await expect(engine.takeover(actor, delegation_id, 'safe_patch', create('extra')))
    .resolves.toMatchObject({ changed: ['extra.js'] })
  await engine.cancel(actor, delegation_id)
})

it('restores a stopped local handoff only on authenticated resume after reopening the store', async t => {
  const dispatcher = collector()
  const { engine, restart } = await fixture(t, dispatcher)
  const delegation_id = 'interrupted'
  const start = engine.north(actor, 'delegate_turn', { delegation_id, prompt: 'read' })
  const { executor, turn_id } = await dispatcher.receive(0)
  await engine.south(executor, 'claim_turn', { turn_id })
  await engine.south(executor, 'submit_turn', {
    turn_id, action: 'handoff', operation_id: 'pass', reason: 'Cannot continue',
  })
  await start
  const next = await restart()
  const resume = { delegation_id, action: 'resume' } as const
  await expect(next.north({ ...actor, caller: 'sibling' }, 'delegate_turn', resume))
    .rejects.toMatchObject({ code: 'FORBIDDEN' })
  await expect(next.north(actor, 'delegate_turn', resume)).resolves.toMatchObject({
    status: 'waiting', owner: 'upstream', next_action: 'handoff_required',
  })
  await expect(next.south(executor, 'claim_turn', { turn_id })).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await next.takeover(actor, delegation_id, 'claim_turn', {})
  await expect(next.north(actor, 'delegate_turn', {
    delegation_id, action: 'finish_handoff', operation_id: 'done', body: 'Complete',
  })).resolves.toMatchObject({ status: 'completed' })
  expect(dispatcher.calls).toHaveLength(1)
})

it('revokes live and queued grants on reload even if the caller stops polling', async t => {
  const dispatcher = { ...collector(), stop: vi.fn() }
  const { engine, config } = await fixture(t, dispatcher)
  const start = (delegation_id: string) =>
    engine.north(actor, 'delegate_turn', { delegation_id, mode: 'patch', prompt: 'work' })
  const running = start('running')
  const wake = await dispatcher.receive(0)
  const waiting = start('waiting')
  await vi.waitFor(async () => expect(await engine.status(actor, 'waiting')).toMatchObject({ status: 'queued' }))
  await config.edit(['workspaces', 'alpha', 'trusted'], false)
  await expect(running).resolves.toMatchObject({ status: 'failed', error: { code: 'CONFIG_REVOKED' } })
  await expect(waiting).resolves.toMatchObject({ status: 'failed', error: { code: 'CONFIG_REVOKED' } })
  expect(dispatcher.calls).toHaveLength(1)
  expect(dispatcher.stop).toHaveBeenCalledOnce()
  await expect(engine.south(wake.executor, 'claim_turn', { turn_id: wake.turn_id }))
    .rejects.toMatchObject({ code: 'FORBIDDEN' })
})

it('keeps a timed-out stop unresolved instead of waiting on a lost acknowledgement indefinitely', async t => {
  const dispatcher = { ...collector(), stop: () => new Promise<void>(() => {}) }
  const { engine } = await fixture(t, dispatcher)
  const delegation_id = 'expired'
  const start = engine.north(actor, 'delegate_turn', {
    delegation_id, prompt: 'read', deadline: Date.now() + 200,
  })
  const wake = await dispatcher.receive(0)
  await expect(start).resolves.toMatchObject({
    status: 'recovering', next_action: 'reconcile', error: { code: 'STOP_UNCONFIRMED' },
  })
  await expect(engine.south(wake.executor, 'claim_turn', { turn_id: wake.turn_id }))
    .rejects.toMatchObject({ code: 'FORBIDDEN' })
})

it('rejects ticket and credential material in persistent identifiers before recording any intent', async t => {
  const dispatcher = collector()
  const { engine, store, config } = await fixture(t, dispatcher)
  const delegation_id = 'evidence'
  const start = engine.north(actor, 'delegate_turn', { delegation_id, prompt: 'read' })
  const { turn_id, executor } = await dispatcher.receive(0)
  await engine.south(executor, 'claim_turn', { turn_id })
  for (const secret of [
    turn_id, executor, config.current.server.admin_token, config.current.server.mcp_secret,
    config.current.upstream_agents[0].token,
  ]) {
    const operation_id = 'item-' + secret + '-one'
    await expect(engine.south(executor, 'submit_turn', {
      turn_id, action: 'plan', operation_id, plan: { version: 1, steps: [{ id: 'a', paths: [], description: 'read' }] },
    })).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(engine.north(actor, 'reset_session', { operation_id }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(engine.north(actor, 'delegate_turn', { delegation_id: operation_id, prompt: 'read' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(JSON.stringify(store.events(delegation_id))).not.toContain(secret)
  }
  await engine.cancel(actor, delegation_id)
  await start
})

it('declines takeover on a failed dispatch that cannot confirm a stopped executor', async t => {
  const dispatcher = { dispatch() { throw new Error('lost') } }
  const { engine } = await fixture(t, dispatcher)
  await expect(engine.north(actor, 'delegate_turn', { delegation_id: 'lost', prompt: 'inspect' }))
    .resolves.toMatchObject({ status: 'recovering', next_action: 'reconcile', error: { code: 'STOP_UNCONFIRMED' } })
})

it('cancels a queued record after restart before it can be resumed or dispatched', async t => {
  const dispatcher = collector()
  const { engine, store, restart } = await fixture(t, dispatcher)
  const initial = engine.north(actor, 'delegate_turn', { delegation_id: 'original', prompt: 'read' })
  await dispatcher.receive(0)
  await engine.cancel(actor, 'original')
  await initial
  const { caller, binding_id, data } = store.delegation('original')!
  const delegation_id = 'not-started'
  // Model a crash after the queue intent, before the first credential was issued.
  store.createDelegation({
    caller, binding_id, delegation_id, signature: 'recorded', status: 'queued',
    data: { ...data, deadline: undefined, error: undefined, request: { delegation_id, prompt: 'inspect' } },
  })
  const next = await restart()
  await expect(next.cancel({ ...actor, caller: 'other' }, delegation_id)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await expect(next.cancel(actor, delegation_id)).resolves.toMatchObject({ status: 'cancelled' })
  const reopened = await restart()
  await expect(reopened.north(actor, 'delegate_turn', { action: 'resume', delegation_id }))
    .resolves.toMatchObject({ status: 'cancelled', next_action: 'none' })
  expect(dispatcher.calls).toHaveLength(1)
})

it('replays the exact safe match failure after the file changes instead of trying the patch again', async t => {
  const dispatcher = collector()
  const { engine, workspaces, store } = await fixture(t, dispatcher, 1, {
    allowed_write_globs: ['app.js'],
    presets: { syntax: { cmd: process.execPath, args: ['syntax.cjs'], usage: ['verify'] } },
    gatekeeper: { verify_presets: ['syntax'] },
  })
  const path = 'app.js'
  const target = join(workspaces.alpha.root, path)
  await writeFile(join(workspaces.alpha.root, 'syntax.cjs'),
    "new (require('node:vm').Script)(require('node:fs').readFileSync('app.js','utf8'))")
  await writeFile(target, 'use(1)\nuse(1)\n')
  const delegation_id = 'patch'
  const start = engine.north(actor, 'delegate_turn', {
    delegation_id, mode: 'patch', prompt: 'update',
    plan: { version: 1, steps: [{ id: 'app', paths: [path], description: 'change' }] },
  })
  const { executor, turn_id } = await dispatcher.receive(0)
  await engine.south(executor, 'claim_turn', { turn_id })
  const read = await engine.south(executor, 'batch_read', { turn_id, items: [{ path }] }) as {
    items: { sha256: string }[]
  }
  const edit = () => engine.south(executor, 'safe_patch', {
    turn_id, operation_id: 'patch', step_id: 'app', plan_version: 1,
    edits: [{ path, old_str: 'use(1)', new_str: 'use(2)', expected_sha256: read.items[0].sha256 }],
  })
  const failure = { code: 'MATCH_COUNT', details: { committed: false, matches: 2, lines: [1, 2] } }
  await expect(edit()).rejects.toMatchObject(failure)
  await writeFile(target, 'use(1)\n')
  await expect(edit()).rejects.toMatchObject(failure)
  expect(store.snapshots(delegation_id)).toHaveLength(0)
  await engine.cancel(actor, delegation_id)
  await start
})

it('reviews already-satisfied steps with authored changes while crediting only actual writes', async t => {
  const { delegate, next, south, write, edit, develop } = await task(t, 'required')
  const plan = { version: 1, steps: [...change.plan.steps, { id: 'other', description: 'Update', paths: ['other.txt'] }] }
  const start = delegate({ ...change, plan })
  const developer = await next('developer')
  await south(developer, 'claim_turn', {})
  const peer = await edit(developer, 'untouched', 'provided', 'other.txt')
  await write('other.txt', 'provided\n')
  await expect(south(developer, 'safe_patch', {
    operation_id: 'peer', plan_version: 1, step_id: 'other', edits: [peer],
  })).rejects.toMatchObject({ code: 'CAS_CONFLICT', details: { next_action: 'already_satisfied' } })
  await develop(developer)
  await south(developer, 'submit_turn', { action: 'deliver', operation_id: 'submit', body: 'Completed' })
  const reviewer = await next('reviewer', 1)
  await expect(south(reviewer, 'claim_turn', {})).resolves.toMatchObject({
    review_paths: ['other.txt', 'value.txt'],
  })
  await south(reviewer, 'batch_read', { items: [{ path: 'value.txt' }, { path: 'other.txt' }] })
  await south(reviewer, 'submit_turn', {
    action: 'deliver', operation_id: 'review', body: 'Both checked', review: { verdict: 'APPROVE', findings: [] },
  })
  await expect(start).resolves.toMatchObject({
    status: 'completed', result: { files_changed: ['value.txt'] }, review: { paths: ['other.txt', 'value.txt'] },
  })
}, 15000)

it('stops automatic repair when the corrective version fails its fixed checks', async t => {
  const { delegate, next, south, edit, develop, calls } = await task(t, 'required')
  const start = delegate(change)
  const developer = await next('developer')
  await south(developer, 'claim_turn', {})
  await develop(developer)
  await south(developer, 'submit_turn', { action: 'deliver', operation_id: 'submit', body: 'Draft' })
  const reviewer = await next('reviewer', 1)
  await south(reviewer, 'claim_turn', {})
  await south(reviewer, 'batch_read', { items: [{ path: 'value.txt' }] })
  await south(reviewer, 'submit_turn', {
    action: 'deliver', operation_id: 'review', body: 'Needs work',
    review: { verdict: 'CHANGES_REQUESTED', findings: [{ severity: 'BLOCKER', path: 'value.txt', description: 'Fix' }] },
  })
  const repair = await next('repair', 2)
  await south(repair, 'claim_turn', {})
  await south(repair, 'safe_patch', {
    operation_id: 'correction', plan_version: 1, step_id: 'default', edits: [await edit(repair, 'done', 'invalid')],
  })
  await expect(south(repair, 'submit_turn', { action: 'verify', operation_id: 'failed' }))
    .resolves.toMatchObject({ accepted: false, repairable: false, next_action: 'reconcile' })
  expect(await start).toMatchObject({ status: 'failed', verification: { accepted: false, round: 2 } })
  expect(calls.map(w => w.role)).toEqual(['developer', 'reviewer', 'repair'])
}, 15000)

it('counts safely stopped cancellations and failed writes towards the snapshot retention limit', async t => {
  const dispatcher = { ...collector(), stop() {}, async probe() { return 'stopped' as const } }
  const { engine, workspaces, store } = await fixture(t, dispatcher, 1, {
    snapshot_retention: 1, allowed_write_globs: ['*.js'],
    presets: { syntax: { cmd: process.execPath, args: ['syntax.cjs'], usage: ['verify'] } },
    gatekeeper: { verify_presets: ['syntax'] },
  })
  const { root } = workspaces.alpha
  await writeFile(join(root, 'syntax.cjs'),
    "new (require('node:vm').Script)(require('node:fs').readFileSync('first.js','utf8'))")
  async function run(delegation_id: string, index: number) {
    const path = delegation_id + '.js'
    const start = engine.north(actor, 'delegate_turn', {
      delegation_id, mode: 'patch', prompt: 'write',
      plan: { version: 1, steps: [{ id: 'app', paths: [path], description: 'create' }] },
    })
    const { executor, turn_id } = await dispatcher.receive(index)
    await engine.south(executor, 'claim_turn', { turn_id })
    await engine.south(executor, 'safe_patch', {
      turn_id, operation_id: 'create', plan_version: 1, step_id: 'app',
      edits: [{ path, old_str: '', new_str: 'const n = 1', create: true }],
    })
    if (index === 0) await engine.cancel(actor, delegation_id)
    else await engine.south(executor, 'submit_turn', {
      turn_id, operation_id: 'reject', action: 'fail', reason: 'Cannot continue',
    })
    expect(await start).toMatchObject({ status: index === 0 ? 'cancelled' : 'failed' })
    return join(root, '.gemux-trash', store.snapshots(delegation_id)[0].snapshot_id)
  }
  const previous = await run('first', 0)
  expect((await stat(previous)).isDirectory()).toBe(true)
  const current = await run('second', 1)
  expect((await stat(current)).isDirectory()).toBe(true)
  await expect(stat(previous)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('does not release a writer when its dispatcher cannot confirm a stop', async t => {
  const events = collector()
  const { engine } = await fixture(t, { dispatch: events.dispatch })
  const pending = engine.north(actor, 'delegate_turn', change)
  await events.receive(0)
  await engine.cancel(actor, change.delegation_id)
  await expect(pending).resolves.toMatchObject({
    status: 'recovering', next_action: 'reconcile', error: { code: 'STOP_UNCONFIRMED' },
  })
  await expect(engine.status(actor, change.delegation_id)).resolves.toMatchObject({ status: 'recovering' })
})

it('releases the writer after timeout only when local revocation and stop are confirmed',async t=>{
  const dispatcher = { ...collector(), stop:vi.fn() }
  const {engine}=await fixture(t,dispatcher,2)
  const result=engine.north(actor,'delegate_turn',{delegation_id:'deadline-writer',prompt:'write',mode:'patch',deadline:Date.now()+350})
  const wake=await dispatcher.receive(0)
  const next=engine.north(actor,'delegate_turn',{delegation_id:'next',prompt:'next',mode:'patch'})
  await expect(result).resolves.toMatchObject({status:'failed',error:{code:'TIMEOUT'}})
  await expect(engine.south(wake.executor,'claim_turn',{turn_id:wake.turn_id})).rejects.toMatchObject({code:'FORBIDDEN'})
  expect((await dispatcher.receive(1)).delegation_id).toBe('next')
  await engine.cancel(actor,'next')
  await expect(next).resolves.toMatchObject({status:'cancelled'})
})
