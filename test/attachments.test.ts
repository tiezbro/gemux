import { writeFileSync } from 'node:fs'
import { link, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, type TestContext } from 'vitest'
import { readAttachments } from '../src/browser/attachments.js'
import { PathGuard } from '../src/sandbox/path-guard.js'

const clean = (text: string) => text.replaceAll('host-credential', '<REDACTED:SECRET>')

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'attachments-'))
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'work')
  await mkdir(join(root, 'docs'), { recursive: true })
  const write = (path: string, value: string | Buffer) => writeFile(join(root, path), value)
  await write('local', 'private')
  const guard = new PathGuard(root, { extra_read_roots: [dir], protected_paths: [join(root, 'local')] })
  return { root, guard, write }
}

it('uploads only the requested basenames and completely sanitized UTF-8 buffers in order', async t => {
  const { guard, write } = await fixture(t)
  await write('docs/note.md', '测试\r\npassword=private\nhost-credential\n')
  await write('plain.txt', 'hello')
  const selected = await readAttachments(guard, ['plain.txt', 'docs/note.md'], clean)
  expect(selected).toEqual([
    { name: 'plain.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') },
    { name: 'note.md', mimeType: 'text/plain', buffer: Buffer.from('测试\r\npassword=<REDACTED:SECRET>\n<REDACTED:SECRET>\n') },
  ])
})

it('rejects the entire selection before returning any data on a denied or ambiguous member', async t => {
  const { root, guard, write } = await fixture(t)
  await write('first', 'allowed')
  await write('docs/note', 'hi')
  await write('../outside', 'outside worktree')
  await write('internal', 'do not export')
  await link(join(root, 'internal'), join(root, 'other'))
  await symlink('docs', join(root, 'alias'))
  await symlink('../outside', join(root, 'escape'))
  for (const name of ['.env.dev', 'gemux.yaml', '.gemux-trash', '.git', 'host-credential.txt']) {
    await write(name, 'private')
  }
  await write('docs/FIRST', 'collision')
  await write('invalid', Buffer.from([0xf8, 0xe0]))
  await write('binary', 'header\u0000content')
  await write('controls', '\u0001\u001f')
  for (const path of ['@0/outside', '../outside', 'alias/note', 'escape', 'internal', 'other', 'docs', 'missing',
    'local', '.env.dev', 'gemux.yaml', '.gemux-trash', '.git', 'host-credential.txt', 'first', 'docs/FIRST',
    'invalid', 'binary', 'controls']) {
    await expect(readAttachments(guard, ['first', path], clean), path)
      .rejects.toMatchObject({ code: 'ATTACHMENT_FORBIDDEN' })
  }
})

it('enforces eight files and an aggregate 8 MiB before reading and after redaction', async t => {
  const { root, guard, write } = await fixture(t)
  const names = Array.from({ length: 9 }, (_, i) => 'sample-' + i)
  for (const name of names) await write(name, 'OK')
  expect(await readAttachments(guard, names.slice(0, 8), clean)).toHaveLength(8)
  const limit = { code: 'ATTACHMENT_TOO_LARGE' }
  await expect(readAttachments(guard, names, clean)).rejects.toMatchObject(limit)
  const expand = (text: string) => text === 'OK' ? 'x'.repeat(4 * 1024 * 1024 + 1) : text
  await expect(readAttachments(guard, names.slice(0, 2), expand)).rejects.toMatchObject(limit)
  for (const name of names.slice(0, 2)) await truncate(join(root, name), 4 * 1024 * 1024 + 1)
  await expect(readAttachments(guard, names.slice(0, 2), clean)).rejects.toMatchObject(limit)
})

it('refuses a mixed batch if an earlier member changes even when both versions redact identically', async t => {
  const { root, guard, write } = await fixture(t)
  await write('first.txt', 'password=before')
  await write('second.txt', 'final')
  const scrub = (text: string) => {
    if (text === 'final') writeFileSync(join(root, 'first.txt'), 'password=second')
    return clean(text)
  }
  await expect(readAttachments(guard, ['first.txt', 'second.txt'], scrub))
    .rejects.toMatchObject({ code: 'ATTACHMENT_CHANGED' })
})
