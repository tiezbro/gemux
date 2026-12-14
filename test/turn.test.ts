import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, type TestContext } from 'vitest'
import { parseConfig } from '../src/config/schema.js'
import { Turn, type Progress, type TurnContext } from '../src/core/turn.js'

const ticket = { turn_id: 'turn_' + 'a'.repeat(32) }
const read = { ...ticket, items: [{ path: 'source.ts' }] }
const deliver = { ...ticket, operation_id: 'report', action: 'deliver', body: 'Read the source.' } as const

async function fixture(t: TestContext, options: Partial<TurnContext> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'turn-'))
  t.onTestFinished(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'source.ts'), 'const n = 1\n')
  const workspace = parseConfig({
    server: { mcp_secret: 'a'.repeat(64), admin_token: 'b'.repeat(32) },
    upstream_agents: [], workspaces: { example: {
      root, trusted: true, allowed_write_globs: ['**'],
      presets: {
        gate: { cmd: process.execPath, args: ['gate.cjs'], usage: ['verify'], kind: 'typecheck' },
        quick: { cmd: process.execPath, args: ['-e', 'process.exit(1)'], usage: ['quick', 'manual'] },
      },
      gatekeeper: { verify_presets: ['gate'] },
    } },
  }).workspaces.example
  let saved: Progress = {}
  const context: TurnContext = {
    delegation_id: 'example', role: 'developer', mode: 'readonly', workspace,
    deadline: Date.now() + 30000, prompt: 'Read source', progress: {},
    signal: new AbortController().signal, authorize() {}, record() {},
    save(progress) { saved = structuredClone(progress) }, ...options,
  }
  return { turn: new Turn(context), context, root, progress: () => saved }
}

it('requires a real claim before reads and preserves the first snapshot across resume and refresh', async t => {
  const { turn, context, root } = await fixture(t, { context_files: ['source.ts'] })
  await expect(turn.call('batch_read', read)).rejects.toMatchObject({ code: 'CLAIM_REQUIRED' })
  await expect(turn.call('claim_turn', { ...ticket, view: 'snapshot' })).rejects.toMatchObject({ code: 'CLAIM_REQUIRED' })
  const { reply } = await turn.call('claim_turn', ticket)
  expect(reply).toMatchObject({
    prompt: 'Read source', mode: 'readonly', deadline: context.deadline,
    snapshot: { tree: ['source.ts'], excerpts: [{ text: 'const n = 1\n' }] },
  })
  await writeFile(join(root, 'other.ts'), 'new')
  const refreshed = await turn.call('claim_turn', { ...ticket, view: 'snapshot' })
  expect(refreshed.reply.snapshot).toMatchObject({ tree: ['other.ts', 'source.ts'] })
  expect((await turn.call('claim_turn', ticket)).reply.snapshot).toEqual(reply.snapshot)
  expect((await turn.call('batch_read', read)).reply.items).toMatchObject([{ text: 'const n = 1\n' }])
})

it('allows direct readonly delivery with redaction, but cannot claim a write or execute a preset', async t => {
  const { turn } = await fixture(t)
  await turn.call('claim_turn', ticket)
  await expect(turn.call('scoped_exec', { ...ticket, operation_id: 'run', preset: 'test' }))
    .rejects.toMatchObject({ code: 'FORBIDDEN' })
  const result = await turn.call('submit_turn', { ...deliver, body: 'password=synthetic' })
  expect(result).toMatchObject({
    event: 'deliver', reply: { source: 'redacted', body: 'password=<REDACTED:SECRET>', files_changed: [] },
  })
  expect(result.reply.version).toBe(await turn.version())
})

const step = { id: 'edit', description: 'Change the number', paths: ['source.ts'] }
const plan = { ...ticket, operation_id: 'plan', action: 'plan' as const, plan: { version: 1, steps: [step] } }
const verify = { ...ticket, operation_id: 'check', action: 'verify' as const }
const patch = (expected_sha256: string, old_str = '1', new_str = '2') => ({
  ...ticket, operation_id: 'edit', plan_version: 1, step_id: 'edit',
  edits: [{ path: 'source.ts', expected_sha256, old_str, new_str }],
})

async function hash(turn: Turn) {
  const { reply } = await turn.call('batch_read', read)
  return (reply.items as { sha256: string }[])[0].sha256
}

