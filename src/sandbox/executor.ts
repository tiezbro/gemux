import { randomBytes } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { execa } from 'execa';
import type { Mode, Preset, Workspace } from '../config/schema.js';
import type { BoundCheck } from '../gatekeeper/host-check.js';
import { worktreeCommand } from '../gatekeeper/worktree-check.js';
import type { PathGuard } from './path-guard.js';
import { redact } from './redactor.js';
import { prepareRunner, requireRunner, runnerProgram, type RunnerStatus } from './runner.js';

export interface ExecRequest {
  deadline?: number;
  upstream_deadline?: number;
  signal?: AbortSignal;
  mode: Mode;
  preset: string;
  target?: { type: 'file' | 'package' | 'scope'; value: string };
  usage: 'manual' | 'quick' | 'verify';
}

export interface ExecResult {
  preset: string;
  started: boolean;
  run_id?: string;
  signal?: string;
  reason: 'exit' | 'signal' | 'spawn_error' | 'timeout' | 'cancelled' | 'output_limit';
  exit_code: number | null;
  duration_ms: number;
  cleanup_confirmed: boolean;
  output: string;
  truncated: boolean;
}

function capture(stdout: string, stderr: string) {
  const output = redact([stdout, stderr].filter(Boolean).join('\n'));
  const bytes = Buffer.from(output);
  if (bytes.length <= 16 * 1024) return { output, truncated: false };
  let head = 4 * 1024;
  let tail = bytes.length - 12 * 1024;
  while ((bytes[head] & 0xc0) === 0x80) head--;
  while ((bytes[tail] & 0xc0) === 0x80) tail++;
  return {
    output: bytes.toString('utf8', 0, head) + bytes.toString('utf8', tail),
    truncated: true,
  };
}

function refuse(): never {
  throw Object.assign(new Error('EXEC_FORBIDDEN'), { code: 'EXEC_FORBIDDEN' });
}

