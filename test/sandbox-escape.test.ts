import { execFileSync } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { PathGuard } from '../src/sandbox/path-guard.js';

let base: string, root: string, outside: string;
let guard: PathGuard;
const forbidden = { code: 'FORBIDDEN_PATH' };

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'gemux-guard-')));
  root = join(base, 'repo');
  outside = join(base, 'repo-private');
  execFileSync('git', ['init', '-q', root]);
  await mkdir(outside);
  await writeFile(join(outside, 'document'), 'unrelated');
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/file'), 'original');
  guard = new PathGuard(root, { allowed_write_globs: ['src/**'] });
});

afterEach(async () => { await rm(base, { recursive: true, force: true }); });

test('read and write stay inside the identified tree, including missing destinations', async () => {
  expect(await guard.read('.')).toBe(root);
  expect(await guard.read('src/file')).toBe(join(root, 'src/file'));
  expect(await guard.write('src/file')).toBe(join(root, 'src/file'));
  expect(await guard.write('src/sub/new', true)).toBe(join(root, 'src/sub/new'));
  await expect(guard.read('missing')).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(guard.write('src/file', true)).rejects.toMatchObject({ code: 'EEXIST' });
  await expect(guard.write('no/file', true)).rejects.toMatchObject(forbidden);
  await expect(new PathGuard(root).write('src/file')).rejects.toMatchObject(forbidden);
  for (const path of ['../repo-private/document', 'src/../src/file', join(outside, 'document'),
    '', '..', 'src/./file', 'src//file', 'src/..\\file', 'src/\0file']) {
    await expect(guard.read(path)).rejects.toMatchObject(forbidden);
    await expect(guard.write(path, true)).rejects.toMatchObject(forbidden);
  }
  await rename(root, join(base, 'old'));
  await mkdir(root);
  await expect(guard.write('src/file', true)).rejects.toMatchObject(forbidden);
  expect(await readFile(join(outside, 'document'), 'utf8')).toBe('unrelated');
});

test('explicit reads can follow local links but neither aliases nor extra roots grant writes', async () => {
  const files = new PathGuard(root, { allowed_write_globs: ['**'], extra_read_roots: [outside] });
  await symlink('file', join(root, 'src/local'));
  await symlink('src', join(root, 'alias'));
  await symlink(outside, join(root, 'outside'));
  await symlink(join(outside, 'document'), join(root, 'src/leaf'));
  await symlink('../outside/document', join(root, 'src/indirect'));
  expect(await files.read('src/local')).toBe(join(root, 'src/file'));
  expect(await files.read('alias/file')).toBe(join(root, 'src/file'));
  expect(await files.read('@0/document')).toBe(join(outside, 'document'));
  await link(join(outside, 'document'), join(root, 'src/hard'));
  await expect(files.read('@1/document')).rejects.toMatchObject(forbidden);
  await expect(files.read('alias/file', { followSymlinks: false })).rejects.toMatchObject(forbidden);
  for (const path of ['outside/document', 'src/leaf', 'src/indirect', 'src/hard']) {
    await expect(files.read(path)).rejects.toMatchObject(forbidden);
    await expect(files.write(path)).rejects.toMatchObject(forbidden);
  }
  for (const path of ['src/local', 'alias/file', '@0/document']) {
    await expect(files.write(path)).rejects.toMatchObject(forbidden);
    await expect(files.write(path + '/new', true)).rejects.toMatchObject(forbidden);
  }
  expect(await readFile(join(outside, 'document'), 'utf8')).toBe('unrelated');
});

