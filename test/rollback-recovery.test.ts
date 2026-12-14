import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { Wake } from '../src/browser/dispatcher.js';
import { ConfigManager } from '../src/config/manager.js';
import { Engine, type JobData, type TurnData } from '../src/core/engine.js';
import { PathGuard } from '../src/sandbox/path-guard.js';
import { Patcher } from '../src/sandbox/patcher.js';
import { Store } from '../src/store/repositories.js';
import { caller, change, fixture } from './helpers/delegation.js';

let root: string, guard: PathGuard, patcher: Patcher;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const edit = (path: string, old_str: string, new_str: string) => ({
  path, old_str, new_str, expected_sha256: 'sha256:' + digest(old_str).slice(0, 16),
});
const read = (path: string) => readFile(join(root, path), 'utf8');
const write = (path: string, text: string) => writeFile(join(root, path), text);

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'gemux-history-')));
  execFileSync('git', ['init', '-q', root]);
  guard = new PathGuard(root, { allowed_write_globs: ['**'] });
  patcher = new Patcher(guard, { delegation_id: 'alpha' });
  await write('a', 'A');
  await write('b', 'B');
  await write('c', 'C');
});

afterEach(async () => { await rm(root, { recursive: true, force: true }); });

test('a second database reusing the same delegation cannot undo or claim a cancelled writer’s work', async t => {
  const state = await mkdtemp(join(tmpdir(), 'gemux-owners-'));
  t.onTestFinished(() => rm(state, { recursive: true, force: true }));
  const file = join(state, 'config.yaml');
  await writeFile(file, JSON.stringify({
    server: { mcp_secret: '${SOUTH}', admin_token: '${ADMIN}' },
    upstream_agents: [{ id: caller.agent, workspaces: [caller.workspace], token: '${HOST}' }],
    workspaces: { example: {
      root, trusted: true, allowed_write_globs: ['*.txt'], gatekeeper: { verify_presets: ['check'] },
      presets: { check: { cmd: process.execPath, args: ['--version'], usage: ['verify'] } },
    } },
  }));
  const env = { SOUTH: 'a'.repeat(64), HOST: 'b'.repeat(32), ADMIN: 'c'.repeat(32) };
  const config = await ConfigManager.open(file, { env });
  t.onTestFinished(() => config.close());
  const actor = { ...caller, cwd: root };
  await write('value.txt', 'initial');
  for (const name of ['first', 'second']) {
    const store = new Store<JobData, TurnData>(join(state, name));
    let wake!: (ticket: Wake) => void;
    const ticket = new Promise<Wake>(resolve => { wake = resolve; });
    const engine = new Engine({ config, store, dispatcher: {
      dispatch: wake, stop() {}, async probe() { return 'stopped'; },
    } });
    try {
      const pending = engine.north(actor, 'delegate_turn', change);
      const { turn_id, executor } = await ticket;
      await engine.south(executor, 'claim_turn', { turn_id });
      if (name === 'first') {
        await engine.south(executor, 'batch_read', { turn_id, items: [{ path: 'value.txt' }] });
        await engine.south(executor, 'safe_patch', {
          turn_id, operation_id: 'write', step_id: 'default', plan_version: 1,
          edits: [edit('value.txt', 'initial', 'updated')],
        });
      } else {
        await expect(engine.south(executor, 'rollback_turn', { turn_id, operation_id: 'undo', scope: 'turn' }))
          .rejects.toMatchObject({ code: 'ROLLBACK_CONFLICT' });
        expect(await engine.south(executor, 'git_diff', { turn_id, view: 'turn' })).toMatchObject({ files: [] });
        expect(store.snapshots(change.delegation_id)).toEqual([]);
      }
      await engine.cancel(actor, change.delegation_id);
      expect(await pending).toMatchObject({ status: 'cancelled' });
      expect(await read('value.txt')).toBe('updated');
    } finally {
      await engine.close();
      store.close();
    }
  }
});

