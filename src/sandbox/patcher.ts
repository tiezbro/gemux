import { isUtf8 } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, realpath, rename, rmdir, statfs, unlink } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { PathGuard } from './path-guard.js';
import { hasPlaceholder, placeholderPattern, sha256 } from './redactor.js';
import {
  fail, SnapshotJournal, syncDirectory, writeNew,
  type Image, type Journal, type JournalOwner, type PatchResult, type Pending, type Snapshot, type Step, type Version,
} from './snapshots.js';

export type { JournalOwner, PatchResult, Snapshot } from './snapshots.js';

export interface Edit {
  path: string;
  old_str: string;
  new_str: string;
  expected_sha256?: string;
  create?: boolean;
}

interface Request {
  operation_id: string;
  edits: Edit[];
  depends_on?: string[];
}

interface Rollback {
  operation_id: string;
  scope?: 'turn';
  snapshot_id?: string;
}

interface Options {
  delegation_id: string;
  journal?: JournalOwner;
  authorize?: () => void | Promise<void>;
  record?: (snapshot: Snapshot) => void | Promise<void>;
  retention?: number;
  available_bytes?: () => bigint | Promise<bigint>;
  checkpoint?: (event: {
    point: 'before_write' | 'after_write' | 'before_compensation' | 'after_compensation';
    path: string;
  }) => void | Promise<void>;
}

type Hashes = ReadonlyMap<string, string> | Record<string, string>;
interface Original extends Image { content: Buffer }

async function identity(path: string) {
  const file = await lstat(path, { bigint: true });
  return [file.dev, file.ino, file.birthtimeNs].join('/');
}

function short(hash: string) {
  return 'sha256:' + hash.slice(0, 16);
}

function same(a: Image | null, b: Image | null) {
  return a?.mode === b?.mode && a?.bytes === b?.bytes && a?.sha256 === b?.sha256;
}

// Only use between the replay check and the first durable mutation. A later
// CAS error can mean a partial write and must keep its own recovery evidence.
function rejectPreflight(error: unknown): never {
  const { code, details } = error as { code?: string; details?: Record<string, unknown> };
  if (!code) throw error;
  fail(code, { ...details, started: false, committed: false });
}

async function inspect(path: string): Promise<Original> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1) fail('FORBIDDEN_PATH');
    if (stat.size > 8 * 1024 * 1024) fail('INVALID_EDIT');
    const content = await file.readFile();
    if (!isUtf8(content) || content.includes(0)) fail('INVALID_EDIT');
    return { content, sha256: sha256(content), bytes: content.length, mode: stat.mode & 0o777 };
  } finally {
    await file.close();
  }
}

function replaceUnique(text: string, old: string, replacement: string, edit_index: number) {
  const pos = text.indexOf(old);
  if (pos < 0 || text.indexOf(old, pos + 1) !== -1) {
    const lines: number[] = [];
    let line = 1, matches = 0, cursor = 0;
    for (let i = pos; i >= 0; i = text.indexOf(old, i + 1)) {
      matches++;
      if (lines.length === 20) continue;
      for (; cursor < i; cursor++) if (text[cursor] === '\n') line++;
      if (line !== lines.at(-1)) lines.push(line);
    }
    fail('MATCH_COUNT', { edit_index, matches, lines });
  }
  const next = text.slice(0, pos) + replacement + text.slice(pos + old.length);
  // Inspect both sides of the splice, including a deletion which joins two partial markers.
  for (const [body, width] of [[text, old.length], [next, replacement.length]] as const) {
    for (const match of body.matchAll(placeholderPattern())) {
      if (match.index < pos + width && match.index + match[0].length > pos) {
        fail('PLACEHOLDER', { edit_index });
      }
    }
  }
  return next;
}

/** The caller owns the worktree mutex, phase checks and durable operation identity. */
export class Patcher {
  private readonly storage: SnapshotJournal;

  constructor(private readonly guard: PathGuard, private readonly options: Options) {
    this.storage = new SnapshotJournal(guard, options.delegation_id, options.journal);
  }

  async finish(): Promise<void> {
    return this.storage.finish(this.options.retention ?? 20);
  }

  async snapshots(): Promise<Snapshot[]> {
    return (await this.storage.read()).snapshots;
  }

