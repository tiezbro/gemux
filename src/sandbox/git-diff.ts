import { diff, validDiff } from './queries.js';
import { formatPatch, structuredPatch } from 'diff';
import { execa } from 'execa';
import { z } from 'zod';

import type { PathGuard } from './path-guard.js';
import { analyze, type Declaration } from './outline.js';
import { cost, ReadPage } from './read-page.js';
import { consistent, decode, errorCode, failure, inspect, readSource, validate, type Entry, type Source } from './read-source.js';
import { redact, sha256 } from './redactor.js';

async function git(root: string, args: string[], limit = 16 * 1024 * 1024) {
  const result = await execa('git', [
    '--no-pager', '--no-optional-locks', '--literal-pathspecs',
    '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    ...args,
  ], {
    cwd: root, stdin: 'ignore', shell: false, extendEnv: false,
    env: {
      PATH: process.env.PATH, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
    },
    encoding: 'buffer', stripFinalNewline: false, maxBuffer: limit, timeout: 5000,
    reject: false,
  });
  if (result.failed) {
    const message = Buffer.from(result.stderr ?? []).toString('utf8');
    if (result.code === 'ENOENT' || message.startsWith('fatal: not a git repository')) {
      failure('GIT_UNAVAILABLE');
    }
    if (result.isMaxBuffer) failure('FILE_TOO_LARGE');
    failure('GIT_FAILED');
  }
  return Buffer.from(result.stdout);
}

async function repository(guard: PathGuard) {
  const root = await guard.read('.');
  const prefix = (await git(root, ['rev-parse', '--show-prefix'])).toString().replace(/\n$/, '');
  // Git may invoke clean filters when refreshing status, even for metadata-only queries.
  const names = await git(root, ['config', '--list', '--name-only', '-z']);
  if (names.toString().split('\0').some(key => /^filter\..+\.(?:clean|process)$/i.test(key))) {
    failure('GIT_FAILED');
  }
  return { root, prefix };
}

async function visible(guard: PathGuard, path: string) {
  if (!path || /^@\d+(?:\/|$)/.test(path) || redact(path) !== path || path.includes('\uFFFD')) return false;
  return !!await guard.read(path, { allowMissing: true, followSymlinks: false }).catch(() => false);
}

export async function gitStatus(guard: PathGuard, path = '.') {
  if (/^@\d+(?:\/|$)/.test(path)) return { status: 'unavailable' };
  try {
    const { root, prefix } = await repository(guard);
    const data = await git(root, ['status', '--porcelain=v1', '-z', '--no-renames',
      '--untracked-files=all', '--ignore-submodules=all', '--', path]);
    const files: { path: string; status: string }[] = [];
    let bytes = 0;
    for (const entry of data.toString().split('\0')) {
      if (!entry || !entry.slice(3).startsWith(prefix)) continue;
      const relative = entry.slice(3 + prefix.length);
      if (!await visible(guard, relative)) continue;
      const item = { path: relative, status: entry.slice(0, 2) };
      bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
      if (files.length === 500 || bytes > 20 * 1024) return { status: 'changed', files, truncated: true };
      files.push(item);
    }
    return { status: files.length ? 'changed' : 'clean', files, truncated: false };
  } catch (error) {
    return { status: errorCode(error) === 'GIT_UNAVAILABLE' ? 'unavailable' : 'failed' };
  }
}

const request = diff.refine(validDiff);
export type DiffQuery = z.infer<typeof request>;

/** Internal committed evidence supplied by the owner of the turn, never MCP input. */
export interface TrustedChange {
  path: string;
  before: string | null;
  after: string | null;
  sha256: string;
}

interface Change {
  path: string;
  status: string;
  before: string | null;
  after: string | null;
  working?: Entry;
  trusted?: TrustedChange;
  error?: string;
}

export interface DiffFile {
  path: string;
  start_offset?: number;
  status: string;
  text: string;
  added: number;
  deleted: number;
  error?: string;
  truncated?: boolean;
  redacted_only?: boolean;
  symbols: SymbolChange[];
  symbol_status: string;
}

interface SymbolChange extends Pick<Declaration, 'kind' | 'name' | 'parent' | 'start_line' | 'end_line'> {
  change: 'added' | 'removed' | 'signature_changed' | 'implementation_changed';
}

