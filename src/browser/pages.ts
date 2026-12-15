import { availableParallelism, freemem, loadavg } from 'node:os'
import { problem } from '../config/schema.js'
import type { Wake } from './dispatcher.js'

export type PageInspection =
  | { status: 'ready', chatId?: string }
  | { status: 'blocked', chatId?: string, reason?: 'login' | 'approval' | 'draft' }
  | { status: 'deleted' | 'missing' | 'unknown' }

export interface PageDriver {
  /** Allocate a new, dedicated tab, never adopt a tab found by URL or recency. */
  open(chatId?: string): Promise<string>
  /** Only return deleted for a positively identified, deleted bound conversation.
   * Drafts, pending approvals and login prompts must not report ready.
   * Only include a blocked chatId if the sender's receipt was verified. */
  inspect(pageId: string): Promise<PageInspection>
  close(pageId: string): Promise<void>
  /** A confirmed developer wake, excluding repair and review stages. */
  dispatched?(delegationId: string): void
}

export interface PageState {
  /** Legacy page records stay readable for history and safe archival only. */
  mode?: 'task' | 'chat'
  archived: boolean
  chatId?: string
  pending?: boolean
}

export interface PageStore {
  load(bindingId: string): PageState | undefined
  /** Saving a chat already owned by another binding must fail atomically. */
  save(bindingId: string, state: PageState): void
}

export interface PageLease {
  readonly pageId: string
  readonly chatId?: string
  /** Call exactly once after the final page check, before submitting any input. */
  markSending(): Promise<void>
  /** Supply the conversation from the sender's receipt, not from task input. */
  bind(chatId: string): Promise<void>
  /** Release only after all in-flight actions on this page have settled. */
  release(): Promise<void>
}

interface PageOptions {
  max_tabs?: number
  max_concurrency?: number
  limits?: () => { tabs: number, concurrency: number }
}

// Admission estimates only, not measured page sizes or account quotas. Never
// pre-open pages to fill these slots or interrupt a lease when pressure rises.
export function hostLimits() {
  const tabs = Math.max(1, Math.floor(freemem() / (256 * 1024 * 1024)))
  const concurrency = Math.max(1, availableParallelism() - Math.ceil(loadavg()[0]))
  return { tabs, concurrency }
}

interface Slot {
  key: string
  id: string
  audit: boolean
  chatId?: string
  pageId?: string
  busy: boolean
  closing?: Promise<void>
  pending?: boolean
  archived?: boolean
}

export class BrowserPages {
  private readonly slots = new Map<string, Slot>()
  private closed = false

  constructor(
    private readonly driver: PageDriver,
    private readonly store: PageStore,
    private readonly options: PageOptions = {},
  ) {}

  get tabCount() { return [...this.slots.values()].filter(s => s.pageId).length }
  get activeSlots() { return [...this.slots.values()].filter(s => s.busy).length }

  private limits() {
    const sample = (this.options.limits ?? hostLimits)()
    const tabs = Math.min(sample.tabs, this.options.max_tabs ?? Infinity)
    const concurrency = Math.min(tabs, sample.concurrency, this.options.max_concurrency ?? Infinity)
    if (!Number.isSafeInteger(tabs) || !Number.isSafeInteger(concurrency) || concurrency < 1) {
      throw problem('INVALID_CAPACITY')
    }
    return { tabs, concurrency }
  }

  get capacity() { return this.limits().concurrency }

  async rebalance() {
    const { tabs } = this.limits()
    for (const slot of [...this.slots.values()]) {
      if (slot.archived || slot.audit || this.slots.size > tabs) await this.retire(slot)
    }
  }

  async archive(id: string) {
    this.store.save(id, { ...this.store.load(id), archived: true })
    const selected = [...this.slots.values()].filter(slot => slot.id === id)
    for (const slot of selected) slot.archived = true
    for (const slot of selected) await this.retire(slot)
  }

  async unarchive(id: string) {
    const state = this.store.load(id)
    if (state?.archived) this.store.save(id, { ...state, archived: false })
  }

  async close() {
    this.closed = true
    for (const slot of this.slots.values()) await this.retire(slot)
  }

