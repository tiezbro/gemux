import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { Preset } from '../src/config/schema.js';
import { Executor } from '../src/sandbox/executor.js';
import { PathGuard } from '../src/sandbox/path-guard.js';
import { Verifier, type VerificationState } from '../src/gatekeeper/verifier.js';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'gate-'));
  await writeFile(join(root, 'app.ts'), 'broken');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function preset(script: string, fields: Partial<Preset> = {}): Preset {
  return { cmd: process.execPath, args: ['-e', script], timeout_sec: 5, usage: ['verify'], ...fields };
}

function verifier(presets: Record<string, Preset>, trusted = true) {
  return new Verifier(new Executor(new PathGuard(root), {
    trusted,
    gatekeeper: { enabled: true, verify_presets: Object.keys(presets), max_self_heal_retries: 3 },
    presets,
  }));
}

test('a developer must have an executable fixed suite before the first write', async () => {
  for (const gate of [
    verifier({}),
    verifier({ check: preset('') }, false),
    verifier({ check: preset('', { usage: ['quick'] }) }),
    verifier({ check: preset('', { cmd: './missing' }) }),
    verifier({ check: preset('', { args: ['missing.js'] }) }),
    verifier({ check: preset('', { entries: ['.env'] }) }),
    verifier({ check: preset('', { depends_on: ['absent'] }) }),
  ]) {
    await expect(gate.freeze()).rejects.toMatchObject({ code: 'VERIFICATION_UNAVAILABLE' });
  }
  const valid = verifier({ check: preset('') });
  expect(await valid.freeze()).toMatch(/^[a-f0-9]{64}$/);
});

test('the frozen suite binds the trusted entry and policy while allowing real changes to business tests', async () => {
  const script = join(root, 'verify.js');
  await writeFile(script, 'console.log("full suite")');
  const gate = verifier({ build: preset('', { args: ['./verify.js'] }) });
  expect(gate.protectedPaths()).toEqual(['verify.js']);
  const frozen = await gate.freeze();
  const original = await gate.version(frozen);
  await writeFile(join(root, 'README.md'), 'updated notes');
  expect(await gate.version(frozen)).toBe(original);
  const all = await gate.version(undefined, ['**/*']);
  await writeFile(join(root, 'README.md'), 'more notes');
  expect(await gate.version(undefined, ['**/*'])).not.toBe(all);
  await writeFile(join(root, 'app.test.ts'), 'assert.equal(x, 1)');
  expect(await gate.version(frozen)).not.toBe(original);
  const changed = verifier({ build: preset('', { args: ['./verify.js'], timeout_sec: 30 }) });
  await expect(changed.version(frozen)).rejects.toMatchObject({ code: 'VERIFICATION_CHANGED' });
  await writeFile(script, 'process.exit(0)');
  await expect(gate.version(frozen)).rejects.toMatchObject({ code: 'VERIFICATION_CHANGED' });
});

async function request(gate: Verifier, operation_id = 'verify-1') {
  return {
    delegation_id: 'task', operation_id, mode: 'patch' as const,
    frozen: await gate.freeze(), deadline: Date.now() + 30_000,
  };
}

const typecheck = preset(`
  const fs = require('node:fs');
  fs.appendFileSync('calls.log', 'typecheck\\n');
  if (fs.readFileSync('app.ts', 'utf8') !== 'fixed') {
    console.error('app.ts(1,2): error TS2322: invalid type');
    process.exitCode = 2;
  }
`, { kind: 'typecheck' });

test('a located type error allows a repair and a fresh version can then pass verification', async () => {
  const gate = verifier({ typecheck });
  const original = await request(gate);
  const first = await gate.verify(original);
  expect(first).toMatchObject({
    accepted: false, repairable: true, round: 1, remaining: 3, next_action: 'repair',
    cleanup_confirmed: true, version: await gate.version(original.frozen),
    verification_errors: [{
      category: 'code', preset: 'typecheck', file: 'app.ts', line: 1, column: 2,
      code: 'TS2322', reason: 'invalid type', count: 1,
    }],
  });
  await writeFile(join(root, 'app.ts'), 'fixed');
  const second = await gate.verify({ ...original, operation_id: 'recheck' });
  expect(second).toMatchObject({
    accepted: true, round: 2, remaining: 2, repairable: false, next_action: 'deliver',
    checks: [{ preset: 'typecheck', status: 'passed' }], verification_errors: [],
    version: await gate.version(original.frozen),
  });
  expect(second.version).not.toBe(first.version);
});

