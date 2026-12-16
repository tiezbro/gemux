import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { parseConfig } from '../src/config/schema.js'
import { applyHostChange, discoverHosts, previewHostChange } from '../src/hosts/onboard.js'

async function fixture() {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'gemux-discovery-')))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const bin = join(home, 'private-bin')
  await mkdir(bin)
  const config = parseConfig({
    server: { mcp_secret: '0'.repeat(64), admin_token: '1'.repeat(32) },
    upstream_agents: [{ id: 'pi', type: 'native', adapter: 'pi', token: '2'.repeat(32), workspaces: [] }],
    workspaces: {},
  })
  const options = { home, config, cliPath: join(home, 'dist/cli.js'), configPath: join(home, 'gemux.yaml') }
  return { bin, home, options }
}

it('discovers executable launchers without running them or treating them as configured adapters', async () => {
  const { bin, home, options } = await fixture()
  const script = '#!/bin/sh\ntouch "' + home + '/executed"\n'
  for (const name of ['omp', 'codex', 'claude', 'pi', 'agy']) {
    await writeFile(join(bin, name), script, { mode: 0o700 })
  }
  await symlink('omp', join(bin, 'hermes'))
  const hosts = await discoverHosts(options, [bin])
  expect(hosts.map(h => h.host)).toEqual(['codex', 'claude', 'antigravity', 'pi', 'omp', 'hermes'])
  for (const h of hosts) expect(h).toMatchObject({ detected: true, status: 'absent' })
  expect(JSON.stringify(hosts)).not.toContain('private-bin')
  expect(await readdir(home)).toEqual(['private-bin'])
})

it('distinguishes an indeterminate lookup from a missing launcher, even with invalid adapter files', async () => {
  const { bin, home, options } = await fixture()
  await mkdir(join(bin, 'pi'))
  await writeFile(join(bin, 'omp'), 'not executable', { mode: 0o600 })
  await symlink('hermes', join(bin, 'hermes'))
  await writeFile(join(bin, 'claude'), '#!/bin/sh\n', { mode: 0o700 })
  await writeFile(join(home, '.claude.json'), '{')
  const hosts = await discoverHosts(options, [bin])
  expect(hosts.find(h => h.host === 'pi')).toMatchObject({ detected: false })
  expect(hosts.find(h => h.host === 'omp')).toMatchObject({ detected: false })
  expect(hosts.find(h => h.host === 'hermes')?.detected).toBeUndefined()
  expect(hosts.find(h => h.host === 'claude')).toMatchObject({ detected: true, status: 'invalid' })
})

it('refreshes user-installed clients with a minimal service PATH without rewriting managed files', async () => {
  const { home, options } = await fixture()
  const request = { host: 'pi', agent: 'pi', action: 'install' } as const
  const { revision } = await previewHostChange(options, request)
  const { backups } = await applyHostChange(options, { ...request, revision })
  const scan = () => discoverHosts(options, []).then(rows => rows.find(row => row.host === 'pi'))
  await expect(scan()).resolves.toMatchObject({ detected: false, status: 'managed', backups })
  const directory = join(home, '.local/bin')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'pi'), '#!/bin/sh\n', { mode: 0o700 })
  await expect(scan()).resolves.toMatchObject({ detected: true, status: 'managed', backups })
})