it('retains plan revisions, refuses cyclic dependencies and binds writes to a current step and path', async t => {
  const { turn, progress } = await fixture(t, { mode: 'patch' })
  await turn.call('claim_turn', ticket)
  const edit = patch(await hash(turn))
  await expect(turn.call('safe_patch', edit)).rejects.toMatchObject({ code: 'PLAN_REQUIRED' })
  await expect(turn.call('submit_turn', {
    ...plan, plan: { version: 1, steps: [{ ...step, depends_on: ['edit'] }] },
  })).rejects.toMatchObject({ code: 'INVALID_PLAN' })
  expect((await turn.call('submit_turn', plan)).reply).toMatchObject({ plan_version: 1, completed: [] })
  const update = { version: 2, steps: [
    step, { ...step, id: 'second', paths: ['second.ts'], depends_on: ['edit'] },
  ] }
  await turn.call('submit_turn', { ...plan, operation_id: 'revision', plan: update })
  expect(progress().history).toEqual([plan.plan])
  await expect(turn.call('safe_patch', edit)).rejects.toMatchObject({ code: 'STALE_PLAN' })
  const current = { ...edit, plan_version: 2 }
  await expect(turn.call('safe_patch', { ...current, step_id: 'second' })).rejects.toMatchObject({ code: 'DEPENDENCY_PENDING' })
  const other = { ...current, edits: [{ ...edit.edits[0], path: 'second.ts' }] }
  await expect(turn.call('safe_patch', other)).rejects.toMatchObject({ code: 'STEP_SCOPE' })
})

it('binds writes to the fixed suite and read evidence, even when the caller knows the short hash', async t => {
  const { root, turn, progress, context } = await fixture(t, { mode: 'patch' })
  await turn.call('claim_turn', ticket)
  await turn.call('submit_turn', plan)
  const edit = patch(await hash(turn))
  await expect(turn.call('safe_patch', edit)).rejects.toMatchObject({ code: 'VERIFICATION_UNAVAILABLE' })
  await writeFile(join(root, 'gate.cjs'), 'process.exit(0)')
  const takeover = new Turn({ ...context, role: 'upstream', progress: progress() })
  await takeover.call('claim_turn', ticket)
  await expect(takeover.call('safe_patch', edit)).rejects.toMatchObject({ code: 'CAS_CONFLICT' })
  expect(await readFile(join(root, 'source.ts'), 'utf8')).toBe('const n = 1\n')
  const result = await turn.call('safe_patch', edit)
  expect(result.reply).toMatchObject({ changed: ['source.ts'], snapshot_id: expect.any(String) })
  expect(progress()).toMatchObject({ applied: ['edit'], frozen: expect.any(String) })
  expect(await turn.changes()).toMatchObject([{ path: 'source.ts', before: 'const n = 1\n', after: 'const n = 2\n' }])
  expect(JSON.stringify(progress())).not.toContain('const n =')
})

async function development(t: TestContext, options: Partial<TurnContext> = {}, script = 'process.exit(0)') {
  const f = await fixture(t, { mode: 'patch', ...options })
  await writeFile(join(f.root, 'gate.cjs'), script)
  await f.turn.call('claim_turn', ticket)
  await f.turn.call('submit_turn', plan)
  await f.turn.call('safe_patch', patch(await hash(f.turn)))
  return f
}

const typecheck = `
  if (!require('node:fs').readFileSync('source.ts', 'utf8').includes('3')) {
    console.error('source.ts(1,11): error TS2322: incorrect value')
    process.exitCode = 1
  }
`

it('spends one round per checked version, lets the author fix a diagnosed error, then freezes for delivery', async t => {
  const statuses: string[] = []
  const { turn, progress } = await development(t, { status: s => statuses.push(s) }, typecheck)
  const failed = await turn.call('submit_turn', verify)
  expect(failed.reply).toMatchObject({ accepted: false, remaining: 3, round: 1, repairable: true })
  expect(failed.event).toBeUndefined()
  await expect(turn.call('submit_turn', deliver)).rejects.toMatchObject({ code: 'VERIFICATION_REQUIRED' })
  await expect(turn.call('submit_turn', { ...verify, operation_id: 'retry' })).resolves.toEqual(failed)
  await turn.call('safe_patch', { ...patch(await hash(turn), '2', '3'), operation_id: 'fix' })
  const passed = await turn.call('submit_turn', { ...verify, operation_id: 'fixed' })
  expect(passed.reply).toMatchObject({ accepted: true, round: 2, remaining: 2 })
  expect(passed.event).toBeUndefined()
  expect(progress()).toMatchObject({ verification: { accepted: true }, completed: ['edit'], version: passed.reply.version })
  expect(statuses.slice(-2)).toEqual(['verifying', 'running'])
  await expect(turn.call('safe_patch', patch(''))).rejects.toMatchObject({ code: 'DELIVERY_ONLY' })
  await expect(turn.call('submit_turn', deliver)).resolves.toMatchObject({
    event: 'deliver', reply: { version: passed.reply.version, files_changed: ['source.ts'], body: deliver.body },
  })
})