test('hard bans survive exceptions, aliases, extra roots and missing historical paths', async () => {
  const hard = ['.git', '.gemux-trash', '.gemux', 'gemux.yaml', 'GeMuX.YAML', '.env',
    '.env.example', 'gemux.sqlite-wal', 'src/.git', 'src/.env.local', 'src/blocked',
    'src/cache/not-created', 'private/data', '@0/.env', '@1/file'];
  await writeFile(join(root, 'src/.git'), 'pointer');
  await writeFile(join(root, 'src/blocked'), 'hidden');
  await symlink('blocked', join(root, 'src/proxy'));
  await writeFile(join(root, 'src/sample.pem'), 'public');
  const files = new PathGuard(root, {
    allowed_write_globs: ['**'], forbidden_paths: ['private', 'src/cache/**'],
    protected_paths: [join(root, 'src/blocked')],
    extra_read_roots: [outside, join(root, '.git')],
    sensitive_read_allow: [...hard, 'src/sample.pem', '*.pem'],
  });
  for (const path of [...hard, 'src/proxy', 'id_ed25519', 'id_rsa', '.netrc', '.git-credentials',
    'foo.pem', 'foo.key', 'foo.p12', 'src/id_dsa', '.ssh/known_hosts', '.npmrc']) {
    await expect(files.read(path, { allowMissing: true })).rejects.toMatchObject(forbidden);
    await expect(files.write(path, true)).rejects.toMatchObject(forbidden);
  }
  expect(await files.read('src/sample.pem')).toBe(join(root, 'src/sample.pem'));
  await expect(files.write('src/sample.pem')).rejects.toMatchObject(forbidden);
});

