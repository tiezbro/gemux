import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { parseConfig } from '../src/config/schema.js'
import { applyHostChange, discoverHosts, hostNames, previewHostChange } from '../src/hosts/onboard.js'

async function fixture(platform: 'linux' | 'darwin') {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'gemux-managed-test-')))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const root = join(home, platform === 'linux' ? '.local/share/gemux-service' : 'Library/Application Support/io.github.tiezbro.gemux')
  const configPath = join(home, 'config.yaml')
  const envFile = join(home, 'private.env')
  const config = parseConfig({
    server: { mcp_secret: '0'.repeat(64), admin_token: '1'.repeat(32) },
    upstream_agents: hostNames.map(id => ({
      id, type: 'native', adapter: id === 'pi' || id === 'omp' ? 'pi' : 'stdio', token: id.repeat(32), workspaces: [],
    })),
    workspaces: {},
  })
  await mkdir(root, { recursive: true, mode: 0o700 })
  await writeFile(configPath, 'example')
  await writeFile(envFile, '', { mode: 0o600 })
  const first = '0.2.0-' + randomUUID()
  const second = '0.2.1-' + randomUUID()
  const cli = (id: string) => join(root, id, 'dist/cli.js')
  const options = (id: string) => ({ home, configPath, envFile, config, cliPath: cli(id) })
  const current = join(root, 'current')
  for (const id of [first, second]) {
    await mkdir(dirname(cli(id)), { recursive: true })
    await writeFile(cli(id), id)
    await writeFile(join(root, id, 'dist/index.js'), id)
    for (const file of ['omp/gemux.js', 'hermes/__init__.py', 'hermes/north.mjs', 'hermes/plugin.yaml']) {
      const destination = join(root, id, 'examples', file)
      await mkdir(dirname(destination), { recursive: true })
      await copyFile(new URL('../examples/' + file, import.meta.url), destination)
    }
  }
  async function select(id: string, link = id) {
    await unlink(current).catch(() => {})
    await symlink(link, current)
    await writeFile(join(root, 'managed.json'), JSON.stringify({
      owner: '@tiezbro/gemux', platform, managed_cli: true, configPath, envFile,
      history: [id], releases: { [first]: '0'.repeat(64), [second]: '1'.repeat(64) },
    }), { mode: 0o600 })
  }
  return { select, first, second, options, cli, root, home }
}

it.each(['linux', 'darwin'] as const)('keeps all managed %s registrations stable on upgrade and rollback', async platform => {
  const { select, first, second, options, cli } = await fixture(platform)
  await select(first)
  for (const host of hostNames) {
    const request = { host, agent: host, action: 'install' } as const
    const { revision } = await previewHostChange(options(first), request)
    const result = await applyHostChange(options(first), { ...request, revision })
    for (const file of [result.path, ...(result.hookPath ? [result.hookPath] : [])]) {
      const text = await readFile(file, 'utf8')
      if (host === 'hermes' && file === result.hookPath) expect(text).toContain('name: gemux')
      else expect(text).toContain(host === 'pi' ? '/current/dist/index.js'
        : host === 'omp' ? '/current/examples/omp/gemux.js'
        : host === 'hermes' ? '/current/examples/hermes/__init__.py' : '/current/dist/cli.js')
      expect(text).not.toContain(first)
    }
  }
  for (const version of [second, first]) {
    await select(version)
    expect(await readFile(cli('current'), 'utf8')).toBe(version)
    for (const host of hostNames) {
      const change = await previewHostChange(options(version), { host, agent: host, action: 'install' })
      expect(change).toMatchObject({ status: 'managed', changed: false })
    }
  }
  expect((await discoverHosts(options('current'))).every(host => host.status === 'managed')).toBe(true)
})

it.each(hostNames)('recognizes a pinned %s registration and only migrates it after preview', async host => {
  const { select, first, second, options } = await fixture('linux')
  const request = { host, agent: host, action: 'install' } as const
  const pinned = await previewHostChange(options(first), request)
  const old = await applyHostChange(options(first), { ...request, revision: pinned.revision })
  await select(second)
  const current = options(second)
  const preview = await previewHostChange(current, request)
  expect(preview).toMatchObject({ status: 'managed', needsMigration: true, changed: true })
  expect(preview.diff.join(' ')).toContain(first)
  expect(preview.diff.join(' ')).toContain(host === 'hermes' || host === 'omp' ? '/current/examples/' : '/current/dist/')
  expect(await readFile(old.path, 'utf8')).toContain(first)
  const migrated = await applyHostChange(current, { ...request, revision: preview.revision })
  expect(migrated.needsMigration).toBe(false)
  expect(await readFile(old.path, 'utf8')).not.toContain(first)
  if (old.hookPath) expect(await readFile(old.hookPath, 'utf8')).toContain(host === 'hermes' ? 'name: gemux' : '/current/dist/cli.js')
  const restore = { ...request, action: 'restore', backup: migrated.backup } as const
  const undo = await previewHostChange(current, restore)
  await applyHostChange(current, { ...restore, revision: undo.revision })
  expect(await readFile(old.path, 'utf8')).toContain(first)
  const remove = { ...request, action: 'remove' } as const
  const removal = await previewHostChange(current, remove)
  const result = await applyHostChange(current, { ...remove, revision: removal.revision })
  expect(result.status).toBe('absent')
})

