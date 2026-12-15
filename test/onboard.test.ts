import { link, mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { parse } from 'smol-toml'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { parseConfig } from '../src/config/schema.js'
import { applyHostBatch, applyHostChange, discoverHosts, previewHostBatch, previewHostChange } from '../src/hosts/onboard.js'

const cleanup: string[] = []
afterEach(async () => {
  for (const path of cleanup.splice(0)) await rm(path, { recursive: true, force: true })
})

it('removes only the Codex server and leaves TOML comments, unrelated edits and line endings intact', async () => {
  const options = await setup()
  const path = join(options.home, '.codex', 'config.toml')
  const source = '# retained\r\n[mcp_servers.other]\r\ncommand = "other"\r\n'
  await mkdir(dirname(path))
  await writeFile(path, source)
  const request = { host: 'codex', agent: 'codex', action: 'install' } as const
  const preview = await previewHostChange(options, request)
  const applied = await applyHostChange(options, { ...request, revision: preview.revision })
  const installed = await readFile(path, 'utf8')
  expect(installed).toContain(source)
  expect(installed.replaceAll('\r\n', '')).not.toContain('\n')
  expect(parse(installed)).toMatchObject({ mcp_servers: { gemux: { command: process.execPath, env: { GEMUX_HOST: 'codex' } } } })
  const edit = '[mcp_servers.later]\r\ncommand = "other2"\r\n'
  await writeFile(path, installed + edit)
  const restore = { ...request, action: 'restore', backup: applied.backup } as const
  await expect(previewHostChange(options, restore)).rejects.toMatchObject({ code: 'CONFIG_CONFLICT' })
  const remove = { ...request, action: 'remove' } as const
  const { revision } = await previewHostChange(options, remove)
  await applyHostChange(options, { ...remove, revision })
  expect(await readFile(path, 'utf8')).toBe(source + edit)
})

async function setup() {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'gemux-home-')))
  cleanup.push(home)
  const config = parseConfig({
    server: { mcp_secret: '0'.repeat(64), admin_token: 'a'.repeat(32) },
    workspaces: {},
    upstream_agents: ['pi', 'codex', 'claude', 'antigravity'].map(id => ({
      id, type: 'native', adapter: id === 'pi' ? 'pi' : 'stdio', token: id.repeat(32), workspaces: [],
    })),
  })
  const cliPath = join(home, 'dist', 'cli.js')
  await mkdir(dirname(cliPath))
  await writeFile(cliPath, '')
  await writeFile(join(dirname(cliPath), 'index.js'), '')
  return { config, home, cliPath, configPath: join(home, 'gemux.yaml'), envFile: join(home, 'private.env') }
}

it('previews a user-level Claude registration without touching disk or leaking credentials, then applies it once', async () => {
  const options = await setup()
  const path = join(options.home, '.claude.json')
  const source = '{"misc":9007199254740993,"mcpServers":{"keep": {"secret":"private-sibling"}}}\n'
  await writeFile(path, source)
  const initial = await readdir(options.home)
  const request = { host: 'claude', agent: 'claude', action: 'install' } as const
  const preview = await previewHostChange(options, request)
  expect(preview).toMatchObject({ path, changed: true, status: 'absent', backups: [] })
  expect(preview.diff.join(' ')).toContain('gemux')
  expect(JSON.stringify(preview)).not.toContain('private-sibling')
  expect(await readdir(options.home)).toEqual(initial)
  expect(await readFile(path, 'utf8')).toBe(source)

  const result = await applyHostChange(options, { ...request, revision: preview.revision })
  expect(result).toMatchObject({ status: 'managed', agent: 'claude', changed: true, backup: expect.any(String) })
  const installed = await readFile(path, 'utf8')
  expect(installed).toContain('"misc":9007199254740993')
  expect(installed).toContain('"keep": {"secret":"private-sibling"}')
  expect(JSON.parse(installed).mcpServers.gemux).toMatchObject({
    type: 'stdio', command: process.execPath,
    args: [options.cliPath, '--stdio', 'claude', '--config', options.configPath, '--env-file', options.envFile],
  })
  for (const token of options.config.upstream_agents.map(agent => agent.token)) {
    expect(installed + JSON.stringify([preview, result])).not.toContain(token)
  }
  const again = await previewHostChange(options, request)
  expect(again.changed).toBe(false)
  expect((await applyHostChange(options, { ...request, revision: again.revision })).changed).toBe(false)
  expect((await discoverHosts(options)).find(item => item.host === 'claude')).toMatchObject({
    status: 'managed', backups: [{ id: result.backup, agent: 'claude' }],
  })
  expect(await readFile(path, 'utf8')).toBe(installed)
})

