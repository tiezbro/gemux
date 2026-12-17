import { isAbsolute } from 'node:path'
import { serverInfo } from './server-info.js'
import { outputs, outputSchema } from './outputs.js'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport as Transport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import {
  CallToolRequestSchema, CancelledNotificationSchema, ErrorCode, ListToolsRequestSchema,
  McpError, type RequestId, SUPPORTED_PROTOCOL_VERSIONS,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import type { IncomingMessage } from 'node:http'
import type { Config } from '../config/schema.js'
import { publicResult, toolError } from './results.js'
import { readFrame } from './frame.js'
import { northInputs, southInputs, type Actor, type NorthInputs, type SouthInputs, type ToolHost } from './contracts.js'

type Plane = 'north' | 'south'
export type NativeCall = <N extends keyof SouthInputs>(name: N, input: SouthInputs[N], signal: AbortSignal) => Promise<unknown>

const descriptions: Record<keyof typeof northInputs | keyof typeof southInputs, string> = {
  delegate_turn: 'Start one task in the authenticated worktree. Use resume, answer or finish_handoff with the original delegation_id to continue it.',
  cross_review: 'Request an independent read-only review of a delegation, file range or Git change. Specify a scope and optional focus notes.',
  reset_session: 'Rotate the current conversation after earlier work drains. Keep the operation_id stable for retries.',
  claim_turn: 'Claim the assigned turn_id to obtain its task, plan and permissions. Use snapshot to inspect approved context.',
  code_search: 'Find text or regular expression matches in authorized files. Continue with the returned cursor and identical filters.',
  code_outline: 'List source symbols and line ranges. Check coverage before relying on an incomplete outline.',
  batch_read: 'Read up to ten file ranges. Reuse the returned raw-byte sha256 fingerprint for edits. Never copy a redaction marker into a file.',
  git_diff: 'Inspect the working tree, index, a base revision or changes recorded by this turn. Follow cursors to check coverage.',
  safe_patch: 'Apply exact edits for an approved plan step. Supply expected_sha256 for existing files or explicitly create new ones. Reread after a conflict.',
  rollback_turn: 'Restore a snapshot or the current turn without overwriting unrecognized edits. Reuse operation_id only for an identical retry.',
  scoped_exec: 'Run one permitted preset with an optional approved target. This does not replace mandatory checks.',
  submit_turn: 'Submit a plan before editing, verify after changes, repair reported failures, then deliver the final body. Use clarify for a question or handoff for a one-way transfer. After fixed checks, hand off unfinished acceptance steps in notes, one per line. Give each action its own operation_id.',
}

function tools(schemas: Record<string, z.ZodObject>) {
  return Object.entries(schemas).map(([name, schema]) => ({
    name, description: descriptions[name as keyof typeof descriptions],
    outputSchema: outputSchema(name as keyof typeof outputs),
    inputSchema: { ...z.toJSONSchema(schema), type: 'object' as const },
  }))
}

async function call<T extends Record<string, z.ZodObject>>(
  schemas: T, name: string, args: unknown, config: () => Config, token: string,
  invoke: (key: keyof T, input: z.infer<T[keyof T]>) => Promise<unknown>,
) {
  if (!Object.hasOwn(schemas, name)) throw new McpError(ErrorCode.InvalidParams, 'Unknown tool')
  const parsed = schemas[name as keyof T].safeParse(args ?? {})
  if (!parsed.success) throw new McpError(ErrorCode.InvalidParams, 'Invalid tool arguments')
  let output: unknown
  let isError = false
  try {
    const raw = await invoke(name, parsed.data)
    const checked = outputs[name as keyof typeof outputs].safeParse(raw)
    if (!checked.success) throw Object.assign(new Error(), { code: 'INVALID_RESULT' })
    output = checked.data
  } catch (error) {
    isError = true
    output = toolError(error)
  }
  const structuredContent = publicResult(output, config(), token)
  return { isError, content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }], structuredContent }
}

const catalogs = { north: tools(northInputs), south: tools(southInputs) }

/** Each MCP session owns its SDK server, request IDs and cancellation signals. */
export class Sessions {
  private readonly shutdown = new AbortController()
  private readonly sessions = new Map<string, {
    owner: Buffer; transport: Transport; touched: number; running: () => boolean
  }>()
  constructor(private readonly plane: Plane, private readonly host: ToolHost, private readonly config: () => Config,
    private readonly nativeCall?: NativeCall) {}

