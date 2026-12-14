import { mkdtemp, realpath, rm, symlink, writeFile, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { Preset } from '../src/config/schema.js';
import { Executor } from '../src/sandbox/executor.js';
import { PathGuard } from '../src/sandbox/path-guard.js';

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'exec-')));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function executor(script: string, options: Partial<Preset> = {}, trusted = true) {
  return new Executor(new PathGuard(root), {
    trusted,
    presets: {
      probe: {
        cmd: process.execPath, args: ['-e', script], timeout_sec: 5, usage: ['manual'],
        ...options,
      },
    },
    gatekeeper: { enabled: true, verify_presets: ['probe'], max_self_heal_retries: 3 },
  });
}

const request = { preset: 'probe', usage: 'manual', mode: 'exec' } as const;

test('the selected program gets literal arguments, scoped cwd, closed stdin and a minimal environment', async () => {
  const literal = '$(echo expanded)';
  const script = `
    const input = require('node:fs').readFileSync(0);
    console.log(JSON.stringify({
      cwd: process.cwd(), input: input.length, args: process.argv.slice(1),
      keys: Object.keys(process.env).filter(key => key !== '__CF_USER_TEXT_ENCODING').sort()
    }));
  `;
  const { output, reason, exit_code } = await executor(script, {
    args: ['-e', script, literal],
  }).run(request);
  expect({ reason, exit_code }).toEqual({ reason: 'exit', exit_code: 0 });
  expect(JSON.parse(output)).toEqual({
    cwd: root, input: 0, args: [literal], keys: ['PATH'],
  });
});

test('permissions are opt-in and purpose-specific, even when the program is trusted', async () => {
  const runner = executor('console.log("ok")', { usage: ['quick', 'verify'] });
  const denied = { code: 'EXEC_FORBIDDEN' };
  await expect(runner.run(request)).rejects.toMatchObject(denied);
  await expect(executor('').run({ ...request, mode: 'readonly' })).rejects.toMatchObject(denied);
  await expect(executor('', {}, false).run(request)).rejects.toMatchObject(denied);
  await expect(executor('').run({ ...request, preset: 'constructor' })).rejects.toMatchObject(denied);
  for (const usage of ['quick', 'verify'] as const) {
    await expect(executor('').run({ ...request, usage })).rejects.toMatchObject(denied);
    await expect(runner.run({ ...request, mode: 'patch', usage })).resolves.toMatchObject({
      exit_code: 0,
    });
  }
  for (const field of ['args', 'cmd', 'cwd', 'env', 'shell']) {
    const forged = { ...request, [field]: 'unexpected' };
    await expect(executor('').run(forged)).rejects.toMatchObject(denied);
  }
});

test('manual targets are registered and rechecked in the actual tree; verification stays whole', async () => {
  await mkdir(join(root, 'pkg'));
  await writeFile(join(root, 'pkg/test.js'), 'fixture');
  await symlink('pkg/test.js', join(root, 'alias.js'));
  const runner = executor('console.log(process.argv.slice(1).join(","))', {
    usage: ['manual', 'verify'],
    targets: {
      files: ['pkg/test.js', 'alias.js', 'pkg', '--flag', '@0/file'],
      packages: ['pkg', 'pkg/test.js'],
      scopes: ['unit', '-e'],
    },
  });
  for (const [type, value] of [
    ['file', 'pkg/test.js'], ['package', 'pkg'], ['scope', 'unit'],
  ] as const) {
    await expect(runner.run({ ...request, target: { type, value } })).resolves.toMatchObject({
      output: value,
    });
    await expect(runner.run({ ...request, usage: 'verify', target: { type, value } }))
      .rejects.toMatchObject({ code: 'EXEC_FORBIDDEN' });
  }
  for (const [type, value] of [
    ['file', 'alias.js'], ['file', 'pkg'], ['file', '--flag'], ['file', '@0/file'],
    ['package', 'pkg/test.js'], ['scope', 'other'], ['scope', '-e'],
  ] as const) {
    await expect(runner.run({ ...request, target: { type, value } }))
      .rejects.toMatchObject({ code: 'EXEC_FORBIDDEN' });
  }
});

