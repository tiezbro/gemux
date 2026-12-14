import { constants, type BigIntStats } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import type { z } from 'zod';

import type { PathGuard } from './path-guard.js';
import { redact, sha256 } from './redactor.js';

export function failure(code: string): never {
  throw Object.assign(new Error(code), { code });
}

export function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException)?.code;
}

export function validate<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) failure('INVALID_REQUEST');
  return parsed.data;
}

export type Source = { text: string; hash: string; size: number } | { error: string };

export function decode(bytes: Buffer): Source {
  if (bytes.includes(0)) return { error: 'BINARY' };
  const hash = sha256(bytes);
  try {
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return { text: redact(raw), hash, size: bytes.length };
  } catch {
    return { error: 'ENCODING' };
  }
}

export function stamp(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

export async function inspect(guard: PathGuard, path: string, followSymlinks = false) {
  if (redact(path) !== path) failure('FORBIDDEN_PATH');
  try {
    const target = await guard.read(path, { followSymlinks });
    const stat = await lstat(target, { bigint: true });
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1n)) failure('FORBIDDEN_PATH');
    return { target, stat, version: stamp(stat) };
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    failure('FORBIDDEN_PATH');
  }
}

export type Entry = Awaited<ReturnType<typeof inspect>>;

export async function readSource(entry: Entry, limit: number): Promise<Source> {
  if (!entry) return { error: 'ENOENT' };
  if (!entry.stat.isFile()) return { error: 'NOT_FILE' };
  if (entry.stat.size > limit) return { error: 'FILE_TOO_LARGE' };
  try {
    // A descriptor fixes the object for the read. Recheck its identity and version
    // and never allocate for growth after the size check.
    const handle = await open(entry.target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (stamp(await handle.stat({ bigint: true })) !== entry.version) failure('INCONSISTENT_READ');
      const bytes = Buffer.alloc(Number(entry.stat.size));
      for (let offset = 0; offset < bytes.length;) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
        if (!bytesRead) failure('INCONSISTENT_READ');
        offset += bytesRead;
      }
      if (stamp(await handle.stat({ bigint: true })) !== entry.version) failure('INCONSISTENT_READ');
      return decode(bytes);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (errorCode(error) === 'ELOOP') failure('FORBIDDEN_PATH');
    if (['INCONSISTENT_READ', 'ENOENT'].includes(errorCode(error) ?? '')) failure('INCONSISTENT_READ');
    return { error: 'READ_FAILED' };
  }
}

export async function consistent<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (errorCode(error) !== 'INCONSISTENT_READ') throw error;
    return read();
  }
}

export async function readBatch(guard: PathGuard, paths: string[], limit: number) {
  const entries = new Map<string, Entry>();
  const sources = new Map<string, Source>();
  for (const path of new Set(paths)) entries.set(path, await inspect(guard, path, true));
  for (const [path, entry] of entries) sources.set(path, await readSource(entry, limit));
  for (const [path, entry] of entries) {
    if ((await inspect(guard, path, true))?.version !== entry?.version) failure('INCONSISTENT_READ');
  }
  return sources;
}