test('redaction keeps line positions, masks secrets before slicing and recognizes legacy markers', async () => {
  const { redact, placeholderPattern, hasPlaceholder, sha256 } = await import('../src/sandbox/redactor.js');
  const lines = [
    'API_KEY=synthetic', 'GATEWAY_TOKEN="synthetic with spaces"', 'Authorization: Bearer synthetic',
    '-----BEGIN PRIVATE KEY-----', 'synthetic', '-----END PRIVATE KEY-----',
    'https://user:synthetic@localhost/a?token=synthetic', 'http://localhost/mcp/synthetic',
    '{"password":"synthetic","clientSecret":"synthetic"}', 'ghp_synthetic99999999999999',
    'sk-synthetic99999999999999', '-----BEGIN RSA PRIVATE KEY-----', 'synthetic',
  ];
  const result = redact(lines.join('\r\n'));
  expect(result).not.toContain('synthetic');
  expect(result.split('\r\n')).toHaveLength(lines.length);
  expect(result.match(placeholderPattern())?.length).toBeGreaterThanOrEqual(lines.length);
  expect(redact(result)).toEqual(result);
  expect(redact('public route 你好')).toBe('public route 你好');
  for (const m of ['[REDACTED]', '[REDACTED:KEY]', '<REDACTED:token>']) expect(hasPlaceholder(m)).toBe(true);
  expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

import { createHash } from 'node:crypto';
import { chmod, stat } from 'node:fs/promises';
import { Patcher, type Edit, type Snapshot } from '../src/sandbox/patcher.js';

const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const fingerprint = (bytes: string) => 'sha256:' + digest(bytes).slice(0, 16);
const existing = (path: string, from: string, to: string, whole = from): Edit =>
  ({ path, expected_sha256: fingerprint(whole), old_str: from, new_str: to });

test('sequential candidates share one raw version, durable original and replayable receipt', async () => {
  const path = 'src/file';
  const file = join(root, path);
  const initial = 'API_KEY=synthetic\r\n你好\r\n';
  await writeFile(file, initial);
  await chmod(file, 0o751);
  const saved: Snapshot[] = [];
  const options = { delegation_id: 'alpha', record: (s: Snapshot) => { saved.push(s); } };
  const patcher = new Patcher(guard, options);
  const versions = new Map([[path, digest(initial)]]);
  const request = { operation_id: 'first', edits: [
    existing(path, '好', '好朋友', initial),
    existing(path, '朋友', '$&！', initial),
  ] };
  const receipt = await patcher.patch(request, versions);
  const final = 'API_KEY=synthetic\r\n你好$&！\r\n';
  expect(await readFile(file, 'utf8')).toBe(final);
  expect((await stat(file)).mode & 0o777).toBe(0o751);
  expect(receipt).toMatchObject({ changed: [path], hashes: { [path]: fingerprint(final) } });
  expect(saved.map(s => s.status)).toEqual(['prepared', 'committed']);
  expect(JSON.stringify(saved)).not.toContain('synthetic');
  const reopened = new Patcher(guard, options);
  const history = await reopened.snapshots();
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({ snapshot_id: receipt.snapshot_id, operation_id: 'first', status: 'committed' });
  expect(history[0].data.files).toHaveLength(1);
  const { before, after } = history[0].data.files[0];
  expect(before).toMatchObject({ sha256: digest(initial), mode: 0o751 });
  expect(after.sha256).toBe(digest(final));
  expect(await readFile(join(root, '.gemux-trash', before!.ref), 'utf8')).toBe(initial);
  expect(await reopened.netChanges()).toEqual([{ path, before: initial, after: final, sha256: fingerprint(final) }]);
  expect(await reopened.patch(request, versions)).toEqual(receipt);
  await expect(reopened.patch({ ...request, edits: request.edits.slice(0, 1) }, versions))
    .rejects.toMatchObject({ code: 'OPERATION_CONFLICT' });
  expect(await reopened.snapshots()).toHaveLength(1);
});

test('a short fingerprint is accepted only with the corresponding full read of exact raw bytes', async () => {
  const path = 'src/file';
  const file = join(root, path);
  const patcher = new Patcher(guard, { delegation_id: 'alpha' });
  const edit = existing(path, 'original', 'changed');
  for (const expected_sha256 of [undefined, digest('original'), edit.expected_sha256!.slice(0, 15), fingerprint('later')]) {
    await expect(patcher.patch({ operation_id: 'bad', edits: [edit, { ...edit, expected_sha256 }] },
      { [path]: digest('original') })).rejects.toMatchObject({ code: 'CAS_CONFLICT' });
  }
  for (const full of ['', fingerprint('original'), digest('original').slice(0, 16) + '0'.repeat(48)]) {
    await expect(patcher.patch({ operation_id: 'stale', edits: [edit] }, { [path]: full }))
      .rejects.toMatchObject({ code: 'CAS_CONFLICT' });
  }
  await expect(patcher.patch({ operation_id: 'zero', edits: [] }, {}))
    .rejects.toMatchObject({ code: 'INVALID_EDIT' });
  await expect(patcher.patch({ operation_id: 'empty', edits: [{ ...edit, old_str: '' }] }, { [path]: digest('original') }))
    .rejects.toMatchObject({ code: 'INVALID_EDIT' });
  const initial = 'API_KEY=synthetic\r\n中文';
  await writeFile(file, initial);
  await expect(patcher.patch({ operation_id: 'redacted', edits: [existing(path, '中文', '修改', initial)] },
    { [path]: digest('API_KEY=<REDACTED:SECRET>\r\n中文') })).rejects.toMatchObject({ code: 'CAS_CONFLICT' });
  expect(await readFile(file, 'utf8')).toBe(initial);
  expect(await patcher.snapshots()).toEqual([]);
  const invalid = Buffer.from([0x41, 0x00, 0xff]);
  await writeFile(file, invalid);
  const hash = createHash('sha256').update(invalid).digest('hex');
  await expect(patcher.patch({ operation_id: 'binary', edits: [
    { path, old_str: 'A', new_str: 'B', expected_sha256: 'sha256:' + hash.slice(0, 16) },
  ] }, { [path]: hash })).rejects.toMatchObject({ code: 'INVALID_EDIT' });
  expect(await readFile(file)).toEqual(invalid);
});

test('every fragment has one literal match or bounded line evidence and no writes', async () => {
  const patcher = new Patcher(guard, { delegation_id: 'alpha' });
  const path = 'src/many';
  const initial = 'match\r\n'.repeat(31) + 'aaa';
  await writeFile(join(root, path), initial);
  const request = (old: string) => patcher.patch({ operation_id: 'many', edits: [
    existing('src/file', 'original', 'changed'), existing(path, old, 'replacement', initial),
  ] }, { [path]: digest(initial), 'src/file': digest('original') });
  await expect(request('absent')).rejects.toMatchObject({ code: 'MATCH_COUNT', matches: 0, lines: [] });
  await expect(request('match')).rejects.toMatchObject({
    code: 'MATCH_COUNT', matches: 31, lines: Array.from({ length: 20 }, (_, n) => n + 1),
  });
  await expect(request('aa')).rejects.toMatchObject({ code: 'MATCH_COUNT', matches: 2 });
  expect(await readFile(join(root, 'src/file'), 'utf8')).toBe('original');
  expect(await readFile(join(root, path), 'utf8')).toBe(initial);
  expect(await patcher.snapshots()).toEqual([]);
});

test('markers cannot be edited in pieces or assembled across edits, untouched examples survive', async () => {
  const patcher = new Patcher(guard, { delegation_id: 'alpha' });
  const path = 'src/file';
  const initial = 'ab fixture <REDACTED:DEMO> poster';
  const file = join(root, path);
  await writeFile(file, initial);
  const attempt = (...pairs: [string, string][]) => patcher.patch({
    operation_id: 'marker', edits: pairs.map(([from, to]) => existing(path, from, to, initial)),
  }, { [path]: digest(initial) });
  for (const marker of ['<REDACTED:password>', '[REDACTED:key]', '[REDACTED]']) {
    await expect(attempt(['ab', marker])).rejects.toMatchObject({ code: 'PLACEHOLDER', edit_index: 0 });
    await expect(attempt([marker, 'ab'])).rejects.toMatchObject({ code: 'PLACEHOLDER' });
    await expect(attempt(['a', marker.slice(0, 4)], ['b', marker.slice(4)]))
      .rejects.toMatchObject({ code: 'PLACEHOLDER', edit_index: 1 });
  }
  await expect(attempt(['DEMO', 'secret'])).rejects.toMatchObject({ code: 'PLACEHOLDER' });
  expect(await patcher.snapshots()).toEqual([]);
  expect(await readFile(file, 'utf8')).toBe(initial);
  await attempt(['ab', 'cd']);
  expect(await readFile(file, 'utf8')).toBe('cd fixture <REDACTED:DEMO> poster');
});

test('only net changes require a snapshot; explicit creates allow empty files and missing parents', async () => {
  const patcher = new Patcher(guard, { delegation_id: 'alpha' });
  const path = 'src/file';
  const versions = { [path]: digest('original') };
  const first = existing(path, 'original', 'next');
  const inode = (await stat(join(root, path))).ino;
  const none = await patcher.patch({ operation_id: 'none', edits: [
    first, existing(path, 'next', 'original', 'original'),
  ] }, versions);
  expect(none.changed).toEqual([]);
  expect(none.snapshot_id).toBeUndefined();
  expect((await stat(join(root, path))).ino).toBe(inode);
  expect(await patcher.snapshots()).toEqual([]);
  const create = { path: 'src/nested/test/empty', old_str: '', new_str: '', create: true };
  for (const invalid of [{ ...create, old_str: 'x' }, { ...create, expected_sha256: fingerprint('') },
    { ...create, create: false }]) {
    await expect(patcher.patch({ operation_id: 'bad', edits: [first, invalid] }, versions))
      .rejects.toMatchObject({ code: 'INVALID_EDIT' });
  }
  await expect(patcher.patch({ operation_id: 'exists', edits: [{ ...create, path }] }, versions))
    .rejects.toMatchObject({ code: 'EEXIST' });
  expect(await readFile(join(root, path), 'utf8')).toBe('original');
  await expect(stat(join(root, 'src/nested'))).rejects.toMatchObject({ code: 'ENOENT' });
  const actual = await patcher.patch({ operation_id: 'new', edits: [first, create] }, versions);
  expect(actual.changed).toEqual([path, create.path]);
  expect(await readFile(join(root, create.path), 'utf8')).toBe('');
  expect(await patcher.netChanges()).toContainEqual({
    path: create.path, before: null, after: '', sha256: fingerprint(''),
  });
});

test('a competing creator keeps the new file while earlier replacements are compensated', async () => {
  const path = 'src/file';
  const rival = 'src/nested/collision';
  const patcher = new Patcher(guard, {
    delegation_id: 'collision',
    checkpoint: async ({ point, path: current }) => {
      if (point === 'before_write' && current === rival) await writeFile(join(root, rival), 'peer');
    },
  });
  const action = patcher.patch({ operation_id: 'batch', edits: [
    existing(path, 'original', 'updated'),
    { path: rival, old_str: '', new_str: 'ours', create: true },
  ] }, { [path]: digest('original') });
  await expect(action).rejects.toMatchObject({ code: 'EEXIST', compensated: true });
  expect(await readFile(join(root, path), 'utf8')).toBe('original');
  expect(await readFile(join(root, rival), 'utf8')).toBe('peer');
  expect(await patcher.netChanges()).toEqual([]);
  expect(await patcher.snapshots()).toMatchObject([{ status: 'compensated' }]);
});

test('a failed commit receipt restores normal writes and removes only owned empty directories', async () => {
  const patcher = new Patcher(guard, {
    delegation_id: 'receipt',
    record: async snapshot => {
      if (snapshot.status === 'committed') {
        await writeFile(join(root, 'src/stay/peer'), 'keep');
        throw new Error('ledger unavailable');
      }
    },
  });
  const path = 'src/file';
  const create = { old_str: '', new_str: 'created', create: true };
  const batch = patcher.patch({ operation_id: 'ledger', edits: [
    existing(path, 'original', 'replacement'),
    { ...create, path: 'src/empty/inner/file' },
    { ...create, new_str: 'content', path: 'src/stay/new' },
  ] }, { [path]: digest('original') });
  await expect(batch).rejects.toMatchObject({ code: 'PATCH_ABORTED', compensated: true });
  expect(await readFile(join(root, path), 'utf8')).toBe('original');
  await expect(stat(join(root, 'src/empty'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(stat(join(root, 'src/stay/new'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(root, 'src/stay/peer'), 'utf8')).toBe('keep');
  expect(await patcher.netChanges()).toEqual([]);
});

test('a changed first file is never clobbered when a later target fails', async () => {
  const path = 'src/file';
  await writeFile(join(root, 'src/next'), 'later');
  const patcher = new Patcher(guard, {
    delegation_id: 'peer',
    checkpoint: async ({ point, path: current }) => {
      if (point === 'before_write' && current === 'src/next') {
        await writeFile(join(root, path), 'peer version');
        throw new Error('cannot commit');
      }
    },
  });
  const batch = { operation_id: 'multi', edits: [
    existing(path, 'original', 'replacement'), existing('src/next', 'later', 'changed'),
  ] };
  const hashes = { [path]: digest('original'), 'src/next': digest('later') };
  await expect(patcher.patch(batch, hashes)).rejects.toMatchObject({
    code: 'RECOVERY_REQUIRED', paths: [path], compensated: false,
  });
  expect(await readFile(join(root, path), 'utf8')).toBe('peer version');
  expect(await readFile(join(root, 'src/next'), 'utf8')).toBe('later');
  const restarted = new Patcher(guard, { delegation_id: 'peer' });
  await expect(restarted.patch(batch, hashes)).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' });
  await expect(restarted.netChanges()).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED' });
});

test('selective rollback respects dependencies and repeated receipt, turn undo proceeds in reverse', async () => {
  const path = 'src/file';
  const patcher = new Patcher(guard, { delegation_id: 'alpha' });
  const first = await patcher.patch({ operation_id: 'one', edits: [
    existing(path, 'original', 'one'), { path: 'src/new', old_str: '', new_str: 'added', create: true },
  ] }, { [path]: digest('original') });
  const second = await patcher.patch({ operation_id: 'two', edits: [existing(path, 'one', 'two')], depends_on: [] },
    { [path]: digest('one') });
  const third = await patcher.patch({ operation_id: 'three', edits: [
    { path: 'src/other', old_str: '', new_str: 'alone', create: true },
  ], depends_on: [] }, {});
  const fourth = await patcher.patch({ operation_id: 'four', edits: [
    { path: 'src/related', old_str: '', new_str: 'related', create: true },
  ], depends_on: [third.snapshot_id!] }, {});
  const undo = (id: string) => patcher.rollback({ operation_id: 'undo-' + id, snapshot_id: id });
  await expect(patcher.rollback({ operation_id: 'nothing' })).rejects.toMatchObject({ code: 'INVALID_SCOPE' });
  await expect(patcher.rollback({ operation_id: 'both', snapshot_id: first.snapshot_id, scope: 'turn' }))
    .rejects.toMatchObject({ code: 'INVALID_SCOPE' });
  await expect(undo(first.snapshot_id!)).rejects.toMatchObject({ code: 'ROLLBACK_CONFLICT', blockers: [second.snapshot_id] });
  await expect(undo(third.snapshot_id!)).rejects.toMatchObject({ code: 'ROLLBACK_CONFLICT', blockers: [fourth.snapshot_id] });
  await expect(new Patcher(guard, { delegation_id: 'another' }).rollback({
    operation_id: 'not-owned', snapshot_id: fourth.snapshot_id,
  })).rejects.toMatchObject({ code: 'ROLLBACK_CONFLICT' });
  expect(await readFile(join(root, 'src/new'), 'utf8')).toBe('added');
  expect(await readFile(join(root, path), 'utf8')).toBe('two');
  const result = await undo(second.snapshot_id!);
  expect(await readFile(join(root, path), 'utf8')).toBe('one');
  expect(await readFile(join(root, 'src/other'), 'utf8')).toBe('alone');
  expect(await undo(second.snapshot_id!)).toEqual(result);
  const turn = await patcher.rollback({ operation_id: 'whole', scope: 'turn' });
  expect(turn.snapshot_ids).toEqual([fourth.snapshot_id, third.snapshot_id, first.snapshot_id]);
  expect(await readFile(join(root, path), 'utf8')).toBe('original');
  for (const file of ['src/new', 'src/other', 'src/related']) {
    await expect(stat(join(root, file))).rejects.toMatchObject({ code: 'ENOENT' });
  }
  expect(await patcher.netChanges()).toEqual([]);
  expect((await patcher.snapshots()).every(s => s.status === 'rolled_back')).toBe(true);
});

test('changed ancestors and hard links block writes and a whole rollback before any replacement', async () => {
  const nested = 'src/nested';
  await mkdir(join(root, nested));
  await writeFile(join(root, nested, 'document'), 'inner');
  const race = new Patcher(guard, {
    delegation_id: 'race',
    checkpoint: async ({ point, path }) => {
      if (point === 'before_write' && path === 'src/nested/document') {
        await rename(join(root, nested), join(root, 'preserved'));
        await symlink(outside, join(root, nested));
      }
    },
  });
  const request = { operation_id: 'protect', edits: [
    existing('src/file', 'original', 'changed'), existing('src/nested/document', 'inner', 'next'),
  ] };
  const hashes = { 'src/file': digest('original'), 'src/nested/document': digest('inner') };
  await expect(race.patch(request, hashes)).rejects.toMatchObject({ code: 'FORBIDDEN_PATH', compensated: true });
  expect(await readFile(join(root, 'src/file'), 'utf8')).toBe('original');
  expect(await readFile(join(outside, 'document'), 'utf8')).toBe('unrelated');
  await rm(join(root, nested));
  await rename(join(root, 'preserved'), join(root, nested));
  const patcher = new Patcher(guard, { delegation_id: 'restore' });
  await patcher.patch(request, hashes);
  await link(join(root, 'src/file'), join(outside, 'alias'));
  const undo = { operation_id: 'undo', scope: 'turn' as const };
  await expect(patcher.rollback(undo)).rejects.toMatchObject({ code: 'ROLLBACK_CONFLICT', paths: ['src/file'] });
  expect(await readFile(join(outside, 'alias'), 'utf8')).toBe('changed');
  expect(await readFile(join(root, nested, 'document'), 'utf8')).toBe('next');
  await rm(join(outside, 'alias'));
  await rename(join(root, 'src/file'), join(root, 'old-file'));
  await symlink(join(outside, 'document'), join(root, 'src/file'));
  await expect(patcher.rollback(undo)).rejects.toMatchObject({ code: 'ROLLBACK_CONFLICT' });
  expect(await readFile(join(outside, 'document'), 'utf8')).toBe('unrelated');
  expect(await readFile(join(root, nested, 'document'), 'utf8')).toBe('next');
});

test('authorization revocation before a replacement prevents a new write and protects prior evidence', async () => {
  let granted = true;
  const patcher = new Patcher(guard, {
    delegation_id: 'authorization',
    authorize() { if (!granted) throw Object.assign(new Error('revoked'), { code: 'REVOKED' }); },
    checkpoint({ point, path }) { if (point === 'before_write' && path === 'src/second') granted = false; },
  });
  const batch = { operation_id: 'restricted', edits: [
    existing('src/file', 'original', 'first'),
    { path: 'src/second', old_str: '', new_str: 'second', create: true },
  ] };
  await expect(patcher.patch(batch, { 'src/file': digest('original') }))
    .rejects.toMatchObject({ code: 'RECOVERY_REQUIRED', compensated: false });
  expect(await readFile(join(root, 'src/file'), 'utf8')).toBe('first');
  await expect(stat(join(root, 'src/second'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(patcher.recover('restricted')).rejects.toMatchObject({ code: 'REVOKED' });
  granted = true;
  await expect(patcher.recover('restricted')).rejects.toMatchObject({ compensated: true });
  expect(await readFile(join(root, 'src/file'), 'utf8')).toBe('original');
});

test('effective paths cannot bypass protected descendants through an alias or nested extra root', async () => {
  await writeFile(join(root, 'src/private'), 'hidden');
  await symlink('src', join(root, 'alias'));
  await mkdir(join(outside, '.ssh'));
  await writeFile(join(outside, '.ssh/key'), 'hidden');
  const policy = new PathGuard(root, {
    forbidden_paths: ['src/private', 'src/history/**'],
    extra_read_roots: [join(root, 'src'), join(outside, '.ssh')],
  });
  expect(await policy.read('alias/file')).toBe(join(root, 'src/file'));
  for (const path of ['alias/private', 'alias/history/config', '@0/private', '@1/key']) {
    await expect(policy.read(path, { allowMissing: true })).rejects.toMatchObject(forbidden);
  }
});

test('a modified staged file is rejected before it can replace an original', async () => {
  const { readdir } = await import('node:fs/promises');
  const patcher = new Patcher(guard, {
    delegation_id: 'staging',
    checkpoint: async ({ point }) => {
      if (point !== 'before_write') return;
      const names = await readdir(join(root, 'src'));
      const temporary = names.find(name => name.startsWith('.gemux-tmp-'));
      expect(temporary).toBeDefined();
      await writeFile(join(root, 'src', temporary!), 'replaced');
    },
  });
  await expect(patcher.patch({ operation_id: 'staging', edits: [
    existing('src/file', 'original', 'requested'),
  ] }, { 'src/file': digest('original') })).rejects.toMatchObject({ code: 'CAS_CONFLICT', compensated: true });
  expect(await readFile(join(root, 'src/file'), 'utf8')).toBe('original');
});

test('redaction protects credentials in headers, flags and continuations while leaving module paths usable', async () => {
  const { redact } = await import('../src/sandbox/redactor.js');
  const lines = [
    'Authorization: Custom synthetic value',
    'Cookie: a=synthetic; b=synthetic',
    'User-Agent: Public',
    'apiKey: ',
    '  "synthetic value"',
    'run --access-token synthetic',
    'const password = `synthetic value`',
    'turn_' + 'b'.repeat(32),
  ];
  const redacted = redact(lines.join('\n'));
  expect(redacted).not.toContain('synthetic');
  expect(redacted).not.toContain('b'.repeat(32));
  expect(redacted.split('\n')).toHaveLength(lines.length);
  expect(redacted).toContain('User-Agent: Public');
  expect(redact(redacted)).toBe(redacted);
  expect(redact('src/mcp/contracts.ts')).toBe('src/mcp/contracts.ts');
  await expect(guard.write('src/API_KEY=synthetic', true)).rejects.toMatchObject(forbidden);
});
