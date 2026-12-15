import type { DelegationState } from '../src/core/states.js'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi, type TestContext } from 'vitest'
import { Engine, type JobData, type TurnData } from '../src/core/engine.js'
import type { TurnDispatcher, Wake } from '../src/browser/dispatcher.js'
import { ConfigManager } from '../src/config/manager.js'
import { workspaceSchema } from '../src/config/schema.js'
import { receipt } from '../src/core/delivery.js'
import { Turn } from '../src/core/turn.js'
import { reconcileStartup, resumeInterrupted } from '../src/core/recovery.js'
import { Verifier } from '../src/gatekeeper/verifier.js'
import { Executor } from '../src/sandbox/executor.js'
import { Patcher } from '../src/sandbox/patcher.js'
import { PathGuard } from '../src/sandbox/path-guard.js'
import { Store } from '../src/store/repositories.js'
import { caller, parent, sibling } from './helpers/delegation.js'

const delegation_id = 'example'

async function fixture(t: TestContext, status: DelegationState = 'active') {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'restart-')))
  const root = join(dir, 'tree')
  await mkdir(root)
  const open = () => new Store<JobData, TurnData>(join(dir, 'state'))
  let store = open()
  t.onTestFinished(async () => {
    store.releaseWriter(delegation_id)
    store.close()
    await rm(dir, { recursive: true, force: true })
  })
  const { binding_id } = store.bind({ identity: 'session', tree_id: root })
  const deadline = Date.now() + 60_000
  const data = {
    owner: 'developer', next_action: 'none', authority: 'grant',
    session: 'session', identity: 'session', workspace: 'test', mode: 'patch' as const,
    request: { prompt: 'create a file' }, progress: {}, deadline,
  } satisfies JobData
  store.createDelegation({ delegation_id, binding_id, caller: 'original', signature: 'request', data, status })
  expect(store.acquireWriter(delegation_id)).toBe(true)
  const ticket = store.issueTurn({
    delegation_id, role: 'developer', expires_at: deadline,
    data: { binding_id, executor_hash: 'executor-digest', claimed: true },
  })
  function restart() {
    store.close()
    store = open()
    reconcileStartup(store)
    return store
  }
  const check = (key: string) => ({
    cmd: process.execPath, args: ['-e', `require('node:fs').appendFileSync('calls.log','${key}')`],
    usage: ['verify'],
  })
  const workspace = workspaceSchema.parse({
    root, trusted: true, allowed_write_globs: ['**/*.ts'],
    presets: { first: check('A'), second: check('B') },
    gatekeeper: { verify_presets: ['first', 'second'] },
  })
  function resume(dispatcher: TurnDispatcher, id = delegation_id, signal?: AbortSignal, row = store.delegation(id)!) {
    function authorize(action: 'read' | 'write' | 'exec') {
      if (action !== 'read' && !store.delegation(id)?.writer) throw Error('No writer')
    }
    const stage = new Turn({
      workspace, delegation_id: id, role: row.data.owner, mode: row.data.mode, deadline, prompt: data.request.prompt,
      authorize, signal: new AbortController().signal, progress: row.data.progress,
      record: snapshot => store.saveSnapshot({ ...snapshot, stage_id: ticket.record.stage_id }),
      save: progress => {
        const latest = store.delegation(id)!
        store.updateDelegation(id, latest.version, { data: { ...latest.data, progress } })
      },
    })
    return resumeInterrupted({ row, store, signal, dispatcher, stage: async () => stage, authorize, clean: v => v })
  }
  return { store, root, restart, ticket, binding_id, deadline, resume, workspace }
}

it('quarantines an unresolved write even when cancellation was recorded before the crash', async t => {
  const { store, restart, ticket } = await fixture(t, 'cancelled')
  store.beginOperation({
    delegation_id, operation_id: 'cmd', kind: 'scoped_exec', signature: 'command',
    stage_id: ticket.record.stage_id,
  })
  const after = restart()
  expect(after.turn(ticket.turn_id)).toBeUndefined()
  expect(after.delegation(delegation_id)).toMatchObject({
    writer: true, status: 'recovering', data: { next_action: 'reconcile' },
  })
  expect(after.pending()).toMatchObject([{ operation_id: 'cmd' }])
})

