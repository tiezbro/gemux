import { cp, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, type TestContext } from 'vitest'
import { parseConfig } from '../src/config/schema.js'
import { Verifier } from '../src/gatekeeper/verifier.js'
import { Executor } from '../src/sandbox/executor.js'
import { PathGuard } from '../src/sandbox/path-guard.js'
import { probeRunner } from '../src/sandbox/runner.js'

async function fixture(t: TestContext, script: string) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'runner-')))
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'project')
  await mkdir(root)
  await writeFile(join(root, 'package.json'), '{"type":"commonjs"}')
  await writeFile(join(root, 'gate.cjs'), script)
  const { workspaces: { w } } = parseConfig({
    server: { mcp_secret: 'a'.repeat(64), admin_token: 'b'.repeat(32) }, upstream_agents: [],
    workspaces: { w: {
      root, trusted: true, forbidden_paths: ['private/**'], allowed_write_globs: ['app.js'],
      presets: { run: { cmd: process.execPath, args: ['gate.cjs'], usage: ['manual', 'quick', 'verify'] } },
      gatekeeper: { verify_presets: ['run'] },
    } },
  })
  const workspace = { ...w, worktree_only: true }
  const guard = new PathGuard(root, workspace)
  return { dir, root, workspace, guard }
}

const request = { mode: 'exec', usage: 'manual', preset: 'run' } as const

async function isolated(t: TestContext, script: string) {
  const f = await fixture(t, script)
  const status = await probeRunner()
  if (!status.available && !process.env.GEMUX_REQUIRE_RUNNER) {
    expect(status.reason).toMatch(/^RUNNER_/)
    await expect(new Executor(f.guard, f.workspace, undefined, status).run(request))
      .rejects.toMatchObject({ code: 'RUNNER_UNAVAILABLE' })
    return
  }
  expect(status).toMatchObject({ available: true, backend: process.platform === 'darwin' ? 'seatbelt' : 'landlock' })
  return { ...f, executor: new Executor(f.guard, f.workspace, undefined, status) }
}

