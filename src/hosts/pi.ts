import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, fsyncSync, openSync, readSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { problem, type Mode } from '../config/schema.js'
import { inside } from '../config/paths.js'
import { id, type Actor, type NorthInputs, type ToolHost } from '../mcp/contracts.js'
import { outputs } from '../mcp/outputs.js'
import { NorthRefusal } from './pi-client.js'

/** The parts of Pi's extension API used here. Loading gemux does not require installing Pi. */
export interface PiEntry {
  type: string
  id: string
  parentId: string | null
  customType?: string
  data?: unknown
}

interface Context {
  cwd: string
  signal?: AbortSignal
  isProjectTrusted(): boolean
  sessionManager: {
    getSessionFile(): string | undefined
    getSessionId(): string
    getEntries(): PiEntry[]
    getBranch(): PiEntry[]
  }
}

export interface PiExtension {
  on(event: 'session_shutdown' | 'session_tree', handler: () => void): void
  registerCommand(name: string, command: {
    description: string
    handler(args: string, ctx: Context): Promise<void>
  }): void
  registerTool(tool: {
    name: string
    label: string
    description: string
    parameters: Record<string, unknown>
    execute(call: string, params: unknown, signal: AbortSignal | undefined, update: unknown, ctx: Context): Promise<{
      content: { type: 'text', text: string }[], details: unknown
    }>
  }): void
  appendEntry(name: string, data: unknown): void
  sendMessage(message: { customType: string, content: string, display: true, details: unknown }, options: { triggerTurn: false }): void
}

interface Options {
  agent: string
  north: Pick<ToolHost, 'north'>
  mode?: Mode
  allowAuto?: boolean
}

function hash(text: string) {
  return createHash('sha256').update(text).digest('hex')
}

// A leaf changes after each message. Only a fork to a later sibling splits a binding.
function branchId(manager: Context['sessionManager']) {
  const first = new Map<string | null, string>()
  for (const { parentId, id } of manager.getEntries()) {
    if (!first.has(parentId)) first.set(parentId, id)
  }
  const forks = manager.getBranch()
    .filter(entry => entry.parentId === null || first.get(entry.parentId) !== entry.id)
    .map(entry => entry.id)
  return hash(JSON.stringify(forks))
}

