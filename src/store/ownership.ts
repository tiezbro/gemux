import { createHash, randomUUID } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fault } from './sqlite.js';

function hash(key: string) {
  return createHash('sha256').update(key).digest('hex');
}

// All state directories of the same local user must see the same namespace.
// In particular, two daemons can have different TMPDIRs on POSIX.
function sharedDirectory() {
  const uid = process.getuid?.();
  const dir = uid === undefined
    ? join(tmpdir(), 'gemux-writers')
    : join('/tmp', 'gemux-writers-' + uid);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077)))) {
    throw fault('UNSAFE_LOCK_DIRECTORY');
  }
  return dir;
}

/** A durable reservation, not a timeout. Only the owning store can reconcile and release it. */
export class TreeReservation {
  private readonly dir = sharedDirectory();
  private readonly path: string;
  private readonly owner: string;

  constructor(state: string, tree: string, binding: string, delegation: string) {
    this.path = join(this.dir, hash(tree));
    this.owner = hash(JSON.stringify([state, binding, delegation]));
  }

  owns() {
    try {
      return lstatSync(this.path).isFile() && readFileSync(this.path, 'utf8') === this.owner;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  reserve() {
    // Publish a complete record atomically. A crash can leave an extra name,
    // never a partly written lease that a contender might mistake for stale.
    const candidate = join(this.dir, randomUUID());
    writeFileSync(candidate, this.owner, { flag: 'wx', mode: 0o600, flush: true });
    try {
      linkSync(candidate, this.path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      return this.owns();
    } finally {
      unlinkSync(candidate);
    }
  }

  release() {
    if (!this.owns()) throw fault('WRITER_CONFLICT');
    unlinkSync(this.path);
  }
}
