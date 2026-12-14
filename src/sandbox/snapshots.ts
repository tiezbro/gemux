import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { PathGuard } from './path-guard.js';
import { sha256 } from './redactor.js';

export interface Image {
  sha256: string;
  bytes: number;
  mode: number;
}

export interface Version extends Image { ref: string }

export interface Snapshot {
  snapshot_id: string;
  operation_id: string;
  delegation_id: string;
  status: 'prepared' | 'committed' | 'compensated' | 'rolled_back';
  data: {
    sequence: number;
    depends_on?: string[];
    files: { path: string; before: Version | null; after: Version }[];
  };
}

export interface PatchResult {
  operation_id: string;
  snapshot_id?: string;
  snapshot_ids: string[];
  changed: string[];
  hashes: Record<string, string>;
}

export interface Step {
  path: string;
  before: Version | null;
  after: Version | null;
  staged?: string;
  state: 'planned' | 'writing' | 'written' | 'reversing' | 'reversed';
}

export interface Pending {
  kind: 'patch' | 'rollback';
  direction: 'forward' | 'compensate';
  operation_id: string;
  signature: string;
  snapshot_ids: string[];
  steps: Step[];
  created: { path: string; identity: string }[];
  failure?: string;
}

export interface Journal {
  tree: string;
  delegation_id: string;
  binding_id?: string;
  snapshots: Snapshot[];
  pending?: Pending;
  finished_at?: number;
  receipts: { signature: string; result: PatchResult; failure?: string }[];
}

/** Trusted, store-backed evidence. Stage credentials never identify a journal. */
export interface JournalOwner {
  binding_id: string;
  snapshots(id: string): (Omit<Snapshot, 'status' | 'data'> & { status: string; data: unknown })[];
  closed(): { delegation_id: string; binding_id: string }[];
}

function matchesStore(journal: Journal, owner: JournalOwner) {
  const records = owner.snapshots(journal.delegation_id);
  const { pending, snapshots } = journal;
  if (records.length > snapshots.length) return false;
  return snapshots.every((snapshot, index) => {
    const record = records[index];
    const inFlight = pending && pending.snapshot_ids.includes(snapshot.snapshot_id);
    // The first journal save precedes recording 'prepared'. Until that callback
    // returns no replacement can start, so an interrupted plan can only abort.
    if (!record) return inFlight && pending.kind === 'patch' && snapshot.status === 'prepared' &&
      pending.operation_id === snapshot.operation_id && pending.steps.every(s => s.state === 'planned');
    if (snapshot.delegation_id !== journal.delegation_id || record.delegation_id !== journal.delegation_id ||
        snapshot.snapshot_id !== record.snapshot_id || snapshot.operation_id !== record.operation_id ||
        !isDeepStrictEqual(snapshot.data, record.data)) return false;
    if (snapshot.status === record.status) return true;
    // SQL status updates can precede the final receipt or compensation save.
    if (!inFlight) return false;
    const statuses = pending.kind === 'patch' ? ['prepared', 'committed', 'compensated'] : ['committed', 'rolled_back'];
    return statuses.includes(snapshot.status) && statuses.includes(record.status);
  });
}

export function fail(code: string, details: Record<string, unknown> = {}): never {
  throw Object.assign(new Error(code), details, { code, details });
}

export async function syncDirectory(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}

/** Exclusive creation avoids following a pre-existing link or truncating someone else's file. */
export async function writeNew(path: string, bytes: Uint8Array, mode: number) {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(bytes);
    await file.chmod(mode);
    await file.sync();
  } catch (error) {
    await unlink(path).catch(() => {});
    throw error;
  } finally {
    await file.close();
  }
}

async function privateFile(path: string): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) ||
        stat.uid !== process.getuid?.()) fail('BACKUP_CORRUPT');
    return await file.readFile();
  } finally {
    await file.close();
  }
}

