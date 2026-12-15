import { randomBytes, scrypt } from 'node:crypto'
import { constants } from 'node:fs'
import { open, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { problem } from '../config/schema.js'
import { matches } from '../mcp/auth.js'

export function nonce() {
  return randomBytes(32).toString('base64url')
}

export async function privateFile(path: string) {
  const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = await f.stat()
    if (!st.isFile() || st.nlink !== 1 || st.size > 65_536 ||
        (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o777) !== 0o600))) {
      throw problem('INVALID_CONSOLE_CREDENTIALS')
    }
    return await f.readFile()
  } finally { await f.close() }
}

// The parameter set is part of the v1 on-disk format. Bound memory and CPU
// independently of both the input and the contents of the credential file.
function derive(password: string, salt: string) {
  return new Promise<string>((resolve, reject) => {
    scrypt(password, Buffer.from(salt, 'base64url'), 32,
      { N: 32768, r: 8, p: 3, maxmem: 48 * 1024 * 1024 },
      (error, key) => error ? reject(error) : resolve(key.toString('base64url')))
  })
}

const initial = /^[a-zA-Z0-9_-]{43}$/
const hashed = /^scrypt-v1:([a-zA-Z0-9_-]{43}):([a-zA-Z0-9_-]{43})$/

export async function consoleAccount(dir: string) {
  const file = join(dir, 'console-login')
  try {
    await writeFile(file, nonce() + '\n', { flag: 'wx', mode: 0o600 })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  let record = (await privateFile(file)).toString().trim()
  if (!initial.test(record) && !hashed.test(record)) throw problem('INVALID_CONSOLE_CREDENTIALS')
  let updating = false
  let revision = 0
  return {
    get initial() { return initial.test(record) },
    get revision() { return revision },
    ownsSetup(code: unknown) {
      return initial.test(record) && typeof code === 'string' && matches(code, record)
    },
    async verify(password: unknown) {
      const parsed = hashed.exec(record)
      if (!parsed || typeof password !== 'string' || password.length > 256) return false
      return matches(await derive(password, parsed[1]), parsed[2])
    },
    async change(password: string, stillCurrent: () => boolean) {
      if (updating) return false
      updating = true
      const tmp = file + '.' + nonce() + '.tmp'
      try {
        const salt = nonce()
        const next = 'scrypt-v1:' + salt + ':' + await derive(password, salt)
        await writeFile(tmp, next + '\n', { flag: 'wx', mode: 0o600, flush: true })
        if ((await privateFile(file)).toString().trim() !== record || !stillCurrent()) return false
        await rename(tmp, file)
        record = next
        revision++
        return true
      } finally {
        updating = false
        await unlink(tmp).catch(() => {})
      }
    },
  }
}