  async netChanges() {
    const changes = [];
    const journal = await this.storage.read();
    if (journal.pending) fail('RECOVERY_REQUIRED');
    const files = new Map<string, { before: Version | null; after: Version }>();
    for (const snapshot of journal.snapshots) {
      if (snapshot.status !== 'committed') continue;
      for (const { path, before, after } of snapshot.data.files) {
        const prior = files.get(path);
        if (prior && !same(prior.after, before)) fail('CAS_CONFLICT', { paths: [path] });
        files.set(path, { before: prior ? prior.before : before, after });
      }
    }
    for (const [path, { before, after }] of files) {
      const current = await this.guard.read(path, { followSymlinks: false })
        .catch(() => fail('CAS_CONFLICT', { paths: [path] }));
      const file = await inspect(current);
      if (!same(file, after)) fail('CAS_CONFLICT', { paths: [path] });
      if (same(before, after)) continue;
      changes.push({
        path, before: before ? (await this.storage.load(before)).toString() : null,
        after: file.content.toString(), sha256: short(file.sha256),
      });
    }
    return changes;
  }

  private prior(journal: Journal, id: string, signature?: string) {
    const receipt = journal.receipts.find(r => r.result.operation_id === id);
    if (receipt) {
      if (signature && signature !== receipt.signature) fail('OPERATION_CONFLICT');
      if (receipt.failure) fail(receipt.failure, { compensated: true });
      return receipt.result;
    }
    if (signature && journal.pending) fail('RECOVERY_REQUIRED');
    if (journal.finished_at) fail('TURN_FINISHED');
  }

  private async checkSpace(journal: Journal, bytes: number) {
    const disk = await statfs(await this.guard.read('.'), { bigint: true });
    // Retain space for two journal generations plus the largest same-directory replacement.
    const required = BigInt(bytes + 2 * Buffer.byteLength(JSON.stringify(journal)) + 8192);
    if (required > disk.bavail * disk.bsize ||
        this.options.available_bytes && required > await this.options.available_bytes()) fail('INSUFFICIENT_SPACE');
  }

  private async preparePatch(journal: Journal, request: Request, fullHashes: Hashes) {
    if (!request.operation_id || !Array.isArray(request.edits) || !request.edits.length) fail('INVALID_EDIT');
    const candidates = new Map<string, { before: Original | null; text: string }>();
    for (const [index, edit] of request.edits.entries()) {
      const { path, old_str, new_str } = edit;
      if (!path || typeof old_str !== 'string' || typeof new_str !== 'string' ||
          new_str.includes('\0') || Buffer.from(new_str).toString() !== new_str) fail('INVALID_EDIT');
      if (hasPlaceholder(old_str) || hasPlaceholder(new_str)) fail('PLACEHOLDER', { edit_index: index });
      let current = candidates.get(path);
      if (edit.create === true) {
        if (current || old_str !== '' || edit.expected_sha256 !== undefined) fail('INVALID_EDIT');
        await this.guard.write(path, true);
        candidates.set(path, { before: null, text: new_str });
        continue;
      }
      if (!old_str || (current && !current.before)) fail('INVALID_EDIT');
      if (!current) {
        const before = await inspect(await this.guard.write(path));
        current = { before, text: before.content.toString() };
        candidates.set(path, current);
      }
      const hash = fullHashes instanceof Map ? fullHashes.get(path) : (fullHashes as Record<string, string>)[path];
      if (!current.before || typeof hash !== 'string' || hash.replace(/^sha256:/, '') !== current.before.sha256 ||
          edit.expected_sha256 !== short(current.before.sha256)) fail('CAS_CONFLICT');
      current.text = replaceUnique(current.text, old_str, new_str, index);
    }

    let bytes = 0, staging = 0;
    for (const [path, { before, text }] of candidates) {
      if (before?.content.toString() === text) {
        candidates.delete(path);
        continue;
      }
      const length = Buffer.byteLength(text);
      if (length > 8 * 1024 * 1024) fail('INVALID_EDIT');
      bytes += length + (before?.bytes ?? 0) + 4096;
      staging = Math.max(staging, length, before?.bytes ?? 0);
    }
    if (candidates.size) await this.checkSpace(journal, bytes + staging);
    return candidates;
  }

