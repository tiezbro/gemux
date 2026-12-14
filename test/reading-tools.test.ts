import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { PathGuard } from '../src/sandbox/path-guard.js';
import { WorkspaceReader } from '../src/sandbox/reader.js';

let root: string;
let guard: PathGuard;
let reader: WorkspaceReader;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'reading-'));
  guard = new PathGuard(root);
  reader = new WorkspaceReader(guard);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function git(...args: string[]) {
  await execa('git', ['-c', 'user.name=Sample', '-c', 'user.email=sample@example.invalid', ...args], {
    cwd: root, env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
}

it('returns an inclusive line range and fingerprints the complete original bytes', async () => {
  await writeFile(join(root, 'sample'), 'one\r\n二\r\nthree\r\n');
  const hashes = new Map<string, string>();
  reader = new WorkspaceReader(guard, { onRead: (path, hash) => hashes.set(path, hash) });
  const result = await reader.batchRead({ items: [{ path: 'sample', start_line: 2, end_line: 2 }] });
  expect(result).toMatchObject({
    incomplete: false,
    items: [{
      path: 'sample', start_line: 2, end_line: 2, text: '二\r\n',
      sha256: 'sha256:7cd4c94be5380af7', request_indices: [0],
    }],
  });
  expect(hashes.get('sample')).toBe('7cd4c94be5380af769531c94e89d9e09341aaf3a0f735ae341d7dbd7e21700ac');
  expect(JSON.stringify(result)).not.toContain(hashes.get('sample'));
});

it('counts requested fragments, merges overlaps and reports the actual range', async () => {
  await writeFile(join(root, 'sample'), 'a\nb\nc\nd');
  const items = [
    { path: 'sample', start_line: 3, end_line: 100 },
    ...Array.from({ length: 9 }, () => ({ path: 'sample', start_line: 2, end_line: 3 })),
  ];
  const result = await reader.batchRead({ items });
  expect(result.items).toMatchObject([{
    path: 'sample', text: 'b\nc\nd', start_line: 2, end_line: 4,
    request_indices: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], clamped: true,
  }]);
  for (const invalid of [[], [...items, items[0]], [items[0], { path: 'sample', start_line: 0 }],
      [{ path: 'sample', start_line: 2, end_line: 1 }]]) {
    await expect(reader.batchRead({ items: invalid })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  }
});

it('reports partial failures only for authorized paths and never records a refused batch', async () => {
  await writeFile(join(root, 'ok'), 'visible');
  await writeFile(join(root, 'binary'), Buffer.from([0, 1, 2]));
  await writeFile(join(root, 'broken'), Buffer.from([0xc3]));
  await writeFile(join(root, 'large'), 'too large');
  const records: string[] = [];
  reader = new WorkspaceReader(guard, { file_bytes: 8, onRead: path => records.push(path) });
  for (const unsafe of ['../outside', '.env', '.git/config']) {
    await expect(reader.batchRead({ items: [{ path: 'ok' }, { path: unsafe }] }))
      .rejects.toMatchObject({ code: 'FORBIDDEN_PATH' });
  }
  expect(records).toEqual([]);
  const items = ['ok', 'missing', 'binary', 'broken', 'large'].map(path => ({ path }));
  expect(await reader.batchRead({ items })).toMatchObject({
    incomplete: true,
    items: [
      { path: 'ok', text: 'visible' },
      { path: 'missing', error: 'ENOENT' },
      { path: 'binary', error: 'BINARY' },
      { path: 'broken', error: 'ENCODING' },
      { path: 'large', error: 'FILE_TOO_LARGE' },
    ],
  });
  expect(records).toEqual(['ok']);
});

it('resumes a long Unicode line without splitting secrets, code points or versions', async () => {
  const line = '你好🙂'.repeat(20000);
  const raw = line + '\n-----BEGIN PRIVATE KEY-----\nsynthetic\n-----END PRIVATE KEY-----\n';
  await writeFile(join(root, 'long'), raw);
  const items = [{ path: 'long' }];
  let page = await reader.batchRead({ items });
  expect(page.incomplete).toBe(true);
  expect(page.items[0]).toMatchObject({ start_line: 1, end_line: 1, truncated: true });
  expect(page.cursor).toBeTruthy();
  const first = page.cursor;
  let text = '';
  for (let count = 0; count < 6; count++) {
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(96 * 1024);
    expect(page.items[0].text).not.toContain('\uFFFD');
    expect(Buffer.from(page.items[0].text!).toString()).toBe(page.items[0].text);
    text += page.items[0].text;
    if (!page.cursor) break;
    const next = await reader.batchRead({ items, cursor: page.cursor });
    expect(next.cursor).not.toEqual(page.cursor);
    page = next;
  }
  expect(page.incomplete).toBe(false);
  expect(text).toBe(line + '\n<REDACTED:KEY>\n<REDACTED:KEY>\n<REDACTED:KEY>\n');
  const stale = { code: 'STALE_CURSOR', reread: ['long'], details: { reread: ['long'] } };
  await expect(reader.batchRead({ items: [{ path: 'long', end_line: 2 }], cursor: first }))
    .rejects.toMatchObject(stale);
  await expect(new WorkspaceReader(guard, { scope: 'another-turn' }).batchRead({ items, cursor: first }))
    .rejects.toMatchObject(stale);
  await writeFile(join(root, 'long'), raw.replace('synthetic', 'changed'));
  await expect(reader.batchRead({ items, cursor: first })).rejects.toMatchObject(stale);
});

it('searches redacted text, honors nested ignores and emits each context line once', async () => {
  await mkdir(join(root, 'src'));
  await writeFile(join(root, '.gitignore'), 'ignored/**\n');
  await writeFile(join(root, 'src/.gitignore'), 'custom*.ts\n');
  await writeFile(join(root, 'src/main.ts'), 'first\nuser.id\nmiddle\nuser.id\nuserXid\nlast\n');
  await writeFile(join(root, 'src/secret.ts'), '-----BEGIN PRIVATE KEY-----\nuser.id\n-----END PRIVATE KEY-----');
  await writeFile(join(root, 'src/custom.ts'), 'user.id');
  await writeFile(join(root, 'src/other.js'), 'user.id');
  await writeFile(join(root, 'src/code.generated.ts'), 'user.id');
  await writeFile(join(root, 'src/binary.ts'), '\0user.id');
  await writeFile(join(root, '.env'), 'user.id');
  for (const directory of ['ignored', 'node_modules', 'dist']) {
    await mkdir(join(root, directory));
    await writeFile(join(root, directory, 'main.ts'), 'user.id');
  }
  await symlink('main.ts', join(root, 'src/alias.ts'));
  const pattern = 'user.id';
  const result = await reader.search({ pattern, literal: true, glob: '**/*.ts' });
  expect(result.matches.map(row => [row.path, row.line, row.match])).toEqual([
    ['src/main.ts', 1, false], ['src/main.ts', 2, true], ['src/main.ts', 3, false],
    ['src/main.ts', 4, true], ['src/main.ts', 5, false], ['src/main.ts', 6, false],
  ]);
  const regex = await reader.search({ pattern, path: 'src', context: 0 });
  expect(regex.matches.map(row => row.text)).toEqual(['user.id', 'user.id', 'userXid', 'user.id']);
  await expect(reader.search({ pattern: '[' })).rejects.toMatchObject({ code: 'INVALID_REGEX' });
});

it('pages after 60 matching lines and rejects a changed search inventory', async () => {
  await writeFile(join(root, 'source'), 'hit\n'.repeat(60) + 'context\nhit\ntail\n');
  const first = await reader.search({ pattern: 'hit' });
  expect(first.reason).toBe('MATCH_LIMIT');
  expect(first.matches.filter(row => row.match)).toHaveLength(60);
  const query = { pattern: 'hit', cursor: first.cursor };
  const second = await reader.search(query);
  expect(second.incomplete).toBe(false);
  expect([...first.matches, ...second.matches].map(row => row.line))
    .toEqual(Array.from({ length: 63 }, (_, i) => i + 1));
  await writeFile(join(root, 'new'), 'hit');
  await expect(reader.search(query)).rejects.toMatchObject({ code: 'STALE_CURSOR' });
});

it('interrupts expensive regex matching and leaves the reader usable', async () => {
  await writeFile(join(root, 'slow'), 'a'.repeat(100000) + '!');
  await expect(reader.search({ pattern: '^(a+)+$' })).rejects.toMatchObject({ code: 'SEARCH_TIMEOUT' });
  expect(await reader.search({ pattern: 'absent', literal: true })).toMatchObject({
    matches: [], incomplete: false, reason: 'NO_MATCHES',
  });
}, 10000);

it('bounds the first screen and limits excerpts to explicitly named, unique files', async () => {
  await mkdir(join(root, 'src/a/b/c'), { recursive: true });
  await writeFile(join(root, 'src/a/b/c/nested'), 'deep');
  await writeFile(join(root, '.env'), 'private');
  const names = Array.from({ length: 10 }, (_, i) => 'sample' + i);
  for (const path of names) await writeFile(join(root, path), '界'.repeat(1000));
  const screen = await reader.snapshot({ context_paths: [names[0], ...names] });
  expect(screen.tree).toContain('src/a/b/');
  expect(screen.tree).not.toContain('src/a/b/c/');
  expect(screen.truncated).toBe(true);
  expect(screen.git.status).toBe('unavailable');
  expect(screen.excerpts.map(item => item.path)).toEqual(names.slice(0, 8));
  expect(screen.excerpts.every(item => item.sha256?.startsWith('sha256:') &&
    item.start_line === 1 && item.end_line === 1 && item.truncated && item.text)).toBe(true);
  expect(Buffer.byteLength(screen.excerpts.map(item => item.text).join(''))).toBeLessThanOrEqual(4096);
  expect(JSON.stringify(screen)).not.toContain('.env');
  const first = screen.excerpts[0];
  const resumed = await reader.batchRead({ items: [{ path: first.path }], cursor: first.cursor });
  expect(first.text! + resumed.items[0].text!).toBe('界'.repeat(1000));
  const narrow = await reader.snapshot({ path: 'src/a/b' });
  expect(narrow.excerpts).toEqual([]);
  expect(narrow.tree).toEqual(['src/a/b/c/', 'src/a/b/c/nested']);
  expect(narrow.version).not.toEqual(screen.version);
});

it('stops the first screen at 500 entries or 20 KiB, whichever is earlier', async () => {
  for (let i = 0; i < 501; i++) await writeFile(join(root, 's' + i), '');
  const count = await reader.snapshot();
  expect(count.tree).toHaveLength(500);
  expect(count.truncated).toBe(true);
  for (let i = 0; i < 130; i++) await writeFile(join(root, 'a' + '中'.repeat(60) + i), '');
  const size = await reader.snapshot();
  expect(size.truncated).toBe(true);
  expect(size.tree.length).toBeLessThan(130);
  expect(Buffer.byteLength(JSON.stringify(size.tree))).toBeLessThanOrEqual(20 * 1024);
}, 15000);

it('outlines real declarations in five languages without bodies or comment impostors', async () => {
  const fixtures: [string, string, string, string, string | undefined, number, number][] = [
    ['decl.ts', '// function Fake() {}\nexport interface Client {\n  fetch(): void;\n}\n',
      'method', 'fetch', 'Client', 3, 3],
    ['view.tsx', 'export const View = () => <div>body</div>;', 'function', 'View', undefined, 1, 1],
    ['util.js', 'class Data {\n  getName() { return "body" }\n}', 'method', 'getName', 'Data', 2, 2],
    ['view.jsx', 'export function Home() {\n  return <h1>body</h1>\n}', 'function', 'Home', undefined, 1, 3],
    ['lib.rs', 'struct Db;\nimpl Db {\n pub fn read(&self) {}\n}', 'method', 'read', 'Db', 3, 3],
    ['app.go', 'package app\ntype Dog struct {}\nfunc (d *Dog) Name() string {return "body"}',
      'method', 'Name', 'Dog', 3, 3],
    ['model.py', 'class Shop:\n    def sell(self):\n        return "body"\n', 'method', 'sell', 'Shop', 2, 3],
  ];
  for (const [name, text] of fixtures) await writeFile(join(root, name), text);
  const outline = await reader.outline();
  expect(outline.incomplete, JSON.stringify(outline)).toBe(false);
  for (const [path, , kind, name, parent, start_line, end_line] of fixtures) {
    const file = outline.files.find(item => item.path === path)!;
    expect(file.quality, path).toBe('complete');
    const symbol = file.symbols.find(item => item.name === name)!;
    expect(symbol, path).toMatchObject({ kind, name, start_line, end_line });
    expect(symbol.parent).toBe(parent);
    expect(symbol.signature).toContain(name);
  }
  expect(JSON.stringify(outline)).not.toMatch(/body|Fake|digest/);
});

it('distinguishes partial, empty, unsupported and failed outlines', async () => {
  await writeFile(join(root, 'broken.ts'), 'function usable() {}\nfunction unfinished(');
  await writeFile(join(root, 'empty.ts'), '// function onlyInComment() {}');
  await writeFile(join(root, 'info.txt'), 'function statement() {}');
  await writeFile(join(root, 'invalid.ts'), Buffer.from([0xf0]));
  const result = await reader.outline();
  expect(result.incomplete).toBe(true);
  expect(result.files).toMatchObject([
    { quality: 'partial', symbols: [{ name: 'usable', start_line: 1, end_line: 1 }] },
    { quality: 'empty', symbols: [] },
    { quality: 'unsupported', symbols: [] },
    { quality: 'failed', error: 'ENCODING' },
  ]);
});

it('resumes an outline after forty files and inside a file with many symbols', async () => {
  for (let i = 0; i < 41; i++) {
    await writeFile(join(root, i + '.ts'), 'function run() {}');
  }
  const first = await reader.outline();
  expect(first.files).toHaveLength(40);
  expect(first.reason).toBe('FILE_LIMIT');
  const last = await reader.outline({ cursor: first.cursor });
  expect(last.files).toHaveLength(1);
  expect(last.incomplete).toBe(false);

  const names = Array.from({ length: 25 }, (_, i) => 'run' + i);
  await writeFile(join(root, 'many.ts'), names.map(name => 'function ' + name + '() {}').join('\n'));
  reader = new WorkspaceReader(guard, { output_bytes: 1024 });
  let cursor: string | undefined;
  const actual: string[] = [];
  for (let attempt = 0; attempt < 25; attempt++) {
    const result = await reader.outline({ path: 'many.ts', cursor });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(1024);
    actual.push(...result.files[0].symbols.map(item => item.name));
    if (!result.cursor) break;
    cursor = result.cursor;
  }
  expect(actual).toEqual(names);
});

it('keeps Git worktree, index and explicit base views separate within a subproject', async () => {
  await git('init', '-q');
  await mkdir(join(root, 'sub'));
  const file = join(root, 'sub/code.ts');
  const sub = new WorkspaceReader(new PathGuard(join(root, 'sub')));
  await writeFile(file, 'function value() { return 1 }\n');
  await writeFile(join(root, 'sub/.gitattributes'), 'code.ts diff=disabled\n');
  await writeFile(join(root, 'sub/.env'), 'initial');
  await git('add', '.');
  await git('commit', '-qm', 'Synthetic baseline');
  expect((await sub.snapshot()).git.status).toBe('clean');
  await git('config', 'diff.external', 'nonexistent-diff');
  await git('config', 'diff.disabled.textconv', 'nonexistent-textconv');
  await writeFile(file, 'function value() { return 2 }\n');
  await git('add', 'sub/code.ts');
  await writeFile(file, 'function value() { return 3 }\n');
  await writeFile(join(root, 'sub/.env'), 'private-data');
  await writeFile(join(root, 'sub/notes.txt'), 'preexisting');
  await writeFile(join(root, 'outside'), 'another project');

  const snapshot = await sub.snapshot();
  expect(snapshot.git).toMatchObject({ status: 'changed', files: [
    { path: 'code.ts', status: 'MM' }, { path: 'notes.txt', status: '??' },
  ] });
  const unstaged = await sub.gitDiff();
  const staged = await sub.gitDiff({ view: 'staged' });
  const base = await sub.gitDiff({ base_ref: 'HEAD', path: 'code.ts', context: 0 });
  for (const [view, oldValue, newValue] of [[unstaged, 2, 3], [staged, 1, 2], [base, 1, 3]] as const) {
    expect(view.files).toHaveLength(1);
    expect(view.files[0]).toMatchObject({ path: 'code.ts', added: 1, deleted: 1 });
    expect(view.files[0].text).toContain('-function value() { return ' + oldValue + ' }');
    expect(view.files[0].text).toContain('+function value() { return ' + newValue + ' }');
    expect(JSON.stringify(view)).not.toMatch(/\.env|private-data|outside|notes\.txt/);
  }
  await expect(sub.gitDiff({ base_ref: '--help' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  await expect(sub.gitDiff({ path: '.env' })).rejects.toMatchObject({ code: 'FORBIDDEN_PATH' });
});

it('attributes only verified net edits and new untracked files in a turn view', async () => {
  await git('init', '-q');
  await writeFile(join(root, 'existing.ts'), 'unrelated\n');
  await writeFile(join(root, 'draft.ts'), 'before\n');
  await git('add', 'draft.ts');
  await writeFile(join(root, 'draft.ts'), 'preexisting\nours\n');
  await writeFile(join(root, 'added.ts'), 'new\n');
  const versions = await reader.batchRead({ items: [{ path: 'draft.ts' }, { path: 'added.ts' }] });
  const changes = [
    { path: 'draft.ts', before: 'preexisting\n', after: 'preexisting\nours\n', sha256: versions.items[0].sha256! },
    { path: 'added.ts', before: null, after: 'new\n', sha256: versions.items[1].sha256! },
  ];
  const query = { view: 'turn', context: 0 } as const;
  await expect(reader.gitDiff(query)).rejects.toMatchObject({ code: 'MISSING_BASELINE' });
  const result = await reader.gitDiff(query, changes);
  expect(result.incomplete).toBe(false);
  expect(result.files).toMatchObject([
    { path: 'added.ts', status: 'A', added: 1, deleted: 0 },
    { path: 'draft.ts', status: 'M', added: 1, deleted: 0 },
  ]);
  expect(result.files[0].text).toContain('+new');
  expect(result.files[1].text).toContain('+ours');
  expect(JSON.stringify(result)).not.toMatch(/existing\.ts|preexisting|unrelated/);
  await writeFile(join(root, 'draft.ts'), 'third party\n');
  const conflict = await reader.gitDiff(query, changes);
  expect(conflict.incomplete).toBe(true);
  expect(conflict.files[1]).toMatchObject({ path: 'draft.ts', error: 'OWNERSHIP_UNVERIFIED', text: '' });
  expect(await reader.gitDiff(query, [])).toMatchObject({ files: [], reason: 'NO_CHANGES' });
});

it('summarizes verified Git symbol changes and degrades independently of the sanitized patch', async () => {
  await git('init', '-q');
  const file = join(root, 'api.ts');
  await writeFile(file, [
    'function kept() {}', 'function revised() { return 1 }', 'function updated(x: number) {}',
    'function removed() {}', '/* -----BEGIN PRIVATE KEY-----', 'hidden-before', '-----END PRIVATE KEY----- */',
  ].join('\n'));
  await git('add', '.');
  await git('commit', '-qm', 'Synthetic baseline');
  await writeFile(file, [
    'function kept() {}', 'function revised() { return 2 }', 'function updated(x: string) {}',
    'function added() {}', '/* -----BEGIN PRIVATE KEY-----', 'hidden-after', '-----END PRIVATE KEY----- */',
  ].join('\n'));
  const result = await reader.gitDiff();
  expect(result.files[0].symbol_status).toBe('complete');
  expect(result.files[0].symbols).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'added', change: 'added' }),
    expect.objectContaining({ name: 'removed', change: 'removed' }),
    expect.objectContaining({ name: 'revised', change: 'implementation_changed' }),
    expect.objectContaining({ name: 'updated', change: 'signature_changed' }),
  ]));
  expect(result.files[0].symbols).toHaveLength(4);
  expect(JSON.stringify(result)).not.toContain('hidden-');
  await writeFile(file, 'function malformed(');
  const partial = await reader.gitDiff();
  expect(partial.files[0]).toMatchObject({ symbol_status: 'partial', symbols: [] });
  expect(partial.files[0].text).toContain('+function malformed(');
});

