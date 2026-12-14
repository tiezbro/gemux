import { batch, filePath, outline, search, slice } from './queries.js';
import { z } from 'zod';

import type { PathGuard } from './path-guard.js';
import { diffPage, gitStatus, type DiffQuery, type TrustedChange } from './git-diff.js';
import { analyze, type OutlineFile } from './outline.js';
import { prefix, ReadPage, scopeId, staleCursor } from './read-page.js';
import { contextLines, Matcher } from './read-search.js';
import { consistent, errorCode, failure, readBatch, readSource, validate } from './read-source.js';
import { listFiles } from './read-tree.js';
import { sha256 } from './redactor.js';

interface ReaderOptions {
  output_bytes?: number;
  scope?: string;
  file_bytes?: number;
  onRead?: (path: string, fullHash: string) => void;
}

const snapshot = z.strictObject({ path: filePath.optional(), context_paths: z.array(filePath).optional() });

interface SearchLine {
  path: string;
  line: number;
  start_offset: number;
  text: string;
  match: boolean;
  truncated?: boolean;
}

export interface ReadItem {
  path: string;
  request_indices: number[];
  sha256?: string;
  text?: string;
  error?: string;
  start_line?: number;
  end_line?: number;
  start_offset?: number;
  clamped?: boolean;
  truncated?: boolean;
  cursor?: string;
}

function ranges(requests: z.infer<typeof slice>[]) {
  const sorted = requests.map(({ path, start_line = 1, end_line = Infinity }, index) => ({
    path, start_line, end_line, request_indices: [index],
  })).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : a.start_line - b.start_line);
  const merged: typeof sorted = [];
  for (const item of sorted) {
    const previous = merged.at(-1);
    if (previous?.path === item.path && previous.end_line >= item.start_line) {
      previous.end_line = Math.max(previous.end_line, item.end_line);
      previous.request_indices.push(...item.request_indices);
      previous.request_indices.sort((a, b) => a - b);
    } else {
      merged.push(item);
    }
  }
  return merged.sort((a, b) => a.request_indices[0] - b.request_indices[0]);
}

function extract(source: string, start: number, end: number) {
  let first = 0, last = 0, lines = 0;
  while (lines < end && last < source.length) {
    const newline = source.indexOf('\n', last);
    last = newline < 0 ? source.length : newline + 1;
    if (++lines < start) first = last;
  }
  return {
    text: source.slice(first, last),
    start_line: lines >= start ? start : undefined,
    end_line: lines >= start ? lines : undefined,
    clamped: (Number.isFinite(end) && end > lines) || (start > lines && start > 1),
  };
}

export class WorkspaceReader {
  private readonly fileLimit: number;
  private readonly outputLimit: number;
  private readonly scope: string;

  constructor(private readonly guard: PathGuard, private readonly options: ReaderOptions = {}) {
    this.fileLimit = options.file_bytes ?? 8 * 1024 * 1024;
    this.outputLimit = options.output_bytes ?? 96 * 1024;
    this.scope = scopeId(guard, options.scope);
  }

  gitDiff(input: DiffQuery = {}, trusted?: readonly TrustedChange[]) {
    return diffPage(this.guard, this.scope, this.outputLimit, this.fileLimit, input, trusted);
  }

  async snapshot(input: z.infer<typeof snapshot> = {}) {
    const { path = '.', context_paths = [] } = validate(snapshot, input);
    const paths = [...new Set(context_paths)].slice(0, 8);
    if (path !== '.' && paths.some(name => !name.startsWith(path + '/'))) failure('FORBIDDEN_PATH');
    const { listing, git, sources } = await consistent(async () => {
      const listing = await listFiles(this.guard, path, true);
      const git = await gitStatus(this.guard, path);
      const sources = await readBatch(this.guard, paths, this.fileLimit);
      if ((await listFiles(this.guard, path, true)).version !== listing.version ||
          JSON.stringify(await gitStatus(this.guard, path)) !== JSON.stringify(git)) {
        failure('INCONSISTENT_READ');
      }
      return { listing, git, sources };
    });
    const excerpts: ReadItem[] = [];
    let remaining = 4096;
    for (const [name, source] of sources) {
      const item: ReadItem = { path: name, request_indices: [excerpts.length] };
      if ('error' in source) {
        item.error = source.error;
      } else {
        const text = prefix(source.text, Math.floor(remaining / (paths.length - excerpts.length)));
        remaining -= Buffer.byteLength(text);
        const line = text.split('\n').length;
        item.text = text;
        item.sha256 = 'sha256:' + source.hash.slice(0, 16);
        item.start_line = text ? 1 : undefined;
        item.end_line = text ? line - Number(text.endsWith('\n')) : undefined;
        item.truncated = text.length < source.text.length;
        if (item.truncated && text) {
          const page = new ReadPage(this.outputLimit, this.scope, ['batch', [{ path: name }]],
            [[name, source.hash]], undefined, [name]);
          if (page.take(item)) item.cursor = page.more(0, text.length, line).cursor;
        }
        if (text || !source.text) this.options.onRead?.(name, source.hash);
      }
      excerpts.push(item);
    }
    const version = sha256(JSON.stringify([listing.version, git, excerpts.map(item => item.sha256)]));
    return { version, tree: listing.tree, truncated: listing.limited, git, excerpts };
  }

