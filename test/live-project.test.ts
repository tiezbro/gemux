import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi, type TestContext } from 'vitest'
import { parseConfig } from '../src/config/schema.js'
import { Turn } from '../src/core/turn.js'
import { sha256 } from '../src/sandbox/redactor.js'
import { Executor } from '../src/sandbox/executor.js'
import { PathGuard } from '../src/sandbox/path-guard.js'
import { probeRunner } from '../src/sandbox/runner.js'
import { Verifier } from '../src/gatekeeper/verifier.js'

const api = () => import(new URL('../scripts/acceptance/live-project.mjs', import.meta.url).href)
const openPi = vi.hoisted(() => vi.fn())
vi.mock('../scripts/acceptance/pi-host.mjs', () => ({ openPi }))

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'gemux-project-'))
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const { prepareProject } = await api()
  const tree = await prepareProject(dir)
  const config = parseConfig({
    server: { mcp_secret: 'a'.repeat(64), admin_token: 'c'.repeat(32) },
    upstream_agents: [], workspaces: { project: tree.workspace },
  })
  const workspace = { ...config.workspaces.project, worktree_only: true }
  const runner = await probeRunner(workspace)
  const executor = new Executor(new PathGuard(tree.root, workspace), workspace, undefined, runner)
  return { tree, workspace, runner, gate: new Verifier(executor), dir, prepareProject }
}

it('creates a fresh Git project whose actual fixed Node script requests and verifies a repair', async t => {
  const { tree, workspace, runner, gate, dir, prepareProject } = await fixture(t)
  expect(tree.kind).toBe('project')
  expect(tree.check).toBeUndefined()
  expect(workspace.allowed_write_globs).toEqual(['clamp.js'])
  expect(execFileSync('git', ['status', '--porcelain'], {
    cwd: tree.root, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  })).toBe('')
  await expect(prepareProject(dir)).rejects.toMatchObject({ code: 'EEXIST' })
  if (!runner.available && !process.env.GEMUX_REQUIRE_RUNNER) {
    await expect(gate.freeze()).rejects.toMatchObject({ code: 'VERIFICATION_UNAVAILABLE' })
    return
  }
  const file = join(tree.root, 'clamp.js')
  const base = await readFile(file, 'utf8')
  const input = { delegation_id: 'test', deadline: Date.now() + 15000, frozen: await gate.freeze(), mode: 'patch' as const }
  await writeFile(file, base.replace('return value;', 'return Math.max(0, value);'))
  const first = await gate.verify({ ...input, operation_id: 'first' })
  expect(first).toMatchObject({
    accepted: false, round: 1, next_action: 'repair', remaining: 3, cleanup_confirmed: true,
    checks: [{ tests: { passed: 3, failed: 1 }, execution: { exit_code: 1, started: true } }],
    verification_errors: [{ code: 'ASSERTION_FAILED', file: 'clamp.js' }],
  })
  const upper = /maximum (\d+)/.exec(first.verification_errors[0].reason)?.[1]
  expect(upper).toBeTruthy()
  await writeFile(file, base.replace('return value;', 'return Math.min(' + upper + ', Math.max(0, value));'))
  const second = await gate.verify({ ...input, operation_id: 'second' })
  expect(second).toMatchObject({
    accepted: true, round: 2, remaining: 2, cleanup_confirmed: true,
    checks: [{ tests: { passed: 4, failed: 0 }, execution: { exit_code: 0, started: true } }],
  })
  expect(first.version).not.toBe(second.version)
  expect(first.checks[0].execution?.run_id).not.toBe(second.checks[0].execution?.run_id)
})