test('whole-turn rollback refuses a disk manifest that disagrees with SQLite before any replacement', async t => {
  const { delegate, next, south, edit, store, read } = await fixture(t);
  const pending = delegate(change);
  const wake = await next('developer');
  await south(wake, 'claim_turn', {});
  await south(wake, 'safe_patch', {
    operation_id: 'write', step_id: 'default', plan_version: 1, edits: [await edit(wake, 'initial', 'done')],
  });
  const [snapshot] = store.snapshots(change.delegation_id);
  store.saveSnapshot({ ...snapshot, data: { sequence: 1, files: [] } });
  await expect(south(wake, 'rollback_turn', { operation_id: 'undo', scope: 'turn' }))
    .rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' });
  expect(await pending).toMatchObject({ status: 'recovering' });
  expect(await read('value.txt')).toBe('value=done\nunits=items\n');
  expect(store.delegation(change.delegation_id)?.writer).toBe(true);
  store.releaseWriter(change.delegation_id);
});

test('identical bytes share only verified private blobs in the same delegation, modes remain distinct', async () => {
  await write('b', 'A');
  await chmod(join(root, 'a'), 0o640);
  await chmod(join(root, 'b'), 0o755);
  await patcher.patch({ operation_id: 'shared', edits: [edit('a', 'A', 'next'), edit('b', 'A', 'next')] },
    { a: digest('A'), b: digest('A') });
  await write('c', 'A');
  await patcher.patch({ operation_id: 'another', edits: [edit('c', 'A', 'last')] }, { c: digest('A') });
  const [first, second] = await patcher.snapshots();
  const [a, b] = first.data.files;
  expect(a.before?.ref).toBe(b.before?.ref);
  expect(second.data.files[0].before?.ref).toBe(a.before?.ref);
  expect(a.before?.mode).toBe(0o640);
  expect(b.before?.mode).toBe(0o755);
  expect((await stat(join(root, '.gemux-trash', a.before!.ref))).mode & 0o777).toBe(0o600);
  await write('d', 'A');
  const other = new Patcher(guard, { delegation_id: 'beta' });
  await other.patch({ operation_id: 'shared', edits: [edit('d', 'A', 'next')] }, { d: digest('A') });
  expect((await other.snapshots())[0].data.files[0].before?.ref).not.toBe(a.before?.ref);
});

test('turn differences track verified net ownership across repeated writes and exclude peers', async () => {
  await patcher.patch({ operation_id: 'one', edits: [edit('a', 'A', 'B')] }, { a: digest('A') });
  await patcher.patch({ operation_id: 'two', edits: [edit('a', 'B', 'C')] }, { a: digest('B') });
  await write('b', 'peer');
  expect(await patcher.netChanges()).toMatchObject([{ path: 'a', before: 'A', after: 'C' }]);
  await patcher.patch({ operation_id: 'three', edits: [edit('a', 'C', 'A')] }, { a: digest('C') });
  expect(await patcher.netChanges()).toEqual([]);
  await write('a', 'independent');
  await expect(patcher.netChanges()).rejects.toMatchObject({ code: 'CAS_CONFLICT' });
  await patcher.patch({ operation_id: 'four', edits: [edit('a', 'independent', 'last')] },
    { a: digest('independent') });
  await expect(patcher.netChanges()).rejects.toMatchObject({ code: 'CAS_CONFLICT' });
});

import { spawnSync } from 'node:child_process';