  private scan<T>(query: { path?: string; glob?: string }, cursor: string | undefined,
      run: (inventory: Awaited<ReturnType<typeof listFiles>>, matcher: Matcher) => Promise<T>) {
    return consistent(async () => {
      const inventory = await listFiles(this.guard, query.path);
      const matcher = new Matcher(query);
      try {
        const paths = await matcher.select(inventory.files.map(file => file.path));
        const files = inventory.files.filter(file => paths.has(file.path));
        const result = await run({ ...inventory, files }, matcher);
        const current = await listFiles(this.guard, query.path);
        if (current.version !== inventory.version) failure('INCONSISTENT_READ');
        return result;
      } finally {
        await matcher.close();
      }
    }).catch(error => {
      if (cursor && errorCode(error) === 'ENOENT') staleCursor([query.path ?? '.']);
      throw error;
    });
  }

  async search(input: z.infer<typeof search>) {
    const { cursor, ...query } = validate(search, input);
    return this.scan(query, cursor, async ({ files, version, limited }, matcher) => {
      const page = new ReadPage(this.outputLimit, this.scope, ['search', query], version, cursor, [query.path ?? '.']);
      const matches: SearchLine[] = [];
      const context = query.context ?? 2;
      let budget = 60;
      for (let index = page.start.index; index < files.length; index++) {
        const entry = files[index];
        const source = await readSource(entry, this.fileLimit);
        if ('error' in source) {
          if (source.error !== 'BINARY') limited = true;
          continue;
        }
        const start = index === page.start.index ? page.start.line || 1 : 1;
        const hits = await matcher.matches(source.text, start, context, budget);
        for (const { line, text, match } of contextLines(source.text, hits, context, start)) {
          if (match && !budget) return { matches, ...page.more(index, 0, line, 'MATCH_LIMIT') };
          const offset = index === page.start.index && start === line ? page.start.offset : 0;
          const rest = text.slice(offset);
          const metadata = { path: entry.path, line, match, start_offset: offset };
          const value = page.fragment(rest, metadata);
          const row = { ...metadata, text: value, truncated: value.length < rest.length };
          if ((!value && rest) || !page.take(row)) return { matches, ...page.more(index, offset, line) };
          matches.push(row);
          if (row.truncated) return { matches, ...page.more(index, offset + value.length, line) };
          if (match) budget--;
        }
      }
      return { matches, incomplete: limited, cursor: undefined,
        reason: limited ? 'LIMITED' : !matches.length ? 'NO_MATCHES' : undefined };
    });
  }

  async outline(input: z.infer<typeof outline> = {}) {
    const { cursor, ...query } = validate(outline, input);
    return this.scan(query, cursor, async ({ files: entries, version, limited }) => {
      const page = new ReadPage(this.outputLimit, this.scope, ['outline', query], version, cursor, [query.path ?? '.']);
      const files: OutlineFile[] = [];
      for (let index = page.start.index; index < entries.length; index++) {
        if (files.length === 40) return { files, ...page.more(index, 0, 0, 'FILE_LIMIT') };
        const entry = entries[index];
        const source = await readSource(entry, this.fileLimit);
        const result = 'error' in source ? undefined : await analyze(entry.path, source.text);
        const symbols = result?.records.map(record => record.declaration) ?? [];
        const offset = index === page.start.index ? page.start.offset : 0;
        const file: OutlineFile = {
          path: entry.path, language: result?.language, quality: result?.quality ?? 'failed',
          symbols: symbols.slice(offset, offset + 1), truncated: false,
          error: 'error' in source ? source.error : undefined,
        };
        if (!['complete', 'empty'].includes(file.quality)) limited = true;
        if (!page.take(file)) return { files, ...page.more(index, offset) };
        files.push(file);
        for (let i = offset + 1; i < symbols.length; i++) {
          if (!page.take(symbols[i])) {
            file.truncated = true;
            return { files, ...page.more(index, i) };
          }
          file.symbols.push(symbols[i]);
        }
      }
      return { files, incomplete: limited, cursor: undefined, reason: limited ? 'LIMITED' : undefined };
    });
  }

  async batchRead(input: z.infer<typeof batch>) {
    const { cursor, items: requests } = validate(batch, input);
    const files = await consistent(() => readBatch(this.guard, requests.map(item => item.path), this.fileLimit));
    const versions = [...files].map(([path, file]) => [path, 'hash' in file ? file.hash : file.error]);
    const page = new ReadPage(this.outputLimit, this.scope, ['batch', requests], versions, cursor, [...files.keys()]);
    const items: ReadItem[] = [];
    const parts = ranges(requests);
    let next;
    for (let index = page.start.index; index < parts.length; index++) {
      const { path, start_line, end_line, request_indices } = parts[index];
      const source = files.get(path)!;
      const item: ReadItem = { path, request_indices };
      if ('error' in source) {
        item.error = source.error;
      } else {
        const { text, ...location } = extract(source.text, start_line, end_line);
        const offset = index === page.start.index ? page.start.offset : 0;
        const rest = text.slice(offset);
        Object.assign(item, location);
        item.sha256 = 'sha256:' + source.hash.slice(0, 16);
        item.start_offset = offset;
        if (offset) item.start_line = page.start.line;
        item.text = page.fragment(rest, item);
        if (!item.text && rest) {
          next = page.more(index, offset);
          break;
        }
        item.truncated = item.text.length < rest.length;
        if (item.truncated) {
          const line = item.start_line! + item.text.split('\n').length - 1;
          item.end_line = line - Number(item.text.endsWith('\n'));
          if (!page.take(item)) failure('OUTPUT_TOO_SMALL');
          items.push(item);
          next = page.more(index, offset + item.text.length, line);
          break;
        }
      }
      if (!page.take(item)) {
        next = page.more(index);
        break;
      }
      items.push(item);
    }
    for (const [path, file] of files) {
      if ('hash' in file && items.some(item => item.path === path && (item.text || !file.size))) {
        this.options.onRead?.(path, file.hash);
      }
    }
    return { items, incomplete: items.some(item => !!item.error) || !!next, cursor: next?.cursor, reason: next?.reason };
  }
}
