import { isDeepStrictEqual } from 'node:util';
import type { Mode } from '../config/schema.js';
import { assess, problem, report, shouldSkip, type Check, type VerificationResult } from './report.js';
import type { Executor } from '../sandbox/executor.js';
import { entries, fail, freeze, version } from './inputs.js';
import { usesWorktreeCheck, worktreeCheck, type ReadChanges } from './worktree-check.js';

export type { Check, VerificationError, VerificationResult } from './report.js';

function validate(state: VerificationState, names: string[], limit: number) {
  const { round, version, checks, started, result } = state;
  if (!Number.isInteger(round) || round < 1 || round > limit || !Array.isArray(checks) ||
      checks.length > names.length || (started && started !== names[checks.length])) {
    fail('INVALID_CHECKPOINT');
  }
  for (const [i, check] of checks.entries()) {
    const { execution } = check;
    if (check.preset !== names[i] || (execution && execution.preset !== check.preset) ||
        (check.status === 'passed' && (!execution?.started || !execution.cleanup_confirmed ||
          execution.reason !== 'exit' || execution.exit_code !== 0 || check.errors.length))) {
      fail('INVALID_CHECKPOINT');
    }
  }
  if (result && (started || checks.length !== names.length ||
      !isDeepStrictEqual(report(checks, version, round, limit - round), result))) {
    fail('INVALID_CHECKPOINT');
  }
}

export class Verifier {
  constructor(private readonly executor: Executor, private readonly changes?: ReadChanges) {}

  async freeze(): Promise<string> {
    if (usesWorktreeCheck(this.executor.workspace) && !this.changes) fail('VERIFICATION_UNAVAILABLE');
    return freeze(this.executor).catch(() => fail('VERIFICATION_UNAVAILABLE'));
  }

  protectedPaths(): string[] {
    const { gatekeeper, enabled, trusted } = this.executor.workspace;
    if (enabled === false || !trusted || !gatekeeper.enabled || !gatekeeper.verify_presets.length) return [];
    return entries(this.executor);
  }

  async version(frozen?: string, globs?: string[]): Promise<string> {
    return version(this.executor, frozen, globs, this.changes).catch(() => fail('VERIFICATION_CHANGED'));
  }

  private readonly states = new Map<string, VerificationState>();

  private readonly active = new Map<string, {
    operation_id: string; mode: Mode; frozen: string; result: Promise<VerificationResult>;
  }>();

  async verify(input: VerificationRequest): Promise<VerificationResult> {
    const { delegation_id, operation_id, mode, frozen } = input;
    if (!delegation_id || !operation_id || !/^[a-f0-9]{64}$/.test(frozen)) fail('VERIFICATION_UNAVAILABLE');
    const pending = this.active.get(delegation_id);
    if (pending) {
      if (pending.operation_id !== operation_id) fail('VERIFICATION_IN_PROGRESS');
      if (pending.mode !== mode || pending.frozen !== frozen) fail('OPERATION_CONFLICT');
      await input.authorize?.();
      return structuredClone(await pending.result);
    }
    const result = this.perform(input);
    this.active.set(delegation_id, { operation_id, mode, frozen, result });
    try {
      return await result;
    } finally {
      this.active.delete(delegation_id);
    }
  }

  private async checkpoint(input: VerificationRequest, state: VerificationState) {
    await input.checkpoint?.(structuredClone(state));
    this.states.set(state.delegation_id, structuredClone(state));
  }