it('does not follow a redirected current link, overwrite edited hooks, or apply a pre-upgrade preview', async () => {
  const { select, first, second, options, home } = await fixture('linux')
  const request = { host: 'claude', agent: 'claude', action: 'install' } as const
  await select(first)
  const { revision } = await previewHostChange(options(first), request)
  await select(second)
  await expect(applyHostChange(options(second), { ...request, revision })).rejects.toMatchObject({ code: 'CONFIG_CONFLICT' })
  await expect(readFile(join(home, '.claude.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  await select(second, first)
  await expect(previewHostChange(options(second), request)).rejects.toMatchObject({ code: 'UNSAFE_MANAGED_CLI' })
  await select(second)
  const preview = await previewHostChange(options(second), request)
  const saved = await applyHostChange(options(second), { ...request, revision: preview.revision })
  const changed = (await readFile(saved.hookPath!, 'utf8')).replace('--host-hook', '--user-command')
  await writeFile(saved.hookPath!, changed)
  await select(first)
  await expect(previewHostChange(options(first), request)).rejects.toMatchObject({ code: 'CONFIG_CONFLICT' })
  await expect(previewHostChange(options(first), { ...request, action: 'remove' })).rejects.toMatchObject({ code: 'CONFIG_CONFLICT' })
  expect(await readFile(saved.hookPath!, 'utf8')).toBe(changed)
})

it('discovers the managed service from an external CLI only for the matching config and environment', async () => {
  const { select, first, options, home } = await fixture(process.platform === 'darwin' ? 'darwin' : 'linux')
  await select(first)
  const external = { ...options(first), cliPath: join(home, 'npm/dist/cli.js') }
  const request = { host: 'pi', agent: 'pi', action: 'install' } as const
  expect((await previewHostChange(external, request)).diff.join(' ')).toContain('/current/dist/index.js')
  const other = join(home, 'other.env')
  await writeFile(other, '', { mode: 0o600 })
  expect((await previewHostChange({ ...external, envFile: other }, request)).diff.join(' ')).toContain('/npm/dist/index.js')
})

it('allows a portable OMP predecessor only for matching service history and an intact registration', async () => {
  const { select, first, second, options, home, root } = await fixture('linux')
  const managed = options(first)
  const sourceCli = join(home, 'portable/dist/cli.js')
  const request = { host: 'omp', agent: 'omp', action: 'install' } as const
  const path = join(home, '.omp/agent/extensions/gemux.ts')
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const expected = 'import install from ' + JSON.stringify(join(home, 'portable/examples/omp/gemux.js')) +
    '\nexport default omp => install(omp, ' + JSON.stringify({
      agent: 'omp', configPath: managed.configPath, envFile: managed.envFile,
    }) + ')\n'
  await writeFile(path, expected, { mode: 0o600 })
  await select(first)
  const metadata = join(root, 'managed.json')
  const base = JSON.parse(await readFile(metadata, 'utf8'))
  const origin = { configPath: managed.configPath, envFile: managed.envFile, sourceCli }
  for (const configs of [
    { [second]: origin },
    { [first]: { ...origin, sourceCli: join(home, 'unrelated/dist/cli.js') } },
    { [first]: { ...origin, configPath: join(home, 'another.yaml') } },
    { [first]: { ...origin, envFile: join(home, 'another.env') } },
  ]) {
    await writeFile(metadata, JSON.stringify({ ...base, configs }))
    await expect(previewHostChange(managed, request)).rejects.toMatchObject({ code: 'CONFIG_CONFLICT' })
  }
  await writeFile(metadata, JSON.stringify({ ...base, history: [second, first],
    releases: { [first]: base.releases[first] }, configs: { [second]: origin } }))
  await expect(previewHostChange(managed, request)).rejects.toMatchObject({ code: 'CONFIG_CONFLICT' })
  await writeFile(metadata, JSON.stringify({ ...base, configs: { [first]: origin } }))
  const preview = await previewHostChange(managed, request)
  expect(preview.needsMigration).toBe(true)
  const edited = expected + '// custom\n'
  await writeFile(path, edited)
  await expect(applyHostChange(managed, { ...request, revision: preview.revision }))
    .rejects.toMatchObject({ code: 'CONFIG_CONFLICT' })
  expect(await readFile(path, 'utf8')).toBe(edited)
})
