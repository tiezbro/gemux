import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi, type TestContext } from 'vitest'
import { BridgeClient, type BridgeJob } from '../src/browser/bridge-client.js'
import { parseConfig } from '../src/config/schema.js'
import { startDaemon } from '../src/daemon.js'
import { Verifier } from '../src/gatekeeper/verifier.js'
import { createPiNorth } from '../src/hosts/pi-client.js'
import { Executor } from '../src/sandbox/executor.js'
import { Patcher } from '../src/sandbox/patcher.js'
import { PathGuard } from '../src/sandbox/path-guard.js'
import { sha256 } from '../src/sandbox/redactor.js'

const preset = 'worktree-check'
const job = { delegation_id: 'test', operation_id: 'verify', mode: 'patch' as const }

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gemux-worktree-check-')))
  t.onTestFinished(() => rm(root, { recursive: true, force: true }))
  const guard = new PathGuard(root, { worktree_only: true, allowed_write_globs: ['**/*'] })
  const patcher = new Patcher(guard, job)
  const executor = new Executor(guard, {
    trusted: true, worktree_only: true, modes: ['patch'],
    presets: { [preset]: { cmd: 'gemux:worktree-check', kind: 'check', usage: ['verify'], args: [], timeout_sec: 60 } },
    gatekeeper: { enabled: true, verify_presets: [preset], max_self_heal_retries: 3 },
  })
  const gate = new Verifier(executor, () => patcher.netChanges())
  const verify = async () => gate.verify({ ...job, frozen: await gate.freeze(), deadline: Date.now() + 5000 })
  return { root, patcher, executor, gate, verify }
}

it('checks only the delegation’s added lines and new files without counting them as business tests', async t => {
  const { root, patcher, verify } = await fixture(t)
  const path = 'source.txt'
  const before = 'untouched dirty line  \noriginal\n'
  await writeFile(join(root, path), before)
  await writeFile(join(root, 'unrelated.js'), '<<<<<<< not our work\n')
  await patcher.patch({ operation_id: 'modify', edits: [
    { path, old_str: 'original', new_str: 'revised', expected_sha256: 'sha256:' + sha256(before).slice(0, 16) },
    { path: 'new.md', create: true, old_str: '', new_str: 'hello\r\n' },
  ] }, { [path]: sha256(before) })
  const result = await verify()
  expect(result).toMatchObject({
    accepted: true, checks: [{ preset, status: 'passed', integrity: { files: 2, addedLines: 2 } }],
  })
  expect(result.checks[0].tests).toBeUndefined()
  expect(JSON.stringify(result)).not.toContain('revised')
})

it('rejects conflict markers, trailing whitespace, and an added blank line at EOF with real file locations', async t => {
  const { root, patcher, verify } = await fixture(t)
  const path = 'source.txt'
  const before = 'untouched dirty line  \noriginal\r\n'
  await writeFile(join(root, path), before)
  await patcher.patch({ operation_id: 'modify', edits: [
    { path, old_str: 'original', new_str: 'revised\t', expected_sha256: 'sha256:' + sha256(before).slice(0, 16) },
    { path: 'new.md', create: true, old_str: '', new_str: 'title\n<<<<<<< ours\nA\n=======\nB\n>>>>>>> theirs\n\n' },
  ] }, { [path]: sha256(before) })
  const result = await verify()
  expect(result).toMatchObject({ accepted: false, next_action: 'repair', checks: [{ status: 'failed' }] })
  expect(result.verification_errors).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: 'TRAILING_WHITESPACE', file: path, line: 2, category: 'code' }),
    expect.objectContaining({ code: 'CONFLICT_MARKER', file: 'new.md', line: 2 }),
    expect.objectContaining({ code: 'BLANK_LINE_AT_EOF', file: 'new.md', line: 7 }),
  ]))
  expect(result.verification_errors.some(e => e.line === 1)).toBe(false)
  expect(JSON.stringify(result)).not.toContain('revised')
})

it('freezes upstream-only programs and inputs without running them in the developer suite', async t => {
  const { root } = await fixture(t)
  await writeFile(join(root, 'device.js'), 'throw new Error("upstream only")')
  await writeFile(join(root, 'device.md'), 'read on device')
  const { workspaces: { project } } = parseConfig({
    server: { mcp_secret: 'a'.repeat(64), admin_token: 'b'.repeat(32) }, upstream_agents: [],
    workspaces: { project: {
      root, trusted: true, presets: {
        fixed: { cmd: process.execPath, args: ['-e', 'process.exit(0)'], usage: ['verify'], inputs: ['src/**'] },
        device: { cmd: process.execPath, args: ['--no-warnings', 'device.js'], usage: ['manual'],
          depends_on: ['fixed'], inputs: ['device.md'] },
      },
      gatekeeper: { verify_presets: ['fixed'], upstream_presets: ['device'] },
    } },
  })
  const guard = new PathGuard(root, project)
  const gate = new Verifier(new Executor(guard, project))
  const frozen = await gate.freeze()
  expect(gate.protectedPaths()).toContain('device.js')
  const outcome = await gate.verify({ ...job, frozen, deadline: Date.now() + 5000 })
  expect(outcome).toMatchObject({ accepted: true, checks: [{ preset: 'fixed' }] })
  await writeFile(join(root, 'device.md'), 'different content')
  expect(await gate.version(frozen)).not.toEqual(outcome.version)
  await writeFile(join(root, 'device.js'), 'process.exit(0)')
  await expect(gate.version(frozen)).rejects.toMatchObject({ code: 'VERIFICATION_CHANGED' })
})

