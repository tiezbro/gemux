// A data-only regression. Neither model can change the evaluator or run a command.
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const scenarios = ['direct', 'handoff', 'interrupted', 'conflict']
export const paths = ['cases.json', 'parser.json']
export const digest = text => createHash('sha256').update(text).digest('hex')
export const short = text => digest(text).slice(0, 16)
export const randomId = () => randomBytes(12).toString('hex')

function evaluate(input, files) {
  const invalid = file => ({ passed: 0, assertions: [{ file, line: 1, column: 1, message: 'Invalid fixture format' }] })
  const [sample, policy] = paths.map(path => files[path])
  const account = input.split(':')[0]
  if (sample !== JSON.stringify({ input, expected: account }) && sample !== JSON.stringify({ input, expected: null })) {
    return invalid(paths[0])
  }
  if (policy !== '{"deviceSuffix":"keep"}' && policy !== '{"deviceSuffix":"drop_decimal"}') return invalid(paths[1])
  const rule = JSON.parse(policy).deviceSuffix
  const examples = [
    ['eve@chat.invalid', 'eve'], ['eve:non@chat.invalid', 'eve:non'], ['j:1@other.invalid', 'j:1'],
    ['x:17', 'x:17'], [':42@chat.invalid', ':42'], ['k:３@chat.invalid', 'k:３'], ['k:@chat.invalid', 'k:'],
    [input, account], ['j:1@chat.invalid', 'j'], ['p:0@chat.invalid', 'p'], ['x:003@chat.invalid', 'x'],
    ['j:52@chat.invalid', 'j'], ['user:7@chat.invalid', 'user'], ['user:12345@chat.invalid', 'user'],
  ]
  const assertions = []
  for (const [index, [value, want]] of examples.entries()) {
    const [user, domain] = value.split('@')
    const actual = rule === 'drop_decimal' && domain === 'chat.invalid' ? user.replace(/^(.+):[0-9]+$/, '$1') : user
    const noCase = value === input && JSON.parse(sample).expected !== want
    if (noCase || actual !== want) assertions.push({
      file: noCase ? paths[0] : paths[1], line: 1, column: 1,
      message: noCase ? 'Set the expected local identifier' : 'Unexpected identifier in example ' + (index + 1),
    })
  }
  return { passed: examples.length - assertions.length, assertions }
}

export async function prepareTree(dir, kind) {
  const blind = /^blind-[a-f]$/.test(kind)
  if (!blind && !scenarios.includes(kind)) throw new Error('Invalid fixture kind')
  const root = join(await realpath(dir), kind)
  await mkdir(root, { mode: 0o700 })
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: root, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    stdio: 'ignore', timeout: 5000,
  })
  git('init', '-q', '-b', 'main')
  const input = 'user' + randomBytes(4).toString('hex') + ':17@chat.invalid'
  const initial = blind ? { 'probe.txt': 'probe-' + randomId() } : {
    'cases.json': JSON.stringify({ input, expected: null }),
    'parser.json': JSON.stringify({ deviceSuffix: 'keep' }),
  }
  for (const [path, data] of Object.entries(initial)) await writeFile(join(root, path), data, { flag: 'wx', mode: 0o600 })
  git('add', '--', ...Object.keys(initial))
  git('-c', 'user.name=gemux', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm',
    'Keep this acceptance worktree independent of existing projects')
  const workspace = blind ? { root, modes: ['readonly'] } : {
    root, trusted: true, modes: ['readonly', 'patch'], allowed_write_globs: paths,
    presets: { fixture: { cmd: 'gemux:assert', kind: 'test', usage: ['verify'], min_tests: 14, inputs: paths } },
    gatekeeper: { enabled: true, verify_presets: ['fixture'], max_self_heal_retries: 3 },
  }
  return { root, kind, initial, workspace, check: files => evaluate(input, files) }
}