function interrupt(point: 'first' | 'last' | 'compensate') {
  // Terminate the worker with no in-process exception handlers, cleanup or final receipt.
  const worker = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { PathGuard } from './src/sandbox/path-guard.ts';
    import { Patcher } from './src/sandbox/patcher.ts';
    const guard = new PathGuard(process.argv[1], { allowed_write_globs: ['**'] });
    const mode = process.argv[2];
    const patcher = new Patcher(guard, {
      delegation_id: 'alpha',
      checkpoint({ point, path }) {
        if (mode === 'first' && point === 'after_write' && path === 'c') process.exit(59);
        if (mode === 'last' && point === 'after_write' && path === 'a') process.exit(59);
        if (mode === 'compensate' && point === 'before_write' && path === 'a') throw new Error('failure');
        if (mode === 'compensate' && point === 'after_compensation' && path === 'b') process.exit(59);
      },
    });
    await patcher.rollback({ operation_id: 'restore', scope: 'turn' });
  `, root, point], { encoding: 'utf8', timeout: 10_000 });
  expect(worker.status, worker.stderr).toBe(59);
}

async function seed() {
  return patcher.patch({ operation_id: 'seed', edits: [
    edit('a', 'A', 'A1'), edit('b', 'B', 'B1'), edit('c', 'C', 'C1'),
  ] }, { a: digest('A'), b: digest('B'), c: digest('C') });
}

test.each(['first', 'last'] as const)('resume after the %s replacement without rewriting completed targets', async point => {
  const seedReceipt = await seed();
  interrupt(point);
  const final = await stat(join(root, 'c'));
  expect(await read('c')).toBe('C');
  expect(await read('b')).toBe(point === 'first' ? 'B1' : 'B');
  const resumed = new Patcher(guard, { delegation_id: 'alpha' });
  await expect(resumed.recover('other')).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' });
  const result = await resumed.recover('restore');
  expect(result.snapshot_ids).toEqual(seedReceipt.snapshot_ids);
  expect(await Promise.all(['a', 'b', 'c'].map(read))).toEqual(['A', 'B', 'C']);
  expect((await stat(join(root, 'c'))).ino).toBe(final.ino);
  expect(await resumed.recover('restore')).toEqual(result);
  expect(await resumed.rollback({ operation_id: 'restore', scope: 'turn' })).toEqual(result);
  expect(await resumed.netChanges()).toEqual([]);
});

test('absence alone cannot prove who unlinked a newly created target before the progress record', async () => {
  await rm(join(root, 'a'));
  await patcher.patch({ operation_id: 'create', edits: [
    { path: 'a', create: true, old_str: '', new_str: 'created' },
  ] });
  interrupt('last');
  await expect(read('a')).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(patcher.recover('restore')).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED', paths: ['a'] });
  await expect(patcher.finish()).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' });
});

test('a restart during compensation restores the pre-rollback state and retains the refusal', async () => {
  await seed();
  interrupt('compensate');
  expect(await Promise.all(['a', 'b', 'c'].map(read))).toEqual(['A1', 'B1', 'C']);
  const resumed = new Patcher(guard, { delegation_id: 'alpha' });
  await expect(resumed.recover('restore')).rejects.toMatchObject({ code: 'ROLLBACK_ABORTED', compensated: true });
  expect(await Promise.all(['a', 'b', 'c'].map(read))).toEqual(['A1', 'B1', 'C1']);
  await expect(resumed.rollback({ operation_id: 'restore', scope: 'turn' }))
    .rejects.toMatchObject({ code: 'ROLLBACK_ABORTED', compensated: true });
  expect(await resumed.netChanges()).toHaveLength(3);
});

test('retains the latest twenty complete turns and protects unfinished recovery independently', async () => {
  await seed();
  interrupt('first');
  await expect(patcher.finish()).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' });
  const active = new Patcher(guard, { delegation_id: 'active' });
  await write('active', 'open');
  await active.patch({ operation_id: 'write', edits: [edit('active', 'open', 'waiting')] },
    { active: digest('open') });

  const closed: Patcher[] = [];
  let oldest = '';
  for (let i = 0; i <= 20; i++) {
    const path = 'closed-' + i;
    const owner = new Patcher(guard, { delegation_id: path });
    await write(path, 'old');
    await owner.patch({ operation_id: 'first', edits: [edit(path, 'old', 'middle')] }, { [path]: digest('old') });
    if (i <= 1) {
      await owner.patch({ operation_id: 'last', edits: [edit(path, 'middle', 'new')] }, { [path]: digest('middle') });
    }
    if (i === 0) oldest = (await owner.snapshots())[0].data.files[0].before!.ref;
    await owner.finish();
    closed.push(owner);
  }
  expect(await closed[0].snapshots()).toHaveLength(0);
  await expect(stat(join(root, '.gemux-trash', oldest))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await closed[1].snapshots()).toHaveLength(2);
  for (const owner of closed.slice(2)) expect(await owner.snapshots()).toHaveLength(1);
  await expect(closed[1].rollback({ operation_id: 'late', scope: 'turn' }))
    .rejects.toMatchObject({ code: 'TURN_FINISHED' });
  expect(await active.snapshots()).toHaveLength(1);
  expect(await patcher.snapshots()).toHaveLength(1);
  await patcher.recover('restore');
  expect(await read('a')).toBe('A');
  expect(await read('active')).toBe('waiting');
}, 30_000);

test('thirty versions in one active turn remain reversible with the original permissions', async () => {
  await chmod(join(root, 'a'), 0o751);
  let prior = 'A';
  for (let i = 1; i <= 30; i++) {
    const next = 'value-' + i;
    await patcher.patch({ operation_id: 'v' + i, edits: [edit('a', prior, next)] }, { a: digest(prior) });
    prior = next;
  }
  const all = await patcher.snapshots();
  expect(all).toHaveLength(30);
  expect(all[1].data.files[0].before?.ref).toEqual(all[0].data.files[0].after.ref);
  expect(await patcher.netChanges()).toMatchObject([{ path: 'a', before: 'A', after: 'value-30' }]);
  const undo = await patcher.rollback({ operation_id: 'undo-all', scope: 'turn' });
  expect(undo.snapshot_ids).toEqual([...all].reverse().map(s => s.snapshot_id));
  expect(await read('a')).toBe('A');
  expect((await stat(join(root, 'a'))).mode & 0o777).toBe(0o751);
  expect(await patcher.netChanges()).toEqual([]);
  await patcher.patch({ operation_id: 'new', edits: [edit('a', 'A', 'again')] }, { a: digest('A') });
  expect(await patcher.netChanges()).toMatchObject([{ path: 'a', before: 'A', after: 'again' }]);
}, 30_000);

test('a late preflight refusal proves the entire batch never started or committed', async () => {
  const prior = await stat(join(root, 'a'));
  const second = edit('b', 'B', 'changed');
  const details = { started: false, committed: false };
  const apply = (old_str: string, hash: string) => patcher.patch({
    operation_id: old_str, edits: [edit('a', 'A', 'updated'), { ...second, old_str }],
  }, { a: digest('A'), b: hash });
  await expect(apply('B', digest('stale'))).rejects.toMatchObject({ code: 'CAS_CONFLICT', details });
  await expect(apply('absent', digest('B'))).rejects.toMatchObject({
    code: 'MATCH_COUNT', details: { ...details, matches: 0, lines: [] },
  });
  expect(await patcher.snapshots()).toEqual([]);
  expect((await stat(join(root, 'a'))).ino).toBe(prior.ino);
  expect(await read('a')).toBe('A');
  expect(await read('b')).toBe('B');
});

test('insufficient space stops before staging or recording any change', async () => {
  const owner = new Patcher(guard, { delegation_id: 'limited', available_bytes: () => 2n });
  await expect(owner.patch({ operation_id: 'full', edits: [
    edit('a', 'A', 'longer'), { path: 'empty/child', old_str: '', new_str: 'new', create: true },
  ] }, { a: digest('A') })).rejects.toMatchObject({ code: 'INSUFFICIENT_SPACE' });
  expect(await read('a')).toBe('A');
  expect(await owner.snapshots()).toEqual([]);
  await expect(stat(join(root, 'empty'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(stat(join(root, '.gemux-trash'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('corrupt originals and an unexplained intermediate version reject the entire rollback', async () => {
  await seed();
  await write('a', 'peer');
  await patcher.patch({ operation_id: 'later', edits: [edit('a', 'peer', 'latest')] }, { a: digest('peer') });
  const undo = { operation_id: 'undo', scope: 'turn' as const };
  await expect(patcher.rollback(undo)).rejects.toMatchObject({ code: 'ROLLBACK_CONFLICT', paths: ['a'] });
  expect(await Promise.all(['a', 'b', 'c'].map(read))).toEqual(['latest', 'B1', 'C1']);
  const other = new Patcher(guard, { delegation_id: 'another' });
  await other.patch({ operation_id: 'change', edits: [edit('b', 'B1', 'B2'), edit('c', 'C1', 'C2')] },
    { b: digest('B1'), c: digest('C1') });
  const ref = (await other.snapshots())[0].data.files[0].before!.ref;
  await write(join('.gemux-trash', ref), 'corrupt');
  await expect(other.rollback(undo)).rejects.toMatchObject({ code: 'BACKUP_CORRUPT' });
  expect(await Promise.all(['b', 'c'].map(read))).toEqual(['B2', 'C2']);
  await expect(other.netChanges()).rejects.toMatchObject({ code: 'BACKUP_CORRUPT' });
});

test('recovery enforces current policy, ownership and evidence for every unfinished file', async () => {
  await seed();
  interrupt('first');
  const restricted = new Patcher(new PathGuard(root, { allowed_write_globs: ['a', 'c'] }), { delegation_id: 'alpha' });
  await expect(restricted.recover('restore')).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED', paths: ['b'] });
  await write('b', 'peer');
  await expect(patcher.recover('restore')).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED', paths: ['b'] });
  expect(await Promise.all(['a', 'b', 'c'].map(read))).toEqual(['A1', 'peer', 'C']);
  await expect(patcher.finish()).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' });
});
