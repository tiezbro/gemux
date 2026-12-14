import { spawnSync } from 'node:child_process';
import {
  chmodSync, linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import { Store } from '../src/store/repositories.js';

const roots: string[] = [];
const stores: Store[] = [];

function temporaryDir() {
  const dir = mkdtempSync(join(tmpdir(), 'gemux-store-'));
  roots.push(dir);
  return dir;
}

function open(dir = temporaryDir()) {
  const store = new Store(dir);
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('checks WAL, enforced foreign keys and the five-table schema on every connection', () => {
  const dir = temporaryDir();
  const first = open(dir);
  const expected = {
    journal_mode: 'wal',
    foreign_keys: true,
    user_version: 1,
    tables: ['audit_logs', 'delegations', 'sessions', 'snapshots', 'turns'],
  };
  expect(first.health()).toEqual(expected);
  first.close();
  expect(open(dir).health()).toEqual(expected);
});

it('reuses the exact active binding and keeps each previous generation addressable', () => {
  const dir = temporaryDir();
  const store = open(dir);
  const source = { identity: 'client/session/project', tree_id: 'one' };
  const original = store.bind(source);
  expect(store.bind(source)).toEqual(original);
  expect(() => store.bind({ ...source, tree_id: 'two' })).toThrow('BINDING_CONFLICT');
  expect(store.countCompleted(original.binding_id).completed).toBe(1);
  const next = store.reset(original.binding_id, { summary: 'moved' });
  expect(next).toMatchObject({ generation: 2, completed: 0, data: { summary: 'moved' } });
  expect(() => store.reset(original.binding_id)).toThrow('BINDING_CONFLICT');
  store.close();
  const reopened = open(dir);
  expect(reopened.current(source.identity)).toEqual(next);
  expect(reopened.binding(original.binding_id)).toEqual({ ...original, active: false, completed: 1 });
  expect(reopened.current('unregistered')).toBeUndefined();
});

function request(store: Store, id = 'task', tree_id = 'tree') {
  const { binding_id } = store.bind({ identity: 'session-' + id, tree_id });
  return { delegation_id: id, binding_id, caller: 'client', signature: 'signed', data: { attempts: 0 } };
}

it('binds a task number to one original request and commits state only at the expected version', () => {
  const store = open();
  const original = request(store);
  const { fresh, record } = store.createDelegation(original);
  expect(fresh).toBe(true);
  const revised = store.updateDelegation('task', record.version, { status: 'active', data: { attempts: 1 } });
  expect(() => store.updateDelegation('task', record.version, { status: 'failed' })).toThrow('VERSION_CONFLICT');
  expect(store.createDelegation(original)).toEqual({ fresh: false, record: revised });
  for (const mutation of [{ signature: 'other' }, { caller: 'other' }, { binding_id: 'other' }]) {
    expect(() => store.createDelegation({ ...original, ...mutation })).toThrow('DELEGATION_CONFLICT');
  }
  store.reset(original.binding_id);
  expect(store.createDelegation(original).record).toEqual(revised);
  expect(() => store.createDelegation({ ...original, delegation_id: 'new' })).toThrow('BINDING_CONFLICT');
  expect(store.delegations()).toEqual([revised]);
});

function issue(store: Store, role = 'develop') {
  return store.issueTurn({ delegation_id: 'task', role, expires_at: Date.now() + 60_000, data: {} });
}

it('starts with no stages and invalidates secrets on revoke, expiry and restart without losing history', () => {
  const dir = temporaryDir();
  const store = open(dir);
  store.createDelegation(request(store));
  expect(store.turns('task')).toEqual([]);
  const first = issue(store);
  expect(first.turn_id).toMatch(/^turn_[0-9a-f]{32}$/);
  const { stage_id, version } = first.record;
  const claimed = store.updateTurn(stage_id, version, { data: { claimed: true } });
  expect(store.turn(first.turn_id)).toEqual(claimed);
  expect(() => store.updateTurn(stage_id, version, { status: 'verifying' })).toThrow('VERSION_CONFLICT');
  store.revokeTurn(stage_id);
  expect(store.turn(first.turn_id)).toBeUndefined();
  expect(() => store.updateTurn(stage_id, claimed.version, { status: 'running' })).toThrow('VERSION_CONFLICT');
  const review = issue(store, 'review');
  const stale = store.issueTurn({ delegation_id: 'task', role: 'review', expires_at: 1, data: {} });
  expect(store.turn(stale.turn_id)).toBeUndefined();
  expect(store.turn(review.turn_id)).toMatchObject({ role: 'review', revoked: false });
  expect(JSON.stringify(store.turns('task'))).not.toContain(review.turn_id);
  store.close();
  const reopened = open(dir);
  expect(reopened.turn(review.turn_id)).toBeUndefined();
  expect(reopened.turns('task')).toMatchObject([
    { role: 'develop', revoked: true, data: { claimed: true } },
    { role: 'review', revoked: true },
    { role: 'review', revoked: true },
  ]);
});

function probe(dir: string, script: string): string {
  const run = spawnSync(process.execPath, [
    ...process.execArgv.filter(arg => arg === '--experimental-sqlite'),
    '--import', 'tsx', '--input-type=module', '--eval',
    `import { Store } from './src/store/repositories.ts';
     try {
       const store = new Store(process.argv[1]);
       ${script}
     } catch (error) { console.log(error.code) }`, dir,
  ], { encoding: 'utf8', timeout: 5000 });
  expect(run.status, run.stderr).toBe(0);
  return run.stdout.trim();
}

it('prevents a second daemon from opening or revoking tickets, and survives owner exit', () => {
  const dir = temporaryDir();
  const store = open(dir);
  store.createDelegation(request(store));
  const { turn_id, record } = issue(store);
  expect(() => open(dir)).toThrow('STORE_IN_USE');
  expect(probe(dir, "console.log('opened')")).toBe('STORE_IN_USE');
  expect(store.turn(turn_id)).toEqual(record);
  store.close();
  expect(probe(dir, "console.log(store.delegations().length); process.exit(0)")).toBe('1');
  expect(open(dir).turn(turn_id)).toBeUndefined();
});

it('reconciles an interrupted operation once and retrieves its exact committed receipt after restart', () => {
  const dir = temporaryDir();
  const first = open(dir);
  const { record } = first.createDelegation(request(first));
  const op = {
    delegation_id: 'task', operation_id: 'verify-1', kind: 'verify', signature: 'v1',
    stage_id: issue(first).record.stage_id, data: { version: 'v1', attempt: 1 },
  };
  expect(first.beginOperation(op).fresh).toBe(true);
  first.audit({ ...op, kind: 'started', data: { preset: 'check' } });
  first.close();

  const recovering = open(dir);
  const pending = { ...op, finished: false };
  expect(recovering.pending()).toEqual([pending]);
  expect(recovering.beginOperation(op)).toEqual({ fresh: false, record: pending });
  for (const change of [{ kind: 'patch' }, { signature: 'v2' }, { stage_id: 'other' }]) {
    expect(() => recovering.beginOperation({ ...op, ...change })).toThrow('OPERATION_CONFLICT');
  }
  const receipt = { accepted: false, errors: ['compile failed'] };
  expect(() => recovering.transaction(() => {
    recovering.finishOperation('task', 'verify-1', receipt);
    recovering.updateDelegation('task', record.version + 1, { status: 'waiting' });
  })).toThrow('VERSION_CONFLICT');
  expect(recovering.pending()).toEqual([pending]);
  recovering.transaction(() => {
    recovering.finishOperation('task', 'verify-1', receipt);
    recovering.updateDelegation('task', record.version, { data: { attempts: 1 } });
  });
  recovering.close();

  const final = open(dir);
  const completed = { ...op, finished: true, result: receipt };
  expect(final.pending()).toEqual([]);
  expect(final.beginOperation(op)).toEqual({ fresh: false, record: completed });
  expect(final.finishOperation('task', 'verify-1', receipt)).toEqual(completed);
  expect(() => final.finishOperation('task', 'verify-1', { accepted: true })).toThrow('OPERATION_CONFLICT');
  expect(final.events('task')).toMatchObject([
    { phase: 'intent', kind: 'verify' },
    { phase: 'event', kind: 'started', data: { preset: 'check' } },
    { phase: 'result', data: receipt },
  ]);
  expect(final.delegation('task')?.data).toEqual({ attempts: 1 });
});

it('ties snapshots and audit events to their own task, including handoff without a stage', () => {
  const dir = temporaryDir();
  const store = open(dir);
  store.createDelegation(request(store));
  store.createDelegation(request(store, 'other'));
  const snapshot = {
    snapshot_id: 'batch-a', delegation_id: 'task', stage_id: issue(store).record.stage_id,
    operation_id: 'patch', status: 'prepared', data: { path: 'src/a.ts', existed: false },
  };
  const mismatched = { ...snapshot, delegation_id: 'other' };
  expect(() => store.saveSnapshot(mismatched)).toThrow();
  expect(() => store.audit({ ...mismatched, kind: 'committed' })).toThrow();
  store.saveSnapshot(snapshot);
  const handoff = { ...snapshot, stage_id: undefined, snapshot_id: 'batch-b', operation_id: 'handoff' };
  store.saveSnapshot(handoff);
  const committed = { ...snapshot, status: 'committed' };
  store.saveSnapshot(committed);
  expect(() => store.saveSnapshot({ ...handoff, snapshot_id: 'batch-a' })).toThrow('SNAPSHOT_CONFLICT');
  store.close();
  const reopened = open(dir);
  expect(reopened.snapshots('task')).toEqual([committed, handoff]);
  expect(reopened.snapshots('other')).toEqual([]);
});

it('reserves one physical tree across separate databases, retaining ownership after interruption', () => {
  const dir = temporaryDir();
  const independent = temporaryDir();
  const tree = temporaryDir();
  const first = open(dir);
  first.createDelegation(request(first, 'owner', tree));
  first.createDelegation(request(first, 'alias', tree));
  first.createDelegation(request(first, 'parallel', temporaryDir()));
  const other = open(independent);
  other.createDelegation(request(other, 'owner', tree));
  other.close();
  expect(first.acquireWriter('owner')).toBe(true);
  expect(first.acquireWriter('alias')).toBe(false);
  expect(first.acquireWriter('parallel')).toBe(true);
  first.releaseWriter('parallel');
  first.releaseWriter('alias');
  expect(first.delegation('owner')?.writer).toBe(true);
  expect(probe(independent, "console.log(store.acquireWriter('owner'))")).toBe('false');
  first.close();

  const competing = open(independent);
  expect(competing.acquireWriter('owner')).toBe(false);
  const recovering = open(dir);
  expect(recovering.delegation('owner')?.writer).toBe(true);
  expect(recovering.acquireWriter('owner')).toBe(true);
  recovering.releaseWriter('owner');
  expect(competing.acquireWriter('owner')).toBe(true);
  expect(recovering.acquireWriter('alias')).toBe(false);
  competing.releaseWriter('owner');
});

function existingDatabase(dir: string, sql: string) {
  const path = join(dir, 'gemux.sqlite');
  const db = new DatabaseSync(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
  return path;
}

it('refuses newer, damaged and truncated databases without replacing the original', () => {
  const future = temporaryDir();
  const path = existingDatabase(future, 'PRAGMA user_version = 99;');
  const before = readFileSync(path);
  expect(() => open(future)).toThrow('UNSUPPORTED_STORE_VERSION');
  expect(readFileSync(path)).toEqual(before);
  for (const damaged of ['invalid database', '']) {
    const dir = temporaryDir();
    const file = join(dir, 'gemux.sqlite');
    writeFileSync(file, damaged);
    expect(() => open(dir)).toThrow('DAMAGED_STORE');
    expect(readFileSync(file, 'utf8')).toBe(damaged);
  }
});

it('keeps a readable backup and the original if a version-zero database has incompatible data', () => {
  const dir = temporaryDir();
  const path = existingDatabase(dir, `
    CREATE TABLE sessions(legacy TEXT);
    INSERT INTO sessions VALUES ('preserve me');
  `);
  const original = readFileSync(path);
  expect(() => open(dir)).toThrow('STORE_MIGRATION_FAILED');
  expect(readFileSync(path)).toEqual(original);
  const backups = readdirSync(dir).filter(name => name.endsWith('.backup.sqlite'));
  expect(backups).toHaveLength(1);
  const backup = new DatabaseSync(join(dir, backups[0]));
  try {
    expect(backup.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
    expect(backup.prepare('SELECT legacy FROM sessions').get()?.legacy).toBe('preserve me');
  } finally {
    backup.close();
  }
});

it('rejects shared state directories and links to unrelated database files', () => {
  const dir = temporaryDir();
  if (process.getuid) {
    chmodSync(dir, 0o755);
    expect(() => open(dir)).toThrow('UNSAFE_STATE_DIRECTORY');
    chmodSync(dir, 0o700);
  }
  const original = existingDatabase(temporaryDir(), 'PRAGMA user_version = 0;');
  const before = readFileSync(original);
  linkSync(original, join(dir, 'gemux.sqlite'));
  expect(() => open(dir)).toThrow('UNSAFE_STATE_FILE');
  if (process.getuid) {
    const other = temporaryDir();
    symlinkSync(original, join(other, 'owner.lock'));
    expect(() => open(other)).toThrow('UNSAFE_STATE_FILE');
  }
  expect(readFileSync(original)).toEqual(before);
});

it('refuses partial schemas even with the current version and a readable turns table', () => {
  const dir = temporaryDir();
  existingDatabase(dir, 'CREATE TABLE turns(revoked_at INTEGER, version INTEGER); PRAGMA user_version=1;');
  expect(() => open(dir)).toThrow('DAMAGED_STORE');
});

it('rejects execution states on delegations and business states on tickets without advancing either version', () => {
  const store = open();
  const { record: task } = store.createDelegation(request(store));
  const { record: ticket, turn_id } = issue(store);
  const invalidTask = JSON.parse('{"status":"done"}');
  const invalidStage = JSON.parse('{"status":"completed"}');
  expect(() => store.updateDelegation('task', task.version, invalidTask)).toThrow('INVALID_STATUS');
  expect(() => store.updateTurn(ticket.stage_id, ticket.version, invalidStage)).toThrow('INVALID_STATUS');
  expect(store.delegation('task')).toEqual(task);
  expect(store.turn(turn_id)).toEqual(ticket);
});