it('places the Pi loader in global extensions and supports exact restore without persisting a token', async () => {
  const options = await setup()
  const path = join(options.home, '.pi/agent/extensions/gemux.js')
  const request = { host: 'pi', agent: 'pi', action: 'install' } as const
  const { revision } = await previewHostChange(options, request)
  const installed = await applyHostChange(options, { ...request, revision })
  const body = await readFile(path, 'utf8')
  expect(body).toContain('installPiHost')
  expect(body).toContain('dist/index.js')
  expect(body).toContain(options.envFile)
  expect(body).not.toContain(options.config.upstream_agents[0].token)
  const remove = { ...request, action: 'remove' } as const
  const deleted = await applyHostChange(options, { ...remove, revision: (await previewHostChange(options, remove)).revision })
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
  const restore = { ...request, action: 'restore', backup: deleted.backup } as const
  const recovered = await applyHostChange(options, { ...restore, revision: (await previewHostChange(options, restore)).revision })
  expect(recovered.status).toBe(installed.status)
  expect(await readFile(path, 'utf8')).toBe(body)
  await writeFile(path, body + '// hand edit\n')
  await expect(previewHostChange(options, remove)).rejects.toMatchObject({ code: 'CONFIG_CONFLICT' })
})

it('targets the Antigravity global config, detects stale previews and undoes creation exactly', async () => {
  const options = await setup()
  const request = { host: 'antigravity', agent: 'antigravity', action: 'install' } as const
  const path = join(options.home, '.gemini/config/mcp_config.json')
  const { revision } = await previewHostChange(options, request)
  const applied = await applyHostChange(options, { ...request, revision })
  expect(applied.path).toBe(path)
  expect((await stat(path)).mode & 0o777).toBe(0o600)
  expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({
    mcpServers: { gemux: { env: { GEMUX_HOST: 'antigravity' }, timeoutSeconds: 3600 } },
  })
  const restore = { ...request, action: 'restore', backup: applied.backup } as const
  await applyHostChange(options, { ...restore, revision: (await previewHostChange(options, restore)).revision })
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
  await writeFile(path, '{"other":1}')
  await expect(applyHostChange(options, { ...request, revision })).rejects.toMatchObject({ code: 'CONFIG_CONFLICT' })
  expect(await readFile(path, 'utf8')).toBe('{"other":1}')
})

it('does not remove a foreign registration or interpret malformed config as empty', async () => {
  const options = await setup()
  const path = join(options.home, '.claude.json')
  const request = { host: 'claude', agent: 'claude', action: 'remove' } as const
  for (const [text, code] of [
    ['{"mcpServers":{"gemux":{"command":"private-foreign"}}}', 'CONFIG_CONFLICT'],
    ['{"mcpServers":{"gemux":"private-foreign"},"mcpServers":{}}', 'INVALID_CONFIG'],
    ['{"mcpServers":{"private-foreign":', 'INVALID_CONFIG'],
    ['{"mcpServers":false}', 'INVALID_CONFIG'],
  ]) {
    await writeFile(path, text)
    await expect(previewHostChange(options, request)).rejects.toMatchObject({ code })
    await expect(previewHostChange(options, { ...request, action: 'install' })).rejects.toMatchObject({ code })
    expect(JSON.stringify(await discoverHosts(options))).not.toContain('private-foreign')
    expect(await readFile(path, 'utf8')).toBe(text)
  }
})

