import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, onTestFinished, test } from 'vitest'
import { bootstrap } from '../src/hosts/bootstrap.js'
import { parseConfig } from '../src/config/schema.js'
import { applyHostChange, discoverHosts, previewHostChange } from '../src/hosts/onboard.js'

const adapters = ['examples/omp/gemux.js', 'examples/hermes/__init__.py',
  'examples/hermes/north.mjs', 'examples/hermes/plugin.yaml']

function fixture(platform: 'linux' | 'darwin') {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'gemux-service-')))
  onTestFinished(() => rmSync(base, { recursive: true, force: true }))
  const home = join(base, 'home')
  const state = join(base, 'state')
  const config = join(base, 'my config & 100% $name.yaml')
  const env = join(base, 'private.env')
  const source = join(base, 'package')
  const script = join(source, 'scripts', 'user-service.mjs')
  const unit = join(home, platform === 'linux'
    ? '.config/systemd/user/gemux.service' : 'Library/LaunchAgents/io.github.tiezbro.gemux.plist')
  for (const path of [home, state, dirname(script), join(source, 'dist')]) mkdirSync(path, { recursive: true })
  cpSync('scripts/user-service.mjs', script)
  for (const file of adapters) cpSync(file, join(source, file))
  writeFileSync(join(source, 'examples/hermes/.env'), 'not part of the adapter')
  writeFileSync(config, 'config')
  writeFileSync(join(source, 'gemux.example.yaml'), 'example')
  writeFileSync(env, 'PRIVATE=private-value', { mode: 0o600 })
  writeFileSync(join(state, 'record'), 'do not modify')
  const build = (version: string) => {
    writeFileSync(join(source, 'package.json'), JSON.stringify({ name: '@tiezbro/gemux', version, type: 'module' }))
    writeFileSync(join(source, 'dist', 'cli.js'), 'console.log(' + JSON.stringify(version) + ')')
    writeFileSync(join(source, 'dist', 'index.js'), 'export const version = ' + JSON.stringify(version))
  }
  build('0.2.0')
  const invoke = (action: string, ...extra: string[]) => {
    const result = spawnSync(process.execPath, [
      script, action, '--offline', '--platform', platform, '--home', home,
      '--config', config, '--env-file', env, '--state-dir', state, ...extra,
    ], { encoding: 'utf8', timeout: 10_000, env: { HOME: home, PATH: '' } })
    expect(result.stdout + result.stderr).not.toContain('private-value')
    return result
  }
  const run = (action: string, ...extra: string[]) => {
    const result = invoke(action, ...extra)
    expect(result.status, result.stderr).toBe(0)
    return JSON.parse(result.stdout)
  }
  return { base, home, config, env, state, unit, build, invoke, run, source }
}