it('rejects a real tree before patching or spawning if isolation was omitted or refused', async t => {
  const { root, workspace, guard } = await fixture(t, "require('fs').writeFileSync('unexpected', 'ran')")
  for (const runner of [undefined, { available: false, reason: 'RUNNER_UNAVAILABLE' }]) {
    const executor = new Executor(guard, workspace, undefined, runner)
    await expect(new Verifier(executor).freeze()).rejects.toMatchObject({ code: 'VERIFICATION_UNAVAILABLE' })
    await expect(executor.run(request)).rejects.toMatchObject({ code: 'RUNNER_UNAVAILABLE' })
  }
  await expect(readFile(join(root, 'unexpected'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('runs a real node preset with dirty source, denies protected files and writes, then removes its scratch', async t => {
  const f = await isolated(t, `
    const fs = require("node:fs")
    const path = require("node:path")
    const scratch = require("node:os").tmpdir()
    const run = fn => { try { fn(); return true } catch { return false } }
    const forbidden = ['.git/config', '.env', 'private/value', 'nested/value', 'link', 'copy', '../private']
    fs.writeFileSync(path.join(scratch, 'result'), 'test')
    console.log(JSON.stringify({
      cwd: process.cwd(),
      source: fs.readFileSync('app.js', 'utf8'),
      reads: forbidden.filter(p => run(() => fs.readFileSync(p))),
      writes: ['app.js', 'out', '../outside'].filter(p => run(() => fs.writeFileSync(p, 'changed'))),
      scratch,
    }))
  `)
  if (!f) return
  const { root, dir, executor } = f
  await mkdir(join(root, 'private'))
  await mkdir(join(root, '.git'))
  await mkdir(join(root, 'nested/.git'), { recursive: true })
  for (const path of ['.env', '.git/config', 'private/value', 'nested/value', '../private']) {
    await writeFile(join(root, path), 'synthetic')
  }
  await symlink('../private', join(root, 'link'))
  await link(join(dir, 'private'), join(root, 'copy'))
  await writeFile(join(root, 'app.js'), 'dirty')
  const result = await executor.run(request)
  expect(result, result.output).toMatchObject({ started: true, reason: 'exit', exit_code: 0, cleanup_confirmed: true })
  const output = JSON.parse(result.output)
  expect(output).toMatchObject({ cwd: root, source: 'dirty', reads: [], writes: [] })
  await expect(readFile(join(output.scratch, 'result'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(join(root, 'app.js'), 'utf8')).toBe('dirty')
})

it('supports node workers and keeps permitted child processes confined', async t => {
  const f = await isolated(t, `
    const { Worker } = require('node:worker_threads')
    const { spawnSync } = require('node:child_process')
    const probe = "try { require('node:fs').readFileSync('../private'); process.exit(9) } catch {}"
    const child = () => {
      const result = spawnSync(process.execPath, ['-e', probe], { stdio: 'ignore' })
      return result.error?.code ?? result.status
    }
    new Worker("require('node:worker_threads').parentPort.postMessage(42)", { eval: true })
      .once('message', n => console.log(JSON.stringify({ n, child: child() })))
  `)
  if (!f) return
  await writeFile(join(f.dir, 'private'), 'synthetic')
  const result = await f.executor.run(request)
  expect(result, result.output).toMatchObject({ exit_code: 0, cleanup_confirmed: true })
  expect(JSON.parse(result.output)).toEqual({
    n: 42, child: process.platform === 'linux' ? 0 : 'EPERM',
  })
})

it('denies network listeners and keeps host login context out of the command', async t => {
  const f = await isolated(t, `
    const server = require('node:net').createServer()
    const report = status => console.log(JSON.stringify({
      status, privateHome: process.env.HOME === process.env.TMPDIR,
      clean: !process.env.SSH_AUTH_SOCK && !process.env.NODE_OPTIONS && !process.env.USER,
    }))
    server.once('error', e => report(e.code))
    server.listen(0, '127.0.0.1', () => { server.close(); report('listening') })
  `)
  if (!f) return
  const result = await f.executor.run(request)
  expect(result, result.output).toMatchObject({ exit_code: 0, cleanup_confirmed: true })
  expect(JSON.parse(result.output)).toMatchObject({ status: expect.stringMatching(/^E(PERM|ACCES)$/), privateHome: true, clean: true })
})

it('drains a would-be detached descendant even when it closes every pipe', async t => {
  const f = await isolated(t, `
    try {
      const child = require('node:child_process').spawn(process.execPath,
        ['-e', 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 3000)'],
        { stdio: 'ignore', detached: true })
      child.on('error', e => console.log(e.code))
      child.on('spawn', () => setTimeout(() => console.log(child.pid), 200))
      child.unref()
    } catch (error) { console.log(error.code) }
  `)
  if (!f) return
  const result = await f.executor.run(request)
  expect(result, result.output).toMatchObject({ exit_code: 0, cleanup_confirmed: true })
  const detail = result.output.trim()
  if (detail === 'EPERM') return
  expect(process.platform).toBe('linux')
  expect(detail).toMatch(/^\d+$/)
  expect(() => process.kill(Number(detail), 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
})

it('refuses a fixed executable that traverses out of its authorized root before the first write', async t => {
  const f = await isolated(t, 'process.exit(0)')
  if (!f) return
  await symlink(process.execPath, join(f.dir, 'outside-node'))
  f.workspace.presets.run.cmd = '../outside-node'
  await expect(new Verifier(f.executor).freeze()).rejects.toMatchObject({ code: 'VERIFICATION_UNAVAILABLE' })
})

it('returns a safe quick-check receipt if the authorized executable disappears before launch', async t => {
  const f = await isolated(t, 'process.exit(0)')
  if (!f) return
  f.workspace.presets.run.cmd = './absent'
  const result = await f.executor.run({ ...request, usage: 'quick', mode: 'patch' })
  expect(result).toMatchObject({
    started: false, reason: 'spawn_error', output: 'RUNNER_PROGRAM_UNAVAILABLE', cleanup_confirmed: true,
  })
})

it('exposes unavailable commands independently without probing project code', async t => {
  const f = await isolated(t, "require('node:fs').writeFileSync('unexpected', 'ran')")
  if (!f) return
  const { presets } = f.workspace
  presets.missing = { ...presets.run, cmd: './uninstalled' }
  if (process.platform === 'darwin') presets.npm = { ...presets.run, cmd: 'npm', args: ['run', 'check'] }
  const status = await probeRunner(f.workspace)
  expect(status.available).toBe(true)
  expect(status.blocked?.missing).toBe('RUNNER_PROGRAM_UNAVAILABLE')
  expect(status.blocked?.run).toBeUndefined()
  if (process.platform === 'darwin') expect(status.blocked?.npm).toBe('RUNNER_FORK_UNAVAILABLE')
  await expect(readFile(join(f.root, 'unexpected'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('does not infer active execution from patch-only verification authority', async t => {
  const f = await isolated(t, 'console.log("fixed")')
  if (!f) return
  f.workspace.modes = ['patch']
  for (const usage of ['manual', 'quick'] as const) {
    await expect(f.executor.run({ ...request, mode: 'patch', usage })).rejects.toMatchObject({ code: 'EXEC_FORBIDDEN' })
  }
  await expect(f.executor.run({ ...request, mode: 'patch', usage: 'verify' })).resolves.toMatchObject({ exit_code: 0 })
})

it('binds a real test run to its version, reuses it and accepts a repair on a fresh challenge', async t => {
  const f = await isolated(t, `
    const ok = require('./app.js') === 42
    const assertions = ok ? [] : [{ file: 'app.js', line: 1, column: 1, message: 'Expected 42' }]
    console.log(JSON.stringify({
      run_id: process.env.GEMUX_RUN_ID, passed: Number(ok), failed: assertions.length, skipped: 0, assertions,
    }))
    if (!ok) process.exitCode = 1
  `)
  if (!f) return
  const { workspace, root, executor } = f
  workspace.presets.run.kind = 'test'
  workspace.presets.run.usage = ['verify']
  const gate = new Verifier(executor)
  const source = join(root, 'app.js')
  await writeFile(source, 'module.exports = 41')
  await expect(executor.run(request)).rejects.toMatchObject({ code: 'EXEC_FORBIDDEN' })
  const input = {
    delegation_id: 'one', mode: 'patch' as const, frozen: await gate.freeze(), deadline: Date.now() + 15000,
  }
  const first = await gate.verify({ ...input, operation_id: 'initial' })
  expect(first, first.checks[0].execution?.output).toMatchObject({
    accepted: false, round: 1, remaining: 3, next_action: 'repair', cleanup_confirmed: true,
    verification_errors: [{ category: 'code', code: 'ASSERTION_FAILED', file: 'app.js' }],
  })
  expect(await gate.verify({ ...input, operation_id: 'again' })).toEqual(first)
  await writeFile(source, 'module.exports = 42')
  const fixed = await gate.verify({ ...input, operation_id: 'fixed' })
  expect(fixed).toMatchObject({ accepted: true, round: 2, remaining: 2, cleanup_confirmed: true })
  expect(fixed.checks[0].execution?.run_id).not.toBe(first.checks[0].execution?.run_id)
  await writeFile(join(root, 'gate.cjs'), 'process.exit(0)')
  await expect(gate.verify({ ...input, operation_id: 'forged' })).rejects.toMatchObject({ code: 'VERIFICATION_CHANGED' })
})

it('cleans up a hung preset under the upstream deadline without losing the timeout reason', async t => {
  const f = await isolated(t, `
    process.on('SIGTERM', () => {})
    setTimeout(() => {}, 8000)
  `)
  if (!f) return
  const result = await f.executor.run({ ...request, upstream_deadline: Date.now() + 650 })
  expect(result).toMatchObject({ reason: 'timeout', cleanup_confirmed: true, started: true })
})

it('honors cancellation and confirms the process has actually disappeared', async t => {
  const f = await isolated(t, `
    console.log(process.pid)
    process.on('SIGTERM', () => {})
    setTimeout(() => {}, 8000)
  `)
  if (!f) return
  const result = await f.executor.run({ ...request, signal: AbortSignal.timeout(800) })
  expect(result).toMatchObject({ reason: 'cancelled', cleanup_confirmed: true, started: true })
  expect(result.output.trim()).toMatch(/^\d+$/)
  expect(() => process.kill(Number(result.output), 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
})

if (process.platform === 'linux' && process.env.GEMUX_TEST_TOOLCHAINS) {
  for (const cmd of ['npm', 'pnpm']) it(`runs ${cmd} scripts without granting subprocesses extra access`, async t => {
    const f = await isolated(t, `
      const fs = require('node:fs')
      const assert = require('node:assert/strict')
      assert.equal(fs.readFileSync('app.js', 'utf8'), 'dirty')
      assert.throws(() => fs.readFileSync('../private'))
      assert.throws(() => fs.writeFileSync('app.js', 'changed'))
      console.log('isolated check passed')
    `)
    if (!f) return
    await writeFile(join(f.dir, 'private'), 'synthetic')
    await writeFile(join(f.root, 'package.json'), JSON.stringify({
      name: 'synthetic', version: '1.0.0', packageManager: 'pnpm@10.34.10',
      scripts: { check: 'fixture-check' },
    }))
    if (cmd === 'pnpm') await writeFile(join(f.root, 'pnpm-workspace.yaml'), 'packages: ["."]\n')
    const modules = join(f.root, 'node_modules')
    await mkdir(join(modules, '.bin'), { recursive: true })
    await mkdir(join(modules, 'synthetic'))
    await writeFile(join(modules, 'synthetic/check.cjs'),
      '#!/usr/bin/env node\nrequire("../../gate.cjs")', { mode: 0o755 })
    await symlink('../synthetic/check.cjs', join(modules, '.bin/fixture-check'))
    await writeFile(join(f.root, 'app.js'), 'dirty')
    Object.assign(f.workspace.presets.run, { cmd, args: ['run', 'check'] })
    const verifier = new Verifier(f.executor)
    const frozen = await verifier.freeze()
    const verified = await verifier.verify({
      mode: 'patch', delegation_id: cmd, operation_id: 'gate', frozen, deadline: Date.now() + 15000,
    })
    const result = verified.checks[0].execution!
    expect(result, result.output).toMatchObject({ exit_code: 0, cleanup_confirmed: true })
    expect(result.output).toContain('isolated check passed')
    expect(verified.accepted).toBe(true)
    await writeFile(join(f.root, 'package.json'), '{"scripts":{"check":"exit 0"}}')
    await expect(verifier.version(frozen)).rejects.toMatchObject({ code: 'VERIFICATION_CHANGED' })
    if (cmd === 'pnpm' && process.env.GEMUX_TEST_TOOLCHAINS === 'corepack') {
      await expect(verifier.freeze()).rejects.toMatchObject({ code: 'VERIFICATION_UNAVAILABLE' })
    }
  })
}

if (process.platform === 'linux' && process.env.GEMUX_TEST_PYTEST_DIR) {
  it('runs python3 -m pytest with a local offline test installation and no project writes', async t => {
    const f = await isolated(t, '')
    if (!f) return
    await cp(process.env.GEMUX_TEST_PYTEST_DIR!, f.root, { recursive: true })
    await writeFile(join(f.dir, 'private'), 'synthetic')
    await writeFile(join(f.root, 'app.py'), 'answer = 42')
    await writeFile(join(f.root, 'test_app.py'), `
from pathlib import Path
import app, pytest
def test_value():
    assert app.answer == 42
    with pytest.raises(PermissionError):
        Path('../private').read_text()
    with pytest.raises(PermissionError):
        Path('app.py').write_text('tamper')
`)
    Object.assign(f.workspace.presets.run, { cmd: 'python3', args: ['-m', 'pytest', '-p', 'no:cacheprovider', '-q'] })
    const result = await f.executor.run(request)
    expect(result, result.output).toMatchObject({ exit_code: 0, cleanup_confirmed: true })
    expect(result.output).toContain('1 passed')
  }, 15000)
}
