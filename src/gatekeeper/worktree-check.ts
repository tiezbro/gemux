import { diffLines } from 'diff';
import type { Executor } from '../sandbox/executor.js';
import type { Patcher } from '../sandbox/patcher.js';
import { sha256 } from '../sandbox/redactor.js';
import { inspect, readSource } from '../sandbox/read-source.js';
import { problem, type Check } from './report.js';

export type ReadChanges = Patcher['netChanges'];
export const worktreeCommand = 'gemux:worktree-check';
const preset = 'worktree-check';

/** Only the native worktree router can supply this policy. It grants no
 * generic program execution and cannot override a required business suite. */
export function usesWorktreeCheck(workspace: Executor['workspace']) {
  const { gatekeeper, presets } = workspace;
  const rule = presets[preset];
  return workspace.worktree_only === true && workspace.trusted && workspace.enabled !== false &&
    gatekeeper.enabled && gatekeeper.verify_presets.length === 1 && gatekeeper.verify_presets[0] === preset &&
    rule?.cmd === worktreeCommand && rule.kind === 'check' && !rule.args.length &&
    rule.usage.length === 1 && rule.usage[0] === 'verify' && !rule.targets && !rule.depends_on?.length &&
    !rule.entries?.length && !rule.inputs?.length && !rule.min_tests && !rule.warnings_as_errors;
}

/** Compare the patcher's first and final images, never HEAD or an index
 * shared with the caller. Unrelated user edits stay out of this report. */
export async function worktreeCheck(
  { guard }: Executor, changes: ReadChanges, deadline: number, signal?: AbortSignal,
): Promise<Check> {
  const start = Date.now();
  const errors: Check['errors'] = [];
  const integrity = { files: 0, addedLines: 0 };
  for (const { path, before, after } of await changes()) {
    if (signal?.aborted || deadline <= Date.now()) break;
    await guard.write(path);
    const disk = await readSource(await inspect(guard, path), 8 * 1024 * 1024);
    if ('error' in disk || disk.hash !== sha256(after)) {
      errors.push(problem(preset, 'conflict', 'VERSION_CHANGED', 'Changed file no longer matches its receipt'));
      break;
    }
    const hunks = diffLines(before ?? '', after, { maxEditLength: 50000, timeout: Math.min(500, deadline - Date.now()) });
    if (!hunks) {
      errors.push(problem(preset, 'evidence', 'DIFF_LIMIT', 'Cannot check all changed lines'));
      break;
    }
    integrity.files++;
    let line = 1;
    for (const hunk of hunks) {
      if (hunk.removed) continue;
      if (hunk.added) {
        integrity.addedLines += hunk.count;
        const added = hunk.value.split(/\r?\n/);
        // Return bounded diagnostics, never the checked source or diff.
        for (let i = 0; i < hunk.count && errors.length < 32; i++) {
          const text = added[i];
          const issue = (code: string, reason: string) =>
            errors.push({ ...problem(preset, 'code', code, reason), file: path, line: line + i });
          if (/^(?:<<<<<<<|=======|>>>>>>>|\|{7})(?:\s|$)/.test(text)) issue('CONFLICT_MARKER', 'Unresolved conflict marker');
          if (/[ \t]$/.test(text)) issue('TRAILING_WHITESPACE', 'Trailing whitespace');
          if (!text && hunk === hunks.at(-1) && i === hunk.count - 1) {
            issue('BLANK_LINE_AT_EOF', 'New blank line at end of file');
          }
        }
      }
      line += hunk.count;
    }
  }
  const reason = signal?.aborted ? 'cancelled' : deadline <= Date.now() ? 'timeout' : 'exit';
  if (reason !== 'exit') errors.push(problem(preset, reason, reason.toUpperCase(), 'Incomplete worktree check'));
  return {
    preset, errors, integrity, status: errors.length ? 'failed' : 'passed',
    execution: {
      preset, started: true, reason, exit_code: reason !== 'exit' ? null : errors.length ? 1 : 0,
      output: JSON.stringify({ scope: 'worktree-integrity', ...integrity }), truncated: false,
      duration_ms: Date.now() - start, cleanup_confirmed: true,
    },
  };
}
