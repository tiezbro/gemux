import { randomBytes } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { problem, type Workspace } from '../config/schema.js'
import type { ExecResult } from '../sandbox/executor.js'
import type { PathGuard } from '../sandbox/path-guard.js'
import { inspect, readSource } from '../sandbox/read-source.js'

export interface HostCheck {
  root: string
  paths: readonly string[]
  /** Trusted, in-process assertion code supplied by the host at startup. No
   * workspace-provided code, command, imports, or shell are evaluated. */
  check(files: Readonly<Record<string, string>>): {
    passed: number
    assertions: Array<{ file: string; line: number; column: number; message: string }>
  }
}

export interface BoundCheck {
  identity: string
  run(guard: PathGuard, preset: string): Promise<ExecResult>
}

function tree(path: string) {
  const root = realpathSync.native(path)
  const info = statSync(root, { bigint: true })
  if (!info.isDirectory()) throw problem('INVALID_HOST_CHECK')
  return { root, key: JSON.stringify([root, String(info.dev), String(info.ino)]) }
}

/** Register only exact, trusted files. There is no YAML setting that can turn
 * ordinary project commands into a confined runner. A new registration after
 * a process restart never authenticates a previous in-flight assertion. */
export function fixedChecks(checks: readonly HostCheck[]) {
  const available = new Map<string, { key: string; paths: string[]; bound: BoundCheck }>()
  for (const { root: path, paths, check } of checks) {
    const { root, key } = tree(path)
    const names = [...paths]
    if (available.has(root) || !names.length || names.length > 64 || new Set(names).size !== names.length ||
        names.some(name => !/^[\w./-]+$/.test(name) || name.split('/').some(p => !p || p === '.' || p === '..'))) {
      throw problem('INVALID_HOST_CHECK')
    }
    const bound = {
      identity: randomBytes(32).toString('hex'),
      async run(guard: PathGuard, preset: string): Promise<ExecResult> {
        const start = Date.now()
        if (tree(guard.root).key !== key) throw problem('VERIFICATION_CHANGED')
        const files: Record<string, string> = Object.create(null)
        for (const name of names) {
          const source = await readSource(await inspect(guard, name), 1024 * 1024)
          if ('error' in source) throw problem('VERIFICATION_UNAVAILABLE')
          files[name] = source.text
        }
        const { passed, assertions } = check(Object.freeze(files))
        const run_id = randomBytes(16).toString('hex')
        if (assertions.some(assertion => !names.includes(assertion.file))) throw problem('INVALID_HOST_CHECK')
        const output = JSON.stringify({ run_id, passed, failed: assertions.length, skipped: 0, assertions })
        if (Buffer.byteLength(output) > 16 * 1024) throw problem('INVALID_HOST_CHECK')
        return {
          preset, started: true, run_id, reason: 'exit', exit_code: assertions.length ? 1 : 0,
          output, truncated: false, duration_ms: Date.now() - start, cleanup_confirmed: true,
        }
      },
    }
    available.set(root, { key, paths: names, bound })
  }
  return (workspace: Workspace) => {
    const registered = available.get(workspace.root)
    if (!registered || !workspace.trusted || !workspace.enabled || !workspace.gatekeeper.enabled ||
        tree(workspace.root).key !== registered.key || workspace.gatekeeper.verify_presets.length !== 1 ||
        workspace.allowed_write_globs.some(p => !registered.paths.includes(p))) return
    const [name] = workspace.gatekeeper.verify_presets
    const rule = workspace.presets[name]
    if (!rule || rule.cmd !== 'gemux:assert' || rule.kind !== 'test' ||
        rule.args.length || rule.usage.length !== 1 || rule.usage[0] !== 'verify' ||
        rule.targets || rule.entries?.length || rule.depends_on?.length ||
        (rule.inputs?.length && registered.paths.some(p => !rule.inputs?.includes(p)))) return
    return registered.bound
  }
}
