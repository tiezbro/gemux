import { execa } from 'execa'
import type { NorthInputs, Review } from '../mcp/contracts.js'
import { gitStatus } from '../sandbox/git-diff.js'
import type { PathGuard } from '../sandbox/path-guard.js'
import { readBatch } from '../sandbox/read-source.js'
import { listFiles } from '../sandbox/read-tree.js'
import { WorkspaceReader } from '../sandbox/reader.js'
import { fault } from '../store/sqlite.js'
import type { JobData } from './engine.js'
import type { TurnContext } from './turn.js'

export type Scope = NorthInputs['cross_review']
export interface Target {
  review_paths: string[]
  review_base?: string
  review_current?: boolean
  review_changes?: TurnContext['review_changes']
}

export interface Report extends Review {
  source: 'reviewer' | 'upstream'
  body: string
  approved: boolean
  version: string
  scope_version: string
  coverage?: unknown
  paths: string[]
}

export function checkScope(request: Scope) {
  const choices = [request.source_delegation_id, request.paths?.length, request.base_ref, request.current_changes]
  if (choices.filter(Boolean).length !== 1) throw fault('REVIEW_SCOPE_REQUIRED')
}

async function pin(guard: PathGuard, ref: string) {
  if (!/^[A-Za-z0-9_][A-Za-z0-9._/~-]{0,255}$/.test(ref) || ref.includes('..')) throw fault('INVALID_REF')
  const result = await execa('git', [
    '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    'rev-parse', '--verify', '--end-of-options', ref + '^{commit}',
  ], {
    shell: false, stdin: 'ignore', cwd: guard.root, extendEnv: false, reject: false, timeout: 5000,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' },
  })
  if (result.failed || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(result.stdout)) throw fault('INVALID_REF')
  return result.stdout
}

/** Select actual readable paths even for explicitly requested unchanged or untracked files. */
export async function selectTarget(guard: PathGuard, scope: Scope): Promise<Target> {
  const paths = new Set<string>()
  if (scope.paths) {
    for (const path of scope.paths) {
      const selected = await listFiles(guard, path)
      if (selected.limited || !selected.files.length) throw fault('REVIEW_INCOMPLETE')
      for (const file of selected.files) paths.add(file.path)
    }
    return { review_paths: [...paths].sort() }
  }
  const git = await gitStatus(guard)
  if (git.status === 'unavailable') throw fault('GIT_UNAVAILABLE')
  if (!git.files || git.truncated) throw fault('REVIEW_INCOMPLETE')
  if (scope.current_changes) return { review_paths: git.files.map(f => f.path).sort(), review_current: true }
  if (!scope.base_ref) throw fault('REVIEW_SCOPE_REQUIRED')
  const review_base = await pin(guard, scope.base_ref)
  const reader = new WorkspaceReader(guard)
  let cursor: string | undefined
  do {
    const page = await reader.gitDiff({ view: 'base', base_ref: review_base, cursor })
    if (page.files.some(f => f.error) || (page.incomplete && !page.cursor)) throw fault('REVIEW_INCOMPLETE')
    for (const file of page.files) paths.add(file.path)
    cursor = page.cursor
  } while (cursor)
  for (const file of git.files) if (file.status === '??') paths.add(file.path)
  return { review_base, review_paths: [...paths].sort() }
}

export function correctionPaths(report: Report): string[] | undefined {
  if (report.verdict !== 'CHANGES_REQUESTED') return
  const paths = new Set<string>()
  for (const { severity, description, path } of report.findings) {
    if (severity === 'NIT') continue
    if (!path || !description.trim() || !report.paths.includes(path)) return
    paths.add(path)
  }
  return paths.size ? [...paths] : undefined
}

/** External work counts towards coverage but never towards our own patch totals. */
export async function outcomeTarget(
  guard: PathGuard, changes: NonNullable<Target['review_changes']>, data: JobData, result?: Record<string, unknown>,
): Promise<Target> {
  const paths = new Set(changes.map(item => item.path))
  const preflight = result?.reason === 'ALREADY_SATISFIED' ? data.request.satisfied ?? [] : []
  for (const item of [...preflight, ...data.progress.satisfied ?? []]) {
    const files = await readBatch(guard, [item.path], 8 * 1024 * 1024)
    const source = files.get(item.path)
    if (!source || !('hash' in source) || source.hash !== item.sha256.replace(/^sha256:/, '')) {
      throw fault('REVIEW_STALE')
    }
    paths.add(item.path)
  }
  return { review_paths: [...paths].sort(), review_changes: changes.length ? changes : undefined }
}