async function directory(path: string, create: boolean) {
  if (create) {
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  const stat = await lstat(path);
  if (!stat.isDirectory() || (stat.mode & 0o077) || stat.uid !== process.getuid?.() ||
      await realpath(path) !== path) fail('BACKUP_CORRUPT');
}

function ledgerName(delegation: string, binding?: string) {
  // Standalone patchers have no store. Never fall back to an unbound journal for a stored task.
  return binding === undefined ? 'journal-' + sha256(delegation) + '.json'
    : 'journal-bound-' + sha256(JSON.stringify([binding, delegation])) + '.json';
}

/** Every stage, including a reviewer or recovery worker, uses the original delegation binding. */
export class SnapshotJournal {
  private readonly dir: string;
  private readonly ledger: string;

  constructor(private readonly guard: PathGuard, private readonly delegation: string,
              private readonly owner?: JournalOwner) {
    this.dir = join(guard.root, '.gemux-trash');
    this.ledger = join(this.dir, ledgerName(delegation, owner?.binding_id));
  }

  async read(): Promise<Journal> {
    const stat = await lstat(await this.guard.read('.'), { bigint: true });
    const tree = sha256([stat.dev, stat.ino, stat.birthtimeNs].join('/'));
    let journal: Journal;
    try {
      await directory(this.dir, false);
      journal = this.decode(await privateFile(this.ledger), tree, this.ledger);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') fail('BACKUP_CORRUPT');
      journal = { tree, delegation_id: this.delegation, binding_id: this.owner?.binding_id, snapshots: [], receipts: [] };
    }
    if (this.owner && !matchesStore(journal, this.owner)) fail('RECOVERY_REQUIRED');
    return journal;
  }

  private decode(bytes: Buffer, tree: string, file: string): Journal {
    try {
      const { journal, checksum } = JSON.parse(bytes.toString());
      if (sha256(JSON.stringify(journal)) !== checksum || journal.tree !== tree ||
          file !== join(this.dir, ledgerName(journal.delegation_id, journal.binding_id))) fail('BACKUP_CORRUPT');
      return journal;
    } catch { fail('BACKUP_CORRUPT'); }
  }

  /** Only the owner marks a turn safely closed. The absence of a writer is not completion. */
  async finish(retention: number) {
    if (!Number.isSafeInteger(retention) || retention < 1) fail('INVALID_RETENTION');
    const journal = await this.read();
    if (journal.pending || journal.snapshots.some(s => s.status === 'prepared')) fail('RECOVERY_REQUIRED');
    if (!journal.snapshots.length) return;
    const histories: { file: string; state: Journal }[] = [];
    const closed = this.owner && new Set(this.owner.closed().map(row => ledgerName(row.delegation_id, row.binding_id)));
    for (const name of await readdir(this.dir)) {
      const file = join(this.dir, name);
      if (file !== this.ledger && !(closed ? closed.has(name) : /^journal-[a-f0-9]{64}\.json$/.test(name))) continue;
      const state = file === this.ledger ? journal :
        this.decode(await privateFile(file), journal.tree, file);
      if (this.owner && state !== journal && !matchesStore(state, this.owner)) continue;
      histories.push({ file, state });
    }
    if (!journal.finished_at) {
      journal.finished_at = histories.reduce((time, h) => Math.max(time, (h.state.finished_at ?? 0) + 1), Date.now());
      await this.save(journal);
    }
    const expired = histories.filter(({ state }) => state.finished_at && !state.pending &&
      !state.snapshots.some(s => s.status === 'prepared') &&
      state.snapshots.some(s => s.status === 'committed' || s.status === 'rolled_back'))
      .sort((a, b) => b.state.finished_at! - a.state.finished_at!).slice(retention);
    if (!expired.length) return;

    const retained = new Set<string>();
    for (const history of histories) {
      if (expired.includes(history)) continue;
      for (const snapshot of history.state.snapshots) retained.add(snapshot.snapshot_id);
    }
    for (const { file, state } of expired) {
      const ids = new Set(state.snapshots.map(s => s.snapshot_id));
      const blobs = new Map<string, Version>();
      for (const snapshot of state.snapshots) {
        if (!/^snap_[a-f0-9]{32}$/.test(snapshot.snapshot_id) || retained.has(snapshot.snapshot_id)) {
          fail('BACKUP_CORRUPT');
        }
        for (const { before, after } of snapshot.data.files) {
          if (before) blobs.set(before.ref, before);
          blobs.set(after.ref, after);
        }
      }
      for (const image of blobs.values()) {
        if (!ids.has(image.ref.split('/')[0])) fail('BACKUP_CORRUPT');
        await this.load(image);
      }
      // A crash during disposal can only leave orphaned blobs. Never remove a referenced file.
      await unlink(file);
      await syncDirectory(this.dir);
      for (const ref of blobs.keys()) await unlink(join(this.dir, ref));
      for (const id of ids) await rmdir(join(this.dir, id)).catch(() => {});
    }
  }

  async save(journal: Journal) {
    await this.guard.read('.');
    await directory(this.dir, true);
    const bytes = Buffer.from(JSON.stringify({ journal, checksum: sha256(JSON.stringify(journal)) }));
    const temp = join(this.dir, randomUUID() + '.tmp');
    await writeNew(temp, bytes, 0o600);
    try {
      await rename(temp, this.ledger);
      await syncDirectory(this.dir);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  }

  async store(journal: Journal, snapshot: Snapshot, bytes: Buffer, mode: number): Promise<Version> {
    const digest = sha256(bytes);
    for (const batch of [...journal.snapshots, snapshot]) {
      for (const file of batch.data.files) {
        for (const stored of [file.before, file.after]) {
          if (stored?.sha256 !== digest) continue;
          if (stored.bytes !== bytes.length || !(await this.load(stored)).equals(bytes)) fail('BACKUP_CORRUPT');
          return { ...stored, mode };
        }
      }
    }
    const ref = snapshot.snapshot_id + '/' + digest;
    await this.guard.read('.');
    await directory(this.dir, true);
    const folder = join(this.dir, snapshot.snapshot_id);
    await directory(folder, true);
    await writeNew(join(this.dir, ref), bytes, 0o600);
    await syncDirectory(folder);
    const version = { sha256: digest, bytes: bytes.length, mode, ref };
    if (!(await this.load(version)).equals(bytes)) fail('BACKUP_CORRUPT');
    return version;
  }

  async load(image: Version): Promise<Buffer> {
    if (!/^snap_[a-f0-9]{32}\/[a-f0-9]{64}$/.test(image.ref)) fail('BACKUP_CORRUPT');
    await this.guard.read('.');
    try {
      await directory(this.dir, false);
      await directory(join(this.dir, image.ref.split('/')[0]), false);
      const bytes = await privateFile(join(this.dir, image.ref));
      if (bytes.length !== image.bytes || sha256(bytes) !== image.sha256) fail('BACKUP_CORRUPT');
      return bytes;
    } catch { fail('BACKUP_CORRUPT'); }
  }
}
