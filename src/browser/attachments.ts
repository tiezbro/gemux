import { basename } from 'node:path'
import type { PathGuard } from '../sandbox/path-guard.js'
import { failure, inspect, readSource } from '../sandbox/read-source.js'
import { hasPlaceholder, redact } from '../sandbox/redactor.js'

const budget = 8 * 1024 * 1024
const deny = (): never => failure('ATTACHMENT_FORBIDDEN')
const changed = (): never => failure('ATTACHMENT_CHANGED')

function sanitize(text: string, clean: (text: string) => string) {
  try {
    return clean(text)
  } catch {
    return deny()
  }
}

/** Browser uploads take in-memory copies only. Never give a page a local path to reopen. */
export async function readAttachments(
  guard: PathGuard, paths: readonly string[], clean: (text: string) => string,
): Promise<{ name: string; mimeType: string; buffer: Buffer }[]> {
  if (paths.length > 8) failure('ATTACHMENT_TOO_LARGE')
  const selected = []
  let bytes = 0n
  const names = new Set<string>()
  for (const path of [...paths]) {
    const name = basename(path)
    const key = name.normalize('NFKC').toLowerCase()
    if (/^@\d+(\/|$)/.test(path) || hasPlaceholder(path) || sanitize(path, clean) !== path ||
        sanitize(name, clean) !== name || redact(name) !== name || names.has(key) ||
        /[/\\\u202a-\u202e\u2066-\u2069]|[. ]$/u.test(key)) deny()
    names.add(key)
    const entry = await inspect(guard, path).catch(deny)
    if (!entry?.stat.isFile()) return deny()
    bytes += entry.stat.size
    if (bytes > budget) failure('ATTACHMENT_TOO_LARGE')
    selected.push({ path, name, entry })
  }

  const result = []
  const hashes: string[] = []
  let remaining = budget
  for (const { name, entry } of selected) {
    const source = await readSource(entry, budget).catch(changed)
    if ('error' in source) return deny()
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(source.text)) deny()
    hashes.push(source.hash)
    const body = sanitize(source.text, clean)
    remaining -= Buffer.byteLength(body)
    if (remaining < 0) failure('ATTACHMENT_TOO_LARGE')
    result.push({ name, mimeType: 'text/plain', buffer: Buffer.from(body) })
  }

  // A previously sanitized file could have changed while we were loading a later one.
  // Check the complete selection against the raw bytes, never against redacted text.
  for (const [index, { path, entry }] of selected.entries()) {
    const current = await inspect(guard, path).catch(changed)
    if (current?.version !== entry.version) changed()
    const source = await readSource(current, budget).catch(changed)
    if ('error' in source || source.hash !== hashes[index]) changed()
  }
  return result
}