// Only a confirmed missing group proves that managed processes have stopped.
// A permission error must leave ownership frozen.
function gone(pid: number, signal: NodeJS.Signals | 0) {
  try {
    process.kill(-pid, signal);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

async function drain(pid: number | undefined) {
  if (!pid) return true;
  if (gone(pid, 'SIGTERM')) return true;
  for (let i = 0; i < 50; i++) {
    await delay(20);
    if (gone(pid, i === 6 ? 'SIGKILL' : 0)) return true;
  }
  return false;
}

type ExecutionPolicy = Pick<Workspace, 'trusted' | 'presets' | 'gatekeeper'> &
  Partial<Pick<Workspace, 'enabled' | 'modes'>> & { worktree_only?: boolean };

const fields = new Set(['mode', 'preset', 'usage', 'target', 'deadline', 'upstream_deadline', 'signal']);

export class Executor {
  constructor(
    readonly guard: PathGuard,
    readonly workspace: ExecutionPolicy,
    readonly hostCheck?: BoundCheck,
    readonly runner?: RunnerStatus,
  ) {}

  scriptRunner(preset: string) {
    if (this.runner?.blocked?.[preset]) refuse();
    if (this.runner || this.workspace.worktree_only) return requireRunner(this.runner);
  }

  private async argumentsFor(preset: Preset, { target, usage }: ExecRequest) {
    if (target === undefined) return preset.args;
    if (!target || usage !== 'manual' || !preset.targets ||
        Object.keys(target).some(key => !['type', 'value'].includes(key))) refuse();
    const { type, value } = target;
    if (typeof value !== 'string' || /^[-@]|[\x00-\x1f]/.test(value)) refuse();
    if (type === 'scope') {
      if (!preset.targets.scopes?.includes(value)) refuse();
    } else {
      if (type !== 'file' && type !== 'package') refuse();
      const allowed = type === 'file' ? preset.targets.files : preset.targets.packages;
      if (!allowed?.includes(value)) refuse();
      const path = await this.guard.read(value, { followSymlinks: false }).catch(refuse);
      const info = await stat(path).catch(refuse);
      if (!(type === 'file' ? info.isFile() : info.isDirectory())) refuse();
    }
    return [...preset.args, value];
  }

  async run(request: ExecRequest): Promise<ExecResult> {
    const { trusted, presets, gatekeeper, modes, enabled } = this.workspace;
    if (!trusted || enabled === false || modes?.includes(request.mode) === false ||
        !['patch', 'exec'].includes(request.mode) ||
        Object.keys(request).some(key => !fields.has(key)) ||
        typeof request.preset !== 'string' || !Object.hasOwn(presets, request.preset)) refuse();
    const preset = presets[request.preset];
    if (preset.cmd === worktreeCommand) refuse();
    if (!preset.usage.includes(request.usage) ||
        (request.usage !== 'verify' && modes?.includes('exec') === false) ||
        (request.usage === 'quick' && request.mode !== 'patch')) refuse();
    if (request.usage === 'verify' &&
        (!gatekeeper.enabled || !gatekeeper.verify_presets.includes(request.preset))) refuse();
    const args = await this.argumentsFor(preset, request);
    const cwd = await this.guard.read('.');
    const start = Date.now();
    const budget = Math.min(
      preset.timeout_sec * 1000,
      (request.deadline ?? Infinity) - start,
      (request.upstream_deadline ?? Infinity) - start,
    );
    const notStarted = (failure?: string): ExecResult => ({
      preset: request.preset, started: false,
      reason: request.signal?.aborted ? 'cancelled' : failure ? 'spawn_error' : 'timeout',
      exit_code: null, duration_ms: Date.now() - start, cleanup_confirmed: true, output: failure ?? '', truncated: false,
    });
    if (request.signal?.aborted || !(budget > 0)) return notStarted();
    if (preset.cmd === 'gemux:assert') {
      if (!this.hostCheck || request.usage !== 'verify' || args.length) refuse();
      return this.hostCheck.run(this.guard, request.preset);
    }
    if (process.platform === 'win32') refuse();
    const runner = this.scriptRunner(request.preset);
    if (this.hostCheck && !runner) refuse();
    let plan: Awaited<ReturnType<typeof prepareRunner>> | undefined;
    try {
      if (runner) {
        try {
          const program = await runnerProgram(this.guard, preset.cmd);
          plan = await prepareRunner(this.guard, program, args, start + budget, request.signal);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (request.signal?.aborted || code === 'DEADLINE_EXPIRED') return notStarted();
          // A quick check may follow an already committed patch. Report the
          // missing runtime explicitly without throwing away that receipt.
          return notStarted(code?.startsWith('RUNNER_') ? code : 'RUNNER_SETUP_FAILED');
        }
      }
      await this.guard.read('.');
      const remaining = start + budget - Date.now();
      if (request.signal?.aborted || remaining <= 0) return notStarted();
      return await this.launch(request, preset, cwd, args, start, remaining, plan);
    } finally {
      await plan?.close();
    }
  }

  private async launch(
    request: ExecRequest, preset: Preset, cwd: string, args: string[], start: number, budget: number,
    plan?: Awaited<ReturnType<typeof prepareRunner>>,
  ): Promise<ExecResult> {
    const run_id = preset.kind === 'test' ? randomBytes(16).toString('hex') : undefined;
    const child = execa(plan?.cmd ?? preset.cmd, plan?.args ?? args, {
      detached: true,
      maxBuffer: 4 * 1024 * 1024,
      cwd,
      shell: false,
      stdin: 'ignore',
      extendEnv: false,
      env: { ...(plan?.env ?? { PATH: process.env.PATH }), ...(run_id && { GEMUX_RUN_ID: run_id }) },
      reject: false,
      verbose: 'none',
    });
    let cleanup: Promise<boolean> | undefined;
    let pipeTimer: NodeJS.Timeout | undefined;
    let pipesAbandoned = false;
    let stopped: ExecResult['reason'] | undefined;
    const stop = (reason?: ExecResult['reason']) => {
      stopped ??= reason;
      if (cleanup) return;
      cleanup = drain(child.pid);
      // An escaped descendant may still hold inherited pipes after the
      // managed group has disappeared. Bound the wait and keep ownership.
      void cleanup.then(() => {
        pipeTimer = setTimeout(() => {
          pipesAbandoned = true;
          child.stdout?.destroy();
          child.stderr?.destroy();
        }, 250);
      });
    };
    // Node's exit event precedes close. Descendants may still hold the pipes.
    child.once('exit', () => stop());
    const abort = () => stop('cancelled');
    request.signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => stop('timeout'), Math.min(budget, 2_147_483_647));
    try {
      const result = await child;
      const cleanup_confirmed = await (cleanup ?? drain(child.pid)) && !pipesAbandoned;
      const reason = stopped ??
        (result.isMaxBuffer ? 'output_limit' : result.signal ? 'signal' : result.exitCode == null ? 'spawn_error' : 'exit');
      return {
        preset: request.preset, started: !!child.pid, reason, exit_code: result.exitCode ?? null,
        duration_ms: Date.now() - start, cleanup_confirmed,
        signal: result.signal, run_id,
        ...(result.isMaxBuffer ? { output: '', truncated: true } : capture(result.stdout ?? '', result.stderr ?? '')),
      };
    } finally {
      clearTimeout(timer);
      clearTimeout(pipeTimer);
      request.signal?.removeEventListener('abort', abort);
    }
  }
}