  private async north<N extends keyof typeof northInputs>(
    actor: Actor, name: N, input: NorthInputs[N], signal: AbortSignal,
  ) {
    if (!actor.caller) throw Object.assign(new Error(), { code: 'NOT_CONNECTED' })
    if (!actor.cwd || !isAbsolute(actor.cwd) || actor.disabled || (input.session_id && input.session_id !== actor.session_id)) {
      throw Object.assign(new Error(), { code: 'FORBIDDEN' })
    }
    return this.host.north(actor, name, input, signal)
  }

  private async open(owner: Buffer) {
    const name = this.nativeCall ? this.config().server.app_mention.slice(1).toLowerCase().replaceAll(' ', '-') : 'gemux-' + this.plane
    const server = new Server(serverInfo(name), { capabilities: { tools: {} } })
    // The web connector can initialize a new transport per call. Its HTTP
    // lifetime is independent of the binding, ticket and durable operation.
    if (this.nativeCall) {
      const idleBefore = Date.now() - 30 * 60_000
      for (const [id, item] of this.sessions) {
        if (item.touched > idleBefore || item.running()) continue
        this.sessions.delete(id)
        await item.transport.close()
      }
    }
    const calls = new Map<RequestId, AbortController>()
    const transport = new Transport({
      enableJsonResponse: !!this.nativeCall,
      sessionIdGenerator: randomUUID,
      onsessioninitialized: id => { this.sessions.set(id, { owner, transport, touched: Date.now(), running: () => calls.size > 0 }) },
      onsessionclosed: id => { this.sessions.delete(id) },
    })
    let initialized = false
    server.oninitialized = () => { initialized = true }
    function requireInitialized() {
      if (!initialized) throw new McpError(ErrorCode.InvalidRequest, 'Initialization incomplete')
    }
    server.setRequestHandler(ListToolsRequestSchema, (_, { authInfo }) => {
      requireInitialized()
      const onCatalog = authInfo?.extra?.onCatalog
      if (typeof onCatalog === 'function') onCatalog()
      return { tools: catalogs[this.plane] }
    })
    // The SDK signal also fires on transport close. Only a cancellation notification
    // (including request ID zero) or local shutdown may signal the actual operation.
    server.setNotificationHandler(CancelledNotificationSchema, ({ params }) => {
      const id = params.requestId
      if (id === undefined || !calls.has(id)) return
      calls.get(id)?.abort()
      transport.closeSSEStream(id)
    })
    server.setRequestHandler(CallToolRequestSchema, async ({ params }, { authInfo, requestId }) => {
      requireInitialized()
      if (!authInfo) throw new McpError(ErrorCode.InvalidRequest, 'Missing authentication')
      const controller = new AbortController()
      calls.set(requestId, controller)
      const signal = AbortSignal.any([controller.signal, this.shutdown.signal])
      try {
        return await (this.plane === 'north'
          ? call(northInputs, params.name, params.arguments, this.config, authInfo.token, (name, input) =>
              this.north(authInfo.extra?.actor as Actor, name, input, signal))
          : call(southInputs, params.name, params.arguments, this.config, authInfo.token, (name, input) =>
              this.nativeCall ? this.nativeCall(name, input, signal) : this.host.south(authInfo.token, name, input, signal)))
      } finally {
        calls.delete(requestId)
      }
    })
    await server.connect(transport)
    return transport
  }

  async handle(request: Request, raw: IncomingMessage, identity: Actor | string, onCatalog?: () => void) {
    const frame = await readFrame(raw)
    if (frame instanceof Response) return frame
    const id = request.headers.get('mcp-session-id')
    const version = request.headers.get('mcp-protocol-version')
    if (id !== null && version !== null && !SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
      return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Unsupported version' } }, { status: 400 })
    }
    const owner = createHash('sha256').update(typeof identity === 'string' ? identity :
      JSON.stringify([identity.agent, identity.caller, identity.controller, identity.parent, identity.branch_id,
        identity.session_id, identity.cwd, identity.scope, identity.workspace, identity.trigger,
        identity.modes, identity.disabled])).digest()
    const session = id === null ? { owner, transport: await this.open(owner) } : this.sessions.get(id)
    if (!session || !timingSafeEqual(owner, session.owner)) return new Response(null, { status: 404 })
    if ('touched' in session) session.touched = Date.now()
    const { transport } = session
    const authInfo = typeof identity === 'string'
      ? { clientId: 'executor', token: identity, scopes: [], extra: { onCatalog } }
      : { clientId: identity.agent, token: '', scopes: [], extra: { actor: identity } }
    try {
      return await transport.handleRequest(request, { ...frame, authInfo })
    } finally {
      if (!transport.sessionId) await transport.close()
      else if ('touched' in session) session.touched = Date.now()
    }
  }

  async close() {
    this.shutdown.abort()
    await Promise.all([...this.sessions.values()].map(session => session.transport.close()))
    this.sessions.clear()
  }
}
