import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, vi, type TestContext } from 'vitest'
import type { Wake } from '../../src/browser/dispatcher.js'
import { ConfigManager } from '../../src/config/manager.js'
import { Engine, type JobData, type TurnData } from '../../src/core/engine.js'
import type { Actor, NorthInputs, SouthInputs } from '../../src/mcp/contracts.js'
import { Store } from '../../src/store/repositories.js'

export const caller: Actor = {
  agent: 'host', controller: 'parent', parent: 'parent', caller: 'child',
  session_id: 'conversation', workspace: 'example',
}
export const parent = { ...caller, caller: 'parent', parent: undefined }
export const sibling = { ...caller, caller: 'sibling' }

export const change = {
  mode: 'patch', delegation_id: 'update', prompt: 'Set the default value.',
  plan: { version: 1, steps: [{ id: 'default', description: 'Set the value', paths: ['value.txt'] }] },
} satisfies NorthInputs['delegate_turn']

export async function fixture(t: TestContext, review: 'off' | 'advisory' | 'required' = 'off') {
  const dir = await mkdtemp(join(tmpdir(), 'delegation-'))
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'work')
  await mkdir(root)
  const write = (path: string, content: string) => writeFile(join(root, path), content)
  const read = (path: string) => readFile(join(root, path), 'utf8')
  await write('value.txt', 'value=initial\nunits=items\n')
  await write('other.txt', 'untouched\n')
  await write('check.cjs', `
    const fs = require('node:fs')
    const value = fs.readFileSync('value.txt', 'utf8').split('\\n')[0]
    fs.appendFileSync('../checks', value + '\\n')
    const report = { run_id: process.env.GEMUX_RUN_ID, passed: 1, failed: 0, skipped: 0 }
    try {
      require('node:assert').match(value, /^value=(done|fixed)$/)
    } catch (error) {
      process.exitCode = 1
      report.passed = 0
      report.failed = 1
      report.assertions = [{ file: 'value.txt', line: 1, column: 7, message: error.message }]
    }
    console.log(JSON.stringify(report))
  `)
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    ...args,
  ], { cwd: root, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })
  git('init', '-q', '-b', 'main')
  git('add', '.')
  git('commit', '-q', '--no-gpg-sign', '-m', 'Record initial values')
  const file = join(dir, 'example.yaml')
  await writeFile(file, JSON.stringify({
    server: { mcp_secret: '${SOUTH}', admin_token: '${ADMIN}' },
    upstream_agents: [{ id: 'host', token: '${HOST}', workspaces: ['example'] }],
    workspaces: { example: {
      root, review, trusted: true, allowed_write_globs: ['*.txt'],
      gatekeeper: { verify_presets: ['check'] },
      presets: { check: { cmd: process.execPath, args: ['check.cjs'], kind: 'test', usage: ['verify'] } },
    } },
  }))
  const env = { SOUTH: 'a'.repeat(64), ADMIN: 'b'.repeat(32), HOST: 'c'.repeat(32) }
  const config = await ConfigManager.open(file, { env })
  const store = new Store<JobData, TurnData>(join(dir, 'state'))
  const calls: Wake[] = []
  const disconnects = new Map<Wake, () => void>()
  const stopped: Wake[] = []
  const unconfirmed = new Set<Wake>()
  const engine = new Engine({ config, store, capacity: 1, dispatcher: {
    dispatch(wake) {
      calls.push(wake)
      return new Promise<void>((_, reject) => {
        disconnects.set(wake, () => reject(new Error('Connection lost')))
      })
    },
    stop(wake) { stopped.push(wake) },
    async probe(wake) {
      if (unconfirmed.has(wake)) return 'unknown'
      return stopped.includes(wake) ? 'stopped' : 'active'
    },
  } })
  t.onTestFinished(async () => {
    await engine.close()
    store.close()
    config.close()
  })
  const delegate = (input: NorthInputs['delegate_turn']) => engine.north(caller, 'delegate_turn', input)
  async function next(role: Wake['role'], index = 0) {
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(index), { timeout: 3000, interval: 10 })
    const wake = calls[index]
    expect(wake.role).toBe(role)
    return wake
  }
  function south<N extends keyof SouthInputs>(wake: Wake, name: N, args: Omit<SouthInputs[N], 'turn_id'>) {
    return engine.south(wake.executor, name, { ...args, turn_id: wake.turn_id } as SouthInputs[N])
  }
  const takeover = <N extends keyof SouthInputs>(id: string, name: N, args: Omit<SouthInputs[N], 'turn_id'>) =>
    engine.takeover(caller, id, name, args)
  async function edit(owner: Wake | string, old_str: string, new_str: string, path = 'value.txt') {
    const input = { items: [{ path }] }
    const reply = typeof owner === 'string'
      ? await takeover(owner, 'batch_read', input)
      : await south(owner, 'batch_read', input)
    const text = await read(path)
    const expected_sha256 = 'sha256:' + createHash('sha256').update(text).digest('hex').slice(0, 16)
    expect(reply).toMatchObject({ items: [{ path, text, sha256: expected_sha256 }] })
    return { path, old_str, new_str, expected_sha256 }
  }
  const disconnect = (wake: Wake) => disconnects.get(wake)!()
  async function develop(wake: Wake, from = 'initial', to = 'done', operation_id = 'update') {
    const edits = [await edit(wake, from, to)]
    const patch = { operation_id, step_id: 'default', plan_version: 1, edits }
    expect(await south(wake, 'safe_patch', patch)).toMatchObject({ changed: ['value.txt'] })
    const verification = await south(wake, 'submit_turn', { action: 'verify', operation_id: 'verify-' + operation_id })
    expect(verification).toMatchObject({ accepted: true, version: expect.stringMatching(/^[a-f0-9]{64}$/) })
    return (verification as { version: string }).version
  }
  const checks = () => readFile(join(dir, 'checks'), 'utf8')
  return { engine, config, file, store, calls, stopped, unconfirmed, disconnect, delegate, next, south, takeover, edit, develop, read, write, checks }
}