it('blocks unknown failures and hands back an exhausted code error only after preserving the final evidence', async t => {
  const environment = await development(t, {}, 'process.exit(2)')
  expect(await environment.turn.call('submit_turn', verify)).toMatchObject({
    event: 'blocked', reply: { accepted: false, verification_errors: [{ category: 'unknown' }] },
  })
  const { turn, context } = await fixture(t, { mode: 'patch' })
  context.workspace.gatekeeper.max_self_heal_retries = 0
  await writeFile(join(context.workspace.root, 'gate.cjs'), typecheck)
  await turn.call('claim_turn', ticket)
  await turn.call('submit_turn', plan)
  await turn.call('safe_patch', patch(await hash(turn)))
  expect(await turn.call('submit_turn', verify)).toMatchObject({
    event: 'handoff', reply: { accepted: false, remaining: 0, verification_errors: [{ category: 'code' }] },
  })
})

it('returns the precise question, a handoff with actual file evidence, or an explicit failure', async t => {
  const { turn } = await development(t)
  const input = { ...ticket, operation_id: 'end' }
  await expect(turn.call('submit_turn', { ...input, action: 'handoff', reason: 'Need local context' }))
    .resolves.toMatchObject({ event: 'handoff', reply: {
      reason: 'Need local context', plan: plan.plan, applied: ['edit'], files_changed: ['source.ts'],
    } })
  for (const action of ['clarify', 'fail'] as const) {
    const { turn: other } = await fixture(t)
    await other.call('claim_turn', ticket)
    const fields = action === 'clarify' ? { question: 'What format?' } : { reason: 'Unable to read' }
    expect(await other.call('submit_turn', { ...input, action, ...fields })).toMatchObject({ event: action, reply: fields })
  }
})

it('recovers only the interrupted verification operation, refusing to repeat a possibly running check', async t => {
  let durable: Progress = {}
  const { turn, context } = await development(t, {
    save(progress) {
      durable = JSON.parse(JSON.stringify(progress))
      if (progress.checkpoint?.started) throw new Error('restart')
    },
  })
  await expect(turn.call('submit_turn', verify)).rejects.toThrow('restart')
  const resumed = new Turn({ ...context, progress: durable, save() {} })
  await expect(resumed.resumeVerification('different')).rejects.toMatchObject({ code: 'OPERATION_CONFLICT' })
  expect(await resumed.resumeVerification(verify.operation_id)).toMatchObject({
    event: 'uncertain', reply: { accepted: false, cleanup_confirmed: false, next_action: 'reconcile', round: 1 },
  })
})

it('reuses a complete persisted checkpoint without repeating the check after restart', async t => {
  const script = "require('node:fs').appendFileSync('count.log','run')"
  const { turn, context, root, progress } = await development(t, {}, script)
  const result = await turn.call('submit_turn', verify)
  const resumed = new Turn({ ...context, progress: JSON.parse(JSON.stringify(progress())) })
  const recovered = await resumed.resumeVerification(verify.operation_id)
  expect(recovered.reply).toMatchObject({ version: result.reply.version, accepted: true, round: 1 })
  expect(await readFile(join(root, 'count.log'), 'utf8')).toBe('run')
})

it('keeps the patch receipt on quick check failure and leaves the fixed suite counter untouched', async t => {
  const { turn, root, progress } = await fixture(t, { mode: 'patch' })
  await writeFile(join(root, 'gate.cjs'), 'process.exit(0)')
  await turn.call('claim_turn', ticket)
  await turn.call('submit_turn', plan)
  const input = patch(await hash(turn))
  await expect(turn.call('safe_patch', { ...input, verify: 'gate' })).rejects.toMatchObject({ code: 'EXEC_FORBIDDEN' })
  expect(await readFile(join(root, 'source.ts'), 'utf8')).toBe('const n = 1\n')
  expect(await turn.call('safe_patch', { ...input, verify: 'quick' })).toMatchObject({
    reply: { changed: ['source.ts'], quick: { exit_code: 1, cleanup_confirmed: true } },
  })
  expect(await turn.call('scoped_exec', { ...ticket, operation_id: 'manual', preset: 'quick' }))
    .toMatchObject({ reply: { started: true, exit_code: 1 } })
  expect(progress().checkpoint).toBeUndefined()
  expect(await readFile(join(root, 'source.ts'), 'utf8')).toBe('const n = 2\n')
})

