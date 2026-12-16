import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { applyNetwork } from '../src/hosts/network-apply.js'

const server = { public_host: '127.0.0.1', public_port: 8800, mcp_secret: '${SOUTH}', admin_token: '${ADMIN}' }
const dns = 'dev.private-example.ts.net'
const site = 'https://' + dns
const bridge = { port: 8791, public_origin: site, private_origin: site + ':8443' }
const base = { server, bridge, upstream_agents: [], workspaces: {} }
const online = { BackendState: 'Running', Version: '1.90.2', Self: { DNSName: dns + '.', Online: true } }
const local = { Web: { [dns + ':8443']: { Handlers: { '/': { Proxy: 'http://127.0.0.1:8792' } } } }, TCP: { 8443: { HTTPS: true } } }
const external = { TCP: { 443: { TCPForward: '127.0.0.1:8800', TerminateTLS: dns } }, AllowFunnel: { [dns + ':443']: true } }
const both = { ...local, ...external, TCP: { ...local.TCP, ...external.TCP } }
const privateCommand = 'serve --bg --https=8443 http://127.0.0.1:8792'
const publicCommand = 'funnel --bg --tls-terminated-tcp=443 tcp://127.0.0.1:8800'

// A disposable CLI models ipn.ServeConfig. It never uses the machine's
// Tailscale, a credential or any network listener.
async function fixture() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'gemux-mapping-')))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const save = (name: string, payload: unknown) => writeFile(join(dir, name), JSON.stringify(payload))
  const bin = join(dir, 'tailscale')
  const configPath = join(dir, 'gemux.yaml')
  const envFile = join(dir, 'credentials.env')
  const stateDir = join(dir, 'state')
  await mkdir(stateDir, { mode: 0o700 })
  await writeFile(envFile, 'SOUTH=' + 'a'.repeat(64) + '\nADMIN=' + 'b'.repeat(44), { mode: 0o600 })
  await save('gemux.yaml', base)
  await save('status', online)
  await save('routes', {})
  await save('local', local)
  await save('external', external)
  await save('both', both)
  await writeFile(join(dir, 'calls'), '')
  await writeFile(bin, `#!/bin/sh
cd "\${0%/*}" || exit 1
case "$*" in
  "status --json") cat status; exit ;;
  "serve status --json") cat routes; exit ;;
esac
echo "$*" >>calls
case "$*" in
  "${privateCommand}") cp local routes ;;
  "${publicCommand}") if grep -q 8443 routes; then cp both routes; else cp external routes; fi ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 })
  const input = { configPath, envFile, stateDir, mode: 'both' as const, verifyListener: async () => true }
  const calls = () => readFile(join(dir, 'calls'), 'utf8')
  return { input, save, bin, calls }
}

it('applies only the two requested routes after checking each listener, then reuses both on rerun', async () => {
  const { input, bin, calls } = await fixture()
  const verified = new Set<string>()
  const run = () => applyNetwork({ ...input, verifyListener: async (kind, config, stateDir) => {
    verified.add(kind)
    expect(stateDir).toBe(input.stateDir)
    expect(config.server.public_port).toBe(8800)
    return true
  } }, [bin])
  expect(await run()).toEqual({ serve: 'applied', funnel: 'applied' })
  expect(verified).toEqual(new Set(['private', 'public']))
  expect(await run()).toEqual({ serve: 'reuse', funnel: 'reuse' })
  expect(await calls()).toBe(privateCommand + '\n' + publicCommand + '\n')
}, 15_000)

it('rejects both routes if either endpoint is in use or either listener is untrusted', async () => {
  const { bin, input, save, calls } = await fixture()
  await save('routes', { TCP: { 443: { TCPForward: '127.0.0.1:8888' } } })
  await expect(applyNetwork(input, [bin])).rejects.toMatchObject({ code: 'NETWORK_MAPPING_CONFLICT' })
  await save('routes', {})
  await expect(applyNetwork({ ...input, verifyListener: async kind => kind === 'private' }, [bin]))
    .rejects.toMatchObject({ code: 'NETWORK_LISTENER_UNVERIFIED' })
  await save('routes', both)
  await expect(applyNetwork({ ...input, verifyListener: async () => { throw Error('sensitive diagnostic') } }, [bin]))
    .rejects.toMatchObject({ message: 'NETWORK_LISTENER_UNVERIFIED' })
  expect(await calls()).toBe('')
})

it('preserves custom HTTPS, rejects non-loopback tools, mismatched origins and missing explicit endpoints', async () => {
  const { bin, input, save, calls } = await fixture()
  for (const config of [
    { ...base, bridge: { ...bridge, public_origin: 'https://external.example.com' } },
    { ...base, bridge: { ...bridge, private_origin: 'https://different.private-example.ts.net:8443' } },
    { ...base, bridge: { ...bridge, public_origin: undefined } },
    { ...base, bridge: { ...bridge, private_origin: undefined } },
    { ...base, server: { ...server, public_host: '0.0.0.0' } },
  ]) {
    await save('gemux.yaml', config)
    await expect(applyNetwork(input, [bin])).rejects.toMatchObject({ code:'NETWORK_ORIGIN_MISMATCH' })
  }
  await save('gemux.yaml', { ...base, bridge: { ...bridge, public_origin: 'https://external.example.com' } })
  expect(await applyNetwork({ ...input, mode: 'private' }, [bin])).toEqual({serve:'applied', funnel:'skip'})
  expect(await calls()).toBe(privateCommand + '\n')
}, 10_000)

it('does not plan around missing, unauthenticated or unknown network state', async () => {
  const { bin, input, save, calls } = await fixture()
  await expect(applyNetwork(input, [])).rejects.toMatchObject({code:'TAILSCALE_UNAVAILABLE'})
  await save('status', { BackendState: 'NeedsLogin', AuthURL:'https://example.com/private' })
  await expect(applyNetwork(input, [bin])).rejects.toMatchObject({code:'TAILSCALE_LOGIN_REQUIRED'})
  await save('status', online)
  await save('routes', { UnknownFormat: true })
  await expect(applyNetwork(input, [bin])).rejects.toMatchObject({code:'NETWORK_UNVERIFIED'})
  expect(await calls()).toBe('')
})

it('rechecks both the configuration and tailnet after an ownership check', async () => {
  const { bin, input, save, calls } = await fixture()
  await expect(applyNetwork({ ...input, mode: 'public', verifyListener: async () => {
    await save('gemux.yaml', { ...base, server: { ...server, public_port: 8801 } })
    return true
  } }, [bin])).rejects.toMatchObject({code:'NETWORK_CONFIG_CHANGED'})
  await save('gemux.yaml', base)
  await expect(applyNetwork({ ...input, mode: 'private', verifyListener: async () => {
    await save('routes', { AllowFunnel: { [dns + ':8443']: true } })
    return true
  } }, [bin])).rejects.toMatchObject({code:'NETWORK_MAPPING_CONFLICT'})
  expect(await calls()).toBe('')
})

it('does not accept a CLI exit code as proof that the requested mapping persisted', async () => {
  const { input, bin, calls } = await fixture()
  await writeFile(bin, (await readFile(bin, 'utf8')).replace('cp local routes', 'exit 0'))
  await expect(applyNetwork(input, [bin])).rejects.toMatchObject({code:'NETWORK_UNVERIFIED'})
  expect(await calls()).toBe(privateCommand + '\n')
})

it('withholds authorization URLs and supports resuming an interrupted two-route setup', async () => {
  const { input, bin, calls } = await fixture()
  const cli = await readFile(bin, 'utf8')
  await writeFile(bin, cli.replace('cp both routes', 'echo https://login.tailscale.com/f/secret >&2;exit 1'))
  await expect(applyNetwork(input, [bin])).rejects.toMatchObject({ message: 'TAILSCALE_AUTH_REQUIRED' })
  await writeFile(bin, cli)
  expect(await applyNetwork(input, [bin])).toEqual({ serve: 'reuse', funnel: 'applied' })
  expect(await calls()).toBe([privateCommand, publicCommand, publicCommand].join('\n') + '\n')
}, 10_000)

it('detects loss of the existing private mapping while applying the public mapping', async () => {
  const { input, save, bin } = await fixture()
  await save('routes', local)
  await writeFile(bin, (await readFile(bin, 'utf8')).replace('cp both routes', 'cp external routes'))
  await expect(applyNetwork(input, [bin])).rejects.toMatchObject({ code:'NETWORK_UNVERIFIED' })
})

it('does not assume an unknown foreground route is available, or expose credentials on command failure', async () => {
  const { input, save, bin, calls } = await fixture()
  await save('routes', { Foreground: { foreign: { UnknownPortHandler: { 443: {} } } } })
  await expect(applyNetwork({ ...input, mode: 'public' }, [bin])).rejects.toMatchObject({ code: 'NETWORK_UNVERIFIED' })
  expect(await calls()).toBe('')
  await save('routes', {})
  const cli = await readFile(bin, 'utf8')
  await writeFile(bin, cli.replace('cp external routes', 'echo "private output" >&2;exit 1'))
  await expect(applyNetwork({ ...input, mode: 'public' }, [bin])).rejects.toMatchObject({ message: 'TAILSCALE_APPLY_FAILED' })
  expect(await calls()).toBe(publicCommand + '\n')
})
