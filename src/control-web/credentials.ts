import { createHmac, randomBytes, scrypt } from 'node:crypto'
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

function approvalProof(secret: string, setupId: string) {
  return createHmac('sha256', secret).update('gemux-console-setup-v1\n' + setupId).digest('hex')
}

/** Approve one browser from the service account without exposing its bootstrap secret. */
export async function approveSetup(dir: string, setupId: string, port = 8788) {
  if (!/^[a-f0-9]{24}$/.test(setupId)) throw problem('INVALID_SETUP_ID')
  const secret = (await privateFile(join(dir,'console-login'))).toString().trim()
  if (!initial.test(secret)) throw problem('ALREADY_INITIALIZED')
  const origin = 'http://127.0.0.1:' + port
  const response = await fetch(origin + '/console-api/login', {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(5000),
    headers:{ origin, 'content-type':'application/json' },
    body:JSON.stringify({action:'approve-setup', setupId, proof:approvalProof(secret,setupId)}),
  })
  if (!response.ok || (await response.json()).approved !== true) throw problem('SETUP_NOT_APPROVED')
}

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
    acceptsProof(id: string, proof: unknown) {
      return initial.test(record) && /^[a-f0-9]{24}$/.test(id) &&
        typeof proof === 'string' && matches(proof, approvalProof(record,id))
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
