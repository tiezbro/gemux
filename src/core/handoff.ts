import type { SouthInputs } from '../mcp/contracts.js'
import type { Snapshot } from '../sandbox/patcher.js'
import type { PathGuard } from '../sandbox/path-guard.js'
import { inspect, readSource } from '../sandbox/read-source.js'
import { fault } from '../store/sqlite.js'
import type { Progress } from './turn.js'

/** Trace every committed file in sequence. An earlier version of a file may
 * legitimately differ from disk after a later step in the same delegation. */
export async function conflictPaths(guard: PathGuard, snapshots: Snapshot[]) {
  const files = new Map<string, Snapshot['data']['files'][number]['after']>()
  const conflicts = new Set<string>()
  for (const snapshot of snapshots) {
    if (snapshot.status === 'prepared') throw fault('RECOVERY_REQUIRED')
    if (snapshot.status !== 'committed') continue
    for (const { path, before, after } of snapshot.data.files) {
      const prior = files.get(path)
      if (prior && (prior.sha256 !== before?.sha256 || prior.mode !== before.mode)) conflicts.add(path)
      files.set(path, after)
    }
  }
  for (const [path, expected] of files) {
    const entry = await inspect(guard, path)
    const source = await readSource(entry, 8 * 1024 * 1024)
    if (!entry || 'error' in source || source.hash !== expected.sha256 ||
        Number(entry.stat.mode & 0o777n) !== expected.mode) conflicts.add(path)
  }
  return [...conflicts].sort()
}

export function requireIndependent(
  progress: Progress, conflicts: string[], input: SouthInputs[keyof SouthInputs], code = 'HANDOFF_CONFLICT',
) {
  if (!conflicts.length || !('operation_id' in input)) return
  if (!progress.plan || !('edits' in input) || input.verify) throw fault(code)
  const blocked = new Set<string>()
  const paths = new Set(conflicts)
  // A shared file also couples steps, even when the plan omits an edge.
  let changed = true
  while (changed) {
    changed = false
    for (const step of progress.plan.steps) {
      if (blocked.has(step.id)) continue
      if (step.paths.some(path => paths.has(path)) || step.depends_on?.some(id => blocked.has(id))) {
        blocked.add(step.id)
        for (const path of step.paths) paths.add(path)
        changed = true
      }
    }
  }
  if (!blocked.size || blocked.has(input.step_id) || input.edits.some(edit => paths.has(edit.path))) {
    throw fault(code)
  }
}