// Pi defers creation of a new JSONL file until the first conversational
// message. Verify just the new reference in Pi's own file before dispatch.
function saveIntent<T extends object>(pi: PiExtension, ctx: Context, prepare: () => T) {
  const { sessionManager } = ctx
  let fd: number | undefined
  try {
    const file = sessionManager.getSessionFile()
    if (!file || !isAbsolute(file)) throw Error()
    const target = realpathSync.native(file)
    const cwd = realpathSync.native(ctx.cwd)
    for (let dir = cwd; ; dir = dirname(dir)) {
      const root = existsSync(join(dir, '.git'))
      if ((dir === cwd || root) && inside(dir, target)) throw Error()
      if (root || dir === dirname(dir)) break
    }
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const fileInfo = fstatSync(fd)
    if (!fileInfo.isFile() || fileInfo.nlink !== 1 || !fileInfo.size) throw Error()
    // A command started at an ancestor is a new branch. Let Pi allocate its
    // native entry ID before deriving that branch's identity.
    const parent = sessionManager.getBranch().at(-1)?.id ?? null
    if (!parent || sessionManager.getEntries().some(e => e.parentId === parent)) pi.appendEntry('gemux.intent', {})
    const data = prepare()
    const before = fstatSync(fd)
    pi.appendEntry('gemux.receipt', data)
    fsyncSync(fd)
    const length = fstatSync(fd).size - before.size
    if (length <= 0 || length > 4096) throw Error()
    const bytes = Buffer.alloc(length)
    if (readSync(fd, bytes, 0, length, before.size) !== length || bytes.at(-1) !== 10) throw Error()
    const record = JSON.parse(bytes.toString('utf8'))
    if (record.type !== 'custom' || record.customType !== 'gemux.receipt' ||
        record.id !== sessionManager.getBranch().at(-1)?.id || !isDeepStrictEqual(record.data, data)) throw Error()
    return { data, entryId: record.id as string }
  } catch {
    throw new Error('gemux: use a saved Pi session outside the worktree. No delegation was sent.')
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

type Request = NorthInputs['delegate_turn']
type Trigger = NonNullable<Actor['trigger']>

function sameContext(ctx: Context, actor: Actor, entryId: string) {
  // A command can outlive /tree, /new, /resume, or extension reload.
  try {
    return ctx.cwd === actor.cwd && ctx.isProjectTrusted() && ctx.sessionManager.getSessionId() === actor.session_id &&
      ctx.sessionManager.getBranch().some(entry => entry.id === entryId) &&
      branchId(ctx.sessionManager) === actor.branch_id
  } catch { return false }
}

function origin(ctx: Context, agent: string, mode: Mode) {
  return hash(JSON.stringify([agent, ctx.sessionManager.getSessionId(), ctx.cwd, mode]))
}

function continuation(ctx: Context, action: 'resume' | 'answer' | 'finish_handoff', args: string, principal: string) {
  const [delegation_id, ...rest] = args.trim().split(/\s+/)
  const entry = ctx.sessionManager.getBranch().findLast(entry => entry.type === 'custom' &&
    entry.customType === 'gemux.receipt' && (entry.data as Actor)?.delegation_id === delegation_id)
  const prior = entry?.data as (Actor & { question_id?: string, handoff?: boolean, principal: string }) | undefined
  if (!entry || !prior || prior.principal !== principal ||
      !id.safeParse(delegation_id).success || prior.branch_id !== branchId(ctx.sessionManager) ||
      (prior.trigger !== 'auto' && prior.trigger !== 'manual')) throw problem('ROUTE_DENIED')
  const argsForTurn: Request = { delegation_id, action }
  if (action === 'answer') {
    if (!rest.length || !id.safeParse(prior.question_id).success) throw problem('INVALID_REQUEST')
    argsForTurn.question_id = prior.question_id
    argsForTurn.answer = args.trim().slice(delegation_id.length).trim()
    argsForTurn.operation_id = hash(JSON.stringify([delegation_id, prior.question_id, argsForTurn.answer]))
  } else if (action === 'finish_handoff') {
    if (prior.handoff !== true || !rest.length) throw problem('INVALID_REQUEST')
    argsForTurn.body = args.trim().slice(delegation_id.length).trim()
    argsForTurn.operation_id = hash(JSON.stringify([delegation_id, action, entry.id]))
  } else if (rest.length) throw problem('INVALID_REQUEST')
  return { trigger: prior.trigger, argsForTurn }
}

function display(raw: unknown, delegationId: string) {
  const parsed = outputs.delegate_turn.safeParse(raw)
  if (!parsed.success || parsed.data.delegation_id !== delegationId) throw problem('INVALID_RESULT')
  const result = parsed.data
  if (result.status === 'completed') {
    const receipt = result.delivery
    if (!receipt || receipt.sha256 !== hash(receipt.body) || receipt.bytes !== Buffer.byteLength(receipt.body)) {
      throw problem('INVALID_RESULT')
    }
    return { content: receipt.body, result }
  }
  if (result.next_action === 'needs_input' && typeof result.question === 'string') {
    const question_id = id.parse(result.question_id)
    return { content: result.question + '\n\n/gemux-answer ' + delegationId + ' <answer>', result, question_id }
  }
  if (result.status === 'waiting' && result.owner === 'upstream' && result.next_action === 'handoff_required') {
    return { content: JSON.stringify(result) + '\n\n/gemux-finish ' + delegationId + ' <body>', result, handoff: true }
  }
  return { content: JSON.stringify(result), result }
}

export function registerPi(pi: PiExtension, { agent, north, mode = 'readonly', allowAuto = false }: Options) {
  // Session shutdown also fires on reload. Invalidate local delivery without
  // reporting an archive, cancellation or executor shutdown to the daemon.
  let revision = 0
  pi.on('session_shutdown', () => { revision++ })
  pi.on('session_tree', () => { revision++ })
  async function delegate(ctx: Context, request: Request, trigger: Trigger, call?: string, signal = ctx.signal) {
    const active = revision
    const { sessionManager, cwd } = ctx
    const session_id = sessionManager.getSessionId()
    if (signal?.aborted || !ctx.isProjectTrusted() || !id.safeParse(session_id).success || !isAbsolute(cwd) ||
        (!request.action && !request.prompt?.trim()) || (trigger === 'auto' && !allowAuto)) {
      throw problem('ROUTE_DENIED')
    }
    const previous = request.action && branchId(sessionManager)
    const { data: receipt, entryId } = saveIntent(pi, ctx, () => {
      const branch_id = branchId(sessionManager)
      if (previous && previous !== branch_id) throw problem('ROUTE_CHANGED')
      const delegation_id = request.delegation_id ?? (call
        ? hash(JSON.stringify(['pi', agent, session_id, branch_id, call]))
        : randomUUID())
      return { delegation_id, trigger, branch_id, principal: origin(ctx, agent, mode) }
    })
    const { delegation_id } = receipt
    const actor: Actor = {
      agent, session_id, cwd, caller: 'pi-' + hash(session_id), trigger, delegation_id, branch_id: receipt.branch_id, modes: [mode],
    }
    if (!sameContext(ctx, actor, entryId)) throw problem('ROUTE_CHANGED')
    let raw
    try {
      raw = await north.north(actor, 'delegate_turn', { ...request, delegation_id }, signal)
    } catch (error) {
      if (active !== revision || !sameContext(ctx, actor, entryId)) return
      if (error instanceof NorthRefusal) throw error
      throw new Error('gemux: no confirmed result. Check /gemux-resume ' + delegation_id)
    }
    if (active !== revision || !sameContext(ctx, actor, entryId)) return
    const reply = display(raw, delegation_id)
    pi.appendEntry('gemux.receipt', { ...receipt, question_id: reply.question_id, handoff: reply.handoff })
    if (!call) pi.sendMessage({
      customType: 'gemux', content: reply.content, display: true, details: reply.result,
    }, { triggerTurn: false })
    return reply
  }
  for (const [name, action, description] of [
    ['gemux', 'start', 'Delegate a task in this session and worktree.'],
    ['gemux-resume', 'resume', 'Recover an existing delegation by ID.'],
    ['gemux-answer', 'answer', 'Answer a clarification by delegation ID, followed by your answer.'],
    ['gemux-finish', 'finish_handoff', 'Submit the result of an explicit handoff by delegation ID.'],
  ] as const) {
    pi.registerCommand(name, {
      description, async handler(args, ctx) {
        if (action === 'start') {
          await delegate(ctx, { prompt: args, mode }, 'manual')
        } else {
          const { trigger, argsForTurn } = continuation(ctx, action, args, origin(ctx, agent, mode))
          await delegate(ctx, argsForTurn, trigger)
        }
      },
    })
  }
  if (allowAuto) {
    const input = z.strictObject({ prompt: z.string().min(1) })
    pi.registerTool({
      name: 'gemux_delegate', label: 'gemux', parameters: z.toJSONSchema(input),
      description: 'Delegate one task in this worktree. Handoffs must be completed here, without re-delegating.',
      async execute(call, params, signal, _update, ctx) {
        const parsed = input.safeParse(params)
        if (!parsed.success || !call) throw problem('INVALID_REQUEST')
        const reply = await delegate(ctx, { prompt: parsed.data.prompt, mode }, 'auto', call, signal)
        if (!reply) throw problem('ROUTE_CHANGED')
        return { content: [{ type: 'text', text: reply.content }], details: reply.result }
      },
    })
  }
}
export { createPiNorth } from './pi-client.js'