test('only a real input change can start another attempt and four failures exhaust the budget', async () => {
  const gate = verifier({ typecheck });
  const input = await request(gate);
  for (let round = 1; round <= 4; round++) {
    await writeFile(join(root, 'app.ts'), 'failure ' + round);
    const failed = await gate.verify({ ...input, operation_id: 'attempt-' + round });
    expect(failed).toMatchObject({
      accepted: false, round, remaining: 4 - round, repairable: round < 4,
      next_action: round < 4 ? 'repair' : 'handoff',
    });
    await writeFile(join(root, 'README.md'), 'unrelated change ' + round);
    expect(await gate.verify({ ...input, operation_id: 'repeat-' + round })).toEqual(failed);
  }
  await writeFile(join(root, 'app.ts'), 'fixed');
  await expect(gate.verify({ ...input, operation_id: 'attempt-5' }))
    .rejects.toMatchObject({ code: 'VERIFICATION_EXHAUSTED' });
  expect(await readFile(join(root, 'calls.log'), 'utf8')).toBe('typecheck\n'.repeat(4));
});

test('identical concurrent operations join one run; a competing operation and mutated replay cannot run', async () => {
  const gate = verifier({ typecheck });
  const input = await request(gate);
  const first = gate.verify(input);
  const duplicate = gate.verify(input);
  await expect(gate.verify({ ...input, operation_id: 'compete' }))
    .rejects.toMatchObject({ code: 'VERIFICATION_IN_PROGRESS' });
  const result = await first;
  expect(await duplicate).toEqual(result);
  expect(await gate.verify(input)).toEqual(result);
  await writeFile(join(root, 'app.ts'), 'fixed');
  await expect(gate.verify(input)).rejects.toMatchObject({ code: 'OPERATION_CONFLICT' });
  expect(await readFile(join(root, 'calls.log'), 'utf8')).toBe('typecheck\n');
});

function tests(report: string, fields: Partial<Preset> = {}) {
  return preset('console.log(JSON.stringify({ run_id:process.env.GEMUX_RUN_ID, ' + report + ' }))', {
    kind: 'test', ...fields,
  });
}

test.each([
  ['no cases', tests('passed:0,failed:0,skipped:0'), 'NO_TESTS'],
  ['all skipped', tests('passed:0,failed:0,skipped:5'), 'ALL_SKIPPED'],
  ['prior run', tests('passed:5,failed:0,skipped:0,run_id:"old"'), 'STALE_REPORT'],
  ['negative counts', tests('passed:5,failed:-1,skipped:0'), 'INVALID_REPORT'],
  ['missing report', preset('', { kind: 'test' }), 'INVALID_REPORT'],
  ['coverage below threshold', tests('passed:2,failed:0,skipped:0', { min_tests: 3 }), 'INSUFFICIENT_TESTS'],
  ['blocking warnings', tests('passed:1,failed:0,skipped:0,warnings:2', { warnings_as_errors: true }), 'WARNINGS'],
  ['contradictory success', tests('passed:1,failed:1,skipped:0'), 'FAILED_TESTS'],
] as const)('exit zero cannot mask %s', async (_, test, code) => {
  const gate = verifier({ test });
  expect(await gate.verify(await request(gate))).toMatchObject({
    accepted: false, repairable: false, verification_errors: [{ preset: 'test', code }],
  });
});

test('current reports record executed tests and nonblocking warnings distinctly', async () => {
  const gate = verifier({ test: tests('passed:1,failed:0,skipped:2,warnings:3') });
  expect(await gate.verify(await request(gate))).toMatchObject({
    accepted: true,
    checks: [{ status: 'passed', tests: { passed: 1, failed: 0, skipped: 2, warnings: 3 } }],
  });
});

function ordered() {
  const log = (name: string) => preset(
    `require('node:fs').appendFileSync('calls.log', '${name}\\n')`,
  );
  return verifier({ types: log('types'), lint: log('lint') });
}

