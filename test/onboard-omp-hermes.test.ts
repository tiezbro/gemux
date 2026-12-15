import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { parseConfig } from '../src/config/schema.js'
import { applyHostBatch, applyHostChange, discoverHosts, previewHostBatch, previewHostChange } from '../src/hosts/onboard.js'

const { clientRows, hostIds } = await import('../src/control-ui/connections.js' as string)

const manifest = await readFile(new URL('../examples/hermes/plugin.yaml', import.meta.url), 'utf8')

async function fixture() {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'gemux-local-hosts-')))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const config = parseConfig({
    server: { mcp_secret: '0'.repeat(64), admin_token: '1'.repeat(32) },
    workspaces: {},
    upstream_agents: ['omp', 'pi', 'hermes', 'codex'].map(id => ({
      id, type: 'native', adapter: ['omp', 'pi'].includes(id) ? 'pi' : 'stdio',
      token: id.repeat(32), workspaces: [],
    })),
  })
  const root = join(home, "gemux's package")
  const cliPath = join(root, 'dist', 'cli.js')
  for (const file of ['dist/cli.js', 'dist/index.js', 'examples/omp/gemux.js',
    'examples/hermes/__init__.py', 'examples/hermes/north.mjs', 'examples/hermes/plugin.yaml']) {
    await mkdir(dirname(join(root, file)), { recursive: true })
    if (file.startsWith('examples/')) await copyFile(new URL('../' + file, import.meta.url), join(root, file))
    else await writeFile(join(root, file), 'export default () => {}')
  }
  return { home, root, config, cliPath, configPath: join(home, 'gemux.yaml'), envFile: join(home, 'private.env') }
}

it('installs an OMP-only extension with file references, previews exact removal and can restore it', async () => {
  const options = await fixture()
  const req = { host: 'omp', agent: 'omp', action: 'install' } as const
  const path = join(options.home, '.omp/agent/extensions/gemux.ts')
  const preview = await previewHostChange(options, req)
  expect(preview).toMatchObject({ path, changed: true, status: 'absent' })
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  const installed = await applyHostChange(options, { ...req, revision: preview.revision })
  const file = await readFile(path, 'utf8')
  expect(file).toContain(join(options.root, 'examples/omp/gemux.js'))
  expect(file).toContain(JSON.stringify(options.configPath))
  expect(file).toContain(JSON.stringify(options.envFile))
  expect(file + JSON.stringify(installed)).not.toContain('omp'.repeat(32))
  expect((await stat(path)).mode & 0o777).toBe(0o600)
  const discovered = await discoverHosts(options)
  expect(discovered.find(x => x.host === 'omp')).toMatchObject({ agent: 'omp', status: 'managed' })
  expect(discovered.find(x => x.host === 'pi')).toMatchObject({ status: 'absent' })
  await expect(previewHostChange(options, { ...req, agent: 'pi' })).rejects.toMatchObject({ code: 'INVALID_AGENT' })
  await expect(previewHostChange(options, { ...req, host: 'pi' })).rejects.toMatchObject({ code: 'INVALID_AGENT' })
  expect((await previewHostChange(options, req)).changed).toBe(false)
  const remove = { ...req, action: 'remove' } as const
  const removed = await applyHostChange(options, { ...remove, revision: (await previewHostChange(options, remove)).revision })
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  const restore = { ...req, action: 'restore', backup: removed.backup } as const
  await applyHostChange(options, { ...restore, revision: (await previewHostChange(options, restore)).revision })
  expect(await readFile(path, 'utf8')).toBe(file)
})