async function summarize(file: DiffFile, before: string, after: string) {
  type Record = Awaited<ReturnType<typeof analyze>>['records'][number];
  const sides = [];
  for (const source of [before, after]) {
    const result = await analyze(file.path, source);
    if (result.quality !== 'complete' && result.quality !== 'empty') return result.quality;
    const symbols = new Map<string, Record>();
    for (const record of result.records) {
      const { kind, name, parent } = record.declaration;
      const key = JSON.stringify([kind, name, parent]);
      if (symbols.has(key)) return 'ambiguous';
      symbols.set(key, record);
    }
    sides.push(symbols);
  }
  const [old, current] = sides;
  for (const key of new Set([...old.keys(), ...current.keys()])) {
    const left = old.get(key);
    const right = current.get(key);
    const { kind, name, parent, start_line, end_line } = (right ?? left)!.declaration;
    let change: SymbolChange['change'];
    if (!left) change = 'added';
    else if (!right) change = 'removed';
    else if (left.signatureHash !== right.signatureHash) change = 'signature_changed';
    else if (left.digest !== right.digest) change = 'implementation_changed';
    else continue;
    file.symbols.push({ kind, name, parent, start_line, end_line, change });
  }
  return 'complete';
}

async function turnChanges(guard: PathGuard, path: string, trusted?: readonly TrustedChange[]) {
  if (!trusted) failure('MISSING_BASELINE');
  const entries: Change[] = [];
  const seen = new Set<string>();
  for (const item of trusted) {
    if (path !== '.' && item.path !== path && !item.path.startsWith(path + '/')) continue;
    if (!await visible(guard, item.path)) failure('FORBIDDEN_PATH');
    if (seen.has(item.path)) failure('OWNERSHIP_UNVERIFIED');
    seen.add(item.path);
    if (item.before === item.after) continue;
    const working = await inspect(guard, item.path);
    const before = item.before === null ? null : sha256(item.before);
    const after = item.after === null ? null : sha256(item.after);
    const status = before === null ? 'A' : after === null ? 'D' : 'M';
    const invalid = after === null ? !!working : !working || item.sha256 !== 'sha256:' + after.slice(0, 16);
    entries.push({ path: item.path, before, after, working, status, trusted: item,
      error: invalid ? 'OWNERSHIP_UNVERIFIED' : undefined });
  }
  return entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

async function gitChanges(guard: PathGuard, path: string, query: DiffQuery) {
  const { root } = await repository(guard);
  const args = ['diff', '--raw', '-z', '--no-abbrev', '--no-ext-diff', '--no-textconv',
    '--no-renames', '--relative', '--ignore-submodules=all'];
  if (query.view === 'staged') args.push('--cached');
  if (query.base_ref) {
    const ref = await git(root, ['rev-parse', '--verify', '--end-of-options', query.base_ref + '^{commit}']);
    const commit = ref.toString().trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) failure('GIT_FAILED');
    args.push(commit);
  }
  const entries: Change[] = [];
  const raw = (await git(root, [...args, '--', path])).toString().split('\0');
  for (let index = 0; index < raw.length - 1; index += 2) {
    const name = raw[index + 1];
    if (!await visible(guard, name)) continue;
    const fields = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])$/.exec(raw[index]);
    if (!fields) failure('GIT_FAILED');
    const [, oldMode, newMode, oldId, newId, status] = fields;
    if (![oldMode, newMode].every(mode => ['000000', '100644', '100755'].includes(mode))) continue;
    const entry: Change = {
      path: name, status, before: oldMode === '000000' ? null : oldId,
      after: newMode === '000000' ? null : newId,
    };
    if (!['A', 'M', 'D'].includes(status)) entry.error = 'UNMERGED';
    if (entry.after && /^0+$/.test(entry.after)) {
      entry.working = await inspect(guard, name);
      if (!entry.working) failure('INCONSISTENT_READ');
    }
    entries.push(entry);
  }
  return entries;
}

async function changes(guard: PathGuard, query: DiffQuery, trusted?: readonly TrustedChange[]) {
  const path = query.path ?? '.';
  if (!await visible(guard, path)) failure('FORBIDDEN_PATH');
  const entries = query.view === 'turn'
    ? await turnChanges(guard, path, trusted)
    : await gitChanges(guard, path, query);
  const version = sha256(JSON.stringify(entries.map(({ working, trusted, ...item }) => [item, working?.version])));
  return { entries, version };
}