test.each([1, 2])('a restart after %d recorded checks resumes only unstarted work in the original round', async completed => {
  const gate = ordered();
  const input = await request(gate);
  let durable: VerificationState | undefined;
  await expect(gate.verify({
    ...input,
    checkpoint(state) {
      durable = JSON.parse(JSON.stringify(state));
      if (!state.started && state.checks.length === completed && !state.result) throw new Error('restart');
    },
  })).rejects.toThrow('restart');
  expect(durable).toMatchObject({ round: 1, operation_id: 'verify-1', deadline: input.deadline });
  const recovered = await ordered().verify({
    ...input, state: durable, deadline: input.deadline + 1000,
    checkpoint(state) {
      durable = structuredClone(state);
    },
  });
  expect(recovered).toMatchObject({ accepted: true, round: 1, remaining: 3 });
  expect(durable?.deadline).toBe(input.deadline);
  expect(durable?.result).toEqual(recovered);
  expect(await ordered().verify({ ...input, state: durable })).toEqual(recovered);
  expect(await readFile(join(root, 'calls.log'), 'utf8')).toBe('types\nlint\n');
});

test('a recorded start with a lost completion cannot be replayed or release ownership', async () => {
  const gate = ordered();
  const input = await request(gate);
  let durable: VerificationState | undefined;
  await expect(gate.verify({
    ...input, checkpoint(state) {
      if (!state.started) throw new Error('lost completion');
      durable = state;
    },
  })).rejects.toThrow('lost completion');
  expect(durable?.started).toBe('types');
  await expect(ordered().verify({ ...input, state: durable, operation_id: 'another' }))
    .rejects.toMatchObject({ code: 'VERIFICATION_IN_PROGRESS' });
  expect(await ordered().verify({ ...input, state: durable })).toMatchObject({
    accepted: false, repairable: false, cleanup_confirmed: false, round: 1,
    next_action: 'reconcile', verification_errors: [{ code: 'PROCESS_UNKNOWN', preset: 'types' }],
  });
  expect(await readFile(join(root, 'calls.log'), 'utf8')).toBe('types\n');
});