  async patch(request: Request, fullHashes: Hashes = {}): Promise<PatchResult> {
    await this.options.authorize?.();
    const journal = await this.storage.read();
    const signature = sha256(JSON.stringify(['patch', request]));
    const receipt = this.prior(journal, request.operation_id, signature);
    if (receipt) return receipt;
    const candidates = await this.preparePatch(journal, request, fullHashes).catch(rejectPreflight);
    if (!candidates.size) {
      return { operation_id: request.operation_id, changed: [], hashes: {}, snapshot_ids: [] };
    }
    const snapshot: Snapshot = {
      snapshot_id: 'snap_' + randomBytes(16).toString('hex'),
      operation_id: request.operation_id, delegation_id: journal.delegation_id, status: 'prepared',
      data: { sequence: journal.snapshots.length + 1, depends_on: request.depends_on, files: [] },
    };
    for (const [path, { before, text }] of candidates) {
      const content = Buffer.from(text);
      const original = before ? await this.storage.store(journal, snapshot, before.content, before.mode) : null;
      const after = await this.storage.store(journal, snapshot, content, before?.mode ?? 0o644);
      snapshot.data.files.push({ path, before: original, after });
    }
    journal.snapshots.push(snapshot);
    const pending: Pending = {
      kind: 'patch', direction: 'forward', created: [], signature, operation_id: request.operation_id,
      snapshot_ids: [snapshot.snapshot_id],
      steps: snapshot.data.files.map(file => ({ ...file, state: 'planned' })),
    };
    journal.pending = pending;
    await this.storage.save(journal);
    return this.run(journal, pending);
  }

  async rollback(request: Rollback): Promise<PatchResult> {
    await this.options.authorize?.();
    const { operation_id, scope, snapshot_id } = request;
    if (!operation_id || (scope === 'turn' ? snapshot_id !== undefined : !snapshot_id || scope !== undefined)) {
      fail('INVALID_SCOPE');
    }
    const journal = await this.storage.read();
    const signature = sha256(JSON.stringify(['rollback', scope, snapshot_id]));
    const receipt = this.prior(journal, operation_id, signature);
    if (receipt) return receipt;
    const { steps, selected } = await this.prepareRollback(journal, snapshot_id).catch(rejectPreflight);
    const pending: Pending = {
      operation_id, signature, kind: 'rollback', direction: 'forward', created: [],
      snapshot_ids: selected.map(s => s.snapshot_id), steps,
    };
    journal.pending = pending;
    await this.storage.save(journal);
    return this.run(journal, pending);
  }

  private async prepareRollback(journal: Journal, snapshot_id?: string) {
    const active = journal.snapshots.filter(s => s.status === 'committed');
    const selected = active.filter(s => !snapshot_id || snapshot_id === s.snapshot_id).reverse();
    if (!selected.length) fail('ROLLBACK_CONFLICT');
    if (snapshot_id) {
      const target = selected[0].data;
      const files = new Set(target.files.map(file => file.path));
      const blockers = active.filter(({ data }) => data.sequence > target.sequence &&
        (!data.depends_on || data.depends_on.includes(snapshot_id) || data.files.some(f => files.has(f.path))));
      if (blockers.length) fail('ROLLBACK_CONFLICT', { blockers: blockers.map(s => s.snapshot_id) });
    }
    const steps: Step[] = selected.flatMap(({ data }) => [...data.files].reverse().map(file => ({
      path: file.path, before: file.after, after: file.before, state: 'planned' as const,
    })));
    await this.preflight(steps);
    const largest = steps.reduce((n, s) => Math.max(n, s.before?.bytes ?? 0, s.after?.bytes ?? 0), 0);
    await this.checkSpace(journal, 4096 * steps.length + largest);
    return { steps, selected };
  }

