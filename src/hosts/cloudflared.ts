import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, openSync, realpathSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { inside } from '../config/paths.js'
import type { Config } from '../config/schema.js'
import { connectorOrigin } from '../control-web/connector.js'

export type TunnelProcess = 'starting' | 'running' | 'stopped' | 'missing' | 'unsafe' | 'failed' | 'exited'
interface ManagedTunnel {
  readonly status: TunnelProcess
  close(): Promise<void>
}

// Ignore PATH (including project node_modules/.bin and relative search entries).
function executable(config: Config, paths: string[]) {
  for (const path of paths) {
    try {
      const binary = realpathSync(path)
      const file = statSync(binary)
      if (!file.isFile() || !(file.mode & 0o111) || (file.mode & 0o022) ||
          (file.uid !== 0 && file.uid !== process.getuid?.())) continue
      if (Object.values(config.workspaces).some(workspace => inside(workspace.root, binary))) continue
      return binary
    } catch { /* Not installed at this location. */ }
  }
}

// Unlink before writing. The child reads the inherited file with --token-file.
// A positional write leaves the shared read offset at zero on macOS.
function anonymousFile(dir: string, contents: string) {
  const path = join(dir, '.tunnel-' + randomUUID())
  const fd = openSync(path, 'wx+', 0o600)
  try {
    unlinkSync(path)
    if (writeSync(fd, contents, 0, 'utf8') !== Buffer.byteLength(contents)) throw Error('SHORT_WRITE')
    return fd
  } catch (err) {
    closeSync(fd)
    throw err
  }
}

/** Run a pre-provisioned, remotely managed tunnel. DNS and ingress rules belong
 * to the operator. The default off mode must not touch an external service. */
export function startCloudflared(config: Config, stateDir: string, paths = [
  '/usr/local/bin/cloudflared', '/usr/bin/cloudflared', '/opt/homebrew/bin/cloudflared',
  join(homedir(), '.local/bin/cloudflared'),
]): ManagedTunnel | undefined {
  const { mode, token } = config.tunnel
  if (mode !== 'cloudflared') return
  const unavailable = (status: TunnelProcess): ManagedTunnel => ({ status, async close() {} })
  if (!['linux', 'darwin'].includes(process.platform) || !token || !connectorOrigin(config)) {
    return unavailable('unsafe')
  }
  const command = executable(config, paths)
  if (!command) return unavailable('missing')
  const files: number[] = []
  try {
    files.push(anonymousFile(stateDir, token))
    // An explicit empty mapping also precludes unrelated machine-wide ingress.
    files.push(anonymousFile(stateDir, '{}\n'))
    const child = spawn(command, ['tunnel', '--config', '/dev/fd/4', '--no-autoupdate',
      '--metrics', '127.0.0.1:0', '--loglevel', 'error', '--grace-period', '3s', 'run', '--token-file', '/dev/fd/3'], {
      cwd: stateDir, env: { HOME: stateDir, PATH: '/usr/bin:/bin' },
      shell: false, stdio: ['ignore', 'ignore', 'ignore', ...files],
    })
    let status: TunnelProcess = 'starting'
    let stopping = false
    let timer: NodeJS.Timeout | undefined
    const terminate = () => { if (child.pid && child.exitCode == null && !child.signalCode) child.kill('SIGKILL') }
    process.once('exit', terminate)
    const closed = new Promise<void>(resolve => {
      child.once('spawn', () => { status = 'running' })
      child.on('error', () => { status = 'failed' })
      child.once('close', () => {
        clearTimeout(timer)
        process.off('exit', terminate)
        if (status !== 'failed') status = stopping ? 'stopped' : 'exited'
        resolve()
      })
    })
    return {
      get status() { return status },
      close() {
        if (!stopping && child.pid && child.exitCode == null && !child.signalCode) {
          stopping = true
          timer = setTimeout(terminate, 4_000).unref()
          child.kill('SIGTERM')
        }
        return closed
      },
    }
  } catch {
    return unavailable('failed')
  } finally {
    for (const fd of files) closeSync(fd)
  }
}
