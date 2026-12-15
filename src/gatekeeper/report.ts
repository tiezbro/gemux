import { z } from 'zod';
import type { Preset } from '../config/schema.js';
import type { ExecResult } from '../sandbox/executor.js';
import type { PathGuard } from '../sandbox/path-guard.js';

export interface VerificationError {
  preset: string;
  category: 'code' | 'unknown' | 'evidence' | 'dependency' | 'conflict' | 'environment' | 'timeout' | 'cancelled';
  code: string;
  reason: string;
  file?: string;
  line?: number;
  column?: number;
  count: number;
}

export interface Check {
  preset: string;
  status: 'passed' | 'failed' | 'skipped';
  execution?: ExecResult;
  integrity?: { files: number; addedLines: number };
  tests?: { passed: number; failed: number; skipped: number; warnings: number };
  errors: VerificationError[];
}

export interface VerificationResult {
  accepted: boolean;
  verification_errors: VerificationError[];
  checks: Check[];
  version: string;
  round: number;
  remaining: number;
  repairable: boolean;
  next_action: 'deliver' | 'repair' | 'handoff' | 'reconcile';
  cleanup_confirmed: boolean;
}

export function problem(
  preset: string, category: VerificationError['category'], code: string, reason: string,
): VerificationError {
  return { preset, category, code, reason, count: 1 };
}

const count = z.int().nonnegative();
const testReport = z.object({
  run_id: z.string().min(1),
  passed: count, failed: count, skipped: count,
  warnings: count.default(0),
  assertions: z.array(z.object({
    file: z.string(), message: z.string().min(1), line: z.int().positive(), column: z.int().positive(),
  })).default([]),
});

async function canLocate(guard: PathGuard, file: string) {
  return !/^@\d+\//.test(file) && file !== '.' &&
    !!await guard.read(file, { followSymlinks: false }).catch(() => undefined);
}

async function testEvidence(
  guard: PathGuard, rule: Preset, execution: ExecResult, errors: VerificationError[],
) {
  const { preset, run_id, output, truncated } = execution;
  const reject = (code: string, reason: string): undefined => {
    errors.push(problem(preset, 'evidence', code, reason));
  };
  let document: unknown;
  if (!truncated) {
    try { document = JSON.parse(output); } catch { /* Missing or malformed evidence. */ }
  }
  const report = testReport.safeParse(document);
  if (!report.success) return reject('INVALID_REPORT', 'Expected a current structured test report');
  if (report.data.run_id !== run_id) return reject('STALE_REPORT', 'Report belongs to another run');
  const { passed, failed, skipped, warnings, assertions } = report.data;
  if (failed > 0 || assertions.length) {
    if (!failed || execution.exit_code !== 1 || failed !== assertions.length) {
      reject('FAILED_TESTS', 'Failed tests or inconsistent assertions');
    } else {
      for (const { file, line, column, message } of assertions) {
        if (!await canLocate(guard, file)) reject('FAILED_TESTS', 'No authorized assertion location');
        else errors.push({
          ...problem(preset, 'code', 'ASSERTION_FAILED', message), file, line, column,
        });
      }
    }
  }
  else if (!passed) reject(skipped ? 'ALL_SKIPPED' : 'NO_TESTS', 'No tests ran');
  else if (passed < (rule.min_tests ?? 1)) reject('INSUFFICIENT_TESTS', 'Required test count not reached');
  if (warnings && rule.warnings_as_errors) reject('WARNINGS', 'Blocking warnings');
  return { passed, failed, skipped, warnings };
}

export async function assess(guard: PathGuard, rule: Preset, execution: ExecResult): Promise<Check> {
  const { preset, exit_code, reason, output } = execution;
  const errors: VerificationError[] = [];
  let tests: Check['tests'];
  if (reason === 'exit' && rule.kind === 'test') {
    tests = await testEvidence(guard, rule, execution, errors);
  }
  if (!execution.cleanup_confirmed) {
    errors.push(problem(preset, 'unknown', 'PROCESS_UNKNOWN', 'Cleanup is unconfirmed'));
  }
  if (reason !== 'exit') {
    const category = reason === 'timeout' || reason === 'cancelled' ? reason : 'environment';
    errors.push(problem(preset, category, reason.toUpperCase(), 'Check did not exit normally'));
  } else if (exit_code !== 0) {
    if (rule.kind === 'typecheck' && !execution.truncated) {
      for (const match of output.matchAll(/^(.+?)\((\d+),(\d+)\): error (TS\d+): (.+)$/gm)) {
        const [, file, line, column, code, message] = match;
        if (!await canLocate(guard, file)) {
          errors.push(problem(preset, 'unknown', code, 'No authorized diagnostic location'));
          continue;
        }
        // Missing resolution/configuration is not evidence of an editable source error.
        const category = /^(?:TS2307|TS2688|TS5\d{3})$/.test(code) ? 'environment' : 'code';
        const duplicate = errors.find(error => error.code === code && error.reason === message &&
          error.file === file && error.line === Number(line) && error.column === Number(column));
        if (duplicate) duplicate.count++;
        else errors.push({
          ...problem(preset, category, code, message),
          file, line: Number(line), column: Number(column),
        });
      }
    }
    if (!errors.length) errors.push(problem(preset, 'unknown', 'UNKNOWN_FAILURE', 'Unclassified check failure'));
  }
  return { preset, execution, tests, status: errors.length ? 'failed' : 'passed', errors };
}

function blocked(check: Check) {
  return check.execution?.cleanup_confirmed === false ||
    check.errors.some(error => error.category !== 'code' && error.category !== 'dependency');
}

export function shouldSkip(checks: Check[], preset: string, rule: Preset): Check | undefined {
  const dependency = rule.depends_on?.find(name =>
    !checks.some(check => check.preset === name && check.status === 'passed'));
  if (dependency || checks.some(blocked)) {
    const error = dependency
      ? problem(preset, 'dependency', 'DEPENDENCY_FAILED', 'Requires ' + dependency)
      : problem(preset, 'dependency', 'BLOCKED', 'A previous check blocked the suite');
    return { preset, status: 'skipped', errors: [error] };
  }
}

export function report(checks: Check[], version: string, round: number, remaining: number): VerificationResult {
  const verification_errors = checks.flatMap(check => check.errors);
  const cleanup_confirmed = checks.every(check => check.execution?.cleanup_confirmed !== false);
  const accepted = cleanup_confirmed && checks.length > 0 && checks.every(check => check.status === 'passed');
  const repairable = !accepted && cleanup_confirmed && remaining > 0 &&
    verification_errors.some(error => error.category === 'code') && !checks.some(blocked);
  const reconcile = !cleanup_confirmed || verification_errors.some(error => error.category === 'conflict');
  return {
    accepted, checks, version, round, remaining, verification_errors, cleanup_confirmed, repairable,
    next_action: accepted ? 'deliver' : repairable ? 'repair' : reconcile ? 'reconcile' : 'handoff',
  };
}