for (const platform of ['linux', 'darwin'] as const) {
  test(platform + ' service preview is isolated and the installed unit keeps arguments literal', () => {
    const f = fixture(platform)
    const preview = f.run('install', '--dry-run')
    expect(preview).toMatchObject({ dry_run: true, version: '0.2.0', unit: f.unit })
    expect(readdirSync(f.home)).toEqual([])
    const result = f.run('install')
    expect(result).toMatchObject({ applied: true, offline: true, version: '0.2.0', unit: f.unit })
    const unit = readFileSync(f.unit, 'utf8')
    expect(unit).toContain('--config')
    expect(unit).toContain('--env-file')
    expect(unit).toContain('--state-dir')
    expect(unit).not.toContain('private-value')
    if (platform === 'linux') {
      expect(unit).toContain('GEMUX_USER_UNIT=gemux.service')
      expect(unit).toContain('my config & 100%% $$name.yaml')
    } else {
      expect(unit).toContain('<string>io.github.tiezbro.gemux</string>')
      expect(unit).toContain('my config &amp; 100% $name.yaml')
    }
    expect(existsSync(result.entry)).toBe(true)
    expect(result.entry).not.toContain(f.source)
    expect(readFileSync(join(dirname(result.entry), '..', 'gemux.example.yaml'), 'utf8')).toBe('example')
  })

  test(platform + ' upgrade retains a runnable previous version and uninstall preserves personal files', () => {
    const f = fixture(platform)
    const original = f.run('install')
    const oldUnit = readFileSync(f.unit)
    f.build('0.2.1')
    expect(f.run('upgrade', '--dry-run')).toMatchObject({ applied: false, version: '0.2.1', previous_version: '0.2.0' })
    expect(readFileSync(f.unit)).toEqual(oldUnit)
    const next = f.run('upgrade')
    expect(next.version).toBe('0.2.1')
    expect(readFileSync(join(next.backup, 'service-unit'))).toEqual(oldUnit)
    expect(readFileSync(f.unit, 'utf8')).toContain(next.entry)
    expect(f.run('status')).toMatchObject({ installed: true, active: null, version: '0.2.1' })
    const restored = f.run('rollback')
    expect(restored.entry).toBe(original.entry)
    expect(readFileSync(f.unit)).toEqual(oldUnit)
    expect(spawnSync(process.execPath, [restored.entry], { encoding: 'utf8' }).stdout.trim()).toBe('0.2.0')
    expect(f.invoke('rollback').stderr).toContain('NO_PREVIOUS_RELEASE')
    expect(f.run('uninstall', '--dry-run')).toMatchObject({ applied: false })
    expect(readFileSync(f.unit)).toEqual(oldUnit)
    f.run('uninstall')
    expect(f.run('status')).toMatchObject({ installed: false, active: null })
    for (const file of [original.entry, next.entry, f.unit]) expect(existsSync(file)).toBe(false)
    expect(readFileSync(f.config, 'utf8')).toBe('config')
    expect(readFileSync(f.env, 'utf8')).toBe('PRIVATE=private-value')
    expect(readFileSync(join(f.state, 'record'), 'utf8')).toBe('do not modify')
  })

  test(platform + ' keeps CLI, Pi, OMP and Hermes registrations valid across upgrade and rollback', async () => {
    const f = fixture(platform)
    const config = parseConfig({
      server: { mcp_secret: '0'.repeat(64), admin_token: '1'.repeat(32) },
      upstream_agents: [
        { id: 'omp', type: 'native', adapter: 'pi', token: '2'.repeat(32), workspaces: [] },
        { id: 'hermes', type: 'native', adapter: 'stdio', token: '3'.repeat(32), workspaces: [] },
      ],
      workspaces: {},
    })
    const installed = f.run('install')
    const root = dirname(dirname(dirname(installed.entry)))
    const current = join(root, 'current')
    const stable = join(current, 'dist', 'cli.js')
    const pi = join(current, 'dist', 'index.js')
    expect(statSync(root).mode & 0o777).toBe(0o700)
    const verify = async (version: string, entry: string, envFile: string) => {
      const unit = readFileSync(f.unit, 'utf8')
      expect(unit).toContain('GEMUX_MANAGED_CLI')
      expect(unit).toContain(stable)
      expect(unit).toContain(entry)
      expect(realpathSync(stable)).toBe(entry)
      expect(readlinkSync(current)).toBe(dirname(dirname(entry)).slice(root.length + 1))
      expect(JSON.parse(readFileSync(join(root, 'managed.json'), 'utf8'))).toMatchObject({
        managed_cli: true, configPath: f.config, envFile,
      })
      expect(spawnSync(process.execPath, [stable], { encoding: 'utf8' }).stdout.trim()).toBe(version)
      expect(readFileSync(pi, 'utf8')).toBe('export const version = ' + JSON.stringify(version))
      for (const host of ['omp', 'hermes'] as const) {
        const preview = await previewHostChange({ home: f.home, configPath: f.config, envFile, config, cliPath: entry },
          { host, agent: host, action: 'install' })
        expect(preview.diff.join(' ')).toContain(join(current, 'examples', host))
      }
      expect(existsSync(join(current, 'examples/hermes/.env'))).toBe(false)
      expect(f.run('status').managed_cli).toBe(stable)
    }
    await verify('0.2.0', installed.entry, f.env)
    f.build('0.2.1')
    const nextEnv = join(f.base, 'next.env')
    writeFileSync(nextEnv, '', { mode: 0o600 })
    const upgrade = f.run('upgrade', '--env-file', nextEnv)
    await verify('0.2.1', upgrade.entry, nextEnv)
    f.run('rollback')
    await verify('0.2.0', installed.entry, f.env)
    f.run('uninstall')
    expect(existsSync(root)).toBe(false)
  })
}

