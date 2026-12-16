import { execFile } from 'node:child_process'
import { lstat, realpath, stat } from 'node:fs/promises'
import { platform, userInfo } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { privateOrigin, problem } from '../config/schema.js'

export interface TailscaleStatus {
  state: 'absent' | 'stopped' | 'login' | 'online' | 'unknown'
  version?: string
  dnsName?: string
  /** A matching local mapping is configured. Neither flag establishes connectivity. */
  funnel?: boolean
  serve?: boolean
  serveConflict?: true
  funnelConflict?: true
  mcpPort?: number
}

interface Ports {
  privatePort?: number
  mcpPort?: number
}

// Use the OS account, including for a wrapper's socket lookup. An inherited
// HOME can point inside a workspace and must not select a command to run.
function linuxHome() {
  if (platform() !== 'linux') return
  try {
    const home = userInfo().homedir
    if (isAbsolute(home) && home !== '/') return home
  } catch { /* Minimal containers may not have an account directory. */ }
}

const home = linuxHome()
const local = home && join(home, '.local', 'bin', 'tailscale')
const locations = [
  '/usr/bin/tailscale', '/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  ...(local ? [local] : []),
]
const run = promisify(execFile)
const cliOptions = {
  encoding: 'utf8', cwd: '/', shell: false, killSignal: 'SIGKILL',
  env: { PATH: '/usr/bin:/bin', HOME: home ?? process.env.HOME, TAILSCALE_BE_CLI: '1' },
} as const

// Do not look up a command on a workspace-controlled PATH. Only follow symlinks
// to a known installation (including Homebrew and the standalone macOS app).
async function executable(paths: readonly string[]) {
  if (process.platform === 'win32') return 'unknown'
  let unknown = false
  for (const path of paths) {
    try {
      const bin = await realpath(path)
      if (home && path === local) {
        if (bin !== path) return 'unknown'
        for (const dir of [home, join(home, '.local'), join(home, '.local', 'bin')]) {
          const parent = await lstat(dir)
          if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o022)) return 'unknown'
        }
        const entry = await lstat(path)
        return entry.isFile() && entry.nlink === 1 && entry.uid === process.getuid?.() &&
          (entry.mode & 0o100) && !(entry.mode & 0o022) ? path : 'unknown'
      }
      const file = await stat(bin)
      if (isAbsolute(path) && bin !== local && (paths.includes(bin) ||
          /^\/(?:opt\/homebrew|usr\/local)\/Cellar\/tailscale\/[a-zA-Z0-9._-]+\/bin\/tailscale$/.test(bin)) &&
          file.isFile() && (file.mode & 0o111) && !(file.mode & 0o022) &&
          (file.uid === 0 || file.uid === process.getuid?.())) return bin
      unknown = true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') unknown = true
    }
  }
  return unknown ? 'unknown' : 'absent'
}