async function blob(root: string, oid: string | null, limit: number): Promise<Source> {
  try {
    return decode(oid ? await git(root, ['cat-file', 'blob', oid], limit) : Buffer.alloc(0));
  } catch (error) {
    return { error: errorCode(error) === 'FILE_TOO_LARGE' ? 'FILE_TOO_LARGE' : 'GIT_FAILED' };
  }
}

async function difference(root: string, entry: Change, context: number, limit: number, index: number): Promise<DiffFile> {
  const { path, status } = entry;
  const file: DiffFile = { path, status, text: '', added: 0, deleted: 0, symbols: [], symbol_status: 'failed' };
  if (entry.error) return { ...file, error: entry.error };
  if (entry.trusted && Buffer.byteLength(entry.trusted.before ?? '') > limit) {
    return { ...file, error: 'FILE_TOO_LARGE' };
  }
  const before = entry.trusted
    ? decode(Buffer.from(entry.trusted.before ?? ''))
    : await blob(root, entry.before, limit);
  const after = entry.working
    ? await readSource(entry.working, limit)
    : await blob(root, entry.after, limit);
  if ('error' in before) return { ...file, error: before.error };
  if ('error' in after) return { ...file, error: after.error };
  if (entry.trusted && entry.after && entry.after !== after.hash) {
    return { ...file, error: 'OWNERSHIP_UNVERIFIED' };
  }
  // Diff two independently sanitized full versions, never an isolated patch
  // whose first line may be in the middle of a credential block.
  const patch = structuredPatch(path, path, before.text, after.text, undefined, undefined,
    { context, timeout: 500, maxEditLength: 50000 });
  if (!patch) return { ...file, error: 'DIFF_LIMIT' };
  if (before.hash !== after.hash && before.text === after.text) file.redacted_only = true;
  for (const hunk of patch.hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith('+')) file.added++;
      if (line.startsWith('-')) file.deleted++;
    }
  }
  file.text = formatPatch(patch);
  if (index >= 20) file.symbol_status = 'file_limit';
  else if (Math.max(before.size, after.size) > 256 * 1024) file.symbol_status = 'size_limit';
  else file.symbol_status = await summarize(file, before.text, after.text);
  return file;
}

export async function diffPage(guard: PathGuard, scope: string, limit: number, fileLimit: number,
    input: DiffQuery, trusted?: readonly TrustedChange[]) {
  const { cursor, ...query } = validate(request, input);
  return consistent(async () => {
    const { entries, version } = await changes(guard, query, trusted);
    const page = new ReadPage(limit, scope, ['diff', query], version, cursor, [query.path ?? '.']);
    const files: DiffFile[] = [];
    let next;
    for (let index = page.start.index; index < entries.length; index++) {
      const { text, ...meta } = await difference(guard.root, entries[index], query.context ?? 3, fileLimit, index);
      const offset = index === page.start.index ? page.start.offset : 0;
      meta.start_offset = offset;
      if (meta.symbols.length && (offset || cost(meta) + 512 > limit)) {
        meta.symbol_status = cost(meta) + 512 > limit ? 'output_limit' : 'previous_page';
        meta.symbols = [];
      }
      const remaining = text.slice(offset);
      let chunk = page.fragment(remaining, meta);
      if (chunk.length < remaining.length) {
        const boundary = chunk.lastIndexOf('\n@@ ');
        if (boundary > 0 && chunk.indexOf('\n@@ ') !== boundary) chunk = chunk.slice(0, boundary + 1);
      }
      const file = { ...meta, text: chunk, truncated: chunk.length < remaining.length };
      if ((!chunk && remaining) || !page.take(file)) {
        next = page.more(index, offset);
        break;
      }
      files.push(file);
      if (file.truncated) {
        next = page.more(index, offset + chunk.length);
        break;
      }
    }
    if ((await changes(guard, query, trusted)).version !== version) failure('INCONSISTENT_READ');
    const limited = files.some(file => !!file.error);
    return { files, cursor: next?.cursor, incomplete: !!next || limited,
      symbols_incomplete: files.some(file => !['complete', 'previous_page'].includes(file.symbol_status)),
      reason: next?.reason ?? (limited ? 'LIMITED' : !entries.length ? 'NO_CHANGES' : undefined) };
  });
}