it('continues a long Git patch on safe boundaries and invalidates it on a version change', async () => {
  await git('init', '-q');
  const path = join(root, 'large.ts');
  await writeFile(path, 'export const size = 1;\n');
  await git('add', '.');
  await git('commit', '-qm', 'Synthetic baseline');
  const long = '界🦆'.repeat(17000);
  await writeFile(path, '// ' + long + '\n');
  const first = await reader.gitDiff();
  expect(first.files[0].truncated).toBe(true);
  let page = first;
  let text = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(96 * 1024);
    expect(page.files[0].text.length).toBeGreaterThan(0);
    expect(page.files[0].start_offset).toBe(text.length);
    text += page.files[0].text;
    if (!page.cursor) break;
    page = await reader.gitDiff({ cursor: page.cursor });
  }
  expect(page.incomplete).toBe(false);
  expect(text).toContain('+// ' + long);
  await writeFile(path, 'changed after first page');
  await expect(reader.gitDiff({ cursor: first.cursor })).rejects.toMatchObject({ code: 'STALE_CURSOR' });
});

it('retains Git text when symbol analysis exceeds its file or byte budgets', async () => {
  await git('init', '-q');
  const names = Array.from({ length: 21 }, (_, i) => 'file' + String(i).padStart(2, '0') + '.ts');
  for (const name of names) await writeFile(join(root, name), 'function before() {}\n');
  await writeFile(join(root, names[0]), '// ' + 'x'.repeat(256 * 1024) + '\nfunction before() {}\n');
  await git('add', '.');
  await git('commit', '-qm', 'Synthetic baseline');
  for (const name of names) {
    const prefix = name === names[0] ? '// ' + 'x'.repeat(256 * 1024) + '\n' : '';
    await writeFile(join(root, name), prefix + 'function after() {}\n');
  }
  const result = await reader.gitDiff({ context: 0 });
  expect(result.symbols_incomplete).toBe(true);
  expect(result.files).toHaveLength(21);
  expect(result.files[0].symbol_status).toBe('size_limit');
  expect(result.files[19].symbol_status).toBe('complete');
  expect(result.files[20].symbol_status).toBe('file_limit');
  for (const file of result.files) expect(file.text).toContain('+function after() {}');
}, 15000);