it.for([
  ['active', false, 'recovering', true],
  ['failed', false, 'recovering', true],
  ['cancelled', true, 'cancelled', false],
] as const)('releases a writer only after durable stop evidence for %s', async ([status, stopped, expected, writer], t) => {
  const { store, restart, ticket } = await fixture(t, status)
  if (stopped) store.audit({ delegation_id, stage_id: ticket.record.stage_id, kind: 'stopped' })
  const after = restart()
  expect(after.delegation(delegation_id)).toMatchObject({ writer, status: expected })
})

it.for(['unknown', 'active', 'stopped'] as const)('probes an interrupted stage once without replay when %s', async (answer, t) => {
  const { restart, resume, ticket, binding_id } = await fixture(t)
  const probes: unknown[] = []
  const dispatcher = {
    dispatch() { throw Error('unexpected redispatch') },
    async probeStage(key: unknown) { probes.push(key); return answer },
  }
  restart()
  const action = answer === 'stopped' ? 'handoff' : 'reconcile'
  expect(await resume(dispatcher)).toEqual({ action })
  const store = restart()
  expect(await resume(dispatcher)).toEqual({ action })
  expect(store.delegation(delegation_id)?.writer).toBe(true)
  expect(probes).toEqual([{ binding_id, delegation_id, stage_id: ticket.record.stage_id }])
})

const confirmed = {
  dispatch() { throw Error('unexpected redispatch') },
  async probeStage() { return 'stopped' as const },
}

it('reconciles a committed patch without installing it twice or reviving its writer', async t => {
  const { store, root, restart, resume, ticket, workspace } = await fixture(t)
  const operation_id = 'patch'
  const stage_id = ticket.record.stage_id
  store.beginOperation({
    delegation_id, operation_id, stage_id, kind: 'safe_patch', signature: 'write', data: { step_id: 'create' },
  })
  const patcher = new Patcher(new PathGuard(root, workspace), {
    delegation_id, record: snap => store.saveSnapshot({ ...snap, stage_id }),
  })
  const receipt = await patcher.patch({
    operation_id, edits: [{ path: 'app.ts', create: true, old_str: '', new_str: 'created' }],
  }, {})
  const path = join(root, 'app.ts')
  const before = await stat(path)
  const after = restart()
  expect(await resume(confirmed)).toEqual({ action: 'handoff' })
  expect(after.operation(delegation_id, operation_id)?.result).toEqual({ reply: receipt })
  expect(after.delegation(delegation_id)?.data.progress.applied).toEqual(['create'])
  expect(after.turn(ticket.turn_id)).toBeUndefined()
  expect((await stat(path)).ino).toBe(before.ino)
  expect(after.pending()).toEqual([])
})

it('keeps a cancellation terminal even after an older writer is confirmed stopped', async t => {
  const { restart, resume } = await fixture(t, 'cancelled')
  restart()
  expect(await resume(confirmed)).toEqual({ action: 'fail', reply: { code: 'CANCELLED' } })
})