it('accepts the complete native tool sequence offline and rejects any unapproved source before a patch', async t => {
  const { tree, workspace, runner } = await fixture(t)
  if (!runner.available && !process.env.GEMUX_REQUIRE_RUNNER) {
    expect(runner.reason).toMatch(/^RUNNER_/)
    return
  }
  const { exerciseProject } = await api()
  const observers = new Map()
  const actor = { delegation_id: 'synthetic-turn' }
  const records: Record<string, unknown>[] = []
  const body = 'Completed the synthetic exercise.'
  const receipt = {
    content: body,
    details: {
      status: 'completed', owner: 'developer', binding_id: 'synthetic-binding', delegation_id: actor.delegation_id,
      delivery: { body, source: 'original', sha256: sha256(body) },
    },
  }
  const dispose = vi.fn()
  openPi.mockImplementationOnce(async (_, __, options) => ({
    actor, owner: 'fake-owner', count: () => 0, dispose,
    async command(text: string) {
      if (text.startsWith('/gemux-resume ')) return receipt
      options.observe(actor)
      const observer = observers.get(actor.delegation_id)
      const turn = new Turn({
        delegation_id: actor.delegation_id, mode: 'patch', role: 'developer', prompt: text, workspace,
        deadline: Date.now() + 15000, progress: { plan: options.plan }, signal: new AbortController().signal,
        execution: { active: false, verify: true, runner }, authorize() {}, record() {}, save() {},
      })
      const wake = { ...actor, turn_id: 'turn_' + 'c'.repeat(32), stage_id: 'synthetic-stage' }
      const page = { pageId: 'synthetic-page', chatId: 'synthetic-chat', stage_id: wake.stage_id }
      observer.event({ ...page, kind: 'armed' })
      observer.event({ ...page, kind: 'confirmed' })
      const event = (tool: string, args: object) => ({ ...page, wake, tool, args: { ...args, turn_id: wake.turn_id } })
      const send = async (tool: Parameters<Turn['call']>[0], args: object) => {
        const req = event(tool, args)
        expect(observer.allow(req), tool).toBe(true)
        const { reply } = await turn.call(tool, req.args)
        await observer.tool({ ...req, result: { isError: false, structuredContent: reply } })
        return reply
      }
      await send('claim_turn', {})
      for (const step of ['floor', 'cap']) {
        const read = await send('batch_read', { items: [{ path: 'clamp.js' }] })
        const current = (read.items as { text: string; sha256: string }[])[0]
        const old_str = current.text.split('\n')[2]
        const new_str = step === 'floor' ? '  return Math.max(0, value);'
          : '  return Math.min(' + tree.upper + ', Math.max(0, value));'
        const edit = { path: 'clamp.js', expected_sha256: current.sha256, old_str, new_str }
        const patch = { step_id: step, plan_version: 1, operation_id: step, edits: [edit] }
        expect(observer.allow(event('safe_patch', { ...patch, edits: [{ ...edit, new_str: 'process.exit()' }] }))).toBe(false)
        await send('safe_patch', patch)
        await send('submit_turn', { action: 'verify', operation_id: step + '_check' })
      }
      await send('submit_turn', { action: 'deliver', operation_id: 'done', body })
      observer.event({ ...page, kind: 'retired' })
      return receipt
    },
  }))
  await exerciseProject({ observers, log: (e: Record<string, unknown>) => records.push(e) }, tree)
  expect(records).toContainEqual(expect.objectContaining({ event: 'scenario-receipts-matched', rounds: 2 }))
  expect(JSON.stringify(records)).not.toContain(body)
  expect(JSON.stringify(records)).not.toContain('synthetic-stage')
  expect(dispose).toHaveBeenCalledOnce()
})

it('refuses to evaluate arbitrary source even if a separate writer bypasses the tool input check', async t => {
  const { tree, runner, gate } = await fixture(t)
  if (!runner.available && !process.env.GEMUX_REQUIRE_RUNNER) {
    await expect(gate.freeze()).rejects.toMatchObject({ code: 'VERIFICATION_UNAVAILABLE' })
    return
  }
  const frozen = await gate.freeze()
  await writeFile(join(tree.root, 'clamp.js'), 'console.log("unexpected-evaluation"); export function clamp() {}')
  const result = await gate.verify({
    frozen, mode: 'patch', delegation_id: 'negative', operation_id: 'verify', deadline: Date.now() + 15000,
  })
  expect(result).toMatchObject({ accepted: false, repairable: false, next_action: 'handoff' })
  const output = result.checks[0].execution?.output
  expect(output).toContain('UNAPPROVED_PROJECT_SOURCE')
  expect(output).not.toContain('unexpected-evaluation')
})

it('records a safe first failure and disposes the synthetic session', async t => {
  const { tree } = await fixture(t)
  const { exerciseProject } = await api()
  const records: Record<string, unknown>[] = []
  const dispose = vi.fn()
  openPi.mockResolvedValueOnce({
    dispose,
    async command() { throw Object.assign(new Error('private text and local path'), { code: 'PAGE_LOGIN' }) },
  })
  await expect(exerciseProject({ observers: new Map(), log: (e: Record<string, unknown>) => records.push(e) }, tree))
    .rejects.toMatchObject({ code: 'PAGE_LOGIN' })
  expect(records).toContainEqual(expect.objectContaining({ event: 'project-failed', reason: 'PAGE_LOGIN', rounds: 0 }))
  expect(JSON.stringify(records)).not.toContain('private text')
  expect(dispose).toHaveBeenCalledOnce()
})