  // Simulate all reverse steps against the latest disk version before touching any target.
  private async preflight(steps: Step[]) {
    const versions = new Map<string, Version | null>();
    const conflicts = new Set<string>();
    for (const { path, before, after } of steps) {
      if (before) await this.storage.load(before);
      if (after) await this.storage.load(after);
      if (versions.has(path)) {
        if (!same(versions.get(path)!, before)) conflicts.add(path);
      } else {
        try {
          const file = await this.guard.write(path, !before);
          if (before && !same(await inspect(file), before)) conflicts.add(path);
        } catch {
          conflicts.add(path);
        }
      }
      versions.set(path, after);
    }
    if (conflicts.size) fail('ROLLBACK_CONFLICT', { paths: [...conflicts] });
  }

  /** Called by the trusted owner only after confirming the old writer has stopped. */
  async recover(operation_id: string): Promise<PatchResult> {
    await this.options.authorize?.();
    const journal = await this.storage.read();
    const receipt = this.prior(journal, operation_id);
    if (receipt) return receipt;
    const job = journal.pending;
    if (!job || job.operation_id !== operation_id) fail('RECOVERY_REQUIRED');

    const expected = new Map<string, Version | null>();
    const blocked = new Set<string>();
    for (const step of job.steps) {
      const { path, before, after } = step;
      try {
        if (before) await this.storage.load(before);
        if (after) await this.storage.load(after);
        if (!expected.has(path)) expected.set(path, before);
        // A crash can land between the atomic change and its progress record. Only
        // the staged file's identity proves a matching version was installed here.
        if (step.state === 'writing' || step.state === 'reversing') {
          const reversing = step.state === 'reversing';
          const dest = reversing ? before : after;
          let actual: Original | null;
          try {
            actual = await inspect(await this.guard.write(path));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            await this.guard.write(path, true);
            actual = null;
          }
          if (same(actual, dest)) {
            // An absent target has no identity linking an unrecorded unlink to this job.
            if (!dest || await identity(await this.guard.write(path)) !== step.staged) fail('RECOVERY_REQUIRED');
            step.state = reversing ? 'reversed' : 'written';
          } else if (same(actual, reversing ? after : before)) {
            step.state = reversing ? 'written' : 'planned';
          } else fail('RECOVERY_REQUIRED');
        }
        if (step.state === 'written') expected.set(path, after);
      } catch {
        blocked.add(path);
      }
    }
    for (const [path, image] of expected) {
      try {
        const file = await this.guard.write(path, !image);
        if (image && !same(await inspect(file), image)) blocked.add(path);
      } catch { blocked.add(path); }
    }
    if (blocked.size) fail('RECOVERY_REQUIRED', { paths: [...blocked] });
    await this.options.authorize?.();
    if (job.kind === 'patch' && job.steps.some(step => step.state !== 'written')) {
      job.direction = 'compensate';
      job.failure ??= 'PATCH_ABORTED';
    }
    await this.storage.save(journal);
    return job.direction === 'compensate' ? this.compensate(journal, job) : this.run(journal, job, true);
  }

  private async run(journal: Journal, job: Pending, resuming = false): Promise<PatchResult> {
    const affected = journal.snapshots.filter(s => job.snapshot_ids.includes(s.snapshot_id));
    const hashes: Record<string, string> = Object.create(null);
    const final = new Map<string, Version | null>();
    try {
      if (!resuming && job.kind === 'patch') await this.options.record?.(structuredClone(affected[0]));
      for (const step of job.steps) {
        if (step.state !== 'written') await this.replace(journal, step, false);
        final.set(step.path, step.after);
      }
      for (const [path, version] of final) {
        const file = await this.guard.write(path, !version);
        if (version && !same(await inspect(file), version)) fail('CAS_CONFLICT');
        if (version) hashes[path] = short(version.sha256);
      }
      for (const snapshot of affected) {
        snapshot.status = job.kind === 'patch' ? 'committed' : 'rolled_back';
        await this.options.record?.(structuredClone(snapshot));
      }
    } catch (error) {
      job.direction = 'compensate';
      const code = (error as NodeJS.ErrnoException)?.code;
      job.failure = code && ['EEXIST', 'FORBIDDEN_PATH', 'CAS_CONFLICT', 'BACKUP_CORRUPT'].includes(code)
        ? code : job.kind === 'patch' ? 'PATCH_ABORTED' : 'ROLLBACK_ABORTED';
      await this.storage.save(journal);
      return this.compensate(journal, job);
    }
    const result = {
      operation_id: job.operation_id, changed: [...final.keys()], hashes,
      ...(job.kind === 'patch' && { snapshot_id: job.snapshot_ids[0] }), snapshot_ids: job.snapshot_ids,
    };
    delete journal.pending;
    journal.receipts.push({ signature: job.signature, result });
    await this.storage.save(journal).catch(() => fail('RECOVERY_REQUIRED'));
    return result;
  }

