import { spawn } from 'node:child_process'
import type { ConfigManager } from '../config/manager.js'
import type { Config } from '../config/schema.js'

export type ClipboardWriter = (text: string) => Promise<void>

/** The endpoint is written to a local helper's stdin only, never argv or an
 * HTTP response. Do not pass on the daemon's tokens, config or proxy variables. */
export async function systemClipboard(value: string) {
  const { WAYLAND_DISPLAY, XDG_RUNTIME_DIR, DISPLAY, XAUTHORITY, HOME } = process.env
  let command: string
  let args: string[] = []
  let env: NodeJS.ProcessEnv = { LANG: 'en_US.UTF-8' }
  if (process.platform === 'darwin') {
    command = '/usr/bin/pbcopy'
  } else if (process.platform === 'linux' && WAYLAND_DISPLAY?.match(/^wayland-\d+$/) && XDG_RUNTIME_DIR) {
    command = '/usr/bin/wl-copy'
    args = ['--paste-once', '--type', 'text/plain']
    env = { ...env, WAYLAND_DISPLAY, XDG_RUNTIME_DIR }
  } else if (process.platform === 'linux' && DISPLAY?.match(/^:\d+(?:\.\d+)?$/)) {
    command = '/usr/bin/xclip'
    args = ['-selection', 'clipboard', '-loops', '1']
    env = { ...env, DISPLAY, XAUTHORITY, HOME }
  } else throw new Error('NO_LOCAL_CLIPBOARD')
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      env, shell: false, stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000, killSignal: 'SIGKILL',
    })
    child.on('error', reject)
    child.stdin.on('error', reject)
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('CLIPBOARD_FAILED')))
    child.stdin.end(value)
  })
}

export function connectorOrigin({ bridge, tunnel }: Pick<Config, 'bridge' | 'tunnel'>) {
  const sites = new Set([bridge?.public_origin, tunnel.public_url].filter(Boolean))
  if (sites.size !== 1) return
  const [site] = sites
  if (site?.startsWith('https://') && new URL(site).origin === site) return site
}

export function localConnector(manager: ConfigManager, write: ClipboardWriter = systemClipboard) {
  function revision() {
    const site = connectorOrigin(manager.current)
    if (site && site === connectorOrigin(manager.configured) && !manager.paused) return manager.revision
  }
  return {
    revision,
    link(expectedOrigin: string) {
      const origin = connectorOrigin(manager.current)
      if (!origin || expectedOrigin !== origin || !revision() || manager.pendingRestart) return
      return origin + '/mcp/' + manager.current.server.mcp_secret
    },
    async copy(expected: string) {
      if (expected !== revision()) return
      const cfg = manager.current
      try {
        await write(connectorOrigin(cfg) + '/mcp/' + cfg.server.mcp_secret)
        return true
      } catch {
        // A clipboard provider's error can contain the input.
        return false
      }
    },
  }
}
