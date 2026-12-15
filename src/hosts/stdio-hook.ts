import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { lstat, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import { load } from '../config/file.js'
import { inside } from '../config/paths.js'
import { problem, type Agent, type Config } from '../config/schema.js'
import { signature } from '../core/delivery.js'
import { id, northInputs } from '../mcp/contracts.js'
import { evidence } from './native.js'
import { directory, readHost, writeNew } from './onboard-files.js'

const lifetime = 300_000
const reference = /^[a-f0-9]{32}$/
const nonce = () => randomBytes(16).toString('hex')
const context = evidence.omit({ agent: true, delegation_id: true })
const payload = z.strictObject({
  context, callId: z.string(), created: z.int(), request: z.string(),
})
const absolute = z.string().max(4096).refine(isAbsolute)
const claude = z.object({
  hook_event_name: z.literal('PreToolUse'), session_id: id, cwd: absolute,
  tool_name: z.string(), tool_use_id: z.string().min(1), tool_input: z.record(z.string(), z.unknown()),
  permission_mode: z.string(), agent_id: id.optional(), agent_type: z.string().optional(),
  mcp_server: z.object({ name: z.literal('gemux'), source: z.literal('user') }),
})
const antigravity = z.object({
  hookEventName: z.literal('PreToolUse'), conversationId: id, rootConversationId: id,
  cwd: absolute, workspacePaths: z.array(absolute).min(1),
  toolCall: z.object({ id: z.string().min(1), name: z.string(), args: z.record(z.string(), z.unknown()) }),
})

async function parseEvent(host: string, event: unknown, agent: Agent, explicit: boolean) {
  if (host === 'claude') {
    const data = claude.parse(event)
    const { session_id, agent_id, permission_mode } = data
    const parent = agent_id ? signature(['claude', session_id]) : undefined
    const full = permission_mode === 'bypassPermissions'
    const edit = full || permission_mode === 'acceptEdits'
    const modes = agent.modes.filter(mode => mode === 'readonly' ||
      (!agent_id && !data.agent_type && (mode === 'patch' ? edit : full)))
    return {
      name: data.tool_name.replace(/^mcp__gemux__/, ''), args: data.tool_input, call: data.tool_use_id,
      actor: context.parse({
        caller: signature(['claude', session_id, ...(agent_id ? [agent_id] : [])]), parent, controller: parent,
        session_id, cwd: await realpath(data.cwd), trigger: 'auto', modes,
      }),
    }
  }
  const data = antigravity.parse(event)
  const cwd = await realpath(data.cwd)
  const roots = await Promise.all(data.workspacePaths.map(path => realpath(path)))
  if (roots.filter(root => inside(root, cwd)).length !== 1) throw problem('ROUTE_DENIED')
  const { conversationId, rootConversationId } = data
  const child = conversationId !== rootConversationId
  // Antigravity does not send the current native tool inventory. Only an
  // explicit host grant can enable effects, never an inherited schema default.
  const modes = agent.modes.filter(mode => mode === 'readonly' || (explicit && !child))
  return {
    name: data.toolCall.name.replace(/^mcp_gemux_/, ''), args: data.toolCall.args, call: data.toolCall.id,
    actor: context.parse({
      cwd, caller: signature(['agy', conversationId]), session_id: conversationId, trigger: 'auto', modes,
      controller: child ? signature(['agy', rootConversationId]) : undefined,
    }),
  }
}

async function storage(config: Config, agent: string, create = false) {
  const home = await realpath(homedir())
  const dir = join(home, '.gemux', 'host-context', signature(agent))
  if (Object.values(config.workspaces).some(w => inside(w.root, dir)) || !await directory(home, dir, create)) {
    throw problem('UNSAFE_HOST_PATH')
  }
  return { home, dir }
}

function authenticate(agent: Agent, key: string, data: unknown) {
  return createHmac('sha256', agent.token).update(JSON.stringify(['gemux-host-v1', agent.id, key, data])).digest()
}

/** Bind a single call to the native event before the ordinary host approval.
 * No prompt, approval, token or tool output is written to the rendezvous file. */
async function issue(options: HookOptions, event: unknown) {
  const { host, configPath, envFile } = options
  const { document, config } = await load(resolve(configPath), { envFile })
  const index = config.upstream_agents.findIndex(a => a.id === options.agent)
  const agent = config.upstream_agents[index]
  if (agent?.type !== 'native' || !agent.enabled || agent.adapter !== 'stdio') throw problem('INVALID_AGENT')
  const { name, args, call, actor } = await parseEvent(host, event, agent, document.hasIn(['upstream_agents', index, 'modes']))
  if (!Object.hasOwn(northInputs, name) || !northInputs[name as keyof typeof northInputs].safeParse(args).success) {
    throw problem('INVALID_REQUEST')
  }
  const { dir } = await storage(config, agent.id, true)
  const key = nonce()
  const data = { context: actor, callId: signature([host, call]), created: Date.now(), request: signature([host, name, args]) }
  // A user may decline the original host's prompt. Expire those unused records.
  for (const file of await readdir(dir, { withFileTypes: true })) {
    if (!file.isFile() || !reference.test(file.name)) continue
    const path = join(dir, file.name)
    const info = await lstat(path).catch(() => undefined)
    if (info?.isFile() && info.mtimeMs + lifetime < Date.now()) await unlink(path).catch(() => {})
  }
  await writeNew(join(dir, key), JSON.stringify({ data, mac: authenticate(agent, key, data).toString('hex') }))
  const extra = { gemux_context: key }
  return host === 'claude'
    ? { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...args, ...extra } } }
    : { overwrite: extra }
}

interface HookOptions { host: string, agent: string, configPath: string, envFile?: string }

export async function runHostHook(options: HookOptions) {
  const { host } = options
  if (host !== 'claude' && host !== 'antigravity') throw problem('INVALID_REQUEST')
  try {
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const chunk of process.stdin) {
      bytes += chunk.length
      if (bytes > 16 * 1024 * 1024) throw problem('INVALID_REQUEST')
      chunks.push(chunk)
    }
    const event = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const name = host === 'claude' ? event.tool_name : event.toolCall?.name
    const prefix = host === 'claude' ? 'mcp__gemux__' : 'mcp_gemux_'
    const target = Object.keys(northInputs).some(tool => name === prefix + tool)
    console.log(JSON.stringify(target ? await issue(options, event) : {}))
  } catch {
    const reason = 'gemux: HOST_CONTEXT_INVALID'
    console.log(JSON.stringify(host === 'claude' ? {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
    } : { decision: 'deny', reason }))
  }
}

export async function claimContext(
  config: Config, agent: Agent, host: string, name: string, args: unknown, key: unknown,
) {
  if (typeof key !== 'string' || !reference.test(key)) throw problem('HOST_CONTEXT_REQUIRED')
  try {
    const { home, dir } = await storage(config, agent.id)
    const claimed = join(dir, nonce() + '.claim')
    await rename(join(dir, key), claimed)
    try {
      const { data, mac } = JSON.parse((await readHost(home, claimed, true))!)
      if (typeof mac !== 'string' || !/^[0-9a-f]{64}$/.test(mac) ||
          !timingSafeEqual(authenticate(agent, key, data), Buffer.from(mac, 'hex'))) throw Error()
      const result = payload.parse(data)
      const age = Date.now() - result.created
      if (age < 0 || age > lifetime || result.request !== signature([host, name, args])) throw Error()
      return result
    } finally { await unlink(claimed) }
  } catch { throw problem('HOST_CONTEXT_INVALID') }
}
