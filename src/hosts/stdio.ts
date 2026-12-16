import { createHash, randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema, CancelledNotificationSchema, ErrorCode, ListToolsRequestSchema, McpError, type RequestId,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { load } from '../config/file.js'
import { inside } from '../config/paths.js'
import { problem, type Agent, type Config } from '../config/schema.js'
import { id, northInputs, type NorthInputs } from '../mcp/contracts.js'
import { outputs, outputSchema } from '../mcp/outputs.js'
import { publicResult, toolError } from '../mcp/results.js'
import { serverInfo } from '../mcp/server-info.js'
import { evidence } from './native.js'
import { createPiNorth, NorthRefusal } from './pi-client.js'
import { registerPi, type PiExtension } from './pi.js'
import { claimContext } from './stdio-hook.js'

interface HostConnection {
  configPath: string
  envFile?: string
  agent: string
}

async function connect(options: HostConnection, adapter: 'stdio' | 'pi', testLoopbackUrl?: string) {
  const { config } = await load(resolve(options.configPath), { envFile: options.envFile })
  const agent = config.upstream_agents.find(a => a.id === options.agent)
  if (!agent?.enabled || agent.type !== 'native' || agent.adapter !== adapter) throw problem('INVALID_AGENT')
  return { config, agent, ...createPiNorth({ agent: agent.id, token: agent.token, testLoopbackUrl }) }
}

/** User-level Pi loader. Pass file references only. Never emit credentials into the extension. */
export async function installPiHost(pi: PiExtension, options: HostConnection) {
  const { agent, north, setArchived } = await connect(options, 'pi')
  const autoEnabled = agent.id === 'omp' && pi.onUserInput ? async () => {
    const { config } = await load(resolve(options.configPath), { envFile: options.envFile })
    const active = config.upstream_agents.find(item => item.id === agent.id)
    return config.server.enabled && !config.server.pause_new && config.server.delegation !== 'off' &&
      !!active?.enabled && !active.pause_new && (active.policy_source === 'host' || config.server.delegation === 'auto') &&
      active.type === 'native' && active.adapter === 'pi' && active.token === agent.token && active.delegation === 'auto'
  } : undefined
  registerPi(pi, { agent: agent.id, north: { north, setArchived }, allowAuto: agent.delegation === 'auto', autoEnabled })
}

const descriptions: Record<keyof NorthInputs, string> = {
  delegate_turn: 'Delegate work in this caller’s directory. Continue with the same delegation_id for resume, answer, takeover or finish_handoff. Never restart a task after a lost response.',
  cross_review: 'Request a separate read-only review of selected paths, changes or an original delegation.',
  reset_session: 'Rotate the current binding after earlier work drains. Keep operation_id stable across retries.',
}
const reserved = ['session_id', 'workspace', 'receipt_sha256', 'displayed']
const tools = Object.entries(northInputs).map(([key, schema]) => {
  const name = key as keyof NorthInputs
  const inputSchema = { ...z.toJSONSchema(schema), type: 'object' as const }
  for (const field of reserved) delete inputSchema.properties?.[field]
  const action = inputSchema.properties?.action
  if (typeof action === 'object' && action.enum) action.enum = action.enum.filter(value => value !== 'acknowledge')
  return { name, description: descriptions[name], inputSchema, outputSchema: outputSchema(name) }
})

const hash = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const launcher = evidence.omit({ agent: true, delegation_id: true })
const codexCall = z.object({
  threadId: id, callId: z.string().min(1).max(512).optional(),
  'x-codex-turn-metadata': z.object({
    thread_id: id.optional(), parent_thread_id: id.optional(), forked_from_thread_id: id.optional(),
    sandbox_mode: z.string().optional(), subagent_kind: z.string().optional(),
  }).optional(),
})

function codexEvidence(agent: Agent, cwd: string, metadata: unknown) {
  const parsed = codexCall.safeParse(metadata)
  if (!parsed.success) throw problem('HOST_CONTEXT_REQUIRED')
  const { threadId, callId, 'x-codex-turn-metadata': turn } = parsed.data
  if ((turn?.thread_id && turn.thread_id !== threadId) || turn?.parent_thread_id === threadId ||
      (turn?.subagent_kind && !turn.parent_thread_id)) throw problem('HOST_CONTEXT_INVALID')
  const parent = turn?.parent_thread_id && hash('codex', turn.parent_thread_id)
  // Native MCP tool calls are model-triggered. Missing sandbox metadata
  // cannot turn a read-only client into a writer.
  const write = turn?.sandbox_mode === 'danger-full-access' || turn?.sandbox_mode === 'workspace-write'
  const modes = agent.modes.filter(mode => mode === 'readonly' || write)
  if (!modes.length) throw problem('ROUTE_DENIED')
  return {
    context: {
      cwd, caller: hash('codex', threadId), session_id: threadId, parent, controller: parent,
      trigger: 'auto' as const, branch_id: turn?.forked_from_thread_id, modes,
    },
    callId,
  }
}

async function hostEvidence(agent: Agent, cwd: string, raw: string | undefined, metadata: unknown, task?: string) {
  if (process.env.GEMUX_HOST === 'codex') return codexEvidence(agent, cwd, metadata)
  if (process.env.GEMUX_HOST === 'claude') {
    const { CLAUDE_CODE_SESSION_ID: launch, CLAUDE_PROJECT_DIR: root } = process.env
    if (!task || !id.safeParse(launch).success || !root || !isAbsolute(root)) throw problem('HOST_CONTEXT_REQUIRED')
    if (!inside(await realpath(root), cwd) || !agent.modes.includes('readonly')) throw problem('ROUTE_DENIED')
    // A stdio child keeps its original environment across /clear. Do not join
    // new delegations merely because the launching session ID stayed the same.
    const context = launcher.parse({
      caller: hash('claude', launch), session_id: hash('isolated', launch, task),
      cwd, trigger: 'auto', modes: ['readonly'],
    })
    return { context, callId: undefined }
  }
  if (!raw || raw.length > 8192) throw problem('HOST_CONTEXT_REQUIRED')
  try {
    const context = launcher.parse(JSON.parse(raw))
    const modes = agent.modes.filter(mode => context.modes.includes(mode))
    if (!modes.length || (context.parent && (!context.controller || context.caller === context.parent))) throw Error()
    return { context: { ...context, modes }, callId: undefined }
  } catch {
    throw problem('HOST_CONTEXT_INVALID')
  }
}

function response(config: Config, result: unknown, isError: boolean) {
  const structuredContent = publicResult(result, config)
  return { isError, structuredContent, content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }] }
}