it.for(['started', 'between', 'finished'])('recovers verification evidence with a %s checkpoint', async (point, t) => {
  const { store, root, restart, resume, ticket, deadline, workspace } = await fixture(t)
  const operation_id = 'verify'
  const stage_id = ticket.record.stage_id
  const verifier = new Verifier(new Executor(new PathGuard(root, workspace), workspace))
  const frozen = await verifier.freeze()
  store.beginOperation({
    delegation_id, operation_id, stage_id, kind: 'submit_turn', signature: 'check', data: { action: 'verify' },
  })
  await expect(verifier.verify({
    delegation_id, operation_id, deadline, mode: 'patch', frozen,
    checkpoint(checkpoint) {
      const row = store.delegation(delegation_id)!
      // Interrupt after the first subprocess exits, but before or after its result was made durable.
      if (point === 'started' && !checkpoint.started) throw Error('restart')
      store.updateDelegation(delegation_id, row.version, {
        data: { ...row.data, progress: { frozen, checkpoint } },
      })
      if ((point === 'between' && !checkpoint.started) || checkpoint.result) throw Error('restart')
    },
  })).rejects.toThrow('restart')

  const after = restart()
  const action = point === 'started' ? 'reconcile' : 'handoff'
  expect(await resume(confirmed)).toEqual({ action })
  expect(await readFile(join(root, 'calls.log'), 'utf8')).toBe(point === 'started' ? 'A' : 'AB')
  expect(after.delegation(delegation_id)).toMatchObject({
    writer: true, data: { deadline, progress: { checkpoint: { deadline, round: 1 } } },
  })
  const op = after.operation(delegation_id, operation_id)!
  if (point === 'started') expect(op.finished).toBe(false)
  else expect(op.result).toMatchObject({ reply: { accepted: true, round: 1, remaining: 3 } })
})

it('allows only the original unsent request back onto the queue', async t => {
  const { store, restart, resume, binding_id } = await fixture(t)
  const original = store.delegation(delegation_id)!
  store.createDelegation({
    delegation_id: 'unsent', binding_id, signature: 'other-request', caller: original.caller,
    data: { ...original.data, deadline: undefined },
  })
  const after = restart()
  expect(after.turns('unsent')).toEqual([])
  expect(await resume(confirmed, 'unsent')).toEqual({ action: 'queue' })
  expect(after.turns('unsent')).toEqual([])
  expect(after.delegation('unsent')).toMatchObject({ status: 'queued', writer: false })
})

it('returns the committed delivery when the stage finished before its caller received the answer', async t => {
  const { store, workspace, restart, resume, ticket, deadline } = await fixture(t)
  store.releaseWriter(delegation_id)
  const row = store.delegation(delegation_id)!
  store.updateDelegation(delegation_id, row.version, { data: { ...row.data, mode: 'readonly' } })
  const stage_id = ticket.record.stage_id
  const operation_id = 'answer'
  const running = new Turn({
    workspace, delegation_id, role: 'developer', mode: 'readonly', deadline,
    prompt: 'inspect the tree', signal: new AbortController().signal, progress: {},
    authorize(action) { if (action !== 'read') throw Error('read only') },
    record() { throw Error('no snapshot') }, save() { throw Error('no changes') },
  })
  const turn_id = ticket.turn_id
  await running.call('claim_turn', { turn_id })
  store.beginOperation({
    delegation_id, stage_id, operation_id, kind: 'submit_turn', signature: 'deliver', data: { action: 'deliver' },
  })
  const answer = await running.call('submit_turn', { action: 'deliver', body: 'Ready.', operation_id, turn_id })
  store.transaction(() => {
    store.finishOperation(delegation_id, operation_id, answer)
    store.updateTurn(stage_id, ticket.record.version, { status: 'done' })
    store.revokeTurn(stage_id)
  })
  const after = restart()
  expect(await resume({ dispatch: confirmed.dispatch })).toEqual({ action: 'deliver', reply: answer.reply })
  expect(after.turns(delegation_id)).toHaveLength(1)
  expect(after.events(delegation_id).filter(e => e.phase === 'result')).toHaveLength(1)
})

it.for(['handoff_required', 'review_required'] as const)('restores a waiting original caller for %s', async (next_action, t) => {
  const { store, restart, resume, ticket } = await fixture(t, 'waiting')
  const row = store.delegation(delegation_id)!
  store.audit({ delegation_id, stage_id: ticket.record.stage_id, kind: 'stopped' })
  const handoff = { reason: 'original cannot continue', fault: true }
  store.updateDelegation(delegation_id, row.version, {
    data: { ...row.data, owner: 'upstream', next_action, handoff },
  })
  const after = restart()
  expect(await resume({ dispatch: confirmed.dispatch })).toEqual({ action: 'wait' })
  expect(after.delegation(delegation_id)).toMatchObject({
    status: 'waiting', writer: true, data: { owner: 'upstream', next_action, handoff },
  })
})

