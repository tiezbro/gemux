import { randomBytes, randomUUID } from 'node:crypto'
import { renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { privateFile } from '../control-web/credentials.js'
import { problem } from '../config/schema.js'
import { version } from '../version.js'
import { sha256 } from '../sandbox/redactor.js'

const hex = z.string().regex(/^[a-f0-9]{64}$/)
const id = z.string().regex(/^[a-f0-9]{16}$/)
const device = z.strictObject({
  name: z.string().regex(/^[a-zA-Z0-9_.-]{1,63}$/),
  version: z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}$/),
  token: hex, account: hex.nullable(),
})
const request = device.extend({ activate: z.literal(true).optional() })
const binding = device.extend({ owner: z.union([hex,z.literal('local')]) })
const record = z.strictObject({
  current: binding.optional(), account: hex.nullable(), retired: z.array(id).max(1024),
}).refine(({current,account}) => !current ||
  (current.account === account && (account !== null || current.owner !== 'local')))
const decision = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('approve'), id, previous: id.nullable() }),
  z.strictObject({ action: z.literal('local'), previous: id.nullable() }),
  z.strictObject({ action: z.literal('revoke'), id }),
])
type Device = z.infer<typeof binding>
const describe = ({ name, version, token, account }: Device) => ({
  id: sha256(token).slice(0,16), name, version, accountBound: account !== null,
})

/** Private to the daemon holding the exclusive state directory. Never return a
 * token, account pin or Serve identity to a console or to another candidate. */
export class HostPairs {
  private readonly pending = new Map<string, { value: Device; until: number; approved?: boolean }>()
  private constructor(private file: string, private saved?: z.infer<typeof record>) {}

  static async open(dir: string) {
    const file = join(dir,'browser-device')
    try {
      return new HostPairs(file, record.parse(JSON.parse((await privateFile(file)).toString())))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw problem('INVALID_DEVICE_STATE')
      return new HostPairs(file)
    }
  }

  get acceptsLegacy() { return !this.saved }

  get localKey() {
    const current = this.saved?.current
    return current?.owner === 'local' ? current.token : undefined
  }

  keyFor(identity: string) {
    const current = this.saved?.current
    return current?.owner === sha256(identity) ? current.token : undefined
  }

  get awaitingAccount() { return this.saved?.current?.account === null }

  // An authenticated command pins the first account without rotating the
  // device key. A retry after a lost acknowledgement must be idempotent.
  bindAccount(token: string, account: string) {
    const current = this.saved?.current
    if (!current || current.owner === 'local' || current.token !== token) throw problem('FORBIDDEN')
    if (current.account === account) return
    if (current.account !== null) throw problem('DEVICE_MISMATCH')
    this.commit({ ...current, account: hex.parse(account) })
  }

  private expire() {
    for (const [key, entry] of this.pending) if (entry.until <= Date.now()) this.pending.delete(key)
  }

  snapshot() {
    this.expire()
    return {
      legacy: this.acceptsLegacy,
      current: this.saved?.current && { ...describe(this.saved.current), local: !!this.localKey },
      pending: [...this.pending.values()].map(({ value, until, approved }) => ({ ...describe(value), until, approved })),
    }
  }

  offer(identity: string, raw: unknown, idle: () => boolean = () => true) {
    if (!identity) throw problem('FORBIDDEN')
    const { activate, ...details } = request.parse(raw)
    const value = { ...details, owner: sha256(identity) }
    const { id } = describe(value)
    if (this.saved?.retired.includes(id)) throw problem('DEVICE_MISMATCH')
    if (this.saved?.current && describe(this.saved.current).id === id) {
      if (this.keyFor(identity) !== value.token) throw problem('FORBIDDEN')
      if (value.account !== this.saved.account) throw problem('DEVICE_MISMATCH')
      return { id, state: 'paired' }
    }
    // A pending device must be bound or explicitly revoked before replacement.
    if (this.awaitingAccount) throw problem('PAIRING_CHANGED')
    if (this.saved?.account && value.account !== this.saved.account) {
      if (value.account === null && !activate) return {id,state:'account-required'}
      throw problem('DEVICE_MISMATCH')
    }
    this.expire()
    const prior = this.pending.get(id)
    if (prior) {
      if (JSON.stringify(prior.value) !== JSON.stringify(value)) throw problem('DEVICE_MISMATCH')
      if (prior.approved && !activate) return { id, state: 'approved' }
      if (prior.approved && activate) {
        if (!idle()) throw problem('STAGE_BUSY')
        this.commit(value)
        return { id, state: 'paired' }
      }
    }
    if (activate) throw problem('PAIRING_CHANGED')
    if (!prior) {
      if (this.pending.size >= 8) throw problem('PAIRING_FULL')
      this.pending.set(id,{ value, until: Date.now() + 300_000 })
    }
    return { id, state: 'pending' }
  }

  change(raw: unknown, idle: () => boolean) {
    const action = decision.parse(raw)
    this.expire()
    const previous = this.saved?.current && describe(this.saved.current).id
    if (action.action === 'local') {
      if (!this.saved?.account || this.localKey || (previous ?? null) !== action.previous) throw problem('PAIRING_CHANGED')
      if (!idle()) throw problem('STAGE_BUSY')
      // Returning to the same machine must never re-enable an old SSH key.
      const local = { owner:'local', account:this.saved.account, version, name:'local', token:randomBytes(32).toString('hex') }
      const path = join(dirname(this.file), 'local-host-' + describe(local).id)
      const options = {mode:0o600,flag:'wx',flush:true}
      writeFileSync(path,local.token+'\n',options)
      try {
        writeFileSync(path+'.account',local.account+'\n',options)
        try { this.commit(local) } catch (error) { unlinkSync(path+'.account'); throw error }
      } catch (error) { unlinkSync(path); throw error }
    } else if (action.action === 'approve') {
      const entry = this.pending.get(action.id)
      if (!entry || (previous ?? null) !== action.previous) throw problem('PAIRING_CHANGED')
      if (!idle()) throw problem('STAGE_BUSY')
      // The connecting client has to publish its credential locally before it
      // can activate. A failed disk write must not displace the current Host.
      if (!entry.approved) {
        this.pending.clear()
        this.pending.set(action.id, { ...entry, approved:true, until:Date.now() + 300_000 })
      }
    } else {
      if (previous !== action.id) throw problem('PAIRING_CHANGED')
      this.commit(undefined)
    }
    return this.snapshot()
  }

  private commit(current: Device | undefined) {
    const previous = this.saved?.current && describe(this.saved.current).id
    const retired = [...(this.saved?.retired ?? [])]
    if (previous && (!current || describe(current).id !== previous)) retired.push(previous)
    const saved = record.parse({ current, account: this.saved?.account ?? current?.account ?? null, retired })
    // No await between checking for active work, updating disk, and switching
    // ownership. Revocation persists even when there is no replacement.
    const temp = this.file + '.' + randomUUID()
    writeFileSync(temp, JSON.stringify(saved), {mode:0o600,flag:'wx',flush:true})
    try { renameSync(temp,this.file) } catch (e) { unlinkSync(temp); throw e }
    this.saved = saved
    this.pending.clear()
  }
}