it('requires a bound native journal, never spawning the built-in or overriding an explicit suite', async t => {
  const { executor, gate } = await fixture(t)
  await expect(new Verifier(executor).freeze()).rejects.toMatchObject({ code: 'VERIFICATION_UNAVAILABLE' })
  for (const usage of ['quick', 'verify', 'manual'] as const) {
    await expect(executor.run({ mode: 'patch', usage, preset })).rejects.toMatchObject({ code: 'EXEC_FORBIDDEN' })
  }
  executor.workspace.presets.business = { cmd: 'not-an-executable', args: [], usage: ['verify'], timeout_sec: 1 }
  executor.workspace.gatekeeper.verify_presets.push('business')
  await expect(gate.freeze()).rejects.toMatchObject({ code: 'VERIFICATION_UNAVAILABLE' })
  executor.workspace.gatekeeper.verify_presets.pop()
  executor.workspace.presets[preset].args = ['--not-allowed']
  await expect(gate.freeze()).rejects.toMatchObject({ code: 'VERIFICATION_UNAVAILABLE' })
})

it('checks new markdown files after a repair, ignores unrelated edits and rejects peer writes after verification', async t => {
  const { root, patcher, gate, verify } = await fixture(t)
  const path = 'README.md'
  const initial = 'line \n'
  await patcher.patch({ operation_id: 'add', edits: [
    { path, create: true, old_str: '', new_str: initial },
  ] })
  const first = await verify()
  expect(first).toMatchObject({ accepted: false, repairable: true, round: 1 })
  await patcher.patch({ operation_id: 'edit', edits: [
    { path, old_str: initial, new_str: 'line\n', expected_sha256: 'sha256:' + sha256(initial).slice(0, 16) },
  ] }, { [path]: sha256(initial) })
  const frozen = await gate.freeze()
  const second = await gate.verify({ ...job, operation_id: 'recheck', frozen, deadline: Date.now() + 5000 })
  expect(second).toMatchObject({ accepted: true, round: 2, checks: [{ integrity: { files: 1, addedLines: 1 } }] })
  expect(second.version).not.toBe(first.version)
  await writeFile(join(root, 'other.py'), 'unrelated')
  expect(await gate.version(frozen)).toBe(second.version)
  await writeFile(join(root, path), 'peer changed it\n')
  await expect(gate.version(frozen)).rejects.toMatchObject({ code: 'VERIFICATION_CHANGED' })
})

it('delivers a patch via the native host grant on an unregistered Git checkout, without granting execution', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'gemux-host-route-')))
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const cwd = join(dir, 'repo')
  await mkdir(cwd)
  execFileSync('git', ['init', '-q', '-b', 'main'], {
    cwd, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  })
  const configPath = join(dir, 'settings.yaml')
  const config = JSON.stringify({
    server: { mcp_secret: '${SOUTH}', admin_token: '${ADMIN}' },
    upstream_agents: [{ id: 'omp', type: 'native', adapter: 'pi', policy_source: 'host',
      token: '${OMP}', delegation: 'auto', workspaces: [] }],
    workspaces: {},
  })
  await writeFile(configPath, config)
  const env = { SOUTH: 'a'.repeat(64), ADMIN: 'b'.repeat(32), OMP: 'c'.repeat(32) }
  const bridge = { token: 'd'.repeat(64), port: 0 }
  const daemon = await startDaemon({ configPath, stateDir: join(dir, 'state'), env, bridge, testLoopback: true })
  t.onTestFinished(() => daemon.close())
  const browser = new BridgeClient({ token: bridge.token, url: daemon.bridge!.url! })
  expect(await browser.poll()).toBeNull()
  const host = createPiNorth({ agent: 'omp', token: env.OMP, testLoopbackUrl: daemon.northUrl })
  const path = 'new.md'
  const actor = { agent: 'omp', cwd, session_id: 'session', caller: 'test', delegation_id: 'task' }
  const pending = host.north({ ...actor, trigger: 'auto', modes: ['readonly', 'patch'] }, 'delegate_turn', {
    delegation_id: 'task', prompt: 'Create a note.', plan: {
      version: 1, steps: [{ id: 'add', paths: [path], description: 'Add a note' }],
    },
  })
  let active: BridgeJob | null
  await vi.waitFor(async () => expect(active = await browser.poll()).not.toBeNull(), { timeout: 3000, interval: 20 })
  const job = active!
  await browser.arm(job, 'page')
  await browser.confirm(job, 'page', 'chat')
  const signal = AbortSignal.timeout(5000)
  const { turn_id } = job
  const { engine } = daemon
  expect(await engine.nativeSouth('claim_turn', { turn_id }, signal)).toMatchObject({
    mode: 'patch', verify_presets: [preset], verification_scope: expect.stringMatching(/integrity only/),
    capabilities: { verification: 'ready', manual_presets: [], quick_presets: [] },
  })
  expect(await engine.nativeSouth('safe_patch', {
    turn_id, operation_id: 'add', plan_version: 1, step_id: 'add', edits: [
      { path, create: true, old_str: '', new_str: 'A new note.\n' },
    ],
  }, signal)).toMatchObject({ changed: [path] })
  expect(await engine.nativeSouth('submit_turn', {
    turn_id, action: 'verify', operation_id: 'verify',
  }, signal)).toMatchObject({ accepted: true, checks: [{ preset, integrity: { files: 1, addedLines: 1 } }] })
  await engine.nativeSouth('submit_turn', {
    turn_id, action: 'deliver', operation_id: 'deliver', body: 'Added a note.',
  }, signal)
  expect(await pending).toMatchObject({ status: 'completed', delivery: { body: 'Added a note.' } })
  expect(await readFile(join(cwd, path), 'utf8')).toBe('A new note.\n')
  expect(await readFile(configPath, 'utf8')).toBe(config)
})