it('restores an interrupted question once, retaining its identity and relinquishing the stopped writer', async t => {
  const { store, restart, resume, ticket } = await fixture(t)
  const stage_id = ticket.record.stage_id
  const operation_id = 'ask'
  const question = 'Which file should be updated?'
  store.beginOperation({
    delegation_id, stage_id, operation_id, kind: 'submit_turn', signature: 'question', data: { action: 'clarify' },
  })
  store.finishOperation(delegation_id, operation_id, { event: 'clarify', reply: { question } })
  store.updateTurn(stage_id, ticket.record.version, { status: 'failed' })
  const after = restart()
  expect(await resume(confirmed)).toEqual({ action: 'wait' })
  const resumed = after.delegation(delegation_id)!
  expect(resumed).toMatchObject({
    status: 'waiting', writer: false,
    data: { next_action: 'needs_input', question, question_id: expect.any(String), pause_version: expect.any(String) },
  })
  const reopened = restart()
  expect(await resume(confirmed)).toEqual({ action: 'wait' })
  expect(reopened.delegation(delegation_id)).toEqual(resumed)
})

it.for(['uncertain', 'handoff', 'blocked', 'fail'] as const)('honors a committed %s response after restart', async (event, t) => {
  const { store, restart, resume, ticket } = await fixture(t)
  const stage_id = ticket.record.stage_id
  const operation_id = 'finish'
  const reply = event === 'uncertain' ? { cleanup_confirmed: false } : { reason: 'check failed' }
  store.beginOperation({
    delegation_id, stage_id, operation_id, kind: event === 'uncertain' ? 'scoped_exec' : 'submit_turn',
    signature: 'finish', data: { action: event },
  })
  store.finishOperation(delegation_id, operation_id, { event, reply })
  const after = restart()
  const action = event === 'uncertain' ? 'reconcile' : event === 'handoff' ? 'handoff' : 'fail'
  const result = await resume(confirmed)
  expect(result.action).toBe(action)
  if (event === 'handoff') expect(result.reply).toEqual(reply)
  if (event === 'uncertain') expect(after.delegation(delegation_id)?.writer).toBe(true)
})

