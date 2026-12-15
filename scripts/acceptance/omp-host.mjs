// Run with Bun and OMP's installed SDK. This driver opens one real persisted
// OMP session. Only the resident daemon schedules work or authorizes effects.
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseEnv } from 'node:util'

function requireFact(ok, code) {
  if (!ok) throw Object.assign(new Error(code), { code })
}
const hash = text => createHash('sha256').update(text).digest('hex')
const load = (dir, file) => import(pathToFileURL(join(dir, file)).href)
const manual = /^\/gemux(?:-resume|-answer|-finish|-review|-reset)?(?: |$)/
const instructions = [
  'You are the original OMP caller continuing the same delegation after a confirmed handoff.',
  'The only available tool is gemux_takeover. Use the exact delegation_id in the checkpoint.',
  'Read current files and honor completed steps and peer changes. Never delegate the work again.',
  'Preserve uncertain changes and stop on a conflict. Do not claim or finish unverified work.',
  'When verification passes, finish_handoff with the result. Return only the confirmed result.',
].join('\n')

export async function openOmp({
  root, cwd, plan, verifyPresets, mode = 'patch', automatic = false, systemPrompt = '',
  agent = 'omp', envFile = join(homedir(), '.config/gemux/.env'), tokenName = 'GEMUX_OMP_TOKEN',
  sdk = join(homedir(), '.local/lib/node_modules/@oh-my-pi/pi-coding-agent'),
  gemuxRoot = join(homedir(), '.local/lib/node_modules/@tiezbro/gemux'),
  agentDir = automatic ? join(homedir(), '.omp/agent') : join(root, 'agent'),
  observe = () => {}, onNorth = () => {}, remote: provided,
}) {
  requireFact(process.versions.bun, 'OMP_NEEDS_BUN')
  const info = JSON.parse(await readFile(join(sdk, 'package.json'), 'utf8'))
  requireFact(info.name === '@oh-my-pi/pi-coding-agent', 'WRONG_OMP_SDK')
  const [{ createAgentSession, Settings, SessionManager }, { initializeExtensions }, { registerOmp }, { createPiNorth }] =
    await Promise.all([load(sdk, 'src/index.ts'), load(sdk, 'src/modes/runtime-init.ts'),
      load(gemuxRoot, 'examples/omp/gemux.js'), load(gemuxRoot, 'dist/index.js')])
  const remote = provided ?? createPiNorth({
    agent, token: parseEnv(await readFile(envFile, 'utf8'))[tokenName],
  })
  await mkdir(root, { recursive: true, mode: 0o700 })
  if (!automatic) await mkdir(agentDir, { recursive: true, mode: 0o700 })
  const base = await realpath(root)
  cwd = await realpath(cwd)
  const sessionDir = join(base, 'sessions')
  await mkdir(sessionDir, { mode: 0o700 })
  const manager = SessionManager.create(cwd, sessionDir)
  const sessionId = manager.getSessionId()
  const overrides = { 'dev.autoqa': false }
  const settings = automatic
    ? await Settings.loadReadOnly({ cwd: base, agentDir, overrides })
    : Settings.isolated(overrides)
  let actor, pending, claimed = false, closed = false
  const receipts = [], sends = [], failures = []
  const count = () => manager.getBranch().filter(e => e.type === 'message' && e.message?.role === 'assistant').length
  const checkOwner = () => requireFact(!closed && manager.getSessionId() === sessionId &&
    manager.getCwd() === cwd, 'OMP_OWNER_CHANGED')
  const north = {
    async north(who, name, request, signal) {
      checkOwner()
      requireFact(who.agent === agent && who.cwd === cwd && who.trigger === 'manual' &&
        who.session_id === sessionId, 'OMP_WRONG_ORIGIN')
      if (!request.action) {
        requireFact(!actor && name === 'delegate_turn', 'OMP_SECOND_DISPATCH')
        actor = who
        const granted = request.mode ?? mode
        requireFact(actor.modes.includes(granted), 'OMP_MODE_UNAVAILABLE')
        request = { ...request, mode: granted, ...(plan && { plan }),
          ...(verifyPresets && { verify_presets: verifyPresets }) }
        observe(who)
      } else {
        requireFact(actor && actor.delegation_id === who.delegation_id &&
          actor.branch_id === who.branch_id && actor.caller === who.caller, 'OMP_OWNER_CHANGED')
      }
      const response = await remote.north(who, name, request, signal)
      checkOwner()
      if (request.action === 'takeover' && request.tool === 'claim_turn' &&
          ['upstream', 'reviewer'].includes(response.takeover_result?.role)) claimed = true
      receipts.push({ request, response })
      onNorth(request, response)
      return response
    },
  }
  const { session } = await createAgentSession({
    cwd, agentDir, sessionManager: manager, settings, bindProcessState: false,
    disableExtensionDiscovery: true, enableMCP: false, enableLsp: false, enableIrc: false,
    disableModelFallback: true, disableServerSideFallback: true, skipPythonPreflight: true,
    skills: [], autoTitle: false, deferHintCompression: true, systemPrompt: instructions + '\n' + systemPrompt,
    toolNames: ['read', 'edit', 'bash', 'gemux_takeover'],
    assertDispatchModel() { requireFact(automatic && claimed, 'OMP_MODEL_NOT_EXPECTED') },
    extensions: [async omp => {
      await registerOmp(omp, { agent, north })
      omp.on('tool_call', event => {
        if (event.toolName !== 'gemux_takeover') return { block: true, reason: 'Only gemux_takeover is available.' }
      })
      if (!automatic) omp.registerCommand('gemux-check-continue', {
        description: 'Take one host-controlled step from this saved session.',
        async handler(_, ctx) {
          checkOwner()
          requireFact(pending && actor && ctx.sessionManager === manager &&
            manager.getBranch().some(e => e.customType === 'gemux.receipt' &&
              e.data?.delegation_id === actor.delegation_id && e.data?.handoff), 'OMP_NO_HANDOFF')
          const reply = await north.north(actor, 'delegate_turn', {
            action: 'takeover', delegation_id: actor.delegation_id, tool: pending.tool, args: pending.args,
          })
          pending.result = reply.takeover_result
        },
      })
    }],
  })
  try {
    await initializeExtensions(session, {
      reportRuntimeError: e => failures.push(e.error),
      reportSendError: (_action, error) => failures.push(error.message),
      trackExtensionSend: send => sends.push(send),
    })
    requireFact(session.extensionRunner?.getCommand('gemux') && session.extensionRunner?.getCommand('gemux-resume'),
      'OMP_COMMAND_UNAVAILABLE')
    if (automatic) requireFact(session.model, 'OMP_NO_CONFIGURED_MODEL')
    // The original command can delegate its actual read/edit/bash grants, but
    // the model request and execution filter expose only the checked takeover.
    const tools = session.agent.state.tools.filter(t => t.name === 'gemux_takeover')
    requireFact(tools.length === 1, 'OMP_TAKEOVER_UNAVAILABLE')
    session.agent.setTools(tools)
    manager.appendMessage({ role: 'user', content: [{ type: 'text', text: 'Run the supplied gemux task.' }], timestamp: Date.now() })
    await manager.ensureOnDisk()
    const persisted = async () => {
      await manager.flush()
      return (await readFile(manager.getSessionFile(), 'utf8')).split('\n').filter(Boolean).map(s => JSON.parse(s))
    }
    async function run(text) {
      checkOwner()
      requireFact(session.extensionRunner.getCommand(text.split(' ')[0].slice(1)), 'OMP_NO_COMMAND')
      await session.prompt(text)
      while (sends.length) await Promise.all(sends.splice(0))
      await session.agent.waitForIdle()
      checkOwner()
      if (failures.length) requireFact(false, /^gemux: ([A-Z_]+)$/.exec(failures.shift())?.[1] ?? 'OMP_COMMAND_FAILED')
    }
    async function command(text) {
      requireFact(manual.test(text), 'OMP_BAD_COMMAND')
      const turns = count()
      await run(text)
      const entries = await persisted()
      const replies = entries.flatMap(e => {
        if (e.type === 'custom_message' && e.customType === 'gemux' && e.display &&
            e.details?.delegation_id === actor?.delegation_id) return [e]
        // OMP records the final answer of a model takeover in the native
        // tool result. Resume must reuse that entry without adding a message.
        const msg = e.message
        if (msg?.role === 'toolResult' && msg.toolName === 'gemux_takeover' && !msg.isError &&
            msg.details?.delegation_id === actor?.delegation_id && msg.details?.delivery) {
          return [{ ...e, details: msg.details, content: msg.details.delivery.body }]
        }
        return []
      })
      requireFact(replies.length && count() === turns, 'OMP_MISSING_MANUAL_RECEIPT')
      requireFact(replies.filter(e => e.details.delivery).length <= 1, 'OMP_DUPLICATE_DELIVERY')
      return replies.at(-1)
    }
    return {
      get actor() { return actor }, version: info.version, command, count, receipts,
      get sessionFile() { return manager.getSessionFile() },
      get model() { return session.model?.id },
      async runAutomatic(text) {
        requireFact(automatic, 'OMP_AUTOMATIC_DISABLED')
        await run('/gemux ' + text)
        const entries = await persisted()
        const messages = entries.filter(e => e.type === 'message').map(e => e.message)
        const takeover = entries.find(e => e.type === 'custom_message' && e.customType === 'gemux.handoff')
        const calls = messages.filter(m => m.role === 'assistant').flatMap(m => m.content.filter(c => c.type === 'toolCall'))
        const results = messages.filter(m => m.role === 'toolResult')
        requireFact(calls.every(c => c.name === 'gemux_takeover' && c.arguments.delegation_id === actor.delegation_id)
          && calls.length === results.length && calls.every(c => results.some(r => r.toolCallId === c.id)),
        'OMP_TOOL_CORRELATION_FAILED')
        const response = results.findLast(m => m.details?.delivery)?.details ??
          entries.findLast(e => e.type === 'custom_message' && e.customType === 'gemux' && e.details?.delivery)?.details
        const body = response?.delivery?.body
        return { receipts, work: receipts.filter(r => r.request.action === 'takeover' || r.request.action === 'finish_handoff'),
          body, handoff: takeover?.details, details: response ?? receipts.at(-1)?.response,
          content: body, modelTurns: count(), tools: calls.map(c => c.arguments.tool) }
      },
      resume: () => command('/gemux-resume ' + actor.delegation_id),
      finish: body => command('/gemux-finish ' + actor.delegation_id + ' ' + body),
      async takeover(tool, args = {}) {
        requireFact(!automatic && !pending && actor, 'OMP_INVALID_MANUAL_TAKEOVER')
        pending = { tool, args }
        try {
          await run('/gemux-check-continue')
          requireFact(pending.result, 'OMP_TAKEOVER_NO_RESULT')
          return pending.result
        } finally { pending = undefined }
      },
      async archive() {
        checkOwner()
        await remote.setArchived(actor, actor.delegation_id, true)
      },
      async dispose() { closed = true; await session.dispose() },
    }
  } catch (error) { await session.dispose(); throw error }
}