it('rebuilds step progress from committed receipts, including a lost rollback reply, without replaying writes', async t => {
  const { turn, context, progress } = await development(t)
  const after = progress()
  const snapshot_id = after.patches![0].snapshot_id
  const restarted = new Turn({ ...context, progress: { plan: plan.plan, frozen: after.frozen } })
  expect(await restarted.recover('edit', step.id)).toMatchObject({ snapshot_id, changed: ['source.ts'] })
  await restarted.recover('edit', step.id)
  expect(progress()).toMatchObject({ applied: [step.id], patches: [{ snapshot_id }] })
  await turn.call('rollback_turn', { ...ticket, operation_id: 'undo', snapshot_id })
  expect(progress()).toMatchObject({ applied: [], patches: [] })
  const resumed = new Turn({ ...context, progress: after })
  expect(await resumed.recover('undo')).toMatchObject({ changed: ['source.ts'], snapshot_ids: [snapshot_id] })
  expect(progress()).toMatchObject({ applied: [], patches: [] })
  expect(await resumed.changes()).toEqual([])
})

it('permits one replacement body, then falls back to verified file facts without repeating verification', async t => {
  const { turn } = await development(t)
  await turn.call('submit_turn', verify)
  expect(await turn.call('submit_turn', { ...deliver, files_changed: ['made-up.ts'] })).toMatchObject({
    reply: { accepted: false, next_action: 'supply_body', reason: 'FILES_MISMATCH', files_changed: ['source.ts'] },
  })
  const fallback = await turn.call('submit_turn', { ...deliver, operation_id: 'retry', body: '   ' })
  expect(fallback).toMatchObject({ event: 'deliver', reply: {
    source: 'facts', files_changed: ['source.ts'], diff_stat: { added: 1, deleted: 1 },
    body: expect.stringContaining('source.ts'),
  } })
  expect(JSON.stringify(fallback)).not.toContain('made-up')
})

const approval = { ...deliver, review: { verdict: 'APPROVE' as const, findings: [] } }

it('proves an explicit review from actual ranges and rejects contradictory findings or later drift', async t => {
  const { turn, root } = await fixture(t, { role: 'reviewer', review_paths: ['source.ts'] })
  await writeFile(join(root, 'source.ts'), 'one\ntwo\nthree\n')
  await writeFile(join(root, 'unrelated.ts'), 'hidden')
  expect((await turn.call('claim_turn', ticket)).reply.snapshot).toMatchObject({ tree: ['source.ts'] })
  await expect(turn.call('batch_read', { ...ticket, items: [{ path: 'unrelated.ts' }] }))
    .rejects.toMatchObject({ code: 'FORBIDDEN_PATH' })
  await expect(turn.call('safe_patch', patch(''))).rejects.toMatchObject({ code: 'FORBIDDEN' })
  await turn.call('batch_read', { ...ticket, items: [{ path: 'source.ts', end_line: 1 }] })
  await expect(turn.call('submit_turn', approval)).rejects.toMatchObject({
    code: 'REVIEW_INCOMPLETE', details: { missing: ['source.ts'] },
  })
  await turn.call('batch_read', { ...ticket, items: [{ path: 'source.ts', start_line: 2 }] })
  await expect(turn.call('submit_turn', { ...approval, review: {
    verdict: 'APPROVE', findings: [{ severity: 'BLOCKER', description: 'Unsafe' }],
  } })).rejects.toMatchObject({ code: 'REVIEW_CONFLICT' })
  expect(await turn.call('submit_turn', approval)).toMatchObject({
    event: 'deliver', reply: { review: approval.review, coverage: [{ path: 'source.ts', source: 'read' }] },
  })
  await writeFile(join(root, 'source.ts'), 'four')
  await expect(turn.call('submit_turn', approval)).rejects.toMatchObject({ code: 'REVIEW_STALE' })
})

it('counts a linked diff only after all pages and necessary context were delivered', async t => {
  const { turn: author, root, context } = await fixture(t, { mode: 'patch' })
  await writeFile(join(root, 'gate.cjs'), 'process.exit(0)')
  await author.call('claim_turn', ticket)
  await author.call('submit_turn', plan)
  const replacement = '3'.repeat(110000)
  await author.call('safe_patch', patch(await hash(author), '1', replacement))
  const review_changes = await author.changes()
  const turn = new Turn({ ...context, mode: 'readonly', role: 'reviewer', review_changes, review_paths: ['source.ts'] })
  await turn.call('claim_turn', ticket)
  const input = { ...ticket, view: 'turn' as const }
  const page = await turn.call('git_diff', input)
  expect(page.reply).toMatchObject({ incomplete: true, cursor: expect.any(String) })
  await expect(turn.call('submit_turn', approval)).rejects.toMatchObject({ code: 'REVIEW_INCOMPLETE' })
  let cursor = page.reply.cursor
  while (cursor) {
    const more = await turn.call('git_diff', { ...input, cursor: cursor as string })
    cursor = more.reply.cursor
  }
  expect((await turn.call('submit_turn', approval)).reply).toMatchObject({
    coverage: [{ path: 'source.ts', source: 'diff' }],
  })
})

