import type { Review, SouthInputs } from '../mcp/contracts.js'
import type { DiffQuery } from '../sandbox/git-diff.js'
import { PathGuard } from '../sandbox/path-guard.js'
import type { ReadItem, WorkspaceReader } from '../sandbox/reader.js'
import { inspect, readSource } from '../sandbox/read-source.js'
import { redact, sha256 } from '../sandbox/redactor.js'
import { refuse } from './plan.js'
import type { TurnContext } from './turn.js'

/** Apply the exact selection to scans and Git visibility as well as explicit reads. */
export class ReviewGuard extends PathGuard {
  readonly targets: string[]
  private readonly visible = new Set(['.'])

  constructor(ctx: TurnContext) {
    super(ctx.workspace.root, { ...ctx.workspace, protected_paths: ctx.protected_paths })
    this.targets = [...new Set(ctx.review_paths ?? ctx.review_changes?.map(item => item.path))].sort()
    if (!this.targets.length || ctx.mode !== 'readonly') refuse('REVIEW_SCOPE')
    for (const path of this.targets) {
      let prefix = ''
      for (const part of path.split('/')) {
        prefix = prefix ? prefix + '/' + part : part
        this.visible.add(prefix)
      }
    }
  }

  override async read(path: string, options?: Parameters<PathGuard['read']>[1]) {
    if (!this.visible.has(path)) refuse('FORBIDDEN_PATH')
    return super.read(path, { ...options, followSymlinks: false })
  }

  override async write(): Promise<never> {
    refuse('FORBIDDEN')
  }
}

type Span = [start: number, end: number]
type Requests = SouthInputs['batch_read']['items']

function startOf(text: string, line: number) {
  let offset = 0
  for (let i = 1; i < line; i++) {
    const next = text.indexOf('\n', offset)
    if (next === -1) return text.length
    offset = next + 1
  }
  return offset
}

function covered(ranges: Span[], start: number, limit: number) {
  let end = start
  for (const [first, last] of ranges) {
    if (first > end) break
    end = Math.max(end, last)
    if (end >= limit) return true
  }
  return false
}

/** Per-stage evidence consists of delivered spans on one exact file version.
 * Reading for a digest alone grants no coverage. */
export class ReviewProof {
  private baseline?: string
  private readonly original = new Map<string, string | null>()
  private readonly reads = new Map<string, Span[]>()
  private readonly diffs = new Map<string, Set<string>>()
  private readonly staged = new Set<string>()
  private readonly unstaged = new Set<string>()

  constructor(private readonly guard: ReviewGuard, private readonly ctx: TurnContext,
      private readonly reader: WorkspaceReader) {}

  private async source(path: string) {
    const entry = await inspect(this.guard, path)
    if (!entry) return
    const source = await readSource(entry, 8 * 1024 * 1024)
    if ('error' in source) refuse(source.error)
    return source
  }

  async version(initialize = false) {
    const versions = []
    for (const path of this.guard.targets) {
      const hash = (await this.source(path))?.hash ?? null
      if (initialize) this.original.set(path, hash)
      versions.push([path, hash])
    }
    // The index can change without a single working-file byte changing.
    if (this.ctx.review_current) {
      for (const view of ['staged', 'unstaged'] as const) {
        let cursor: string | undefined
        do {
          const page = await this.reader.gitDiff({ view, cursor })
          for (const file of page.files) {
            if (file.error || file.redacted_only) refuse('REVIEW_INCOMPLETE', { missing: [file.path] })
            if (initialize) this[view].add(file.path)
            versions.push([view, file.path, file.status, sha256(file.text)])
          }
          cursor = page.cursor
        } while (cursor)
      }
    }
    return sha256(JSON.stringify([versions, this.ctx.review_base, this.ctx.review_current]))
  }

  async start() {
    this.baseline = await this.version(true)
    for (const change of this.ctx.review_changes ?? []) {
      if (this.original.get(change.path) !== sha256(change.after)) refuse('REVIEW_STALE')
    }
  }