  private async compensate(journal: Journal, job: Pending): Promise<never> {
    const blocked: string[] = [];
    for (const step of [...job.steps].reverse()) {
      if (step.state !== 'written') continue;
      try {
        await this.replace(journal, step, true);
      } catch {
        blocked.push(step.path);
      }
    }
    for (const { path, identity: expected } of [...job.created].reverse()) {
      try {
        await this.options.authorize?.();
        const dir = await this.guard.read(path, { followSymlinks: false });
        if (await identity(dir) === expected) await rmdir(dir);
      } catch {
        // A directory that is no longer empty, authorized or identifiable is left untouched.
      }
    }
    if (blocked.length) fail('RECOVERY_REQUIRED', { paths: blocked, compensated: false });
    for (const snapshot of journal.snapshots) {
      if (!job.snapshot_ids.includes(snapshot.snapshot_id)) continue;
      snapshot.status = job.kind === 'patch' ? 'compensated' : 'committed';
      await this.options.record?.(structuredClone(snapshot));
    }
    delete journal.pending;
    journal.receipts.push({
      signature: job.signature, failure: job.failure,
      result: { operation_id: job.operation_id, changed: [], hashes: {}, snapshot_ids: job.snapshot_ids },
    });
    await this.storage.save(journal);
    fail(job.failure!, { compensated: true });
  }

  private async createParents(path: string, job: Pending) {
    let parent = this.guard.root;
    for (const part of path.split('/').slice(0, -1)) {
      await this.guard.write(path, true);
      parent = join(parent, part);
      try {
        await mkdir(parent);
        await this.guard.write(path, true);
        job.created.push({ path: relative(this.guard.root, parent), identity: await identity(parent) });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        await this.guard.write(path, true);
      }
    }
  }

  private async replace(journal: Journal, step: Step, reverse: boolean) {
    const { path } = step;
    const before = reverse ? step.after : step.before;
    const after = reverse ? step.before : step.after;
    await this.options.authorize?.();
    if (!before) await this.createParents(path, journal.pending!);
    const target = await this.guard.write(path, !before);
    const parent = dirname(target);
    const parentId = await identity(parent);
    const temp = join(parent, '.gemux-tmp-' + randomBytes(16).toString('hex'));
    if (after) await writeNew(temp, await this.storage.load(after), after.mode);
    try {
      step.staged = after ? await identity(temp) : undefined;
      await this.options.checkpoint?.({ point: reverse ? 'before_compensation' : 'before_write', path });
      step.state = reverse ? 'reversing' : 'writing';
      await this.storage.save(journal);
      await this.options.authorize?.();
      await this.guard.write(path, !before);
      if (await identity(parent) !== parentId) fail('FORBIDDEN_PATH');
      if (after && (await identity(temp) !== step.staged || !same(await inspect(temp), after))) {
        fail('CAS_CONFLICT');
      }
      if (before) {
        if (!same(await inspect(await this.guard.write(path)), before)) fail('CAS_CONFLICT');
        if (after) await rename(temp, target);
        else await unlink(target);
      } else {
        // link is the atomic no-replace operation. A racing creator keeps its version.
        await link(temp, await this.guard.write(path, true));
      }
      step.state = reverse ? 'reversed' : 'written';
      if (!before) await unlink(temp);
      await syncDirectory(parent);
      await this.options.checkpoint?.({ point: reverse ? 'after_compensation' : 'after_write', path });
      await this.storage.save(journal);
    } catch (error) {
      if (step.state === 'writing') step.state = 'planned';
      if (step.state === 'reversing') step.state = 'written';
      throw error;
    } finally {
      if (after && step.staged && await realpath(parent).catch(() => null) === parent &&
          await identity(parent).catch(() => null) === parentId &&
          await identity(temp).catch(() => null) === step.staged) {
        await unlink(temp).catch(() => {});
      }
    }
  }
}