it('limits search and outline to reviewer targets and does not treat either as full code evidence', async t => {
  const { turn, root } = await fixture(t, { role: 'reviewer', review_paths: ['source.ts'] })
  await writeFile(join(root, 'private.ts'), 'const n = 4')
  await turn.call('claim_turn', ticket)
  const { reply } = await turn.call('code_search', { ...ticket, pattern: 'const n' })
  expect(reply.matches).toMatchObject([{ path: 'source.ts' }])
  expect((await turn.call('code_outline', ticket)).reply.files).toMatchObject([{ path: 'source.ts' }])
  await expect(turn.call('submit_turn', approval)).rejects.toMatchObject({ code: 'REVIEW_INCOMPLETE' })
})

function repository(root: string) {
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: root, encoding: 'utf8', env: {
      PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    },
  }).trim()
  git('init', '-q')
  git('add', 'source.ts')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'initial')
  return git
}

it('rejects mixed staged and unstaged approval until both versions are in evidence, including index-only drift', async t => {
  const { turn, root } = await fixture(t, { role: 'reviewer', review_paths: ['source.ts'], review_current: true })
  const git = repository(root)
  const file = join(root, 'source.ts')
  await writeFile(file, 'const n = 2\n')
  git('add', 'source.ts')
  await writeFile(file, 'const n = 3\n')
  await turn.call('claim_turn', ticket)
  await turn.call('git_diff', { ...ticket, view: 'unstaged' })
  await expect(turn.call('submit_turn', approval)).rejects.toMatchObject({ code: 'REVIEW_INCOMPLETE' })
  await turn.call('git_diff', { ...ticket, view: 'staged' })
  await expect(turn.call('submit_turn', approval)).resolves.toMatchObject({ event: 'deliver' })
  await writeFile(file, 'const n = 4\n')
  git('add', 'source.ts')
  await writeFile(file, 'const n = 3\n')
  await expect(turn.call('submit_turn', approval)).rejects.toMatchObject({ code: 'REVIEW_STALE' })
})

it('reviews a pinned deletion only with the old diff, and an untracked target only with its text', async t => {
  const { context, root } = await fixture(t)
  const git = repository(root)
  await unlink(join(root, 'source.ts'))
  await writeFile(join(root, 'new.ts'), 'new text')
  const turn = new Turn({ ...context, role: 'reviewer', review_paths: ['source.ts', 'new.ts'],
    review_base: git('rev-parse', 'HEAD') })
  await turn.call('claim_turn', ticket)
  await turn.call('batch_read', { ...ticket, items: [{ path: 'new.ts' }] })
  await expect(turn.call('submit_turn', approval)).rejects.toMatchObject({
    code: 'REVIEW_INCOMPLETE', details: { missing: ['source.ts'] },
  })
  await turn.call('git_diff', { ...ticket, view: 'base' })
  expect((await turn.call('submit_turn', approval)).reply.coverage).toMatchObject([
    { path: 'new.ts', source: 'read' }, { path: 'source.ts', source: 'diff', sha256: null },
  ])
})

it('accepts the required hunk and context from a partial read while retaining explicit full-file checks', async t => {
  const { context, root } = await fixture(t)
  const original = Array.from({ length: 25 }, (_, i) => 'line ' + i).join('\n')
  await writeFile(join(root, 'source.ts'), original)
  const git = repository(root)
  await writeFile(join(root, 'source.ts'), original.replace('line 14', 'changed'))
  const turn = new Turn({ ...context, role: 'reviewer', review_paths: ['source.ts'], review_base: git('rev-parse', 'HEAD') })
  await turn.call('claim_turn', ticket)
  await turn.call('batch_read', { ...ticket, items: [{ path: 'source.ts', start_line: 12, end_line: 17 }] })
  await expect(turn.call('submit_turn', approval)).rejects.toMatchObject({ code: 'REVIEW_INCOMPLETE' })
  await turn.call('batch_read', { ...ticket, items: [{ path: 'source.ts', start_line: 18, end_line: 18 }] })
  await expect(turn.call('submit_turn', approval)).resolves.toMatchObject({ event: 'deliver' })
})

