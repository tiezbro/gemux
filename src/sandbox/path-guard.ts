import { lstatSync, realpathSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import picomatch from 'picomatch';
import { redact } from './redactor.js';

export interface GuardOptions {
  allowed_write_globs?: string[];
  forbidden_paths?: string[];
  extra_read_roots?: string[];
  sensitive_read_allow?: string[];
  protected_paths?: string[];
  worktree_only?: boolean;
}

interface ReadOptions { allowMissing?: boolean; followSymlinks?: boolean }

function fail(code = 'FORBIDDEN_PATH'): never {
  throw Object.assign(new Error(code), { code });
}

function directory(path: string) {
  const root = realpathSync.native(path);
  const stat = lstatSync(root, { bigint: true });
  if (!stat.isDirectory()) fail();
  return { root, dev: stat.dev, ino: stat.ino, birth: stat.birthtimeNs };
}

// A protected file may be created after this guard. Canonicalize its existing
// ancestors now so an alias cannot leave the deny-list in a different tree.
function protectedPath(path: string) {
  for (let base = path; ; base = dirname(base)) {
    try {
      return join(realpathSync.native(base), relative(base, path)).normalize('NFKC').toLowerCase();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(base) === base) fail();
    }
  }
}

function valid(path: string) {
  if (!path || isAbsolute(path) || /[\x00-\x1f\\:]/.test(path) ||
      path.split('/').some(p => !p || p === '.' || p === '..')) fail();
}

const internal = /^(?:\.git|\.gemux|\.gemux-trash|\.gemux-tmp-.*|gemux\.ya?ml|\.env.*|gemux\.(?:sqlite3?|db)(?:[.-].*)?)$/i;
const sensitive = /^(?:\.ssh|\.aws|\.gnupg|\.netrc|\.git-credentials|\.npmrc|\.pypirc|id_(?:rsa|ed25519|ecdsa|dsa)(?:_sk)?|.*\.(?:pem|key|p12|pfx|jks|crt|cer))$/i;

const globOptions = { dot: true, nonegate: true, noext: true };

/** Resolves relative tool paths. Creating parents is deliberately separate from preflight. */
export class PathGuard {
  private readonly primary;
  private readonly extra;
  private readonly writable;
  private readonly forbidden;
  private readonly samples;
  private readonly protectedRoots;
  private readonly worktreeOnly;
  readonly root: string;

  constructor(root: string, options: GuardOptions = {}) {
    this.primary = directory(root);
    this.root = this.primary.root;
    this.worktreeOnly = options.worktree_only === true;
    this.extra = this.worktreeOnly ? [] : options.extra_read_roots?.map(directory) ?? [];
    this.samples = new Set(options.sensitive_read_allow);
    const blocked = [...(options.forbidden_paths ?? []), ...(options.protected_paths ?? [])];
    this.protectedRoots = blocked.filter(isAbsolute).map(protectedPath);
    this.forbidden = picomatch(blocked.map(path => path.replace(/\/+$/, '')), {
      ...globOptions, nocase: true,
    });
    this.writable = picomatch(options.allowed_write_globs ?? [], globOptions);
  }

  async read(path: string, options: ReadOptions = {}) {
    return this.resolvePath(path, options, false);
  }

  async write(path: string, create = false) {
    if (!this.writable(path)) fail();
    return this.resolvePath(path, { allowMissing: create, followSymlinks: false }, true);
  }

  private check(root: string, path: string, writing: boolean, prefix: string) {
    if (path !== '.') valid(path);
    if (redact(path) !== path) fail();
    const absolute = join(root, path);
    if (root.split('/').some(part => sensitive.test(part.normalize('NFKC')))) fail();
    if (root !== this.root && absolute.startsWith(this.root + '/')) {
      this.check(this.root, relative(this.root, absolute), writing, '');
    }
    const normalized = absolute.normalize('NFKC').toLowerCase();
    if (normalized.split('/').some(part => internal.test(part))) fail();
    if (this.protectedRoots.some(dir => normalized === dir || normalized.startsWith(dir + '/'))) fail();
    if (path === '.') return;
    let partial = '';
    for (const part of path.split('/')) {
      partial = partial ? partial + '/' + part : part;
      if (this.forbidden(partial) || this.forbidden(prefix + partial) ||
          this.forbidden(join(root, partial))) fail();
      if (sensitive.test(part.normalize('NFKC')) &&
          (writing || partial !== path || !this.samples.has(prefix + path))) fail();
    }
  }

  private async resolvePath(path: string, options: ReadOptions, writing: boolean) {
    const extra = /^@(0|[1-9]\d*)(?:\/|$)/.exec(path);
    if (extra && writing) fail();
    const scope = extra ? this.extra[Number(extra[1])] : this.primary;
    if (!scope) fail();
    if (extra) path = path.slice(extra[0].length) || '.';
    const { root, dev, ino, birth } = scope;
    const prefix = extra ? '@' + extra[1] + '/' : '';
    this.check(root, path, writing, prefix);
    const current = await lstat(root, { bigint: true }).catch(() => fail());
    if (!current.isDirectory() || current.dev !== dev || current.ino !== ino ||
        current.birthtimeNs !== birth || await realpath(root).catch(() => fail()) !== root) fail();
    if (path === '.' && !writing) return root;
    if (path === '.') fail();
    let target = root;
    const parts = path.split('/');
    for (const [index, part] of parts.entries()) {
      target = join(target, part);
      const stat = await lstat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') fail();
        if (!options.allowMissing) fail('ENOENT');
      });
      if (!stat) return join(target, ...parts.slice(index + 1));
      const actual = await realpath(target).catch(() => fail());
      const rel = relative(root, actual);
      if (actual !== target) {
        this.check(root, rel || '.', writing, prefix);
        const projected = join(rel, ...parts.slice(index + 1));
        this.check(root, projected, writing, prefix);
      }
      if (options.followSymlinks === false && (stat.isSymbolicLink() || actual !== target)) fail();
      const file = stat.isSymbolicLink() ? await lstat(actual).catch(() => fail()) : stat;
      if (this.worktreeOnly) {
        // Each ordinary parent was checked on the way down. A symlink can
        // skip ancestors, so check its resolved directory chain to the root.
        const stop = actual === target ? dirname(actual) : root;
        const start = file.isDirectory() ? actual : dirname(actual);
        for (let dir = start; dir !== stop; dir = dirname(dir)) {
          const marker = await lstat(join(dir, '.git')).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') fail();
          });
          if (marker) fail();
        }
      }
      if (file.isDirectory()) {
        if (writing && index === parts.length - 1) fail();
      } else if (!file.isFile() || file.nlink !== 1 || index < parts.length - 1) fail();
      target = actual;
    }
    if (writing && options.allowMissing) fail('EEXIST');
    return target;
  }
}