async function exitedProcess(t: TestContext, review: 'off' | 'required' = 'off') {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'interrupted-')))
  const state = join(dir, 'state')
  const root = join(dir, 'tree')
  const file = join(dir, 'config.yaml')
  const env = { SOUTH: 'a'.repeat(64), HOST: 'b'.repeat(32), ADMIN: 'c'.repeat(32) }
  await mkdir(root)
  await writeFile(file, JSON.stringify({
    server: { mcp_secret: '${SOUTH}', admin_token: '${ADMIN}' },
    upstream_agents: [{ id: caller.agent, workspaces: [caller.workspace], token: '${HOST}' }],
    workspaces: { example: {
      root, review, trusted: true, allowed_write_globs: ['*.ts'], gatekeeper: { verify_presets: ['check'] },
      presets: { check: {
        cmd: process.execPath, usage: ['verify'],
        args: ['-e', "require('node:fs').appendFileSync('runs.log','checked')"],
      } },
    } },
  }))
  const child = spawnSync(process.execPath, [
    ...process.execArgv.filter(flag => flag === '--experimental-sqlite'),
    '--import', 'tsx', '--input-type=module', '--eval', `
      import { ConfigManager } from './src/config/manager.ts'
      import { Engine } from './src/core/engine.ts'
      import { Store } from './src/store/repositories.ts'
      const config = await ConfigManager.open(process.argv[1])
      const store = new Store(process.argv[2])
      const caller = JSON.parse(process.argv[3])
      const engine = new Engine({ config, store, capacity: 1, dispatcher: {
        async dispatch({ executor, turn_id, delegation_id, role }) {
          if (delegation_id === 'background') return
          if (role !== 'developer') process.exit(79)
          await engine.south(executor, 'claim_turn', { turn_id })
          await engine.south(executor, 'safe_patch', {
            turn_id, operation_id: 'create', step_id: 'main', plan_version: 1,
            edits: [{ create: true, path: 'app.ts', old_str: '', new_str: 'done' }],
          })
          const result = await engine.south(executor, 'submit_turn', {
            turn_id, operation_id: 'check', action: 'verify',
          })
          if (!result.accepted) throw Error('verification failed')
          if (config.current.workspaces.example.review === 'required') {
            // Put a different conversation first in line for the only execution slot.
            const other = { ...caller, session_id: 'parallel' }
            const input = { delegation_id: 'background', prompt: 'Read.' }
            void engine.north(other, 'delegate_turn', input)
            await engine.north(other, 'delegate_turn', input)
            await engine.south(executor, 'submit_turn', {
              turn_id, operation_id: 'report', action: 'deliver', body: 'Candidate.',
            })
            if (store.delegation(delegation_id).status !== 'queued') process.exit(80)
          }
          process.exit(78)
        },
      } })
      await engine.north(caller, 'delegate_turn', {
        delegation_id: 'example', mode: 'patch', prompt: 'Create the app.',
        plan: { version: 1, steps: [{ id: 'main', description: 'Set up app', paths: ['app.ts'] }] },
      })
    `, file, state, JSON.stringify(caller),
  ], { env: { ...env, PATH: process.env.PATH }, encoding: 'utf8', timeout: 8_000 })

  const store = new Store<JobData, TurnData>(state)
  t.onTestFinished(async () => {
    if (store.delegation(delegation_id)?.writer) store.releaseWriter(delegation_id)
    store.close()
    await rm(dir, { recursive: true, force: true })
  })
  expect(child.status, child.stderr).toBe(78)
  return { store, root, file, env }
}