it('refuses to modify the fixed entry point even when the workspace allows its location', async t => {
  const { turn, root } = await fixture(t, { mode: 'patch' })
  await writeFile(join(root, 'gate.cjs'), 'process.exit(1)')
  await turn.call('claim_turn', ticket)
  const path = 'gate.cjs'
  await turn.call('submit_turn', { ...plan, plan: { version: 1, steps: [{ ...step, paths: [path] }] } })
  const { reply } = await turn.call('batch_read', { ...ticket, items: [{ path }] })
  const expected_sha256 = (reply.items as { sha256: string }[])[0].sha256
  await expect(turn.call('safe_patch', {
    ...patch(expected_sha256), edits: [{ path, expected_sha256, old_str: '1', new_str: '0' }],
  })).rejects.toMatchObject({ code: 'FORBIDDEN_PATH' })
  expect(await readFile(join(root, path), 'utf8')).toBe('process.exit(1)')
})

it('restricts a review correction to cited paths and repair retains the original verification count', async t => {
  const { turn, context, progress } = await development(t)
  await turn.call('submit_turn', verify)
  const findings = [{ path: 'source.ts', severity: 'BLOCKER' as const, description: 'Incorrect number' }]
  const repair = new Turn({ ...context, role: 'repair', findings, progress: progress() })
  await repair.call('claim_turn', ticket)
  await expect(repair.call('submit_turn', deliver)).rejects.toMatchObject({ code: 'VERIFICATION_REQUIRED' })
  await expect(repair.call('submit_turn', { ...verify, operation_id: 'still-old' }))
    .rejects.toMatchObject({ code: 'VERSION_UNCHANGED' })
  await expect(repair.call('rollback_turn', { ...ticket, operation_id: 'undo', scope: 'turn' }))
    .rejects.toMatchObject({ code: 'REPAIR_SCOPE' })
  const input = { ...patch(await hash(repair), '2', '3'), operation_id: 'repair' }
  await expect(repair.call('safe_patch', { ...input, edits: [{ ...input.edits[0], path: 'uncited.ts' }] }))
    .rejects.toMatchObject({ code: 'REPAIR_SCOPE' })
  await repair.call('safe_patch', input)
  const next = await repair.call('submit_turn', { ...verify, operation_id: 'recheck' })
  expect(next.reply).toMatchObject({ round: 2, remaining: 2, accepted: true })
})

it('starts an independent verification budget on handoff but preserves the exhausted developer record', async t => {
  const { context, turn, root, progress } = await fixture(t, { mode: 'patch' })
  context.workspace.gatekeeper.max_self_heal_retries = 0
  await writeFile(join(root, 'gate.cjs'), typecheck)
  await turn.call('claim_turn', ticket)
  await turn.call('submit_turn', plan)
  await turn.call('safe_patch', patch(await hash(turn)))
  expect((await turn.call('submit_turn', verify)).event).toBe('handoff')
  const owner = new Turn({ ...context, role: 'upstream', progress: progress() })
  await owner.call('claim_turn', ticket)
  await owner.call('safe_patch', { ...patch(await hash(owner), '2', '3'), operation_id: 'resolve' })
  const accepted = await owner.call('submit_turn', { ...verify, operation_id: 'local-check' })
  expect(accepted.reply).toMatchObject({ accepted: true, round: 1 })
  expect(progress().developer_checkpoint?.result).toMatchObject({ accepted: false, remaining: 0 })
})

it('records an already satisfied step on exact external bytes without claiming, snapshotting or rolling it back', async t => {
  const { turn, root, progress } = await fixture(t, { mode: 'patch' })
  await writeFile(join(root, 'gate.cjs'), 'process.exit(0)')
  await turn.call('claim_turn', ticket)
  await turn.call('submit_turn', plan)
  const stale = patch(await hash(turn))
  await writeFile(join(root, 'source.ts'), 'const n = 2\n')
  await expect(turn.call('safe_patch', stale)).rejects.toMatchObject({
    code: 'CAS_CONFLICT', details: { committed: false, next_action: 'already_satisfied' },
  })
  expect(progress().satisfied).toMatchObject([{ step_id: 'edit', path: 'source.ts' }])
  expect(await turn.changes()).toEqual([])
  await expect(turn.call('rollback_turn', { ...ticket, operation_id: 'undo', scope: 'turn' }))
    .rejects.toMatchObject({ code: 'ROLLBACK_CONFLICT' })
  expect(await readFile(join(root, 'source.ts'), 'utf8')).toBe('const n = 2\n')
  expect((await turn.call('submit_turn', verify)).reply.accepted).toBe(true)
  expect(progress().completed).toEqual(['edit'])
  expect((await turn.call('submit_turn', deliver)).reply).toMatchObject({
    files_changed: [], satisfied: [{ path: 'source.ts' }],
  })
})

