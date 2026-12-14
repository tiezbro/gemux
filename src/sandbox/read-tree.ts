import { readdir } from 'node:fs/promises';
import ignore, { type Ignore } from 'ignore';

import type { PathGuard } from './path-guard.js';
import { errorCode, failure, inspect, readSource, type Entry } from './read-source.js';
import { sha256 } from './redactor.js';

const generated = /(?:^|\/)(?:node_modules|vendor|dist|build|out|target|coverage|__pycache__|\.venv|\.cache|\.next|\.turbo)(?:\/|$)|\.(?:min|generated|bundle|gen)\.[^/]+$|\.(?:map|pyc)$/i;

type Rules = { prefix: string; matcher: Ignore }[];
type FileEntry = NonNullable<Entry> & { path: string };

async function rulesIn(guard: PathGuard, prefix: string, parents: Rules) {
  const file = await inspect(guard, prefix + '.gitignore').catch(() => undefined);
  if (!file) return parents;
  const source = await readSource(file, 256 * 1024);
  if ('error' in source) failure('IGNORE_UNAVAILABLE');
  return [...parents, { prefix, matcher: ignore({ ignorecase: false }).add(source.text) }];
}

function ignored(path: string, rules: Rules) {
  if (generated.test(path)) return true;
  let skip = false;
  for (const { prefix, matcher } of rules) {
    const result = matcher.test(path.slice(prefix.length));
    if (result.ignored || result.unignored) skip = result.ignored;
  }
  return skip;
}

export async function listFiles(guard: PathGuard, path = '.', preview = false) {
  const files: FileEntry[] = [];
  const tree: string[] = [];
  let bytes = 2, full = false;
  const root = await inspect(guard, path);
  if (!root) failure('ENOENT');
  let limited = false;
  async function walk(prefix: string, folder: NonNullable<Entry>, parents: Rules, depth = 1) {
    const rules = await rulesIn(guard, prefix, parents);
    const names = await readdir(folder.target).catch(() => {
      limited = true;
      return [];
    });
    for (const name of names.sort()) {
      if (full) break;
      if (!prefix && /^@\d+$/.test(name)) continue; // reserved extra-root aliases
      const child = prefix + name;
      if (generated.test(child)) continue;
      const entry = await inspect(guard, child).catch(error => {
        if (errorCode(error) !== 'FORBIDDEN_PATH') throw error;
      });
      if (!entry) continue;
      const directory = entry.stat.isDirectory();
      const display = child + (directory ? '/' : '');
      if (ignored(display, rules)) continue;
      if (preview) {
        bytes += Buffer.byteLength(JSON.stringify(display)) + 1;
        if (tree.length === 500 || bytes > 20 * 1024) {
          full = limited = true;
          break;
        }
        tree.push(display);
        if (directory && depth === 3) {
          limited = true;
          continue;
        }
      }
      if (directory) await walk(display, entry, rules, depth + 1);
      else if (entry.stat.isFile()) files.push({ path: child, ...entry });
    }
  }
  let rules: Rules = [];
  let prefix = '';
  if (path !== '.') {
    const parts = path.split('/');
    if (/^@\d+$/.test(parts[0])) prefix = parts.shift() + '/';
    for (const part of parts) {
      rules = await rulesIn(guard, prefix, rules);
      const current = prefix + part;
      if (ignored(current + (current === path && root.stat.isFile() ? '' : '/'), rules)) limited = true;
      prefix = current + '/';
    }
  }
  if (!limited) {
    if (root.stat.isDirectory()) await walk(prefix, root, rules);
    else if (preview) failure('NOT_DIRECTORY');
    else files.push({ path, ...root });
  }
  const version = sha256(JSON.stringify([tree, limited, files.map(file => [file.path, file.version])]));
  return { files, tree, limited, version };
}