it('does not follow symlinks or hardlinks, including through the directory or backup path', async () => {
  const options = await setup()
  const request = { host: 'claude', agent: 'claude', action: 'install' } as const
  const path = join(options.home, '.claude.json')
  const alternate = join(options.home, 'different')
  await writeFile(alternate, '{}')
  await link(alternate, path)
  await expect(previewHostChange(options, request)).rejects.toMatchObject({ code: 'UNSAFE_HOST_PATH' })
  await rm(path)
  await symlink(alternate, path)
  await expect(previewHostChange(options, request)).rejects.toMatchObject({ code: 'UNSAFE_HOST_PATH' })
  await rm(path)
  await symlink(options.home, join(options.home, '.codex'))
  await expect(previewHostChange(options, { ...request, host: 'codex', agent: 'codex' }))
    .rejects.toMatchObject({ code: 'UNSAFE_HOST_PATH' })
  const { revision } = await previewHostChange(options, request)
  await symlink(options.home, join(options.home, '.gemux'))
  await expect(applyHostChange(options, { ...request, revision })).rejects.toMatchObject({ code: 'UNSAFE_HOST_PATH' })
  expect(await readFile(alternate, 'utf8')).toBe('{}')
})

it('checks backup contents and does not resurrect old user settings or accept a backup path', async () => {
  const options = await setup()
  const request = { host: 'claude', agent: 'claude', action: 'install' } as const
  const path = join(options.home, '.claude.json')
  await writeFile(path, '{"projects":{}}')
  const { revision } = await previewHostChange(options, request)
  const installed = await applyHostChange(options, { ...request, revision })
  const restore = { ...request, action: 'restore', backup: installed.backup } as const
  await expect(previewHostChange(options, { ...restore, backup: '../../etc/passwd' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  const backup = join(options.home, '.gemux/host-backups/claude-' + installed.backup)
  expect((await stat(backup)).mode & 0o777).toBe(0o600)
  await writeFile(backup, '{}')
  await expect(previewHostChange(options, restore)).rejects.toMatchObject({ code: 'BACKUP_CHANGED' })
  expect(JSON.parse(await readFile(path, 'utf8')).mcpServers.gemux).toBeDefined()
})

it.each(['claude', 'antigravity'] as const)('previews and restores the %s hook and server together, preserving unrelated handlers', async host => {
  const options = await setup()
  const request = { host, agent: host, action: 'install' } as const
  const claude = host === 'claude'
  const path = join(options.home, claude ? '.claude/settings.json' : '.gemini/config/hooks.json')
  const server = join(options.home, claude ? '.claude.json' : '.gemini/config/mcp_config.json')
  const original = claude ? '{"hooks":{"PreToolUse":[{"matcher":"Write","hooks":[{"command":"keep-private"}]}]}}\n'
    : '{"other":{"SessionStart":[{"hooks":[{"command":"keep-private"}]}]}}\n'
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, original)
  const preview = await previewHostChange(options, request)
  expect(preview.hookPath).toBe(path)
  expect(preview.diff.join(' ')).toContain('--host-hook')
  expect(JSON.stringify(preview)).not.toContain('keep-private')
  await writeFile(path, original + '\n')
  await expect(applyHostChange(options, { ...request, revision: preview.revision })).rejects.toMatchObject({ code: 'CONFIG_CONFLICT' })
  await expect(readFile(server)).rejects.toMatchObject({ code: 'ENOENT' })
  await writeFile(path, original)
  const applied = await applyHostChange(options, { ...request, revision: preview.revision })
  const json = JSON.parse(await readFile(path, 'utf8'))
  const handler = (claude ? json.hooks : json.gemux).PreToolUse[0]
  expect(handler.hooks[0].command).toContain('--host-hook')
  const matcher = new RegExp(handler.matcher)
  expect(matcher.test(claude ? 'mcp__gemux__delegate_turn' : 'mcp_gemux_delegate_turn')).toBe(true)
  expect(matcher.test('mcp_other_delegate_turn')).toBe(false)
  expect(matcher.test('mcp_gemux_shell')).toBe(false)
  expect(JSON.stringify(json)).toContain('keep-private')
  const registration = JSON.parse(await readFile(server, 'utf8')).mcpServers.gemux
  expect(registration.env.GEMUX_HOOK_REQUIRED).toBe('1')
  if (!claude) expect(registration.tools.delegate_turn.eager).toBe(true)
  const restore = { ...request, action: 'restore', backup: applied.backup } as const
  await applyHostChange(options, { ...restore, revision: (await previewHostChange(options, restore)).revision })
  expect(await readFile(path, 'utf8')).toBe(original)
  await expect(readFile(server)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('removes just the managed Claude entries after both settings files have received user edits', async () => {
  const options = await setup()
  const request = { host: 'claude', agent: 'claude', action: 'install' } as const
  const { revision } = await previewHostChange(options, request)
  const installed = await applyHostChange(options, { ...request, revision })
  const hooks = JSON.parse(await readFile(installed.hookPath!, 'utf8'))
  const server = JSON.parse(await readFile(installed.path, 'utf8'))
  const keep = { matcher: 'Write', hooks: [{ command: 'other' }] }
  hooks.hooks.PreToolUse.unshift(keep)
  server.mcpServers.later = { command: 'other' }
  await writeFile(installed.path, JSON.stringify(server, null, 2))
  await writeFile(installed.hookPath!, JSON.stringify(hooks, null, 2))
  const remove = { ...request, action: 'remove' } as const
  await applyHostChange(options, { ...remove, revision: (await previewHostChange(options, remove)).revision })
  expect(JSON.parse(await readFile(installed.hookPath!, 'utf8'))).toEqual({ hooks: { PreToolUse: [keep] } })
  expect(JSON.parse(await readFile(installed.path, 'utf8'))).toEqual({ mcpServers: { later: { command: 'other' } } })
})

it('refuses a server or hook path that aliases configuration or would embed an actual credential in the preview', async () => {
  const options = await setup()
  const request = { host: 'claude', agent: 'claude', action: 'install' } as const
  for (const envFile of [
    join(options.home, '.claude/settings.json'), join(options.home, '.claude.json'),
    join(options.home, options.config.upstream_agents[0].token),
  ]) {
    await expect(previewHostChange({ ...options, envFile }, request)).rejects.toMatchObject({ code: 'UNSAFE_HOST_PATH' })
  }
})

it('binds a single batch confirmation to every client and preflights all conflicts before the first write', async () => {
  const options = await setup()
  const requests = [
    { host: 'codex', agent: 'codex', action: 'install' },
    { host: 'claude', agent: 'claude', action: 'install' },
  ] as const
  const initial = await previewHostBatch(options, requests)
  expect(initial.changes.map(item => item.host)).toEqual(['codex', 'claude'])
  await writeFile(join(options.home, '.claude.json'), '{"custom":true}')
  await expect(applyHostBatch(options, requests, initial.revision)).rejects.toMatchObject({ code: 'CONFIG_CONFLICT' })
  await expect(readFile(join(options.home, '.codex/config.toml'))).rejects.toMatchObject({ code: 'ENOENT' })
  const updated = await previewHostBatch(options, requests)
  const result = await applyHostBatch(options, requests, updated.revision)
  expect(result.changes.map(item => item.status)).toEqual(['managed', 'managed'])
  expect((await previewHostBatch(options, requests)).changed).toBe(false)
  await expect(previewHostBatch(options, [requests[0], requests[0]])).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
})

it('rolls back an earlier batch change when a later writer owns the second host', async () => {
  const options = await setup()
  const requests = [
    { host: 'codex', agent: 'codex', action: 'install' },
    { host: 'pi', agent: 'pi', action: 'install' },
  ] as const
  const { revision } = await previewHostBatch(options, requests)
  const dir = join(options.home, '.gemux/host-backups')
  await mkdir(dir, { recursive: true })
  const lock = join(dir, 'pi.lock')
  await writeFile(lock, 'other')
  await expect(applyHostBatch(options, requests, revision)).rejects.toMatchObject({ code: 'CONFIG_CONFLICT' })
  expect(await readFile(lock, 'utf8')).toBe('other')
  await expect(readFile(join(options.home, '.codex/config.toml'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await discoverHosts(options)).every(host => host.status === 'absent')).toBe(true)
})
