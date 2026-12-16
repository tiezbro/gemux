import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, statSync, rmSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, onTestFinished, test } from 'vitest'
import { load } from '../src/config/file.js'
import { networkPlan } from '../src/hosts/setup.js'

const script = fileURLToPath(new URL('../scripts/cli.mjs', import.meta.url))
const release = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

function run(args: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx', script, ...args], {
    env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 20_000,
  })
}

test('prints just the package version without requiring a private configuration', () => {
  for (const flag of ['--version', '-v']) {
    const result = run([flag])
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe(release)
  }
}, 45_000)

test('advertises read-only network planning separately from installation and rejects mixed actions', () => {
  const help = run(['--help'])
  expect(help.status).toBe(0)
  for (const option of ['--agent omp|hermes', '--private-origin', '--network-plan', '8792', '8787']) {
    expect(help.stdout).toContain(option)
  }
  for (const args of [['--network-plan', '--env-file', devNull], ['--network-plan', '--self-test']]) {
    const result = run(args)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('INVALID_REQUEST')
  }
}, 65_000)

test('self-test runs a disposable read-only delegation without user config, a browser or a model', () => {
  const result = run(['--self-test'])
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('Read-only delegation passed over both MCP endpoints. SQLite WAL integrity verified.')
  expect(result.stdout).toContain('synthetic executor')
  expect(result.stdout).not.toContain('/mcp/')
}, 25_000)

test('initializes a private install outside the project and preserves its credentials on retry', t => {
  const base = mkdtempSync(join(tmpdir(), 'gemux-init-'))
  t.onTestFinished(() => rmSync(base,{recursive:true,force:true}))
  const project = join(base,'source')
  const home = join(base,'private')
  mkdirSync(project)
  const args = ['--init', home, '--project', project, '--public-origin', 'https://gateway.example.org']
  const first = run(args)
  expect(first.status).toBe(0)
  const config = readFileSync(join(home,'gemux.yaml'),'utf8')
  const secrets = readFileSync(join(home,'credentials.env'),'utf8')
  expect(config).toContain('gateway.example.org')
  expect(statSync(join(home,'state')).mode & 0o777).toBe(0o700)
  expect(statSync(join(home,'credentials.env')).mode & 0o777).toBe(0o600)
  expect(first.stdout + config).not.toMatch(/[a-f0-9]{64}/)
  expect(run(args).status).toBe(0)
  expect(readFileSync(join(home,'credentials.env'),'utf8')).toBe(secrets)
  expect(run(['--init',join(project,'private'),'--project',project]).status).not.toBe(0)
},30000)

test.each(['omp', 'hermes'])('initializes only the selected %s host grant and rejects conflicting retries', async id => {
  const base = mkdtempSync(join(tmpdir(), 'gemux-init-'))
  onTestFinished(() => rmSync(base, { recursive: true, force: true }))
  const project = join(base, 'source')
  const home = join(base, 'private')
  mkdirSync(project)
  const args = ['--init', home, '--project', project, '--agent']
  const first = run([...args, id])
  expect(first.status).toBe(0)
  const configPath = join(home, 'gemux.yaml')
  const envFile = join(home, 'credentials.env')
  const { config, source } = await load(configPath, { envFile, env: {} })
  const credentials = readFileSync(envFile, 'utf8')
  const actors = config.upstream_agents
  expect(config.server).toMatchObject({ default_delegation: 'auto', delegation: 'auto' })
  expect(actors.every(a => a.delegation === 'auto')).toBe(true)
  expect(config.workspaces.project.delegation).toBe('auto')
  expect(actors.filter(a => a.policy_source === 'host').map(a => a.id)).toEqual([id])
  expect(actors.filter(a => a.policy_source === 'config').map(a => a.id)).toEqual(['pi','codex','claude','antigravity'])
  const actor = actors.find(a => a.id === id)!
  expect(actor).toMatchObject({ type: 'native', adapter: id === 'omp' ? 'pi' : 'stdio', delegation: 'auto', workspaces: ['project'] })
  expect(source).toContain('${GEMUX_' + id.toUpperCase() + '}')
  expect(first.stdout + first.stderr + source).not.toMatch(/[a-f0-9]{64}/)
  expect(run([...args, id]).status).toBe(0)
  const other = run([...args, id === 'omp' ? 'hermes' : 'omp'])
  expect(other.status).not.toBe(0)
  expect(other.stderr).toContain('AGENT_NOT_REGISTERED')
  expect(readFileSync(configPath, 'utf8')).toBe(source)
  expect(readFileSync(envFile, 'utf8')).toBe(credentials)
}, 65_000)

