// Hermes owns its identity. Only this host-side process handles the gemux credential.
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { parse as parseEnv } from 'dotenv'
import { parse as parseYaml } from 'yaml'
import { createPiNorth } from '../../dist/index.js'

async function secretFile(path, blocked) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw Error()
  const f = await open(path, constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDONLY)
  try {
    const st = await f.stat()
    if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid() || (st.mode & blocked) ||
        st.size > 1024 * 1024) throw Error()
    return await f.readFile('utf8')
  } finally { await f.close() }
}

async function invoke({ actor, request, configPath, envFile }) {
  const cfg = parseYaml(await secretFile(configPath, 0o022))
  const grant = cfg.upstream_agents.find(a => a.id === actor.agent)
  if (grant?.type !== 'native' || grant.adapter !== 'stdio' || grant.enabled === false ||
      grant.id !== 'hermes' || actor.delegation_id !== request.delegation_id ||
      !['manual', 'auto'].includes(actor.trigger)) throw Error()
  if (actor.trigger === 'auto' && !request.action && grant.delegation !== 'auto') throw Error()
  const key = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(grant.token)?.[1]
  if (!key) throw Error()
  const token = parseEnv(await secretFile(envFile, 0o077))[key]
  if (!token) throw Error()
  const client = createPiNorth({ agent: grant.id, token })
  if (request.action === 'archive' || request.action === 'unarchive') {
    await client.setArchived(actor, request.delegation_id, request.action === 'archive')
    return { delegation_id: request.delegation_id, status: request.action + 'd' }
  }
  return client.north(actor, 'delegate_turn', request)
}

try {
  let input = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    input += chunk
    if (input.length > 1024 * 1024) throw Error()
  }
  const reply = await invoke(JSON.parse(input))
  process.stdout.write(JSON.stringify(reply))
} catch (e) {
  const code = e?.result?.code ?? e?.code
  process.stdout.write(JSON.stringify({ status: 'failed', error: {
    code: typeof code === 'string' && /^[A-Z][A-Z_0-9]{0,63}$/.test(code) ? code : 'HOST_TRANSPORT',
  } }))
}
