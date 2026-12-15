import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { inside } from '../config/paths.js'
import { problem } from '../config/schema.js'
import type { HostName } from './onboard.js'

export const digest = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex')

// Only fixed, user-level paths beneath a canonical home. Never follow a link
// through a profile, extension directory, backup directory or destination.
export async function directory(home: string, target: string, create = false) {
  if (!inside(home, target)) throw problem('UNSAFE_HOST_PATH')
  let current = home
  for (const part of relative(home, target).split(sep).filter(Boolean)) {
    current = join(current, part)
    if (create) await mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
    const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!info) return false
    if (!info.isDirectory() || (info.mode & 0o022) || info.uid !== process.getuid?.()) {
      throw problem('UNSAFE_HOST_PATH')
    }
  }
  return true
}

export async function readHost(home: string, path: string, backup = false): Promise<string | null> {
  if (!await directory(home, dirname(path))) return null
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw problem('UNSAFE_HOST_PATH')
    })
  if (!file) return null
  try {
    const info = await file.stat()
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() ||
        (info.mode & (backup ? 0o077 : 0o022)) || info.size > (backup ? 100 : 16) * 1024 * 1024) {
      throw problem('UNSAFE_HOST_PATH')
    }
    return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(await file.readFile())
  } finally { await file.close() }
}

export async function writeNew(path: string, value: string) {
  const file = await open(path, 'wx', 0o600)
  try {
    await file.writeFile(value)
    await file.sync()
  } finally { await file.close() }
}

export const backupDirectory = (home: string) => join(home, '.gemux', 'host-backups')
const backupName = /^(\d{13})-([a-f0-9]{24})-([A-Za-z0-9][A-Za-z0-9_.-]{0,127})-([a-f0-9]{64})$/

export async function listHostBackups(home: string, host: HostName) {
  const dir = backupDirectory(home)
  if (!await directory(home, dir)) return []
  const result: { id: string, time: number, agent: string }[] = []
  for (const file of await readdir(dir, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.startsWith(host + '-')) continue
    const id = file.name.slice(host.length + 1)
    const match = backupName.exec(id)
    if (match) result.push({ id, time: Number(match[1]), agent: match[3] })
  }
  return result.sort((a, b) => b.time - a.time).slice(0, 50)
}

type Sources = (string | null)[]

export async function previousHost(home: string, host: HostName, agent: string, id: string, current: Sources) {
  const parsed = backupName.exec(id)
  if (parsed?.[3] !== agent) throw problem('NOT_FOUND')
  const record = await readHost(home, join(backupDirectory(home), host + '-' + id), true)
  if (!record || digest([host, agent, record]) !== parsed[4]) throw problem('BACKUP_CHANGED')
  const { before, after } = JSON.parse(record)
  if (after !== digest(current)) throw problem('CONFIG_CONFLICT')
  if (!Array.isArray(before) || before.length !== current.length ||
      before.some(item => item !== null && typeof item !== 'string')) throw problem('BACKUP_CHANGED')
  return before as Sources
}

async function replace(home: string, path: string, before: string | null, next: string | null) {
  const temporary = join(dirname(path), '.gemux-' + randomUUID() + '.tmp')
  try {
    if (next !== null) {
      await writeNew(temporary, next)
      if (await readHost(home, temporary) !== next) throw problem('CONFIG_WRITE_FAILED')
    }
    if (await readHost(home, path) !== before) throw problem('CONFIG_CONFLICT')
    if (next === null) await unlink(path)
    else if (before === null) await link(temporary, path)
    else await rename(temporary, path)
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

export async function writeHost(
  home: string, host: HostName, agent: string, paths: string[], before: Sources, next: Sources,
) {
  const dir = backupDirectory(home)
  for (const path of paths) await directory(home, dirname(path), true)
  await directory(home, dir, true)
  const lock = join(dir, host + '.lock')
  const lease = await open(lock, 'wx', 0o600).catch(() => { throw problem('CONFIG_CONFLICT') })
  const written: number[] = []
  try {
    for (const [i, path] of paths.entries()) {
      if (await readHost(home, path) !== before[i]) throw problem('CONFIG_CONFLICT')
    }
    const record = JSON.stringify({ before, after: digest(next) })
    const id = [Date.now(), randomUUID().replaceAll('-', '').slice(0, 24), agent, digest([host, agent, record])].join('-')
    const backup = join(dir, host + '-' + id)
    await writeNew(backup, record)
    if (await readHost(home, backup, true) !== record) throw problem('CONFIG_WRITE_FAILED')
    for (const [i, path] of paths.entries()) {
      if (next[i] === before[i]) continue
      await replace(home, path, before[i], next[i])
      written.push(i)
    }
    for (const [i, path] of paths.entries()) {
      if (await readHost(home, path) !== next[i]) throw problem('CONFIG_WRITE_FAILED')
    }
    return id
  } catch (error) {
    // Different directories cannot be renamed as one transaction. Revert our
    // own unchanged writes only, and preserve any competing user edit.
    const restored = await Promise.allSettled(written.map(i => replace(home, paths[i], next[i], before[i])))
    if (restored.some(item => item.status === 'rejected')) throw problem('HOST_PARTIAL_WRITE')
    throw error
  } finally {
    await lease.close()
    await unlink(lock)
  }
}