/** A dedicated local stdio process, never a public HTTP listener.
 * Its launcher supplies the caller. Tool parameters may describe work only. */
export async function runStdioHost(options: HostConnection & { testLoopbackUrl?: string }) {
  const { config, agent, north } = await connect(options, 'stdio', options.testLoopbackUrl)
  const raw = process.env.GEMUX_HOST_CONTEXT
  delete process.env.GEMUX_HOST_CONTEXT
  const host = process.env.GEMUX_HOST
  const hooked = (host === 'claude' || host === 'antigravity') && process.env.GEMUX_HOOK_REQUIRED === '1'
  const catalog = hooked ? tools.map(tool => ({
    ...tool, inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties,
      gemux_context: { type: 'string', description: 'Reserved for the local PreToolUse hook. Omit this field.' },
    } },
  })) : tools
  const cwd = await realpath(process.cwd())
  const original = await stat(cwd, { bigint: true })
  const server = new Server(serverInfo('gemux'), { capabilities: { tools: {} } })
  let initialized = false
  server.oninitialized = () => { initialized = true }
  function checkReady() {
    if (!initialized) throw new McpError(ErrorCode.InvalidRequest, 'Initialization incomplete')
  }
  async function checkDirectory(expected: string, signal: AbortSignal, before = hooked ? undefined : original) {
    const current = await stat(expected, { bigint: true })
    if (signal.aborted || !current.isDirectory() || (before && (current.dev !== before.dev || current.ino !== before.ino)) ||
        await realpath(expected) !== (hooked ? expected : cwd)) throw problem('ROUTE_CHANGED')
    if (server.getClientCapabilities()?.roots) {
      const { roots } = await server.listRoots(undefined, { signal, timeout: 5_000 })
      const paths = await Promise.all(roots.map(root => realpath(fileURLToPath(root.uri))))
      if (paths.filter(root => inside(root, expected)).length !== 1) throw problem('ROUTE_DENIED')
    }
    return current
  }
  server.setRequestHandler(ListToolsRequestSchema, () => {
    checkReady()
    return { tools: catalog }
  })
  // The SDK aborts every request signal on EOF. Only explicit cancellation of
  // a particular stdio request may cancel work already handed to the daemon.
  const calls = new Map<RequestId, AbortController>()
  server.setNotificationHandler(CancelledNotificationSchema, ({ params }) => {
    if (params.requestId !== undefined) calls.get(params.requestId)?.abort()
  })
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal: connection, requestId }) => {
    checkReady()
    if (!Object.hasOwn(northInputs, params.name)) throw new McpError(ErrorCode.InvalidParams, 'Unknown tool')
    const name = params.name as keyof NorthInputs
    const fields = { ...params.arguments }
    const reference = fields.gemux_context
    if (hooked) delete fields.gemux_context
    const input = northInputs[name].safeParse(fields)
    if (!input.success || reserved.some(key => Object.hasOwn(input.data, key)) ||
        ('action' in input.data && input.data.action === 'acknowledge')) {
      throw new McpError(ErrorCode.InvalidParams, 'Invalid tool arguments')
    }
    let delegation_id: string | undefined
    let forwarded = false
    const cancellation = new AbortController()
    if (calls.has(requestId)) throw new McpError(ErrorCode.InvalidRequest, 'Duplicate request ID')
    calls.set(requestId, cancellation)
    const signal = AbortSignal.any([connection, cancellation.signal])
    try {
      const args = input.data
      const supplied = 'delegation_id' in args ? args.delegation_id : undefined
      const task = name === 'reset_session' ? undefined : supplied ?? randomUUID()
      const { context, callId } = hooked ? await claimContext(config, agent, host, name, fields, reference)
        : await hostEvidence(agent, cwd, raw, params._meta, task)
      const location = await checkDirectory(context.cwd, signal)
      if ('mode' in args && args.mode && !context.modes.includes(args.mode)) throw problem('ROUTE_DENIED')
      if (name !== 'reset_session') {
        const request = args as NorthInputs['delegate_turn']
        if (request.action && request.action !== 'start' && !request.delegation_id) throw problem('INVALID_REQUEST')
        delegation_id = supplied ?? (callId ? hash(agent.id, context.caller, context.session_id, context.cwd, name, callId) : task)
        request.delegation_id = delegation_id
      }
      const actor = { ...context, agent: agent.id, delegation_id }
      if (signal.aborted) throw problem('CANCELLED')
      forwarded = true
      const result = await north(actor, name, args, cancellation.signal)
      await checkDirectory(context.cwd, signal, location)
      const checked = outputs[name].safeParse(result)
      if (!checked.success || (delegation_id && checked.data.delegation_id !== delegation_id)) throw problem('INVALID_RESULT')
      return response(config, checked.data, false)
    } catch (error) {
      const detail = error instanceof NorthRefusal ? error.result : toolError(error)
      return response(config, forwarded ? { ...detail, delegation_id }
        : { ...detail, started: false, committed: false, next_action: 'none' }, true)
    } finally {
      calls.delete(requestId)
    }
  })
  await server.connect(new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 16 * 1024 * 1024 }))
  process.stdin.once('end', () => { void server.close() })
}