async function conflict(t: TestContext, peer: string) {
  const f = await fixture(t, { mode: 'patch' })
  const filename = join(f.root, 'source.ts')
  await writeFile(filename, '// Example\nconst n = 1\n')
  await writeFile(join(f.root, 'gate.cjs'), 'process.exit(0)')
  await f.turn.call('claim_turn', ticket)
  const steps = [
    step,
    { ...step, id: 'dependent', paths: ['derived.ts'], depends_on: [step.id] },
    { ...step, id: 'separate', paths: ['independent.ts'] },
  ]
  await f.turn.call('submit_turn', { ...plan, plan: { version: 1, steps } })
  const stale = patch(await hash(f.turn), 'const n = 1', 'const n = 2')
  await writeFile(filename, peer)
  return { ...f, stale, filename, steps }
}

it('allows a single fresh request after comment-only drift while preserving peer edits and attribution', async t => {
  const { turn, stale, filename } = await conflict(t, '// Updated explanation\nconst n = 1\n')
  await expect(turn.call('safe_patch', stale)).rejects.toMatchObject({
    code: 'CAS_CONFLICT', details: { next_action: 'retry_patch', committed: false },
  })
  expect(await readFile(filename, 'utf8')).toBe('// Updated explanation\nconst n = 1\n')
  const reread = await hash(turn)
  const fresh = { ...stale, operation_id: 'retry', edits: [{ ...stale.edits[0], expected_sha256: reread }] }
  await turn.call('safe_patch', fresh)
  expect(await turn.changes()).toMatchObject([{
    before: '// Updated explanation\nconst n = 1\n', after: '// Updated explanation\nconst n = 2\n',
  }])
})

it('keeps conflicting imports, blocks dependent work and permits a separately scoped step only', async t => {
  const peer = "import './initialization'\n// Example\nconst n = 1\n"
  const { turn, stale, filename, root } = await conflict(t, peer)
  await expect(turn.call('safe_patch', stale)).rejects.toMatchObject({
    code: 'CAS_CONFLICT', details: { next_action: 'reconcile' },
  })
  const create = (step_id: string, path: string) => ({
    ...ticket, operation_id: step_id, step_id, plan_version: 1,
    edits: [{ path, create: true, old_str: '', new_str: 'safe' }],
  })
  await expect(turn.call('safe_patch', create('dependent', 'derived.ts')))
    .rejects.toMatchObject({ code: 'STEP_CONFLICT' })
  await turn.call('safe_patch', create('separate', 'independent.ts'))
  expect(await readFile(join(root, 'independent.ts'), 'utf8')).toBe('safe')
  await expect(turn.call('submit_turn', verify)).rejects.toMatchObject({ code: 'STEP_CONFLICT' })
  expect(await readFile(filename, 'utf8')).toBe(peer)
})

it('allows one replan around a compatible addition and rejects replay, peer removal and a second replan', async t => {
  const peer = '// Example\nif (!enabled) return\nconst n = 1\n'
  const { turn, stale, filename, steps } = await conflict(t, peer)
  await expect(turn.call('safe_patch', stale)).rejects.toMatchObject({
    code: 'CAS_CONFLICT', details: { next_action: 'replan' },
  })
  const current = await hash(turn)
  const retry = { ...stale, operation_id: 'retry', edits: [{ ...stale.edits[0], expected_sha256: current }] }
  await expect(turn.call('safe_patch', retry)).rejects.toMatchObject({ code: 'STEP_CONFLICT' })
  const revision = { version: 2, steps: [
    { ...step, acceptance: 'Keep the early return, update only the number' }, ...steps.slice(1),
  ] }
  await turn.call('submit_turn', { ...plan, operation_id: 'revise', plan: revision })
  await expect(turn.call('submit_turn', { ...plan, operation_id: 'again', plan: { ...revision, version: 3 } }))
    .rejects.toMatchObject({ code: 'STEP_CONFLICT' })
  await expect(turn.call('safe_patch', retry)).rejects.toMatchObject({ code: 'STALE_PLAN' })
  const damage = { ...retry.edits[0], old_str: 'if (!enabled) return\n', new_str: '' }
  await expect(turn.call('safe_patch', { ...retry, plan_version: 2, edits: [damage] }))
    .rejects.toMatchObject({ code: 'STEP_CONFLICT' })
  await turn.call('safe_patch', { ...retry, operation_id: 'resolved', plan_version: 2 })
  expect(await readFile(filename, 'utf8')).toBe('// Example\nif (!enabled) return\nconst n = 2\n')
})

