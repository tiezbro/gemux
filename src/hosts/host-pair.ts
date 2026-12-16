import { createHash } from 'node:crypto'
import { isIPv4, isIPv6 } from 'node:net'
import { privateOrigin, problem } from '../config/schema.js'
import { privateTailnetStatus } from './tailscale.js'

function privateIP(value: string) {
  if (isIPv4(value)) return /^100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./.test(value)
  return isIPv6(value) && /^fd7a:115c:a1e0:/i.test(value)
}

// Only the local pairing client needs the address. Never log the status,
// peer addresses or user details, or forward them to the management UI.
export async function privateHosts(
  status: () => ReturnType<typeof privateTailnetStatus> = privateTailnetStatus,
): Promise<Array<{origin: string; ip: string; nodeId: string}>> {
  const net = await status()
  const suffix = net?.CurrentTailnet?.MagicDNSSuffix ?? net?.MagicDNSSuffix
  const me = net?.Self
  if (net?.BackendState !== 'Running' || !me?.ID || me.Online === false || me.Expired || !suffix ||
      !me.UserID || !Number.isSafeInteger(me.UserID) || me.UserID < 0 || me.Tags?.length) {
    throw problem('TAILNET_UNAVAILABLE')
  }
  const peers = []
  for (const peer of Object.values(net.Peer ?? {})) {
    if (!peer.ID || peer.ID === me.ID || peer.UserID !== me.UserID || peer.Online !== true ||
        peer.Tags?.length || peer.Expired || peer.ShareeNode || peer.AltSharerUserID) continue
    const dns = peer.DNSName?.toLowerCase().replace(/\.$/, '')
    const ip = peer.TailscaleIPs?.find(privateIP)
    const origin = 'https://' + dns + ':8443'
    if (dns && ip && dns.slice(dns.indexOf('.') + 1) === suffix && privateOrigin.safeParse(origin).success) {
      // Bind both machines and their Tailscale owner. Names and IPs can be reassigned.
      const nodeId = createHash('sha256').update(JSON.stringify([me.UserID, me.ID, peer.ID])).digest('hex')
      peers.push({origin, ip, nodeId})
    }
  }
  return peers
}
