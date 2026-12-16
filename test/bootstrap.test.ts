import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { bootstrap } from '../src/hosts/bootstrap.js'

async function fixture(agent: 'omp' | 'hermes' = 'omp') {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'gemux-bootstrap-')))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const project = join(base, 'project')
  const directory = join(base, 'install')
  const home = join(base, 'home')
  const bin = join(home, 'bin')
  await mkdir(project)
  await mkdir(bin, { recursive: true })
  const cliPath = join(base, 'package/dist/cli.js')
  for (const file of ['dist/cli.js','dist/index.js','examples/omp/gemux.js',
    'examples/hermes/__init__.py','examples/hermes/north.mjs','examples/hermes/plugin.yaml']) {
    const path = join(base, 'package', file)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, file.endsWith('.yaml') ? 'name: gemux\n' : '', { mode: 0o600 })
  }
  const args = { agent, project, directory, privateOrigin: agent === 'hermes' ? 'https://dev.tail.ts.net:8443' : undefined }
  const run = (apply?: string) => bootstrap({ ...args, apply }, { home, cliPath, searchPath: [] })
  const launch = () => writeFile(join(bin, agent), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  return { base, args, home, run, launch }
}

it('previews OMP without creating config or a client file, then applies once and preserves credentials', async () => {
  const { base, args, home, run, launch } = await fixture()
  await launch()
  const preview = await run()
  expect(preview).toMatchObject({ status: 'preview', mode: 'local', adapter: 'install', changed: true,
    revision: expect.stringMatching(/^[a-f0-9]{64}$/) })
  expect(await readdir(home)).toEqual(['bin'])
  expect(await readdir(base)).not.toContain('install')
  expect(await run()).toEqual(preview)
  const result = await run(preview.revision)
  expect(result).toMatchObject({ status: 'applied', agent: 'omp', created: true })
  const loader = await readFile(join(home, '.omp/agent/extensions/gemux.ts'), 'utf8')
  expect(loader).toContain('examples/omp/gemux.js')
  const credentials = join(args.directory, 'credentials.env')
  const saved = await readFile(credentials, 'utf8')
  expect(saved).toContain('GEMUX_OMP=')
  expect(JSON.stringify([preview, result])).not.toContain(base)
  expect(JSON.stringify(result)).not.toContain(saved.split('=')[1].split('\n')[0])
  const repeated = await run()
  expect(repeated).toMatchObject({ status: 'preview', adapter: 'reuse', changed: false })
  expect(await run(repeated.revision)).toMatchObject({ status: 'applied', created: false, changed: false })
  expect(await readFile(credentials, 'utf8')).toBe(saved)
})

it('returns a targeted next action when the launcher is missing and never overwrites a foreign extension', async () => {
  const { home, base, launch, run } = await fixture()
  await expect(run()).resolves.toMatchObject({ status: 'blocked', code: 'AGENT_NOT_FOUND', next: ['install_agent'] })
  await launch()
  const plan = await run()
  const path = join(home, '.omp/agent/extensions/gemux.ts')
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, 'foreign-extension', { mode: 0o600 })
  const result = await run(plan.revision)
  expect(result).toMatchObject({ status: 'blocked', code: 'CONFIG_CONFLICT', next: ['review_config'] })
  expect(JSON.stringify(result)).not.toContain('foreign-extension')
  expect(await readFile(path, 'utf8')).toBe('foreign-extension')
  expect(await readdir(base)).not.toContain('install')
})

it('binds approval to the physical worktree and disallows unintended registration changes', async () => {
  const { args, base, launch, run } = await fixture()
  await launch()
  const preview = await run()
  await rename(args.project, args.project + '-old')
  await mkdir(args.project)
  await expect(run(preview.revision)).rejects.toMatchObject({ code: 'CONFIG_CONFLICT' })
  expect(await readdir(base)).not.toContain('install')
  await expect(bootstrap({ ...args, agent: 'pi' })).rejects.toMatchObject({ code: 'INVALID_AGENT' })
  await expect(bootstrap({ ...args, directory: join(args.project, 'state') })).rejects.toMatchObject({ code: 'UNSAFE_STATE_DIRECTORY' })
})

it('reports Hermes activation as a separate step and rejects stale config without overwriting it', async () => {
  const { args, home, launch, run } = await fixture('hermes')
  await launch()
  const preview = await run()
  const applied = await run(preview.revision)
  expect(applied).toMatchObject({ mode: 'remote', status: 'applied', next: expect.arrayContaining(['enable_hermes_plugin']) })
  const file = join(home, '.hermes/plugins/gemux/__init__.py')
  expect(await readFile(file, 'utf8')).toContain('examples/hermes/__init__.py')
  const again = await run()
  const config = join(args.directory, 'gemux.yaml')
  const changed = (await readFile(config, 'utf8')) + '\n# user-edit\n'
  await writeFile(config, changed)
  await expect(run(again.revision)).rejects.toMatchObject({ code: 'CONFIG_CONFLICT' })
  expect(await readFile(config, 'utf8')).toBe(changed)
})