test('expired, cancelled or revoked attempts do not spend a round or start a check', async () => {
  const gate = ordered();
  const input = await request(gate);
  const denied = () => { throw Object.assign(new Error('revoked'), { code: 'REVOKED' }); };
  await expect(gate.verify({ ...input, authorize: denied })).rejects.toMatchObject({ code: 'REVOKED' });
  await expect(gate.verify({ ...input, mode: 'readonly' })).rejects.toMatchObject({ code: 'EXEC_FORBIDDEN' });
  await expect(gate.verify({ ...input, signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'CANCELLED' });
  await expect(gate.verify({ ...input, upstream_deadline: Date.now() - 5 }))
    .rejects.toMatchObject({ code: 'DEADLINE_EXPIRED' });
  await expect(readFile(join(root, 'calls.log'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await gate.verify(input)).toMatchObject({ accepted: true, round: 1 });
});

test('a restart cannot renew an expired deadline, reuse a different version or switch owners', async () => {
  const gate = ordered();
  const input = await request(gate);
  let durable: VerificationState | undefined;
  await expect(gate.verify({
    ...input, checkpoint(state) {
      if (!state.started) {
        durable = state;
        throw new Error('restart');
      }
    },
  })).rejects.toThrow('restart');
  await expect(ordered().verify({ ...input, state: { ...durable!, deadline: Date.now() - 1 } }))
    .rejects.toMatchObject({ code: 'DEADLINE_EXPIRED' });
  await expect(ordered().verify({ ...input, state: durable, delegation_id: 'another' }))
    .rejects.toMatchObject({ code: 'OPERATION_CONFLICT' });
  await writeFile(join(root, 'app.ts'), 'changed');
  await expect(ordered().verify({ ...input, state: durable }))
    .rejects.toMatchObject({ code: 'OPERATION_CONFLICT' });
  expect(await readFile(join(root, 'calls.log'), 'utf8')).toBe('types\n');
});

test('collects independent errors once, skips failed dependencies and allows only confirmed repairs', async () => {
  const second = preset(`
    console.error('app.ts(1,4): error TS2345: incompatible argument');
    console.error('app.ts(1,4): error TS2345: incompatible argument');
    process.exitCode = 1;
  `, { kind: 'typecheck' });
  const dependent = preset("require('node:fs').writeFileSync('unwanted.log','ran')", { depends_on: ['typecheck'] });
  const gate = verifier({ typecheck, dependent, second });
  const result = await gate.verify(await request(gate));
  expect(result).toMatchObject({
    accepted: false, repairable: true, round: 1, remaining: 3,
    checks: [{ status: 'failed' }, { status: 'skipped' }, { status: 'failed' }],
    verification_errors: [
      { code: 'TS2322', count: 1 }, { code: 'DEPENDENCY_FAILED' }, { code: 'TS2345', count: 2 },
    ],
  });
  await expect(readFile(join(root, 'unwanted.log'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('unknown failures stop execution and prevent a repair even with a known code error', async () => {
  const unknown = preset("console.error('app.ts(1,2): error TS2322: GATEWAY_TOKEN=hidden-text'); process.exitCode=2");
  const after = preset("require('node:fs').writeFileSync('unwanted.log','ran')");
  const gate = verifier({ typecheck, unknown, after });
  const result = await gate.verify(await request(gate));
  expect(result).toMatchObject({
    accepted: false, repairable: false,
    checks: [{ status: 'failed' }, { status: 'failed' }, { status: 'skipped' }],
    verification_errors: [
      { category: 'code' }, { code: 'UNKNOWN_FAILURE' }, { code: 'BLOCKED' },
    ],
  });
  expect(JSON.stringify(result)).not.toContain('hidden-text');
  await expect(readFile(join(root, 'unwanted.log'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test.each(['app.ts', 'new.test.ts', 'trusted.cjs'])(
  'a check cannot change %s and rely on exit zero',
  async file => {
    await writeFile(join(root, 'trusted.cjs'), 'const option = true');
    const mutator = preset(`require('node:fs').writeFileSync('${file}', 'changed')`, {
      entries: ['trusted.cjs'],
    });
    const gate = verifier({ mutator, typecheck });
    const result = await gate.verify(await request(gate));
    expect(result).toMatchObject({
      accepted: false, repairable: false, next_action: 'reconcile',
      checks: [{ status: 'failed', execution: { exit_code: 0 } }, { status: 'skipped' }],
      verification_errors: [{ category: 'conflict', code: 'VERSION_CHANGED' }, { code: 'BLOCKED' }],
    });
    expect(await readFile(join(root, file), 'utf8')).toBe('changed');
    await expect(readFile(join(root, 'calls.log'))).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

test('version drift between checks stops the second command before spawning', async () => {
  const gate = ordered();
  const result = await gate.verify({
    ...await request(gate),
    async checkpoint(state) {
      if (!state.started && state.checks.length === 1) await writeFile(join(root, 'app.ts'), 'changed');
    },
  });
  expect(result).toMatchObject({
    accepted: false, repairable: false, next_action: 'reconcile',
    checks: [{ status: 'passed' }, { preset: 'lint', status: 'skipped' }],
    verification_errors: [{ code: 'VERSION_CHANGED' }],
  });
  expect(await readFile(join(root, 'calls.log'), 'utf8')).toBe('types\n');
});

test('deadline interruption, cancellation and missing dependencies cannot drive repairs', async () => {
  const slow = preset('setTimeout(() => {}, 1500)');
  for (const [options, code] of [
    [{ signal: AbortSignal.timeout(300) }, 'CANCELLED'],
    [{ upstream_deadline: Date.now() + 800 }, 'TIMEOUT'],
  ] as const) {
    const gate = verifier({ slow, typecheck });
    const result = await gate.verify({ ...await request(gate), ...options });
    expect(result).toMatchObject({
      round: 1, accepted: false, repairable: false, cleanup_confirmed: true,
      verification_errors: [{ code }, { code: 'BLOCKED' }],
    });
  }
  const missing = preset(`
    console.error('app.ts(1,1): error TS2307: dependency not found');
    process.exitCode = 2;
  `, { kind: 'typecheck' });
  const gate = verifier({ missing });
  expect(await gate.verify(await request(gate))).toMatchObject({
    repairable: false, verification_errors: [{ category: 'environment', code: 'TS2307' }],
  });
});

test('only current test assertions located inside the workspace grant a repair', async () => {
  for (const file of ['app.ts', '../app.ts', '.env']) {
    const assertion = preset(`
      console.log(JSON.stringify({
        run_id:process.env.GEMUX_RUN_ID, passed:0, failed:1, skipped:0,
        assertions: [{ file:'${file}', line:1, column:2, message:'expected 42' }]
      }));
      process.exitCode = 1;
    `, { kind: 'test' });
    const gate = verifier({ assertion });
    const result = await gate.verify(await request(gate));
    expect(result.repairable).toBe(file === 'app.ts');
    if (result.repairable) expect(result.verification_errors).toMatchObject([{
      file: 'app.ts', line: 1, column: 2, reason: 'expected 42', code: 'ASSERTION_FAILED',
    }]);
    else expect(result.verification_errors[0].file).toBeUndefined();
  }
});

test('recovery refuses reordered or missing evidence, even when the saved result claims success', async () => {
  const gate = ordered();
  const input = await request(gate);
  let durable: VerificationState | undefined;
  await gate.verify({ ...input, checkpoint(state) { durable = state; } });
  const saved = durable!;
  for (const checks of [saved.checks.slice(1), [...saved.checks].reverse(), []]) {
    await expect(ordered().verify({ ...input, state: { ...saved, checks } }))
      .rejects.toMatchObject({ code: 'INVALID_CHECKPOINT' });
  }
  expect(await readFile(join(root, 'calls.log'), 'utf8')).toBe('types\nlint\n');
});

test('a read-only workspace can fingerprint files without a fixed suite', async () => {
  const readonly = verifier({}, false);
  expect(readonly.protectedPaths()).toEqual([]);
  expect(await readonly.version()).toMatch(/^[a-f0-9]{64}$/);
});

test('a configured input scope ignores unrelated files and observes additions and deletions', async () => {
  const gate = verifier({ selected: preset('', { inputs: ['*.ts'] }) });
  const frozen = await gate.freeze();
  const version = await gate.version(frozen);
  await writeFile(join(root, 'notes.txt'), 'unrelated');
  expect(await gate.version(frozen)).toBe(version);
  await writeFile(join(root, 'new.ts'), 'changed');
  expect(await gate.version(frozen)).not.toBe(version);
  await rm(join(root, 'new.ts'));
  expect(await gate.version(frozen)).toBe(version);
});

test('package script changes invalidate the frozen gate but descriptive metadata does not', async () => {
  await writeFile(join(root, 'npm'), '#!/usr/bin/env node\n', { mode: 0o700 });
  const manifest = (description: string, test: string) =>
    writeFile(join(root, 'package.json'), JSON.stringify({ description, scripts: { test } }));
  await manifest('before', 'node check.js');
  const gate = verifier({ suite: preset('', { cmd: './npm', args: ['run', 'test'] }) });
  const frozen = await gate.freeze();
  const version = await gate.version(frozen);
  await manifest('after', 'node check.js');
  expect(await gate.version(frozen)).toBe(version);
  await manifest('after', 'node skip.js');
  await expect(gate.version(frozen)).rejects.toMatchObject({ code: 'VERIFICATION_CHANGED' });
});

test('a revoked grant during the durable intent write prevents process launch', async () => {
  const gate = ordered();
  const input = await request(gate);
  let enabled = true;
  await expect(gate.verify({
    ...input,
    authorize() {
      if (!enabled) throw Object.assign(new Error('revoked'), { code: 'REVOKED' });
    },
    checkpoint(state) {
      if (state.started) enabled = false;
    },
  })).rejects.toMatchObject({ code: 'REVOKED' });
  await expect(readFile(join(root, 'calls.log'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a final checkpoint cannot pass a newly changed file', async () => {
  const gate = ordered();
  const result = await gate.verify({
    ...await request(gate),
    async checkpoint(state) {
      if (!state.started && !state.result && state.checks.length === 2) {
        await writeFile(join(root, 'app.ts'), 'changed');
      }
    },
  });
  expect(result).toMatchObject({
    accepted: false, repairable: false, next_action: 'reconcile',
    verification_errors: [{ code: 'VERSION_CHANGED' }],
  });
});