test.each(['omp', 'hermes'] as const)('offers migration of the exact pre-service %s registration', async host => {
  const f = fixture(process.platform === 'darwin' ? 'darwin' : 'linux')
  const config = parseConfig({
    server: { mcp_secret: '0'.repeat(64), admin_token: '1'.repeat(32) },
    upstream_agents: [{ id: host, type: 'native', adapter: host === 'omp' ? 'pi' : 'stdio',
      policy_source: 'host', token: '2'.repeat(32), workspaces: [] }],
    workspaces: {},
  })
  const options = { home: f.home, config, configPath: f.config, envFile: f.env, cliPath: join(f.source, 'dist/cli.js') }
  const request = { host, agent: host, action: 'install' } as const
  const preview = await previewHostChange(options, request)
  const legacy = await applyHostChange(options, { ...request, revision: preview.revision })
  const original = readFileSync(legacy.path, 'utf8')
  expect(original).toContain(f.source)
  const service = f.run('install')
  const managed = { ...options, cliPath: service.managed_cli }
  expect((await discoverHosts(managed, [])).find(row => row.host === host)).toMatchObject({
    status: 'managed', needsMigration: true, agent: host,
  })
  const migration = await previewHostChange(managed, request)
  expect(migration.changed).toBe(true)
  expect(readFileSync(legacy.path, 'utf8')).toBe(original)
  const done = await applyHostChange(managed, { ...request, revision: migration.revision })
  expect(done.needsMigration).toBe(false)
  expect(readFileSync(legacy.path, 'utf8')).toContain('/current/examples/' + host)
  expect((await previewHostChange(options, request)).changed).toBe(false)
})

