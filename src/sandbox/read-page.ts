import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import type { PathGuard } from './path-guard.js';
import { failure } from './read-source.js';
import { placeholderPattern, sha256 } from './redactor.js';

const key = randomBytes(32);
const scopes = new WeakMap<PathGuard, string>();

export function scopeId(guard: PathGuard, scope?: string) {
  if (!scope) {
    scope = scopes.get(guard) ?? randomBytes(16).toString('hex');
    scopes.set(guard, scope);
  }
  return sha256(JSON.stringify([guard.root, scope]));
}

export function cost(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value));
}

// Limit the already-redacted text. Only split an oversized first line, treating
// each code point, CRLF and redaction marker as an indivisible unit.
export function prefix(text: string, bytes: number) {
  if (bytes <= 0) return '';
  let lower = 0, upper = Math.min(text.length, bytes);
  if (cost(text.slice(0, upper)) <= bytes + 2) lower = upper;
  while (lower < upper) {
    const middle = Math.ceil((lower + upper) / 2);
    if (cost(text.slice(0, middle)) <= bytes + 2) lower = middle;
    else upper = middle - 1;
  }
  if (lower === text.length) return text;
  const line = text.lastIndexOf('\n', lower - 1);
  if (line >= 0 && line < lower) return text.slice(0, line + 1);
  if (/[\uD800-\uDBFF]/.test(text.charAt(lower - 1)) ||
      (text[lower - 1] === '\r' && text[lower] === '\n')) lower--;
  for (const match of text.matchAll(placeholderPattern())) {
    if (match.index >= lower) break;
    if (match.index + match[0].length > lower) lower = match.index;
  }
  return text.slice(0, lower);
}

export interface Position {
  index: number;
  offset: number;
  line: number;
}

export function staleCursor(reread: string[]): never {
  throw Object.assign(new Error('STALE_CURSOR'), { code: 'STALE_CURSOR', reread, details: { reread } });
}

/** A continuation conveys only a position. New calls recheck authority and versions. */
export class ReadPage {
  private readonly binding: string;
  private remaining: number;
  private count = 0;
  readonly start: Position;

  constructor(limit: number, scope: string, query: unknown, version: unknown,
      cursor: string | undefined, reread: string[]) {
    this.remaining = limit - 256; // page metadata including the signed continuation
    this.binding = sha256(JSON.stringify([scope, query, version]));
    this.start = { index: 0, offset: 0, line: 0 };
    if (!cursor) return;
    const [position, signature] = cursor.split('.');
    const expected = this.sign(position);
    if (signature?.length !== expected.length || cursor !== position + '.' + signature ||
        !/^[a-zA-Z0-9_-]+$/.test(signature) ||
        !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
      staleCursor(reread);
    }
    this.start = JSON.parse(Buffer.from(position, 'base64url').toString());
  }

  private sign(position: string) {
    return createHmac('sha256', key).update(this.binding).update(position).digest('base64url');
  }

  take(item: unknown) {
    const size = cost(item) + 1;
    if (size > this.remaining) return false;
    this.remaining -= size;
    this.count++;
    return true;
  }

  fragment(text: string, metadata: unknown) {
    const room = this.remaining - cost(metadata) - 64;
    if (this.count && (room <= 0 || text.length > room || cost(text) > room)) return '';
    return prefix(text, room);
  }

  more(index: number, offset = 0, line = 0, reason = 'OUTPUT_LIMIT') {
    if (!this.count) failure('OUTPUT_TOO_SMALL');
    const value: Position = { index, offset, line };
    const position = Buffer.from(JSON.stringify(value)).toString('base64url');
    return { cursor: position + '.' + this.sign(position), reason, incomplete: true };
  }
}