test('an explicit deadline or a cancelled request cannot start an expired command', async () => {
  const runner = executor("require('node:fs').writeFileSync('ran', 'late')");
  for (const fields of [
    { deadline: Date.now() - 1 }, { upstream_deadline: Date.now() - 1 },
    { signal: AbortSignal.abort() },
  ]) {
    await expect(runner.run({ ...request, ...fields })).resolves.toMatchObject({
      reason: fields.signal ? 'cancelled' : 'timeout', started: false, cleanup_confirmed: true,
    });
  }
  await expect(readFile(join(root, 'ran'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test.each(['exit', 'cancelled', 'timeout'] as const)(
  '%s waits for the entire group, including a grandchild that ignores SIGTERM',
  async reason => {
    const writer = `
      process.on('SIGTERM', () => {});
      const fs = require('node:fs');
      fs.writeFileSync('ready', String(process.pid));
      setTimeout(() => fs.writeFileSync('late', 'still running'), 1800);
    `;
    const script = `
      const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(writer)}], { stdio: 'ignore' });
      child.unref();
      const timer = setInterval(() => {
        if (require('node:fs').existsSync('ready') && ${reason === 'exit'}) clearInterval(timer);
      }, 15);
      setTimeout(() => clearInterval(timer), 2000).unref();
    `;
    const controller = new AbortController();
    const pending = executor(script, { timeout_sec: reason === 'timeout' ? 1 : 5 }).run({
      ...request, signal: controller.signal,
    });
    const path = join(root, 'ready');
    await expect.poll(async () => readFile(path, 'utf8').catch(() => '')).toMatch(/^\d+$/);
    if (reason === 'cancelled') controller.abort();
    expect(await pending).toMatchObject({ reason, started: true, cleanup_confirmed: true });
    const pid = Number(await readFile(path, 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    await expect(readFile(join(root, 'late'))).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

test('redaction precedes byte slicing across both channels without repeating short outputs', async () => {
  const runner = executor(`
    process.stdout.write('start' + 'a'.repeat(5000) + '\\n');
    process.stderr.write('-----BEGIN PRIVATE KEY-----\\n');
    process.stderr.write('hidden-text'.repeat(4000) + '\\n-----END PRIVATE KEY-----\\n');
    process.stderr.write('GATEWAY_TOKEN=never-show\\n' + '中'.repeat(5100) + 'end');
  `);
  const result = await runner.run(request);
  expect(result.truncated).toBe(true);
  expect(result.output).toMatch(/^starta+/);
  expect(result.output).toMatch(/中+end$/);
  expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(16 * 1024);
  expect(Buffer.byteLength(result.output)).toBeGreaterThan(16 * 1024 - 6);
  expect(JSON.stringify(result)).not.toMatch(/hidden-text|never-show|�/);
  const small = await executor("process.stderr.write('x'.repeat(5000) + ' API_KEY=private-value')").run(request);
  expect(small.truncated).toBe(false);
  expect(small.output).toMatch(/^x{5000} API_KEY=<REDACTED:SECRET>$/);
});

test('process failures are distinguishable without leaking command parameters', async () => {
  const missing = await executor('not-visible', { cmd: './missing-script' }).run(request);
  expect(missing).toMatchObject({ reason: 'spawn_error', started: false, output: '' });
  expect(JSON.stringify(missing)).not.toContain('not-visible');
  await expect(executor('process.exitCode = 7').run(request)).resolves.toMatchObject({
    reason: 'exit', exit_code: 7,
  });
  await expect(executor("process.kill(process.pid, 'SIGINT')").run(request)).resolves.toMatchObject({
    reason: 'signal', signal: 'SIGINT',
  });
  await expect(executor("process.stdout.write('z'.repeat(5 * 1024 * 1024))").run(request))
    .resolves.toMatchObject({ reason: 'output_limit', output: '', truncated: true, cleanup_confirmed: true });
});

test('an earlier upstream limit interrupts a running command before the turn or preset expires', async () => {
  const result = await executor('setTimeout(() => {}, 1200)').run({
    ...request, deadline: Date.now() + 3000, upstream_deadline: Date.now() + 300,
  });
  expect(result).toMatchObject({ reason: 'timeout', started: true, cleanup_confirmed: true });
});

test('structured test checks get a fresh challenge for each invocation', async () => {
  const runner = executor('console.log(process.env.GEMUX_RUN_ID)', { kind: 'test' });
  const first = await runner.run(request);
  const second = await runner.run(request);
  expect(first.run_id).toMatch(/^[a-f0-9]{32}$/);
  expect(first.output).toBe(first.run_id);
  expect(second.run_id).not.toBe(first.run_id);
});

test('workspace suspension and a narrower effective mode block execution', async () => {
  const active = executor('');
  for (const policy of [{ enabled: false }, { modes: ['patch' as const] }]) {
    const runner = new Executor(active.guard, { ...active.workspace, ...policy });
    await expect(runner.run(request)).rejects.toMatchObject({ code: 'EXEC_FORBIDDEN' });
  }
});

test('an escaped process keeping a pipe open cannot yield a clean release', async () => {
  const runner = executor(`
    const child = require('node:child_process').spawn(process.execPath, [
      '-e', 'setTimeout(() => {}, 1600)',
    ], { detached: true, stdio: ['ignore', 'inherit', 'ignore'] });
    require('node:fs').writeFileSync('escaped', String(child.pid));
    child.unref();
  `);
  try {
    const result = await runner.run({ ...request, deadline: Date.now() + 600 });
    expect(result.cleanup_confirmed).toBe(false);
  } finally {
    // Terminate only this test's short-lived process outside the managed group.
    const pid = Number(await readFile(join(root, 'escaped'), 'utf8'));
    try { process.kill(pid, 'SIGTERM'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
});