  async observe(items: ReadItem[], hashes: Map<string, string>, requests?: Requests) {
    for (const item of items) {
      const { path, text, request_indices, start_offset = 0 } = item
      if (text === undefined || item.error || !this.guard.targets.includes(path)) continue
      const source = await this.source(path)
      if (!source || hashes.get(path) !== source.hash || source.hash !== this.original.get(path)) refuse('REVIEW_STALE')
      const first = Math.min(...request_indices.map(i => requests?.[i]?.start_line ?? 1))
      const start = startOf(source.text, first) + start_offset
      if (!source.text.startsWith(text, start)) refuse('REVIEW_STALE')
      const ranges = this.reads.get(path) ?? []
      ranges.push([start, start + text.length])
      this.reads.set(path, ranges)
    }
  }

  async diff(query: DiffQuery) {
    const { review_changes, review_base, review_current } = this.ctx
    const view = query.view ?? (review_changes ? 'turn' : review_base ? 'base' : 'unstaged')
    if ((view === 'turn' && !review_changes) || (view === 'base' && !review_base) ||
        ((view === 'staged' || view === 'unstaged') && !review_current) ||
        (query.base_ref && query.base_ref !== review_base)) refuse('REVIEW_SCOPE')
    const page = await this.reader.gitDiff({ ...query, view, base_ref: review_base }, review_changes)
    for (const file of page.files) {
      // Cursors are signed for this exact reader, query and version. Reaching the
      // last fragment proves that this stage was given the preceding pages too.
      if (file.error || file.truncated || file.redacted_only || !file.text) continue
      if (file.status === 'M' && (query.context ?? 3) < 3) continue
      const hash = (await this.source(file.path))?.hash ?? null
      if (hash !== this.original.get(file.path) ||
          (view !== 'staged' && (file.status === 'D') !== (hash === null))) refuse('REVIEW_STALE')
      const views = this.diffs.get(file.path) ?? new Set<string>()
      views.add(view)
      this.diffs.set(file.path, views)
    }
    return page
  }

  private async readCovers(path: string, text: string) {
    const ranges = this.reads.get(path)?.toSorted(([a], [b]) => a - b)
    if (!ranges) return false
    if (covered(ranges, 0, text.length)) return true
    const { review_changes, review_base, review_current } = this.ctx
    if (!review_changes && !review_base && !review_current) return false
    const view = review_changes ? 'turn' : review_base ? 'base' : this.unstaged.has(path) ? 'unstaged' : 'staged'
    // Derive required ranges from server-generated hunks, never from caller
    // context settings. Computing this diff grants the reviewer no read credit.
    let cursor: string | undefined
    let patch = ''
    do {
      const page = await this.reader.gitDiff({ path, view, base_ref: review_base, cursor }, review_changes)
      for (const file of page.files) {
        if (file.path !== path || file.status !== 'M' || file.error || file.redacted_only) return false
        patch += file.text
      }
      cursor = page.cursor
    } while (cursor)
    const hunks = [...patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)]
    return hunks.length > 0 && hunks.every(([, line, count = '1']) => {
      const first = startOf(text, Number(line))
      const end = startOf(text, Number(line) + Number(count))
      return end > first && covered(ranges, first, end)
    })
  }

  async report(review?: Review) {
    if (!review) refuse('REVIEW_REQUIRED')
    if (review.verdict === 'APPROVE' && review.findings.some(f => f.severity === 'BLOCKER')) {
      refuse('REVIEW_CONFLICT')
    }
    if (review.findings.some(f => f.path && !this.guard.targets.includes(f.path))) refuse('REVIEW_SCOPE')
    const missing = [], coverage = []
    for (const path of this.guard.targets) {
      const source = await this.source(path)
      const supplied = source && await this.readCovers(path, source.text)
      const diff = this.diffs.get(path)
      const mixed = this.staged.has(path) && this.unstaged.has(path)
      const seenBoth = !mixed || (diff?.has('staged') && (diff.has('unstaged') || supplied))
      if ((!supplied && !diff?.size) || !seenBoth) missing.push(path)
      else coverage.push({ path, sha256: source ? 'sha256:' + source.hash : null, source: supplied ? 'read' : 'diff' })
    }
    const version = await this.version()
    if (version !== this.baseline) refuse('REVIEW_STALE')
    if (missing.length) refuse('REVIEW_INCOMPLETE', { missing, next_action: 'read', retryable: true })
    const findings = review.findings.map(f => ({
      ...f, description: redact(f.description),
      ...(f.recommendation && { recommendation: redact(f.recommendation) }),
    }))
    return { version, coverage, review: { verdict: review.verdict, findings } }
  }
}