test.each(['omp', 'hermes'] as const)('fresh %s setup can follow the service hint without rotating credentials', async agent => {
  const f = fixture(process.platform === 'darwin' ? 'darwin' : 'linux')
  const directory = join(f.home, '.gemux-local')
  const project = join(f.home, 'project')
  mkdirSync(project)
  mkdirSync(join(f.home, 'bin'))
  writeFileSync(join(f.home, 'bin', agent), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  const run = (apply?: string) => bootstrap({ agent, project, directory, apply,
    publicOrigin: 'https://demo.example.invalid', privateOrigin: 'https://demo.tail.ts.net:8443',
  }, { home: f.home, cliPath: join(f.source, 'dist/cli.js'), searchPath: [] })
  const first = await run()
  expect(first.adapter).toBe('install')
  await run(first.revision)
  const envFile = join(directory, 'credentials.env')
  const credentials = readFileSync(envFile)
  const service = f.run('install', '--config', join(directory, 'gemux.yaml'), '--env-file', envFile,
    '--state-dir', join(directory, 'state'))
  expect(service.next).toContain('preview_existing_setup_before_agent_reload')
  const migration = await run()
  expect(migration.adapter).toBe('migrate')
  await expect(run(first.revision)).rejects.toMatchObject({ code: 'CONFIG_CONFLICT' })
  await expect(run(migration.revision)).resolves.toMatchObject({ created: false, status: 'applied' })
  await expect(run()).resolves.toMatchObject({ adapter: 'reuse', changed: false })
  expect(readFileSync(envFile)).toEqual(credentials)
})

test('an unsafe or missing adapter cannot replace the active service', () => {
  const f = fixture('linux')
  const installed = f.run('install')
  const before = readFileSync(f.unit)
  f.build('0.2.1')
  const file = join(f.source, 'examples/hermes/north.mjs')
  for (const change of [() => chmodSync(file, 0o666), () => rmSync(file), () => symlinkSync(f.env, file)]) {
    change()
    expect(f.invoke('upgrade').stderr).toContain('INVALID_PACKAGE')
    expect(realpathSync(installed.managed_cli)).toBe(installed.entry)
    expect(readFileSync(f.unit)).toEqual(before)
  }
})

test('a changed managed CLI link is preserved, even when its target is missing', () => {
  const f = fixture('linux')
  const { managed_cli } = f.run('install')
  const link = dirname(dirname(managed_cli))
  const before = readFileSync(f.unit)
  rmSync(link)
  symlinkSync('../other-service', link)
  for (const action of ['upgrade', 'rollback', 'uninstall']) {
    expect(f.invoke(action).stderr).toContain('SERVICE_ENTRY_CHANGED')
    expect(readlinkSync(link)).toBe('../other-service')
    expect(readFileSync(f.unit)).toEqual(before)
  }
})

test('unowned, edited and redirected services are left intact', () => {
  const f = fixture('linux')
  mkdirSync(dirname(f.unit), { recursive: true })
  writeFileSync(f.unit, 'someone else')
  for (const action of ['install', 'upgrade', 'uninstall', 'rollback']) expect(f.invoke(action).status).toBe(1)
  expect(readFileSync(f.unit, 'utf8')).toBe('someone else')
  rmSync(f.unit)
  const initial = f.run('install')
  const unit = readFileSync(f.unit)
  writeFileSync(f.unit, 'edited')
  expect(f.invoke('upgrade').stderr).toContain('SERVICE_CHANGED')
  expect(f.invoke('uninstall').stderr).toContain('SERVICE_CHANGED')
  expect(readFileSync(f.unit, 'utf8')).toBe('edited')
  writeFileSync(f.unit, unit)
  const other = join(dirname(initial.entry), 'foreign.txt')
  writeFileSync(other, 'mine')
  expect(f.invoke('uninstall').stderr).toContain('RELEASE_CHANGED')
  expect(readFileSync(other, 'utf8')).toBe('mine')
  const linked = fixture('darwin')
  symlinkSync(linked.state, join(linked.home, 'Library'))
  expect(linked.invoke('install').stderr).toContain('UNSAFE_SERVICE_DIRECTORY')
  expect(readdirSync(linked.state)).toEqual(['record'])
})

test('snapshots retain nested dependencies after the original package is replaced and ignore unrelated files', () => {
  const f = fixture('linux')
  const modules = join(f.source, 'node_modules')
  const dep = join(modules, '.pnpm', 'fixture', 'node_modules', '@fixture', 'a')
  const nested = join(dep, 'node_modules', 'b')
  mkdirSync(nested, { recursive: true })
  mkdirSync(join(modules, '@fixture'), { recursive: true })
  symlinkSync(dep, join(modules, '@fixture', 'a'))
  writeFileSync(join(f.source, 'package.json'), JSON.stringify({
    name: '@tiezbro/gemux', version: '0.2.0', type: 'module', dependencies: { '@fixture/a': '1.0.0' },
  }))
  writeFileSync(join(dep, 'package.json'), JSON.stringify({ name: '@fixture/a', main: 'index.js', dependencies: { b: '2.0.0' } }))
  writeFileSync(join(nested, 'package.json'), JSON.stringify({ name: 'b', main: 'index.js' }))
  writeFileSync(join(nested, 'index.js'), 'module.exports = 42')
  writeFileSync(join(dep, 'index.js'), 'module.exports = require("b")')
  writeFileSync(join(dep, '.env'), 'unrelated')
  writeFileSync(join(f.source, 'dist', 'cli.js'), 'import value from "@fixture/a"; console.log(value)')
  const installed = f.run('install')
  rmSync(modules, { recursive: true })
  const result = spawnSync(process.execPath, [installed.entry], { encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout.trim()).toBe('42')
  expect(readdirSync(f.home, { recursive: true }).some(p => String(p).endsWith('.env'))).toBe(false)
  expect(f.invoke('upgrade').stderr).toContain('MISSING_DEPENDENCY')
  expect(f.run('status').version).toBe('0.2.0')
})