test('keeps private Serve and public tool origins separate and refuses to repoint an installed host', t => {
  const base = mkdtempSync(join(tmpdir(), 'gemux-init-'))
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }))
  const project = join(base, 'source')
  const home = join(base, 'private')
  mkdirSync(project)
  const publicSite = 'https://example.test-only.ts.net'
  const privateSite = publicSite + ':8443'
  const args = ['--init', home, '--project', project, '--public-origin', publicSite, '--private-origin']
  const invalid = run([...args, privateSite + '/private-data'])
  expect(invalid.status).toBe(1)
  expect(invalid.stderr).toContain('INVALID_PRIVATE_ORIGIN')
  expect(invalid.stderr).not.toContain('private-data')
  expect(existsSync(home)).toBe(false)
  expect(run([...args, privateSite]).status).toBe(0)
  const config = readFileSync(join(home, 'gemux.yaml'), 'utf8')
  expect(config).toContain('private_origin: ' + privateSite)
  expect(config).toContain('public_origin: ' + publicSite)
  expect(config).not.toContain('policy_source: host')
  const conflict = run([...args, 'https://other.test-only.ts.net:8443'])
  expect(conflict.status).toBe(1)
  expect(conflict.stderr).toContain('PRIVATE_ORIGIN_CONFLICT')
  expect(readFileSync(join(home, 'gemux.yaml'), 'utf8')).toBe(config)
}, 65_000)

test('plans private and public listeners without credentials, preserving custom HTTPS and nondefault tool ports', async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'gemux-plan-')))
  t.onTestFinished(() => rmSync(base, { recursive: true, force: true }))
  const bin = join(base, 'tailscale')
  writeFileSync(bin, `#!/bin/sh
case "$*" in
  "status --json") echo '{"Version":"1.90.2","BackendState":"Running","Self":{"DNSName":"dev.tail.ts.net."}}';;
  "serve status --json") echo '{}';;
  *) exit 1;;
esac
`, { mode: 0o700 })
  const configPath = join(base, 'gemux.yaml')
  const envFile = join(base, 'credentials.env')
  const before = await networkPlan({}, [bin])
  expect(before).toMatchObject({ privateOrigin: 'https://dev.tail.ts.net:8443', publicOrigin: 'https://dev.tail.ts.net' })
  expect(before.commands.join(' ')).toContain('127.0.0.1:8792')
  expect(before.commands.join(' ')).toContain('127.0.0.1:8787')
  const config = {
    server: { mcp_secret: '${PLAN_PUBLIC}', admin_token: '${PLAN_ADMIN}', public_host: '127.0.0.1', public_port: 8800 },
    workspaces: {}, upstream_agents: [],
  }
  writeFileSync(envFile, 'PLAN_PUBLIC=' + 'd'.repeat(64) + '\nPLAN_ADMIN=' + 'e'.repeat(36))
  const plan = async (bridge: object) => {
    writeFileSync(configPath, JSON.stringify({ ...config, bridge: { port: 8791, ...bridge } }))
    return networkPlan({ configPath, envFile }, [bin])
  }
  const local = await plan({})
  expect(local.serve).toBe('skip')
  expect(local.commands.join(' ')).toContain('127.0.0.1:8800')
  expect(JSON.stringify(local)).not.toMatch(/[de]{32}|\/mcp\//)
  const custom = await plan({ public_origin: 'https://tools.example.org' })
  expect(custom).toMatchObject({ funnel: 'skip', commands: [] })
  expect(custom.publicOrigin).toBeUndefined()
  await expect(plan({ private_origin: 'https://other.tail.ts.net:8443' })).rejects.toMatchObject({ code: 'PRIVATE_ORIGIN_CONFLICT' })
})

test('keeps managed setup separate from explicit, state-bound Tailscale changes', () => {
  const help = run(['--help'])
  expect(help.stdout).toContain('--setup DIR')
  expect(help.stdout).toContain('--network-apply')
  for (const args of [
    ['--network-apply','both'],
    ['--network-apply','public','--config','test','--state-dir','test','--network-plan'],
    ['--network-apply','all','--config','test','--state-dir','test'],
    ['--setup','test','--init','test','--project','test','--agent','omp'],
    ['--setup','test','--project','test','--agent','omp','--apply','unverified'],
  ]) {
    const result = run(args)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('INVALID_REQUEST')
  }
}, 30_000)
