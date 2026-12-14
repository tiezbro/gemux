import type { SouthInputs } from '../mcp/contracts.js'
import type { PathGuard } from '../sandbox/path-guard.js'
import type { ReadItem } from '../sandbox/reader.js'
import { inspect, readSource } from '../sandbox/read-source.js'
import { sha256 } from '../sandbox/redactor.js'
import { refuse } from './plan.js'

export interface Satisfied {
  step_id: string
  path: string
  sha256: string
}

type Patch = SouthInputs['safe_patch']

export interface Conflict {
  step_id: string
  operation_id: string
  plan_version: number
  paths: string[]
  next_action: 'retry_patch' | 'reconcile' | 'replan'
  current?: string
  candidate?: string
}

// Only a leading, ordinary line comment is treated as independent. Never
// discard compiler pragmas, directives, imports or inline program content.
function program(path: string, text: string) {
  if (!/\.[cm]?[jt]sx?$/.test(path)) return
  let offset = 0
  for (const line of text.split('\n')) {
    if (!/^\/\/ [\p{L}\p{N} .,]{1,256}\r?$/u.test(line) || /\b(?:eslint|prettier|istanbul|c8|tslint)\b/i.test(line)) break
    offset += line.length + 1
  }
  return text.slice(offset)
}

function replace(source: string, prior: string, next: string) {
  const index = source.indexOf(prior)
  if (!prior || index < 0 || source.indexOf(prior, index + 1) !== -1) return
  return source.slice(0, index) + next + source.slice(index + prior.length)
}

/** Keep only complete, previously supplied, unmasked text in stage memory.
 * Partial reads still authorize ordinary CAS, but cannot prove equivalence. */
export class ReadEvidence {
  readonly hashes = new Map<string, string>()
  private readonly originals = new Map<string, string>()
  private bytes = 0

  constructor(private readonly guard: PathGuard) {}

  forget(path: string) {
    this.bytes -= Buffer.byteLength(this.originals.get(path) ?? '')
    this.originals.delete(path)
    this.hashes.delete(path)
  }

  observe(items: ReadItem[]) {
    for (const { path, text } of items) {
      if (text === undefined || this.hashes.get(path) !== sha256(text)) continue
      this.bytes -= Buffer.byteLength(this.originals.get(path) ?? '')
      this.bytes += Buffer.byteLength(text)
      this.originals.set(path, text)
      while (this.bytes > 16 * 1024 * 1024) {
        const first = this.originals.keys().next().value!
        this.bytes -= Buffer.byteLength(this.originals.get(first)!)
        this.originals.delete(first)
      }
    }
  }

  async current(path: string) {
    const file = await readSource(await inspect(this.guard, path), 8 * 1024 * 1024)
    return 'hash' in file ? file : undefined
  }

  async check(satisfied: Satisfied[] = []) {
    for (const item of satisfied) {
      if ((await this.current(item.path))?.hash !== item.sha256) refuse('VERIFICATION_CHANGED')
    }
  }

  async compare(input: Patch, paths: string[]): Promise<Conflict | Satisfied | undefined> {
    const { step_id, operation_id, plan_version } = input
    const block: Conflict = { step_id, operation_id, plan_version, paths, next_action: 'reconcile' }
    if (input.edits.length !== 1) return block
    const { path, create, old_str, new_str, expected_sha256 } = input.edits[0]
    const current = await this.current(path)
    if (!current) return this.hashes.has(path) ? block : undefined
    const before = this.originals.get(path)
    const hash = this.hashes.get(path)
    if (!create && (!hash || expected_sha256 !== 'sha256:' + hash.slice(0, 16) || current.hash === hash)) return
    if (paths.length !== 1 || sha256(current.text) !== current.hash) return block
    if (!create && (before === undefined || sha256(before) !== hash)) return block
    const expected = create ? new_str : replace(before!, old_str, new_str)
    if (expected !== undefined && sha256(expected) === current.hash) return { step_id, path, sha256: current.hash }
    if (create || before === undefined || expected === undefined) return block
    const candidate = replace(current.text, old_str, new_str)
    if (candidate === undefined) return block
    const body = program(path, before)
    if (body?.includes(old_str) && body === program(path, current.text)) {
      return { ...block, next_action: 'retry_patch', current: current.hash, candidate: sha256(candidate) }
    }
    // A new guard immediately before the target can be retained verbatim.
    // Require an explicit acceptance criterion before accepting that replan.
    const start = before.indexOf(old_str)
    const prefix = before.slice(0, start)
    const suffix = before.slice(start)
    if (body && current.text.startsWith(prefix) && current.text.endsWith(suffix)) {
      const inserted = current.text.slice(start, -suffix.length)
      if (/^[ \t]*if\s*\([!\w .<>=+-]+\)\s*return(?: [\w.-]+)?;?[ \t]*\r?\n$/.test(inserted)) {
        return { ...block, next_action: 'replan', current: current.hash, candidate: sha256(candidate) }
      }
    }
    return block
  }

  async confirm(input: Patch, conflict: Conflict) {
    if (conflict.next_action === 'replan' && input.plan_version !== conflict.plan_version + 1) {
      refuse('STEP_CONFLICT')
    }
    const { path, old_str, new_str, expected_sha256 } = input.edits[0]
    const current = await this.current(path)
    if (!current || current.hash !== conflict.current) return false
    const candidate = replace(current.text, old_str, new_str)
    if (input.operation_id === conflict.operation_id || input.edits.length !== 1 ||
        path !== conflict.paths[0] || candidate === undefined || sha256(candidate) !== conflict.candidate ||
        this.hashes.get(path) !== current.hash || expected_sha256 !== 'sha256:' + current.hash.slice(0, 16)) {
      refuse('STEP_CONFLICT')
    }
    return true
  }
}