async function readStatus(bin: string, args: string[]): Promise<unknown> {
  const { stdout } = await run(bin, args, { ...cliOptions, timeout: 2500, maxBuffer: 2 * 1024 * 1024 })
  return JSON.parse(stdout)
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// Pairing performs its own identity and visibility checks. This intermediate
// view must never be included in the public SDK, status, diagnostics or logs.
const peer = z.object({
  ID: z.string().optional(), UserID: z.number().optional(), DNSName: z.string().optional(),
  Online: z.boolean().optional(), Expired: z.boolean().optional(), Tags: z.array(z.string()).nullish(),
  TailscaleIPs: z.array(z.string()).nullish(), AltSharerUserID: z.number().optional(), ShareeNode: z.boolean().optional(),
})
const pairing = z.object({
  BackendState: z.string(), MagicDNSSuffix: z.string().optional(),
  CurrentTailnet: z.object({ MagicDNSSuffix: z.string() }).nullish(),
  Self: peer, Peer: z.record(z.string(), peer).nullish(),
})

export async function privateTailnetStatus(paths: readonly string[] = locations) {
  const bin = await executable(paths)
  if (bin === 'unknown' || bin === 'absent') return
  const raw = await readStatus(bin, ['status', '--json']).catch(() => undefined)
  const result = pairing.safeParse(raw).data
  return result?.Self.Expired ? undefined : result
}

function dnsName(value: unknown) {
  if (typeof value !== 'string' || value.length > 254) return
  const name = value.toLowerCase().replace(/\.$/, '')
  if (privateOrigin.safeParse('https://' + name + ':8443').success) return name
}

// 'tailscale serve status --json' returns ipn.ServeConfig (or null with no
// configuration). Ignore unrelated service definitions; never echo targets.
const routes = z.strictObject({
  TCP: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
  Web: z.record(z.string(), z.object({ Handlers: z.record(z.string(), z.record(z.string(), z.unknown())) })).default({}),
  AllowFunnel: z.record(z.string(), z.boolean()).default({}),
  Services: z.record(z.string(), z.unknown()).optional(),
})
const serveConfig = routes.extend({
  Foreground: z.record(z.string(), routes).default({}),
})

function safePort(port: number) {
  return Number.isInteger(port) && port > 0 && port < 65536 && ![8788, 8791, 8792].includes(port)
}

function mappingArgs(kind: 'private' | 'public', mcpPort: number) {
  if (kind === 'private') return ['serve', '--bg', '--https=8443', 'http://127.0.0.1:8792']
  if (kind !== 'public' || !safePort(mcpPort)) throw problem('INVALID_REQUEST')
  return ['funnel', '--bg', '--tls-terminated-tcp=443', 'tcp://127.0.0.1:' + mcpPort]
}

/** Internal use only, after network-apply verifies configuration and listener
 * ownership. Never use a plan's printable command as process input. */
export async function setTailscaleMapping(kind: 'private' | 'public', mcpPort: number, paths: readonly string[] = locations) {
  const bin = await executable(paths)
  if (bin === 'absent' || bin === 'unknown') throw problem('TAILSCALE_UNAVAILABLE')
  const args = mappingArgs(kind, mcpPort)
  try {
    const task = run(bin, args, { ...cliOptions, timeout: 12_000, maxBuffer: 64 * 1024 })
    task.child.stdin?.end()
    await task
  } catch (e) {
    // Tailscale can block waiting for browser consent. Suppress login URLs,
    // errors, tailnet details and all output; never answer the prompt here.
    const err = e as { stdout?: string; stderr?: string }
    const auth = /https:\/\/login\.tailscale\.com\//.test(err.stdout + '\n' + err.stderr)
    throw problem(auth ? 'TAILSCALE_AUTH_REQUIRED' : 'TAILSCALE_APPLY_FAILED')
  }
}

function mappings(status: TailscaleStatus, raw: unknown, { privatePort = 8792, mcpPort = 8787 }: Ports) {
  const parsed = serveConfig.safeParse(raw === null ? {} : raw)
  if (!parsed.success || !status.dnsName) return
  const { TCP, Web, AllowFunnel, Foreground } = parsed.data
  const priv = status.dnsName + ':8443'
  const pub = status.dnsName + ':443'
  const web = Web[priv]?.Handlers
  const tmp = Object.values(Foreground)
  const occupied = (port: string) => (config: z.infer<typeof routes>) =>
    port in config.TCP || [...Object.keys(config.Web), ...Object.keys(config.AllowFunnel)].some(k => k.endsWith(':' + port))

  if (privatePort === 8792) {
    status.serve = TCP[8443]?.HTTPS === true && !TCP[8443].TCPForward &&
      web?.['/']?.Proxy === 'http://127.0.0.1:8792' && Object.keys(web).length === 1 &&
      !Object.entries(AllowFunnel).some(([k, on]) => on && k.endsWith(':8443')) && !tmp.some(occupied('8443'))
    if (!status.serve && [parsed.data, ...tmp].some(occupied('8443'))) status.serveConflict = true
  }
  if (safePort(mcpPort)) {
    if (mcpPort !== 8787) status.mcpPort = mcpPort
    status.funnel = AllowFunnel[pub] === true && TCP[443]?.TCPForward === '127.0.0.1:' + mcpPort &&
      TCP[443].TerminateTLS === status.dnsName && !TCP[443].ProxyProtocol && !TCP[443].HTTPS &&
      !Web[pub] && !tmp.some(occupied('443'))
    if (!status.funnel && [parsed.data, ...tmp].some(occupied('443'))) status.funnelConflict = true
  }
}

export async function tailscaleStatus(options: Ports = {}, paths: readonly string[] = locations): Promise<TailscaleStatus> {
  const bin = await executable(paths)
  if (bin === 'unknown' || bin === 'absent') return { state: bin }
  // 'status --json' can include the entire tailnet and login URLs. Never log
  // the child error, stderr or the raw result, including when a command fails.
  const raw = await readStatus(bin, ['status', '--json']).catch(() => null)
  if (!record(raw)) return { state: 'unknown' }
  const out: TailscaleStatus = { state: 'unknown' }
  const version = typeof raw.Version === 'string' && /^(\d{1,4}\.\d{1,4}\.\d{1,5})(?:-|$)/.exec(raw.Version)
  if (version) out.version = version[1]
  switch (raw.BackendState) {
    case 'Stopped': out.state = 'stopped'; break
    case 'NeedsLogin':
    case 'NeedsMachineAuth': out.state = 'login'; break
    case 'Running': {
      const self = peer.safeParse(raw.Self).data
      if (!self) break
      if (self.Expired) {
        out.state = 'login'
        break
      }
      if (self.Online === false) break
      out.state = 'online'
      out.dnsName = dnsName(self.DNSName)
      if (out.dnsName) mappings(out, await readStatus(bin, ['serve', 'status', '--json']).catch(() => undefined), options)
      break
    }
  }
  return out
}

/** Read-only preparation plan. The caller must verify the local listeners
 * before applying any change and recheck the resulting mappings afterwards. */
export function tailscalePlan(status: TailscaleStatus, { remote = true, existingHttps = false } = {}) {
  // The current command syntax was introduced in Tailscale 1.52.
  const [major, minor] = status.version?.split('.').map(Number) ?? []
  const ready = status.state === 'online' && dnsName(status.dnsName) &&
    (major > 1 || (major === 1 && minor >= 52))
  const mcpPort = status.mcpPort ?? 8787
  const serve = !remote ? 'skip' : !ready || status.serve === undefined ? 'unknown' :
    status.serveConflict ? 'conflict' : status.serve ? 'reuse' : 'configure'
  const funnel = existingHttps ? 'skip' : !ready || status.funnel === undefined || !safePort(mcpPort) ? 'unknown' :
    status.funnelConflict ? 'conflict' : status.funnel ? 'reuse' : 'configure'
  const commands: string[] = []
  if (serve === 'configure') commands.push('tailscale ' + mappingArgs('private', mcpPort).join(' '))
  if (funnel === 'configure') commands.push('tailscale ' + mappingArgs('public', mcpPort).join(' '))
  return { serve, funnel, commands }
}