  async acquire(wake: Pick<Wake, 'binding_id' | 'role'> & Partial<Pick<Wake, 'delegation_id'>>): Promise<PageLease> {
    const { binding_id: id, role } = wake
    if (this.closed) throw problem('PAGE_CLOSED')
    const state = this.store.load(id)
    if (state?.archived) throw problem('PAGE_ARCHIVED')
    if (state?.pending) throw problem('PAGE_PENDING')
    if (state?.mode === 'chat') throw problem('MODEL_UNAVAILABLE')
    const audit = role === 'reviewer'
    const key = (audit ? 'review:' : 'work:') + id
    const slot: Slot = this.slots.get(key) ?? { key, id, audit, busy: false }
    if (slot.closing) {
      await slot.closing
      return this.acquire(wake)
    }
    if (slot.busy || (audit && slot.pageId)) throw problem('PAGE_BUSY')
    if ([...this.slots.values()].filter(page => page.busy).length >= this.capacity) throw problem('PAGE_CAPACITY')
    slot.chatId = audit ? undefined : state?.chatId
    slot.archived = false
    slot.busy = true
    this.slots.set(key, slot)
    try {
      if (this.slots.size > this.limits().tabs) {
        await this.rebalance()
        if (this.slots.size > this.limits().tabs) throw problem('PAGE_CAPACITY')
      }
      let page = slot.pageId ? await this.driver.inspect(slot.pageId) : undefined
      if (!page || page.status === 'missing') page = await this.open(slot)
      if (page.status === 'deleted' && slot.chatId) {
        await this.driver.close(slot.pageId!)
        slot.pageId = undefined
        this.assertOpen(slot)
        this.store.save(id, { archived: false })
        slot.chatId = undefined
        page = await this.open(slot)
      }
      if (page.status === 'blocked' && page.reason) throw problem('PAGE_' + page.reason.toUpperCase())
      if (page.status !== 'ready') throw problem('PAGE_NOT_READY')
      if (page.chatId !== slot.chatId) throw problem('PAGE_MISMATCH')
      this.assertOpen(slot)
      return this.lease(slot, slot.pageId!, role === 'developer' ? wake.delegation_id : undefined)
    } catch (error) {
      slot.busy = false
      if (!slot.pageId) this.slots.delete(key)
      else if (this.closed || slot.archived || slot.audit) await this.retire(slot)
      throw error
    }
  }

  private assertOpen(slot: Slot) {
    if (this.closed) throw problem('PAGE_CLOSED')
    if (slot.archived || this.store.load(slot.id)?.archived) throw problem('PAGE_ARCHIVED')
  }

  private async open(slot: Slot) {
    this.assertOpen(slot)
    slot.pageId = undefined
    const pageId = await this.driver.open(slot.chatId)
    if (!pageId || [...this.slots.values()].some(other => other.pageId === pageId)) throw problem('PAGE_CONFLICT')
    slot.pageId = pageId
    return this.driver.inspect(pageId)
  }

  private lease(slot: Slot, pageId: string, delegationId?: string): PageLease {
    let released = false
    let sent = false
    return {
      pageId,
      get chatId() { return slot.chatId },
      markSending: async () => {
        if (released) throw problem('PAGE_RELEASED')
        if (this.closed) throw problem('PAGE_CLOSED')
        const state = this.store.load(slot.id)
        if (slot.archived || state?.archived) throw problem('PAGE_ARCHIVED')
        if (sent || state?.pending) throw problem('PAGE_PENDING')
        if (!slot.audit) this.store.save(slot.id, { archived: false, chatId: slot.chatId, pending: true })
        slot.pending = sent = true
      },
      bind: async observed => {
        if (released) throw problem('PAGE_RELEASED')
        if (!sent) throw problem('PAGE_MISMATCH')
        const page = await this.driver.inspect(pageId)
        if (released) throw problem('PAGE_RELEASED')
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(observed) ||
            (page.status !== 'ready' && page.status !== 'blocked') ||
            page.chatId !== observed || (slot.chatId !== undefined && slot.chatId !== observed)) {
          throw problem('PAGE_MISMATCH')
        }
        if ((slot.audit && this.store.load(slot.id)?.chatId === observed) ||
            [...this.slots.values()].some(other => other !== slot && other.chatId === observed)) {
          throw problem('PAGE_CONFLICT')
        }
        if (!slot.audit) this.store.save(slot.id, {
          archived: this.store.load(slot.id)?.archived ?? false, chatId: observed, mode: 'task',
        })
        slot.pending = false
        slot.chatId = observed
        if (delegationId) this.driver.dispatched?.(delegationId)
      },
      release: async () => {
        if (released) return
        released = true
        slot.busy = false
        if (this.closed || slot.archived || slot.audit) await this.retire(slot)
        else {
          this.slots.delete(slot.key)
          this.slots.set(slot.key, slot)
          await this.rebalance()
        }
      },
    }
  }

  private async retire(slot: Slot) {
    if (this.slots.get(slot.key) !== slot || slot.busy || slot.pending || !slot.pageId) return
    // Simultaneous reservations share one eviction. Closing a warm tab must
    // not consume an execution slot or let another acquirer adopt it.
    return slot.closing ??= this.closeIfSafe(slot, slot.pageId).finally(() => { slot.closing = undefined })
  }

  private async closeIfSafe(slot: Slot, pageId: string) {
    const page = await this.driver.inspect(pageId)
    if (page.status !== 'missing') {
      if (page.status !== 'ready' || page.chatId !== slot.chatId) return
      await this.driver.close(pageId)
    }
    this.slots.delete(slot.key)
  }
}
