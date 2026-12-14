import { fault } from '../store/sqlite.js'

interface Slot {
  session: string
  controller: string
  project: string
}

/** Fairness applies only among jobs that can actually start. Queuing reserves nothing. */
export class Scheduler<T extends Slot> {
  private readonly waiting = new Set<T>()
  private readonly active = new Set<T>()
  private readonly controllers = new Map<string, number>()
  private readonly projects = new Map<string, number>()
  private clock = 0
  private retry?: NodeJS.Timeout
  private closed = false

  constructor(
    private readonly capacity: () => number,
    private readonly reserve: (entry: T) => boolean,
    private readonly start: (entry: T) => void,
  ) {
    const initial = capacity()
    if (!Number.isSafeInteger(initial) || initial <= 0) throw fault('INVALID_CAPACITY')
  }

  add(entry: T) {
    this.waiting.add(entry)
    this.pump()
  }

  remove(entry: T) {
    this.waiting.delete(entry)
    this.active.delete(entry)
    this.pump()
  }

  close() {
    this.closed = true
    clearTimeout(this.retry)
    this.waiting.clear()
  }

  private pump() {
    if (this.closed) return
    clearTimeout(this.retry)
    while (this.waiting.size && this.active.size < this.capacity()) {
      const sessions = new Set([...this.active].map(job => job.session))
      const ready: T[] = []
      for (const entry of this.waiting) {
        if (!sessions.has(entry.session)) ready.push(entry)
      }
      ready.sort((a, b) =>
        (this.controllers.get(a.controller) ?? 0) - (this.controllers.get(b.controller) ?? 0) ||
        (this.projects.get(a.project) ?? 0) - (this.projects.get(b.project) ?? 0))
      const next = ready.find(this.reserve)
      if (!next) {
        // A different local engine may own the physical reservation.
        if (ready.length) this.retry = setTimeout(() => this.pump(), 250).unref()
        return
      }
      this.waiting.delete(next)
      this.active.add(next)
      this.controllers.set(next.controller, ++this.clock)
      this.projects.set(next.project, this.clock)
      this.start(next)
    }
  }
}
