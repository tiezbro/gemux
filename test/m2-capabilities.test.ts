import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, type TestContext } from 'vitest'
import { parseConfig } from '../src/config/schema.js'
import { Turn, type TurnContext } from '../src/core/turn.js'
import { outputs } from '../src/mcp/outputs.js'

const ticket = { turn_id: 'turn_' + 'f'.repeat(32) }
const verify = { ...ticket, operation_id: 'check', action: 'verify' } as const
const run = { ...ticket, operation_id: 'active', preset: 'probe' }

async function stage(t: TestContext, options: Partial<TurnContext> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'capabilities-'))
  t.onTestFinished(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'value.ts')
  await writeFile(file, 'const value = 1\n')
  await writeFile(join(root, 'gate.cjs'), `
    if (!require('node:fs').readFileSync('value.ts', 'utf8').includes('2')) {
      console.error('value.ts(1,15): error TS2322: incorrect value')
      process.exitCode = 1
    }
  `)
  const workspace = parseConfig({
    server: { mcp_secret: 'a'.repeat(64), admin_token: 'b'.repeat(32) },
    upstream_agents: [], workspaces: { example: {
      root, trusted: true, allowed_write_globs: ['*.ts'],
      presets: {
        gate: { cmd: process.execPath, args: ['gate.cjs'], usage: ['verify'], kind: 'typecheck' },
        probe: { cmd: process.execPath, args: ['-e', 'process.exit(0)'], usage: ['quick', 'manual'] },
      },
      gatekeeper: { verify_presets: ['gate'] },
    } },
  }).workspaces.example
  const context: TurnContext = {
    delegation_id: 'example', role: 'developer', mode: 'patch', workspace,
    deadline: Date.now() + 30000, prompt: 'Update the value',
    progress: { plan: { version: 1, steps: [{ id: 'edit', description: 'Update', paths: ['value.ts'] }] } },
    signal: new AbortController().signal, authorize() {}, record() {}, save() {},
    ...options,
  }
  const turn = new Turn(context)
  const edit = async () => {
    const { reply } = await turn.call('batch_read', { ...ticket, items: [{ path: 'value.ts' }] })
    const expected_sha256 = (reply.items as { sha256: string }[])[0].sha256
    return {
      ...ticket, operation_id: 'edit', plan_version: 1, step_id: 'edit',
      edits: [{ path: 'value.ts', old_str: '1', new_str: '2', expected_sha256 }],
    }
  }
  return { turn, context, file, edit }
}

it('lets the fixed checker validate edits without granting manual or quick commands', async t => {
  const { turn, edit, file } = await stage(t, { execution: { active: false, verify: true } })
  const { reply } = await turn.call('claim_turn', ticket)
  expect(reply).toMatchObject({
    allowed_write_globs: ['*.ts'], verify_presets: ['gate'],
    capabilities: {
      tools: expect.arrayContaining(['safe_patch']), submit_actions: expect.arrayContaining(['verify']),
      manual_presets: [], quick_presets: [],
    },
  })
  expect((reply.capabilities as { tools: string[] }).tools).not.toContain('scoped_exec')
  await expect(turn.call('scoped_exec', run)).rejects.toMatchObject({ code: 'EXEC_FORBIDDEN' })
  const patch = await edit()
  await expect(turn.call('safe_patch', { ...patch, verify: 'probe' }))
    .rejects.toMatchObject({ code: 'EXEC_FORBIDDEN' })
  expect(await readFile(file, 'utf8')).toBe('const value = 1\n')
  await turn.call('safe_patch', patch)
  expect(await turn.call('submit_turn', verify)).toMatchObject({ reply: { accepted: true, round: 1 } })
})

it('withholds edits and fixed checks if the runner lacks independent verification authority', async t => {
  const { turn, edit, file } = await stage(t, { execution: { active: true, verify: false } })
  const { reply } = await turn.call('claim_turn', ticket)
  expect(reply).toMatchObject({
    allowed_write_globs: [], verify_presets: [],
    capabilities: {
      tools: expect.not.arrayContaining(['safe_patch']),
      submit_actions: expect.not.arrayContaining(['verify']),
      quick_presets: [],
    },
  })
  await expect(turn.call('safe_patch', await edit())).rejects.toMatchObject({ code: 'VERIFICATION_UNAVAILABLE' })
  await expect(turn.call('submit_turn', verify)).rejects.toMatchObject({ code: 'VERIFICATION_UNAVAILABLE' })
  expect(await readFile(file, 'utf8')).toBe('const value = 1\n')
})

it('does not announce unavailable fixed checks or grant stale authorization when an entry disappears', async t => {
  const { turn, context, edit, file } = await stage(t)
  const gate = join(context.workspace.root, 'gate.cjs')
  const first = await turn.call('claim_turn', ticket)
  expect(first.reply).toMatchObject({
    capabilities: { manual_presets: ['probe'], quick_presets: ['probe'] }, verify_presets: ['gate'],
  })
  await rm(gate)
  const again = await turn.call('claim_turn', ticket)
  expect(again.reply).toMatchObject({
    capabilities: { tools: expect.not.arrayContaining(['safe_patch']), quick_presets: [] },
    allowed_write_globs: [], verify_presets: [],
  })
  await expect(turn.call('safe_patch', await edit())).rejects.toMatchObject({ code: 'VERIFICATION_UNAVAILABLE' })
  expect(await readFile(file, 'utf8')).toBe('const value = 1\n')
})