  private async perform(input: VerificationRequest): Promise<VerificationResult> {
    const { delegation_id, operation_id, frozen, mode } = input;
    const { guard, workspace } = this.executor;
    const { verify_presets, max_self_heal_retries } = workspace.gatekeeper;
    const previous = this.states.get(delegation_id) ?? input.state;
    const deadline = Math.min(input.deadline, input.upstream_deadline ?? Infinity, previous?.deadline ?? Infinity);
    if (!['patch', 'exec'].includes(mode) || workspace.modes?.includes(mode) === false) fail('EXEC_FORBIDDEN');
    if (input.signal?.aborted) fail('CANCELLED');
    if (!Number.isFinite(deadline) || deadline <= Date.now()) fail('DEADLINE_EXPIRED');
    await input.authorize?.();
    const version = await this.version(frozen);
    if (previous && (previous.delegation_id !== delegation_id || previous.frozen !== frozen ||
        (previous.operation_id === operation_id && previous.version !== version))) fail('OPERATION_CONFLICT');
    const limit = 1 + Math.min(max_self_heal_retries, 3);
    if (previous) validate(previous, verify_presets, limit);
    if (previous?.version === version && previous.result) return structuredClone(previous.result);
    const resume = previous && !previous.result;
    if (resume && previous.operation_id !== operation_id) fail('VERIFICATION_IN_PROGRESS');
    const round = (previous?.round ?? 0) + (resume ? 0 : 1);
    if (round > limit) fail('VERIFICATION_EXHAUSTED');
    const checks: Check[] = resume ? structuredClone(previous.checks) : [];
    if (resume && previous.started) {
      const error = problem(previous.started, 'unknown', 'PROCESS_UNKNOWN', 'Check completion is unconfirmed');
      return {
        ...report(checks, version, round, limit - round),
        verification_errors: [...checks.flatMap(check => check.errors), error],
        accepted: false, cleanup_confirmed: false, repairable: false, next_action: 'reconcile',
      };
    }
    const state = { delegation_id, operation_id, version, frozen, round, deadline, checks };
    const changed = async () => await this.version(frozen).catch(() => undefined) !== version;
    const conflict = (preset: string) =>
      problem(preset, 'conflict', 'VERSION_CHANGED', 'Checked files or trusted entries changed');
    for (const preset of verify_presets.slice(checks.length)) {
      const skipped = shouldSkip(checks, preset, workspace.presets[preset]);
      if (skipped) {
        checks.push(skipped);
        await this.checkpoint(input, state);
        continue;
      }
      await input.authorize?.();
      if (input.signal?.aborted) fail('CANCELLED');
      if (deadline <= Date.now()) fail('DEADLINE_EXPIRED');
      await this.checkpoint(input, { ...state, started: preset });
      if (await changed()) {
        checks.push({ preset, status: 'skipped', errors: [conflict(preset)] });
      } else {
        // The durable intent and the filesystem walk can both yield to revocation.
        await input.authorize?.();
        const rule = workspace.presets[preset];
        const check = usesWorktreeCheck(workspace) && this.changes
          ? await worktreeCheck(this.executor, this.changes, Math.min(deadline, Date.now() + rule.timeout_sec * 1000), input.signal)
          : await assess(guard, rule, await this.executor.run({ mode, preset, usage: 'verify', deadline, signal: input.signal }));
        if (await changed()) {
          check.status = 'failed';
          check.errors.push(conflict(preset));
        }
        checks.push(check);
      }
      await this.checkpoint(input, state);
    }
    const last = checks.at(-1);
    if (last && !checks.some(check => check.errors.some(error => error.category === 'conflict')) && await changed()) {
      last.status = 'failed';
      last.errors.push(conflict(last.preset));
    }
    const result = report(checks, version, round, limit - round);
    await this.checkpoint(input, { ...state, result });
    return result;
  }
}

export interface VerificationState {
  delegation_id: string;
  operation_id: string;
  version: string;
  frozen: string;
  round: number;
  deadline: number;
  checks: Check[];
  started?: string;
  result?: VerificationResult;
}

export interface VerificationRequest {
  delegation_id: string;
  operation_id: string;
  mode: Mode;
  frozen: string;
  deadline: number;
  state?: VerificationState;
  upstream_deadline?: number;
  signal?: AbortSignal;
  authorize?: () => Promise<void> | void;
  checkpoint?: (state: VerificationState) => Promise<void> | void;
}