it('requires the same caller and grant after a process exit, without repeating its successful checks', async t => {
  const { store, root, file, env } = await exitedProcess(t)
  const probes: unknown[] = []
  const dispatcher = {
    dispatch() { throw Error('unexpected redispatch') },
    async probeStage(key: unknown) { probes.push(key); return 'stopped' as const },
  }
  const request = { action: 'resume', delegation_id } as const
  const changed = await ConfigManager.open(file, { env: { ...env, HOST: 'd'.repeat(32) } })
  const replacement = new Engine({ config: changed, store, dispatcher })
  await expect(replacement.north(caller, 'delegate_turn', request)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await replacement.close()
  changed.close()

  const config = await ConfigManager.open(file, { env })
  const engine = new Engine({ config, store, dispatcher })
  t.onTestFinished(async () => { await engine.close(); config.close() })
  for (const other of [parent, sibling]) {
    await expect(engine.north(other, 'delegate_turn', request)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  }
  expect(probes).toEqual([])
  const waiting = await engine.north(caller, 'delegate_turn', request)
  expect(waiting).toMatchObject({
    status: 'waiting', next_action: 'handoff_required', owner: 'upstream',
    verification: { accepted: true, round: 1 },
  })
  expect(await engine.takeover(caller, delegation_id, 'claim_turn', {}))
    .toMatchObject({ applied: ['main'], completed: ['main'] })
  const done = await engine.north(caller, 'delegate_turn', {
    action: 'finish_handoff', operation_id: 'finish', delegation_id, body: 'Completed.',
  })
  expect(done).toMatchObject({ status: 'completed', result: { body: 'Completed.', files_changed: ['app.ts'] } })
  expect(await engine.north(caller, 'delegate_turn', request)).toEqual(done)
  expect(probes).toHaveLength(1)
  expect(store.turns(delegation_id)).toMatchObject([{ revoked: true }])
  expect(store.snapshots(delegation_id)).toHaveLength(1)
  expect(await readFile(join(root, 'runs.log'), 'utf8')).toBe('checked')
}, 15_000)

it.for(['deadline', 'abort'])('stops waiting for a lost probe on %s without releasing the writer', async (trigger, t) => {
  const { resume, restart } = await fixture(t)
  const after = restart()
  const controller = new AbortController()
  let finish!: (state: 'stopped') => void
  const probe = new Promise<'stopped'>(resolve => { finish = resolve })
  const dispatcher = { dispatch: confirmed.dispatch, probeStage: vi.fn(() => probe) }
  vi.useFakeTimers()
  try {
    const pending = resume(dispatcher, delegation_id, controller.signal)
    await vi.advanceTimersByTimeAsync(0)
    expect(dispatcher.probeStage).toHaveBeenCalledOnce()
    if (trigger === 'abort') controller.abort()
    await vi.advanceTimersByTimeAsync(trigger === 'abort' ? 1 : 61_000)
    expect(await Promise.race([pending, Promise.resolve('still waiting')])).toEqual({ action: 'reconcile' })
    finish('stopped')
    await vi.advanceTimersByTimeAsync(0)
    expect(after.delegation(delegation_id)?.writer).toBe(true)
    expect(after.events(delegation_id).some(e => e.kind === 'stopped')).toBe(false)
  } finally { vi.useRealTimers() }
})

it('never treats dispatcher shutdown as cleanup of a separately launched process', async t => {
  const { store, restart, resume, ticket } = await fixture(t, 'failed')
  const stage_id = ticket.record.stage_id
  const operation_id = 'quick'
  store.beginOperation({
    delegation_id, stage_id, operation_id, kind: 'safe_patch', signature: 'quick', data: { verify: 'quick' },
  })
  store.finishOperation(delegation_id, operation_id, {
    event: 'uncertain', reply: { quick: { started: true, cleanup_confirmed: false } },
  })
  store.audit({ delegation_id, stage_id, kind: 'stopped' })
  const after = restart()
  expect(after.delegation(delegation_id)).toMatchObject({ status: 'recovering', writer: true })
  expect(await resume(confirmed)).toEqual({ action: 'reconcile' })
})

it('does not resend a previously issued developer stage just because a queue label survived', async t => {
  const { store, restart, resume, ticket } = await fixture(t, 'queued')
  store.audit({ delegation_id, stage_id: ticket.record.stage_id, kind: 'stopped' })
  restart()
  expect(await resume(confirmed)).toEqual({ action: 'reconcile' })
})

it('records a proven compensation as failure without reinstalling the aborted patch', async t => {
  const { store, root, restart, resume, ticket, workspace } = await fixture(t)
  const stage_id = ticket.record.stage_id
  const operation_id = 'abort'
  store.beginOperation({
    delegation_id, operation_id, stage_id, kind: 'safe_patch', signature: 'patch', data: { step_id: 'create' },
  })
  const patcher = new Patcher(new PathGuard(root, workspace), {
    delegation_id, record: snap => store.saveSnapshot({ ...snap, stage_id }),
    checkpoint({ point }) { if (point === 'after_write') throw Error('interrupted') },
  })
  await expect(patcher.patch({
    operation_id, edits: [{ path: 'app.ts', create: true, old_str: '', new_str: 'created' }],
  }, {})).rejects.toMatchObject({ code: 'PATCH_ABORTED', compensated: true })
  const after = restart()
  expect(await resume(confirmed)).toEqual({ action: 'handoff' })
  expect(after.operation(delegation_id, operation_id)?.result).toEqual({ error: 'PATCH_ABORTED' })
  expect(after.snapshots(delegation_id)).toMatchObject([{ status: 'compensated' }])
  await expect(stat(join(root, 'app.ts'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it.for(['review_required', 'handoff_required'] as const)('does not redeliver an upstream response consumed before %s', async (next_action, t) => {
  const { store, restart, resume, ticket } = await fixture(t, 'waiting')
  const row = store.delegation(delegation_id)!
  const operation_id = 'submit'
  const review = { verdict: 'CHANGES_REQUESTED' as const, findings: [] }
  const result = { body: 'Updated.', version: 'candidate' }
  const needsReview = next_action === 'review_required'
  const reply = needsReview ? result : { body: 'Please revise.', version: 'scope', review }
  store.audit({ delegation_id, stage_id: ticket.record.stage_id, kind: 'stopped' })
  store.beginOperation({ delegation_id, operation_id, kind: 'submit_turn', signature: 'local-delivery' })
  store.finishOperation(delegation_id, operation_id, { event: 'deliver', reply })
  store.updateDelegation(delegation_id, row.version, {
    data: {
      ...row.data, owner: 'upstream', next_action, handoff: { reason: 'stopped', fault: true },
      candidate: needsReview ? { result, owner: 'upstream', delivery: receipt(result, result.body) } : undefined,
      correction: needsReview ? undefined : { version: result.version, paths: ['app.ts'] },
      review: needsReview ? undefined : {
        ...review, source: 'upstream', version: result.version, scope_version: reply.version, approved: false,
        body: reply.body, paths: ['app.ts'],
      },
    },
  })
  const after = restart()
  expect(await resume(confirmed)).toEqual({ action: 'wait' })
  expect(after.delegation(delegation_id)).toMatchObject({ status: 'waiting', writer: true, data: { next_action } })
})

it('does not queue a stale admission once cancellation has been committed', async t => {
  const { store, restart, resume, binding_id } = await fixture(t)
  const original = store.delegation(delegation_id)!
  const { record } = store.createDelegation({
    delegation_id: 'cancelled', binding_id, signature: 'other-request', caller: original.caller,
    data: { ...original.data, deadline: undefined },
  })
  const after = restart()
  after.updateDelegation(record.delegation_id, record.version, { status: 'cancelled' })
  expect(await resume(confirmed, record.delegation_id, undefined, record))
    .toEqual({ action: 'fail', reply: { code: 'CANCELLED' } })
  expect(after.turns(record.delegation_id)).toEqual([])
  expect(after.delegation(record.delegation_id)?.status).toBe('cancelled')
})

it.for(['queued', 'previously blocked'])('resumes only the unsent reviewer after a crash (%s)', { timeout: 15_000 },
  async (status, t) => {
    const { store, root, file, env } = await exitedProcess(t, 'required')
    const row = store.delegation(delegation_id)!
    expect(row).toMatchObject({ writer: true, status: 'queued', data: { owner: 'reviewer' } })
    if (status === 'previously blocked') {
      store.updateDelegation(delegation_id, row.version, {
        status: 'recovering', data: { ...row.data, next_action: 'reconcile', error: { code: 'RECOVERY_REQUIRED' } },
      })
    }
    const config = await ConfigManager.open(file, { env })
    let dispatched!: (wake: Wake) => void
    const next = new Promise<Wake>(resolve => { dispatched = resolve })
    const engine = new Engine({ config, store, dispatcher: { dispatch: dispatched } })
    t.onTestFinished(async () => { await engine.close(); config.close() })
    expect(store.turns(delegation_id)).toMatchObject([{ role: 'developer', revoked: true }])
    const request = { action: 'resume', delegation_id } as const
    await expect(engine.north(sibling, 'delegate_turn', request)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    const resumed = engine.north(caller, 'delegate_turn', request)
    const wake = await Promise.race([next, resumed]) as Wake
    expect(wake).toMatchObject({ delegation_id, role: 'reviewer', deadline: row.data.deadline })
    expect(wake.binding_id).not.toBe(row.binding_id)
    const { executor, turn_id } = wake
    expect(await engine.south(executor, 'claim_turn', { turn_id })).toMatchObject({
      mode: 'readonly', role: 'reviewer', review_paths: ['app.ts'],
    })
    await engine.south(executor, 'batch_read', { turn_id, items: [{ path: 'app.ts' }] })
    await engine.south(executor, 'submit_turn', {
      turn_id, action: 'deliver', operation_id: 'approve', body: 'Verified.',
      review: { verdict: 'APPROVE', findings: [] },
    })
    const done = await resumed
    expect(done).toMatchObject({
      status: 'completed', delivery: { body: 'Candidate.' }, review: { approved: true, source: 'reviewer' },
    })
    expect(await engine.north(caller, 'delegate_turn', request)).toEqual(done)
    expect(store.turns(delegation_id).map(turn => turn.role)).toEqual(['developer', 'reviewer'])
    expect(store.delegation(delegation_id)?.writer).toBe(false)
    expect(await readFile(join(root, 'runs.log'), 'utf8')).toBe('checked')
  })

it.for(['candidate', 'worktree', 'issued ticket'])('withholds queued review on contradictory %s evidence',
  { timeout: 15_000 }, async (conflict, t) => {
    const { store, root, file, env } = await exitedProcess(t, 'required')
    const row = store.delegation(delegation_id)!
    const candidate = row.data.candidate!
    if (conflict === 'candidate') {
      const result = { ...candidate.result, body: 'Another report.' }
      store.updateDelegation(delegation_id, row.version, {
        data: { ...row.data, candidate: { ...candidate, result, delivery: receipt(result, result.body) } },
      })
    } else if (conflict === 'worktree') {
      await writeFile(join(root, 'app.ts'), 'modified')
    } else {
      const { binding_id } = store.bind({ tree_id: row.tree_id, identity: 'prior-reviewer' })
      const { record } = store.issueTurn({
        delegation_id, role: 'reviewer', expires_at: row.data.deadline!, data: { binding_id, executor_hash: 'old' },
      })
      store.revokeTurn(record.stage_id)
    }
    const config = await ConfigManager.open(file, { env })
    const dispatch = vi.fn(() => { throw Error('unexpected redispatch') })
    const engine = new Engine({ config, store, dispatcher: { dispatch } })
    t.onTestFinished(async () => { await engine.close(); config.close() })
    const result = await engine.north(caller, 'delegate_turn', { action: 'resume', delegation_id })
    expect(result).toMatchObject({ status: 'recovering', next_action: 'reconcile' })
    expect(dispatch).not.toHaveBeenCalled()
    expect(store.delegation(delegation_id)?.writer).toBe(true)
  })

it('can retire an expired native grant on restart only after the VM journal is clear',async t=>{
  const {store,restart,ticket,resume}=await fixture(t)
  const row=store.delegation(delegation_id)!
  store.updateDelegation(delegation_id,row.version,{data:{...row.data,deadline:Date.now()-100}})
  store.updateTurn(ticket.record.stage_id,ticket.record.version,{data:{...ticket.record.data,native_delivery:true}})
  const after=restart()
  const decision=await resume({dispatch: confirmed.dispatch})
  expect(decision).toEqual({action:'fail',reply:{code:'TIMEOUT'}})
  expect(after.turn(ticket.turn_id)).toBeUndefined()
})

it('a native receipt cannot clear a pending command after a restart',async t=>{
  const {store,restart,ticket,resume}=await fixture(t)
  store.updateTurn(ticket.record.stage_id,ticket.record.version,{data:{...ticket.record.data,native_delivery:true}})
  store.beginOperation({delegation_id,stage_id:ticket.record.stage_id,operation_id:'unknown-process',kind:'scoped_exec',signature:'run'})
  const after=restart()
  expect(await resume({dispatch:confirmed.dispatch})).toEqual({action:'reconcile'})
  expect(after.delegation(delegation_id)?.writer).toBe(true)
})