it('backs up the Hermes manifest and loader together, reporting activation without editing other plugins', async () => {
  const options = await fixture()
  const req = { host: 'hermes', agent: 'hermes', action: 'install' } as const
  const path = join(options.home, '.hermes/plugins/gemux/__init__.py')
  const manifestPath = join(dirname(path), 'plugin.yaml')
  const config = join(options.home, '.hermes/config.yaml')
  const original = '# preserve\nplugins:\n  enabled: [other]\napi_key: do-not-expose\n'
  await mkdir(dirname(config))
  await writeFile(config, original, { mode: 0o600 })
  const preview = await previewHostChange(options, req)
  expect(preview).toMatchObject({ path, hookPath: manifestPath, changed: true, status: 'absent', pluginEnabled: false })
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(previewHostChange(options, { ...req, agent: 'codex' })).rejects.toMatchObject({ code: 'INVALID_AGENT' })
  const installed = await applyHostChange(options, { ...req, revision: preview.revision })
  expect(installed).toMatchObject({ status: 'managed', pluginEnabled: false })
  const file = await readFile(path, 'utf8')
  expect(file).toContain(join(options.root, 'examples/hermes/__init__.py'))
  expect(file).toContain(JSON.stringify(options.configPath))
  expect(file).toContain(JSON.stringify(options.envFile))
  expect(await readFile(manifestPath, 'utf8')).toBe(manifest)
  expect(await readFile(config, 'utf8')).toBe(original)
  const state = async () => (await discoverHosts(options)).find(x => x.host === 'hermes')
  expect(await state()).toMatchObject({ status: 'managed', pluginEnabled: false, agent: 'hermes' })
  expect(file + JSON.stringify([installed, await state()])).not.toMatch(/do-not-expose|hermeshermeshermes/)
  await writeFile(config, 'plugins:\n  enabled: [gemux, other]\n')
  expect(await state()).toMatchObject({ status: 'managed', pluginEnabled: true })
  await writeFile(config, 'plugins:\n  enabled: [gemux, other]\n  disabled: [gemux]\n')
  expect(await state()).toMatchObject({ status: 'managed', pluginEnabled: false })
  const undo = { ...req, action: 'restore', backup: installed.backup } as const
  await applyHostChange(options, { ...undo, revision: (await previewHostChange(options, undo)).revision })
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(stat(manifestPath)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(config, 'utf8')).toContain('disabled: [gemux]')
})

it.each(['omp', 'hermes'] as const)('rejects redirected or missing %s adapter files before writing clients', async host => {
  const options = await fixture()
  const req = { host, agent: host, action: 'install' } as const
  const { revision, path } = await previewHostChange(options, req)
  const adapter = join(options.root, 'examples', host === 'omp' ? 'omp/gemux.js' : 'hermes/north.mjs')
  await rm(adapter)
  await expect(applyHostChange(options, { ...req, revision })).rejects.toMatchObject({ code: 'UNSAFE_HOST_PATH' })
  await symlink(options.cliPath, adapter)
  await expect(applyHostChange(options, { ...req, revision })).rejects.toMatchObject({ code: 'UNSAFE_HOST_PATH' })
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await discoverHosts(options)).find(h => h.host === host)?.status).toBe('absent')
})

it('shows each native client once and never offers the OMP or Hermes identity to a different client', async () => {
  const { config } = await fixture()
  const rows = clientRows(config.upstream_agents)
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'OMP', host: 'omp', agent: { ...config.upstream_agents[0] } }),
    expect.objectContaining({ name: 'Pi', host: 'pi', agent: { ...config.upstream_agents[1] } }),
    expect.objectContaining({ name: 'Hermes', host: 'hermes', agent: { ...config.upstream_agents[2] } }),
  ]))
  const u = { cfg: { running: config } }
  expect(hostIds(u, 'pi')).toEqual(['pi'])
  expect(hostIds(u, 'omp')).toEqual(['omp'])
  expect(hostIds(u, 'hermes')).toEqual(['hermes'])
  expect(hostIds(u, 'codex')).toEqual(['codex'])
  const onlyOmp = clientRows([config.upstream_agents[0]])
  expect(onlyOmp.find((row: { host: string }) => row.host === 'pi')?.agent).toBeUndefined()
})

it('refuses a batch when a user edits the Hermes manifest without rewriting either extension', async () => {
  const options = await fixture()
  const requests = (['omp', 'hermes'] as const).map(host => ({ host, agent: host, action: 'install' as const }))
  const preview = await previewHostBatch(options, requests)
  const { changes } = await applyHostBatch(options, requests, preview.revision)
  const [omp, hermes] = changes
  const installed = await Promise.all(changes.map(c => readFile(c.path, 'utf8')))
  const remove = requests.map(r => ({ ...r, action: 'remove' as const }))
  const { revision } = await previewHostBatch(options, remove)
  const edited = manifest + '# local customization\n'
  await writeFile(hermes.hookPath!, edited)
  await expect(applyHostBatch(options, remove, revision)).rejects.toMatchObject({ code: 'CONFIG_CONFLICT' })
  expect(await readFile(omp.path, 'utf8')).toBe(installed[0])
  expect(await readFile(hermes.path, 'utf8')).toBe(installed[1])
  expect(await readFile(hermes.hookPath!, 'utf8')).toBe(edited)
  expect((await discoverHosts(options)).find(s => s.host === 'hermes')?.status).toBe('conflict')
})