it('returns a code failure to the caller instead of asking an exec-only developer to edit', async t => {
  const { turn } = await stage(t, { mode: 'exec' })
  expect(await turn.call('claim_turn', ticket)).toMatchObject({
    reply: { allowed_write_globs: [], capabilities: { tools: expect.arrayContaining(['scoped_exec']) } },
  })
  expect(await turn.call('submit_turn', verify)).toMatchObject({
    event: 'handoff', reply: {
      accepted: false, repairable: false, next_action: 'handoff', remaining: 3,
      verification_errors: [{ file: 'value.ts', category: 'code' }],
    },
  })
})

it('will not suggest self-repair outside the write scope even with retry budget remaining', async t => {
  const { context } = await stage(t, { progress: {} })
  context.workspace.allowed_write_globs = ['another.ts']
  const turn = new Turn(context)
  await turn.call('claim_turn', ticket)
  expect(await turn.call('submit_turn', verify)).toMatchObject({
    event: 'handoff', reply: { accepted: false, repairable: false, next_action: 'handoff', remaining: 3 },
  })
})

it('limits a repair to cited writable files without granting a quick-command side path', async t => {
  let progress: TurnContext['progress'] = {}
  const { context, turn, edit } = await stage(t, { save(value) { progress = value } })
  await turn.call('claim_turn', ticket)
  await turn.call('safe_patch', await edit())
  await turn.call('submit_turn', verify)
  const findings = ['value.ts', 'gate.cjs'].map(path => ({ path, severity: 'BLOCKER' as const, description: 'Fix' }))
  const repair = new Turn({ ...context, role: 'repair', findings, progress })
  const { reply } = await repair.call('claim_turn', ticket)
  expect(reply).toMatchObject({
    allowed_write_globs: [], allowed_write_paths: ['value.ts'],
    capabilities: { tools: expect.arrayContaining(['safe_patch']), manual_presets: [], quick_presets: [] },
  })
  expect((reply.capabilities as { tools: string[] }).tools).not.toContain('rollback_turn')
  const { reply: read } = await repair.call('batch_read', { ...ticket, items: [{ path: 'value.ts' }] })
  const expected_sha256 = (read.items as { sha256: string }[])[0].sha256
  await expect(repair.call('safe_patch', {
    ...ticket, operation_id: 'repair', step_id: 'edit', plan_version: 1, verify: 'probe',
    edits: [{ path: 'value.ts', old_str: '2', new_str: '3', expected_sha256 }],
  })).rejects.toMatchObject({ code: 'EXEC_FORBIDDEN' })
})

it('advertises only approved target parameters on the wire and rechecks the active grant on use', async t => {
  const execution = { active: true, verify: true }
  const { context, turn } = await stage(t, { execution })
  context.workspace.presets.probe.targets = { files: ['value.ts', '.env.private', 'missing.ts', '@0/item'] }
  const { reply } = await turn.call('claim_turn', ticket)
  expect(outputs.claim_turn.parse(reply)).toMatchObject({
    capabilities: { manual_targets: { probe: { files: ['value.ts'] } } },
  })
  expect(outputs.claim_turn.safeParse({ ...reply, capabilities: 'unrestricted' }).success).toBe(false)
  execution.active = false
  await expect(turn.call('scoped_exec', run)).rejects.toMatchObject({ code: 'EXEC_FORBIDDEN' })
  expect(await turn.call('claim_turn', ticket)).toMatchObject({
    reply: { capabilities: { manual_targets: {}, manual_presets: [], quick_presets: [] } },
  })
})

it('retains the write receipt when active execution is revoked between commit and quick check', async t => {
  const execution = { active: true, verify: true }
  const { turn, edit } = await stage(t, { execution, record() { execution.active = false } })
  await turn.call('claim_turn', ticket)
  expect(await turn.call('safe_patch', { ...await edit(), verify: 'probe' })).toMatchObject({
    reply: { changed: ['value.ts'], quick: { started: false, reason: 'EXEC_FORBIDDEN' } },
  })
  expect(await turn.call('submit_turn', verify)).toMatchObject({ reply: { accepted: true } })
})

it('does not repeat stale self-repair instructions after the fixed checker loses authority', async t => {
  const execution = { active: false, verify: true }
  const { turn } = await stage(t, { execution, progress: {} })
  await turn.call('claim_turn', ticket)
  expect(await turn.call('submit_turn', verify)).toMatchObject({
    reply: { repairable: true, next_action: 'repair' },
  })
  execution.verify = false
  expect(await turn.call('claim_turn', ticket)).toMatchObject({
    reply: {
      allowed_write_globs: [], capabilities: { verification: 'unavailable' },
      verification: { repairable: false, next_action: 'handoff', round: 1 },
    },
  })
})