it('does not grant a read receipt when a batch keeps changing or returns no requested lines', async () => {
  const receipts: string[] = [];
  reader = new WorkspaceReader(guard, { onRead: path => receipts.push(path) });
  const path = join(root, 'moving');
  const items = [{ path: 'moving' }, { path: 'other' }];
  await writeFile(join(root, 'other'), 'reference');
  let changes = 0;
  let active = true;
  function change() {
    if (!active) return;
    writeFileSync(path, 'x'.repeat(++changes));
    setImmediate(change);
  }
  change();
  try {
    await expect(reader.batchRead({ items })).rejects.toMatchObject({ code: 'INCONSISTENT_READ' });
    await expect(reader.snapshot()).rejects.toMatchObject({ code: 'INCONSISTENT_READ' });
  } finally {
    active = false;
  }
  const empty = await reader.batchRead({ items: [{ path: 'moving', start_line: 2 }] });
  expect(empty.items[0]).toMatchObject({ text: '', clamped: true });
  expect(receipts).toEqual([]);
  expect((await reader.batchRead({ items })).incomplete).toBe(false);
  expect(receipts).toEqual(['moving', 'other']);
});

it('keeps complete redaction markers on each continued read and search line', async () => {
  const line = '<REDACTED:KEY>[REDACTED:OLD]'.repeat(80);
  await writeFile(join(root, 'markers'), line);
  reader = new WorkspaceReader(guard, { output_bytes: 1024 });
  let cursor: string | undefined;
  let actual = '';
  for (let i = 0; i < 10; i++) {
    const page = await reader.batchRead({ items: [{ path: 'markers' }], cursor });
    expect(page.items[0].text).toMatch(/^(?:<REDACTED:KEY>|\[REDACTED:OLD\])+$/);
    actual += page.items[0].text;
    cursor = page.cursor;
    if (!cursor) break;
  }
  expect(actual).toBe(line);
  actual = '';
  for (let i = 0; i < 10; i++) {
    const page = await reader.search({ pattern: 'OLD', path: 'markers', cursor });
    expect(page.matches[0]).toMatchObject({ line: 1, match: true, start_offset: actual.length });
    expect(page.matches[0].text).toMatch(/^(?:<REDACTED:KEY>|\[REDACTED:OLD\])+$/);
    actual += page.matches[0].text;
    cursor = page.cursor;
    if (!cursor) break;
  }
  expect(actual).toBe(line);
});

