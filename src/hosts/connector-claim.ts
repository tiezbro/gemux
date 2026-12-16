import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import type { ConfigManager } from '../config/manager.js'
import { problem } from '../config/schema.js'
import { connectorOrigin, systemClipboard } from '../control-web/connector.js'

export interface ConnectorRequest {
  id: string
  device: string
  until: number
}

function transferKey(key: string, channel: string, id: string) {
  return createHmac('sha256', key).update('gemux-connector-v1\n' + channel + '\n' + id).digest()
}

// The command runs independently from the resident poller. Only the current
// remote device, on the original command channel, can redeem an approval.
export class ConnectorClaim {
  #pending?: ConnectorRequest & { approved: boolean; revision: string; channel: string }
  constructor(private config: ConfigManager) {
    config.subscribe(() => this.clear())
  }

  // A console gesture may target only the already established resident
  // channel. The command-line flow remains separate and cannot redeem it.
  #challenge?: ConnectorRequest & { channel: string }
  #resident?: ConnectorRequest & {
    channel: string; sent: boolean; finish: (copied?: boolean) => void
  }

  clear() {
    this.#pending = undefined
    this.cancelResident()
  }

  cancelResident() {
    this.#challenge = undefined
    this.#resident?.finish()
  }

  challenge(channel: string, device: string) {
    if (this.view() || this.#resident || this.config.paused || this.config.pendingRestart ||
        !this.config.current.bridge?.private_origin || !connectorOrigin(this.config.current)) return
    const current = this.#challenge
    if (current && current.until > Date.now() && current.channel === channel && current.device === device) return current.id
    const id = randomBytes(12).toString('hex')
    this.#challenge = { channel, device, id, until: Date.now()+60_000 }
    return id
  }

  copy(channel: string, device: string, challenge: string) {
    if (this.challenge(channel,device) !== challenge) throw problem('CONNECTOR_UNAVAILABLE')
    this.#challenge = undefined
    return new Promise<boolean | undefined>(resolve => {
      const timer = setTimeout(() => finish(),8000)
      const finish = (result?: boolean) => {
        clearTimeout(timer)
        this.#resident = undefined
        resolve(result)
      }
      this.#resident = { channel, device, id:randomBytes(12).toString('hex'), until:Date.now()+8000, sent:false, finish }
    })
  }

  dispatch(channel: string, device: string, key: string) {
    const request = this.#resident
    if (!request || request.sent || request.channel !== channel || request.device !== device) return
    if (Date.now() >= request.until || this.config.paused || this.config.pendingRestart) {
      request.finish()
      return
    }
    request.sent = true
    return { clipboard:this.seal(channel,request.id,key), id:request.id, until:request.until }
  }

  acknowledge(channel: string, device: string, id: string, copied: boolean) {
    const item = this.#resident
    if (!item?.sent || item.channel !== channel || item.device !== device || item.id !== id ||
        item.until <= Date.now()) throw problem('CONNECTOR_EXPIRED')
    item.finish(copied)
  }

  view() {
    const item = this.#pending
    if (!item) return
    if (item.until <= Date.now() || item.revision !== this.config.revision ||
        this.config.paused || this.config.pendingRestart) {
      this.clear()
      return
    }
    const { id, device, until, approved } = item
    return { id, device, until, approved }
  }

  start(channel: string, device: string) {
    if (this.view() || this.#resident) throw problem('CONNECTOR_BUSY')
    this.#challenge = undefined
    const config = this.config
    if (config.paused || config.pendingRestart || !config.current.bridge?.private_origin ||
        !connectorOrigin(config.current)) throw problem('CONNECTOR_UNAVAILABLE')
    const request = { id: randomBytes(12).toString('hex'), device, until: Date.now() + 60_000 }
    this.#pending = { ...request, channel, approved:false, revision:config.revision }
    return request
  }

  approve(id: string, device: string) {
    const claim = this.view()
    if (!claim || claim.approved || claim.id !== id || claim.device !== device) return false
    this.#pending!.approved = true
    return true
  }

  take(channel: string, device: string, id: string, key: string) {
    const item = this.view()
    if (!item || item.id !== id || item.device !== device || this.#pending?.channel !== channel) {
      throw problem('CONNECTOR_EXPIRED')
    }
    if (!item.approved) return null
    // Consume before any response. Lost acknowledgments require fresh consent.
    this.clear()
    return this.seal(channel,id,key)
  }

  private seal(channel: string, id: string, key: string) {
    const config = this.config.current
    const site = connectorOrigin(config)
    if (!site) throw problem('CONNECTOR_UNAVAILABLE')
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', transferKey(key,channel,id), iv)
    const data = cipher.update(site + '/mcp/' + config.server.mcp_secret)
    return Buffer.concat([iv,data,cipher.final(),cipher.getAuthTag()]).toString('base64')
  }
}

export async function copySealedConnector(payload: string, key: string, channel: string, id: string) {
  try {
    if (typeof payload !== 'string' || payload.length > 16384) throw problem('INVALID_CONNECTOR')
    const bytes = Buffer.from(payload,'base64')
    const decipher = createDecipheriv('aes-256-gcm',transferKey(key,channel,id),bytes.subarray(0,12))
    decipher.setAuthTag(bytes.subarray(-16))
    const value = Buffer.concat([decipher.update(bytes.subarray(12,-16)),decipher.final()]).toString()
    const target = new URL(value)
    if (target.protocol !== 'https:' || !/^\/mcp\/[a-f0-9]{64}$/.test(target.pathname) ||
        target.origin + target.pathname !== value) throw problem('INVALID_CONNECTOR')
    await systemClipboard(value)
  } catch {
    // Clipboard, parser and crypto errors can contain raw arguments.
    throw problem('CONNECTOR_COPY_FAILED')
  }
}
