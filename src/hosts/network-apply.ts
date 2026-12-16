import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { load } from '../config/file.js'
import { problem, type Config } from '../config/schema.js'
import { connectorOrigin } from '../control-web/connector.js'
import { setTailscaleMapping, tailscalePlan, tailscaleStatus } from './tailscale.js'

type Kind = 'private' | 'public'
type Mapping = 'serve' | 'funnel'
interface ApplyOptions {
  configPath: string
  envFile?: string
  stateDir: string
  mode: Kind | 'both'
  verifyListener: (kind: Kind, config: Config, stateDir: string) => Promise<boolean>
}

/** Explicit local CLI operation. Preflight the whole selection before the first
 * mutation. A partial failure never resets the tailnet: reruns verify and
 * reuse each existing mapping instead of replaying or undoing changes. */
export async function applyNetwork(input: ApplyOptions, paths?: readonly string[]) {
  const { mode, verifyListener } = input
  if (!['private', 'public', 'both'].includes(mode) || !input.configPath || !input.stateDir ||
      typeof verifyListener !== 'function') throw problem('INVALID_REQUEST')
  const stateDir = resolve(input.stateDir)
  const read = async () => (await load(resolve(input.configPath), { stateDir, envFile: input.envFile })).config
  const config = await read()
  const mcpPort = config.server.public_port
  const requested: Array<[Kind, Mapping]> = []
  if (mode !== 'public') requested.push(['private', 'serve'])
  if (mode !== 'private') requested.push(['public', 'funnel'])
  const result: Record<Mapping, 'applied' | 'reuse' | 'skip'> = { serve: 'skip', funnel: 'skip' }

  async function inspect() {
    const status = await tailscaleStatus({ mcpPort }, paths)
    if (status.state === 'login') throw problem('TAILSCALE_LOGIN_REQUIRED')
    if (status.state !== 'online' || !status.dnsName) throw problem('TAILSCALE_UNAVAILABLE')
    const origin = 'https://' + status.dnsName
    if (mode !== 'public' && config.bridge?.private_origin !== origin + ':8443')
      throw problem('NETWORK_ORIGIN_MISMATCH')
    if (mode !== 'private' && (config.server.public_host !== '127.0.0.1' || config.tunnel.mode !== 'off' ||
        connectorOrigin(config) !== origin)) throw problem('NETWORK_ORIGIN_MISMATCH')
    const plan = tailscalePlan(status)
    for (const [, route] of requested) {
      if (plan[route] === 'conflict') throw problem('NETWORK_MAPPING_CONFLICT')
      if (plan[route] !== 'reuse' && plan[route] !== 'configure') throw problem('NETWORK_UNVERIFIED')
      if (result[route] !== 'skip' && plan[route] !== 'reuse') throw problem('NETWORK_UNVERIFIED')
    }
    if (!isDeepStrictEqual(await read(), config)) throw problem('NETWORK_CONFIG_CHANGED')
    return plan
  }

  async function verify(kind: Kind) {
    let owned = false
    try { owned = await verifyListener(kind, config, stateDir) } catch { /* redact all listener details */ }
    if (owned !== true) throw problem('NETWORK_LISTENER_UNVERIFIED')
  }

  await inspect()
  for (const [kind] of requested) await verify(kind)
  for (const [kind, route] of requested) {
    await verify(kind)
    if ((await inspect())[route] === 'reuse') {
      result[route] = 'reuse'
      continue
    }
    try {
      await setTailscaleMapping(kind, mcpPort, paths)
    } catch (error) {
      // A failed command may still have committed. Observe the state without
      // retrying or rolling back another process's mapping.
      await inspect()
      throw error
    }
    if ((await inspect())[route] !== 'reuse') throw problem('NETWORK_UNVERIFIED')
    await verify(kind)
    result[route] = 'applied'
  }
  return result
}