it('does not retry after a second drift even if the peer later restores the first comment', async t => {
  const first = '// Changed\nconst n = 1\n'
  const { turn, stale, filename } = await conflict(t, first)
  await expect(turn.call('safe_patch', stale)).rejects.toMatchObject({ code: 'CAS_CONFLICT' })
  const current = await hash(turn)
  const retry = { ...stale, operation_id: 'repeat', edits: [{ ...stale.edits[0], expected_sha256: current }] }
  await writeFile(filename, '// Another change\nconst n = 1\n')
  await expect(turn.call('safe_patch', retry)).rejects.toMatchObject({ code: 'CAS_CONFLICT', details: { next_action: 'reconcile' } })
  await writeFile(filename, first)
  await expect(turn.call('safe_patch', { ...retry, operation_id: 'again' })).rejects.toMatchObject({ code: 'STEP_CONFLICT' })
  expect(await readFile(filename, 'utf8')).toBe(first)
})

it('isolates the whole conflicting batch, even if the author resubmits only its untouched file', async t => {
  const { turn, root } = await fixture(t, { mode: 'patch' })
  await writeFile(join(root, 'gate.cjs'), 'process.exit(0)')
  await turn.call('claim_turn', ticket)
  await turn.call('submit_turn', { ...plan, plan: { version: 1, steps: [{ ...step, paths: ['source.ts', 'other.ts'] }] } })
  const stale = patch(await hash(turn))
  await writeFile(join(root, 'source.ts'), 'changed')
  const separate = { path: 'other.ts', create: true, old_str: '', new_str: 'ok' }
  await expect(turn.call('safe_patch', { ...stale, edits: [...stale.edits, separate] })).rejects.toMatchObject({ code: 'CAS_CONFLICT' })
  await expect(turn.call('safe_patch', { ...stale, operation_id: 'split', edits: [separate] })).rejects.toMatchObject({ code: 'STEP_CONFLICT' })
  await expect(readFile(join(root, 'other.ts'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('cannot verify an unfinished plan or drop its pending files or steps to get a successful report', async t => {
  const { turn, root } = await fixture(t, { mode: 'patch' })
  await writeFile(join(root, 'gate.cjs'), 'process.exit(0)')
  const steps = [
    { ...step, paths: ['source.ts', 'other.ts'] },
    { ...step, id: 'final', paths: ['final.ts'], depends_on: ['edit'] },
  ]
  await turn.call('claim_turn', ticket)
  await turn.call('submit_turn', { ...plan, plan: { version: 1, steps } })
  await turn.call('safe_patch', patch(await hash(turn)))
  expect((await turn.call('claim_turn', ticket)).reply.applied).toEqual([])
  await expect(turn.call('submit_turn', { ...plan, plan: { version: 2, steps: [step] } }))
    .rejects.toMatchObject({ code: 'PLAN_SCOPE' })
  const create = (step_id: string, path: string) => ({
    ...ticket, operation_id: step_id, step_id, plan_version: 1,
    edits: [{ path, create: true, old_str: '', new_str: 'ok' }],
  })
  await expect(turn.call('safe_patch', create('final', 'final.ts'))).rejects.toMatchObject({ code: 'DEPENDENCY_PENDING' })
  await turn.call('safe_patch', { ...create('edit', 'other.ts'), operation_id: 'second-file' })
  await expect(turn.call('submit_turn', verify)).rejects.toMatchObject({
    code: 'PLAN_INCOMPLETE', details: { missing: ['final'] },
  })
  await expect(turn.call('submit_turn', deliver)).rejects.toMatchObject({ code: 'VERIFICATION_REQUIRED' })
  await turn.call('safe_patch', create('final', 'final.ts'))
  expect((await turn.call('submit_turn', { ...verify, operation_id: 'ready' })).reply.accepted).toBe(true)
})

it('does not offer a second automatic repair if the reviewed correction fails a fixed check', async t => {
  const { turn, context, progress } = await development(t, {}, typecheck.replace("includes('3')", "includes('2')"))
  await turn.call('submit_turn', verify)
  const findings = [{ path: 'source.ts', severity: 'BLOCKER' as const, description: 'Use a different value' }]
  const repair = new Turn({ ...context, role: 'repair', findings, progress: progress() })
  await repair.call('claim_turn', ticket)
  await repair.call('safe_patch', { ...patch(await hash(repair), '2', '3'), operation_id: 'repair' })
  const failed = await repair.call('submit_turn', { ...verify, operation_id: 'recheck' })
  expect(failed).toMatchObject({ event: 'blocked', reply: { accepted: false, round: 2, repairable: false } })
})

it('protects a peer replacing an already committed file even if the developer reads it again', async t => {
  const { turn, root } = await development(t)
  const path = join(root, 'source.ts')
  await writeFile(path, 'const n = 5\n')
  const current = await hash(turn)
  await expect(turn.call('safe_patch', { ...patch(current, '5', '6'), operation_id: 'again' }))
    .rejects.toMatchObject({ code: 'STEP_CONFLICT' })
  expect(await readFile(path, 'utf8')).toBe('const n = 5\n')
})