it('refuses stale single-file continuations even when the source has disappeared', async () => {
  const path = 'gone.ts';
  await writeFile(join(root, path), 'function first() {}\n'.repeat(60));
  reader = new WorkspaceReader(guard, { output_bytes: 1024 });
  const outline = await reader.outline({ path });
  const search = await reader.search({ path, pattern: 'first' });
  expect(outline.cursor).toBeTruthy();
  expect(search.cursor).toBeTruthy();
  await rm(join(root, path));
  const stale = { code: 'STALE_CURSOR', details: { reread: [path] } };
  await expect(reader.outline({ path, cursor: outline.cursor })).rejects.toMatchObject(stale);
  await expect(reader.search({ path, pattern: 'first', cursor: search.cursor })).rejects.toMatchObject(stale);
});

it('does not disclose forbidden names or content in historical Git deletions', async () => {
  await git('init', '-q');
  const names = ['visible.ts', '.env', 'token=synthetic-key', 'private.ts'];
  for (const name of names) {
    await writeFile(join(root, name), name === 'visible.ts' ? 'export function obsolete() {}\n' : 'sensitive');
  }
  await git('add', '.');
  await git('commit', '-qm', 'Synthetic baseline');
  for (const name of names) await rm(join(root, name));
  reader = new WorkspaceReader(new PathGuard(root, { forbidden_paths: ['private.ts'] }));
  const result = await reader.gitDiff();
  expect(result.files).toMatchObject([
    { path: 'visible.ts', status: 'D', deleted: 1, symbols: [{ name: 'obsolete', change: 'removed' }] },
  ]);
  const snapshot = await reader.snapshot();
  expect(JSON.stringify([result, snapshot])).not.toMatch(/\.env|synthetic-key|private\.ts|sensitive/);
  await git('config', 'filter.disabled.clean', 'missing-filter');
  expect((await reader.snapshot()).git.status).toBe('failed');
  await expect(reader.gitDiff()).rejects.toMatchObject({ code: 'GIT_FAILED' });
});

it('rejects a read of a file above the default 8 MiB source limit independently of output truncation', async () => {
  await writeFile(join(root, 'too-big'), Buffer.alloc(8 * 1024 * 1024 + 1, 97));
  const result = await reader.batchRead({ items: [{ path: 'too-big', end_line: 1 }] });
  expect(result.items).toMatchObject([{ path: 'too-big', error: 'FILE_TOO_LARGE' }]);
  expect(result.incomplete).toBe(true);
  expect(result.cursor).toBeUndefined();
});
