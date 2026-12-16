import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { privateTailnetStatus, tailscalePlan, tailscaleStatus } from '../src/hosts/tailscale.js'

const online = {
  BackendState: 'Running', Version: '1.90.2-t12345abcdef-g000000000',
  Self: { DNSName: 'example.test-only.ts.net.', Online: true, TailscaleIPs: ['100.64.0.1'] },
  Peer: { peer: { DNSName: 'other.private.ts.net' } },
  User: { '1': { LoginName: 'hidden@example.test' } }, AuthURL: 'https://example.test/auth',
}

async function fixture(status: unknown, config: unknown = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'gemux-net-')))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const bin = join(dir, 'tailscale')
  const log = join(dir, 'invocations')
  await writeFile(join(dir, 'status'), JSON.stringify(status))
  await writeFile(join(dir, 'serve'), JSON.stringify(config))
  await writeFile(bin, `#!/bin/sh
cd "\${0%/*}" || exit 1
echo "$*" >>invocations
case "$*" in
  "status --json") cat status ;;
  "serve status --json") cat serve ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 })
  return { bin, log }
}

it('reports only the current Tailscale node, never raw status, peers, sign-in links or account details', async () => {
  const { bin, log } = await fixture(online)
  expect(await tailscaleStatus({}, [bin])).toEqual({
    serve: false, funnel: false, state: 'online', version: '1.90.2', dnsName: 'example.test-only.ts.net',
  })
  expect(await readFile(log, 'utf8')).toBe('status --json\nserve status --json\n')
})

it('plans private Serve and public MCP separately without issuing any mutating command', async () => {
  const { bin, log } = await fixture(online, null)
  const status = await tailscaleStatus({}, [bin])
  expect(tailscalePlan(status, { remote: true })).toEqual({
    serve: 'configure', funnel: 'configure', commands: [
      'tailscale serve --bg --https=8443 http://127.0.0.1:8792',
      'tailscale funnel --bg --tls-terminated-tcp=443 tcp://127.0.0.1:8787',
    ],
  })
  expect(tailscalePlan(status, { remote: false, existingHttps: true })).toEqual({
    serve: 'skip', funnel: 'skip', commands: [],
  })
  expect(await readFile(log, 'utf8')).toBe('status --json\nserve status --json\n')
})

it('reuses existing mappings only if the target and exposure both match', async () => {
  const { bin } = await fixture(online, {
    TCP: { 443: { TCPForward: '127.0.0.1:8787', TerminateTLS: 'example.test-only.ts.net' }, 8443: { HTTPS: true } },
    Web: { 'example.test-only.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8792' } } } },
    AllowFunnel: { 'example.test-only.ts.net:443': true },
  })
  const status = await tailscaleStatus({}, [bin])
  expect(status).toMatchObject({ serve: true, funnel: true })
  expect(tailscalePlan(status)).toEqual({ serve: 'reuse', funnel: 'reuse', commands: [] })
})

it('limits the private in-process pairing view to peer identity and routing data', async () => {
  const { bin } = await fixture({
    ...online, CurrentTailnet: { MagicDNSSuffix: 'test-only.ts.net', Name: 'sensitive' },
    Peer: { key: { ID: 'device', DNSName: 'test-machine.test-only.ts.net.', UserID: 2, Online: true,
      TailscaleIPs: ['100.64.0.2'], OS: 'hidden', Addrs: ['192.0.2.14'] } },
  })
  const data = await privateTailnetStatus([bin])
  expect(data).toEqual({
    BackendState: 'Running', CurrentTailnet: { MagicDNSSuffix: 'test-only.ts.net' }, Self: online.Self,
    Peer: { key: { ID: 'device', DNSName: 'test-machine.test-only.ts.net.', UserID: 2, Online: true,
      TailscaleIPs: ['100.64.0.2'] } },
  })
})

it('does not plan conflicting background or foreground routes, or disclose an unrelated target', async () => {
  const { bin } = await fixture(online, {
    TCP: { 443: { HTTPS: true } },
    Web: { 'example.test-only.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } } } },
    Foreground: { any: { TCP: { 8443: { HTTPS: true } } } },
  })
  const status = await tailscaleStatus({}, [bin])
  expect(tailscalePlan(status)).toEqual({ serve: 'conflict', funnel: 'conflict', commands: [] })
  expect(JSON.stringify(status)).not.toContain('8080')
})

it('avoids planning modern Serve commands on unsupported clients or pre-1.52 syntax', async () => {
  const { bin } = await fixture({ ...online, Version: '1.48.2' })
  expect(tailscalePlan(await tailscaleStatus({}, [bin])).commands).toEqual([])
})

it.each([
  ['NeedsLogin', 'login'], ['NeedsMachineAuth', 'login'], ['Stopped', 'stopped'],
  ['Starting', 'unknown'], ['NoState', 'unknown'], ['unrecognised', 'unknown'],
])('handles backend state %s without requesting mappings', async (BackendState, state) => {
  const { bin, log } = await fixture({ BackendState })
  expect(await tailscaleStatus({}, [bin])).toEqual({ state })
  expect(await readFile(log, 'utf8')).toBe('status --json\n')
})

it('distinguishes absent, untrusted and unreadable CLI results', async () => {
  expect(await tailscaleStatus({}, [])).toEqual({ state: 'absent' })
  const { bin, log } = await fixture(online)
  await chmod(bin, 0o777)
  expect(await tailscaleStatus({}, [bin])).toEqual({ state: 'unknown' })
  await expect(readFile(log)).rejects.toMatchObject({ code: 'ENOENT' })
  await chmod(bin, 0o700)
  await writeFile(bin, '#!/bin/sh\necho "sensitive login URL" >&2\nexit 1')
  expect(await tailscaleStatus({}, [bin])).toEqual({ state: 'unknown' })
  await writeFile(bin, '#!/bin/sh\necho "bad response"')
  expect(await tailscaleStatus({}, [bin])).toEqual({ state: 'unknown' })
})

it('omits invalid DNS data and does not infer free ports from invalid CLI replies', async () => {
  const { bin } = await fixture({ ...online, Self: { DNSName: 'local.ts.net/path' } })
  expect(await tailscaleStatus({}, [bin])).toEqual({ state: 'online', version: '1.90.2' })
  const second = await fixture(online, { UnknownResponse: {} })
  expect(tailscalePlan(await tailscaleStatus({}, [second.bin]))).toEqual({
    serve: 'unknown', funnel: 'unknown', commands: [],
  })
})

it('does not offer to expose console, host bridge or private admin ports through Funnel', async () => {
  const { bin } = await fixture(online)
  for (const port of [8788, 8791, 8792]) {
    const result = await tailscaleStatus({ privatePort: 8788, mcpPort: port }, [bin])
    expect(tailscalePlan(result).commands).toEqual([])
  }
})

it('treats a public HTTPS handler on the private port as conflicting, even when the proxy matches', async () => {
  const { bin } = await fixture(online, {
    TCP: { 8443: { HTTPS: true } },
    Web: { 'example.test-only.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8792' } } } },
    AllowFunnel: { 'example.test-only.ts.net:8443': true },
  })
  const status = await tailscaleStatus({}, [bin])
  expect(tailscalePlan(status, { existingHttps: true })).toEqual({ serve: 'conflict', funnel: 'skip', commands: [] })
})

it('does not identify a symlinked untrusted binary as a trusted CLI based on its file name', async () => {
  const { bin, log } = await fixture(online)
  const alias = bin + '-link'
  await symlink(bin, alias)
  expect(await tailscaleStatus({}, [alias])).toEqual({ state: 'unknown' })
  await expect(readFile(log)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('does not treat an expired device as online when its daemon is running', async () => {
  const { bin } = await fixture({ ...online, Self: { ...online.Self, Expired: true } })
  expect(await tailscaleStatus({}, [bin])).toEqual({ state: 'login', version: '1.90.2' })
})

it('discovers a Linux user installation after system locations, without trusting PATH or redirected directories', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'gemux-local-ts-')))
  const local = join(home, '.local')
  const bin = join(local, 'bin')
  const command = join(bin, 'tailscale')
  const log = join(home, 'called')
  await mkdir(bin, {recursive:true, mode:0o700})
  await writeFile(command, `#!/bin/sh
test "$HOME/.local/bin/tailscale" = "$0" || exit 1
echo "$*" >>"$HOME/called"
echo '{"BackendState":"Stopped","Version":"1.106.6"}'
`, {mode:0o700})
  const checked: string[] = []
  vi.resetModules()
  vi.doMock('node:os', async () => ({
    ...await vi.importActual<typeof import('node:os')>('node:os'),
    platform: () => 'linux', userInfo: () => ({homedir:home, uid:process.getuid!()}),
  }))
  vi.doMock('node:fs/promises', async () => ({
    ...await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises'),
    realpath: async (path:string) => {
      checked.push(path)
      if (path === home || path.startsWith(home + '/')) return realpath(path)
      throw Object.assign(new Error(), {code:'ENOENT'})
    },
  }))
  onTestFinished(async () => {
    vi.doUnmock('node:os')
    vi.doUnmock('node:fs/promises')
    vi.resetModules()
    await rm(home,{recursive:true,force:true})
  })
  const api = await import('../src/hosts/tailscale.js')
  expect(await api.tailscaleStatus()).toEqual({state:'stopped',version:'1.106.6'})
  expect(checked[0]).toBe('/usr/bin/tailscale')
  expect(await readFile(log,'utf8')).toBe('status --json\n')
  for (const path of [home,local,bin,command]) {
    await chmod(path,0o720)
    expect(await api.tailscaleStatus()).toEqual({state:'unknown'})
    await chmod(path,0o700)
  }
  await rm(command)
  await writeFile(join(home,'other'), '#!/bin/sh\necho \'{"BackendState":"Stopped","Version":"1.106.6"}\'\n', {mode:0o700})
  await symlink(join(home,'other'),command)
  expect(await api.tailscaleStatus()).toEqual({state:'unknown'})
  expect(await readFile(log,'utf8')).toBe('status --json\n')
})
