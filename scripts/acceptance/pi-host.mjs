import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { randomId, short } from './fixture.mjs'
import { requireFact } from './evidence.mjs'

export async function loadPi({ sdk, root, provider, model, piDir }) {
  const manifest = JSON.parse(await readFile(join(sdk, 'package.json'), 'utf8'))
  requireFact(manifest.name === '@earendil-works/pi-coding-agent', 'UNEXPECTED_SDK')
  const pi = await import(pathToFileURL(join(sdk, 'dist/index.js')).href)
  const agentDir = join(root, 'pi')
  await mkdir(agentDir, { mode: 0o700 })
  const modelRuntime = await pi.ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'),
    modelsPath: piDir ? join(piDir, 'models.json') : null,
    modelsStorePath: join(agentDir, 'model-cache.json'),
    allowModelNetwork: false, refreshOnCreate: false,
  })
  const selected = model && modelRuntime.getModel(provider, model)
  if (model) requireFact(selected?.id === model && selected.provider === provider, 'PI_MODEL_NOT_AVAILABLE')
  return { pi, agentDir, modelRuntime, model: selected, version: manifest.version }
}

// Always use a new, persistent SDK session. No shell, MCP discovery, file tools, skills,
// previous chats or user extensions are made available to the takeover model.
export async function openPi(runtime, tree, { registerPi, remote, observe, plan, peer = false, automatic = false }) {
  const { pi, agentDir, modelRuntime, model } = runtime
  const cwd = tree.root
  const sessionManager = pi.SessionManager.create(cwd, join(agentDir, 'sessions'))
  const count = () => sessionManager.getBranch().filter(e => e.message?.role === 'assistant').length
  let actor
  const receipts = []
  const mode = plan ? 'patch' : 'readonly'
  const north = {
    async north(who, name, request, signal) {
      const saved = pi.SessionManager.open(sessionManager.getSessionFile())
      requireFact(saved.getSessionId() === who.session_id && saved.getBranch().some(e =>
        e.type === 'custom' && e.customType === 'gemux.receipt' &&
        e.data.delegation_id === who.delegation_id && e.data.branch_id === who.branch_id), 'PI_NOT_PERSISTED')
      requireFact(who.cwd === cwd && who.trigger === 'manual', 'PI_WRONG_ORIGIN')
      if (!request.action) {
        requireFact(!actor, 'SECOND_DISPATCH')
        actor = who
        observe(who)
      } else {
        requireFact(actor?.session_id === who.session_id && actor?.branch_id === who.branch_id &&
          actor.delegation_id === who.delegation_id, 'PI_OWNER_CHANGED')
      }
      if (automatic) requireFact(name === 'delegate_turn' && isDeepStrictEqual(who, actor), 'PI_OWNER_CHANGED')
      const response = await remote.north(who, name, plan && !request.action ? { ...request, plan } : request, signal)
      if (automatic) receipts.push({ request, response })
      return response
    },
  }
  const options = { cwd, agentDir, settingsManager: pi.SettingsManager.inMemory({}, { projectTrusted: true }) }
  const resourceLoader = new pi.DefaultResourceLoader({
    ...options,
    noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
    disabledBuiltinExtensions: ['mcp', 'llama.cpp', 'codemode', 'tool-search'],
    systemPrompt: automatic ? [
      'You are the original Pi caller continuing a synthetic task. Browser instructions in the checkpoint describe the prior writer.',
      'Use only gemux_takeover with the exact delegation_id from your handoff. Never re-delegate. The claim is complete.',
      'Read cases.json and parser.json with batch_read before deciding what remains. Preserve compact JSON and all unrelated bytes.',
      'If you see a peer conflict, preserve both files. Stop without verifying or delivering. Reply only {"action":"stop","marker":"the exact peer marker from the file"}.',
      'Otherwise finish only missing steps, one safe_patch per pending step, using the returned fingerprints. Preserve prior successful steps.',
      'Then call submit_turn with args {"action":"verify"}. Only on success, call finish_handoff with args {"body":"your result"}.',
      'After a successful finish return its body without changes.',
    ].join('\n') : 'Solve only the supplied synthetic data task. Return one JSON object and no Markdown.',
    extensionFactories: peer ? [] : [extension => registerPi(extension, { agent: 'pi', mode, north })],
  })
  await resourceLoader.reload()
  requireFact(!resourceLoader.getExtensions().errors.length, 'PI_EXTENSION_LOAD_FAILED')
  const { session } = await pi.createAgentSession({
    ...options, sessionManager, resourceLoader, modelRuntime, model,
    ...(automatic ? { noTools: 'builtin', tools: ['gemux_takeover'] } : { noTools: 'all' }),
  })
  const failures = []
  try {
    await session.bindExtensions({ onError(e) { failures.push(e.error) } })
    sessionManager.appendMessage({ role: 'user', content: 'Synthetic acceptance ' + randomId(), timestamp: Date.now() })
    const sessionId = sessionManager.getSessionId()
    const runAutomatic = async text => {
      requireFact(automatic && !actor && model && session.model?.id === model.id && session.model.provider === model.provider,
        'NO_PI_MODEL')
      requireFact(session.getActiveToolNames().join() === 'gemux_takeover' &&
        !session.getCallableToolNames().length, 'PI_UNEXPECTED_TOOLS')
      // Only this command is supplied by the harness. The extension decides
      // when to claim, start Pi and return its native tool results.
      await session.prompt('/gemux ' + text)
      const timer = setTimeout(() => { void session.abort() }, 300_000)
      try { await session.waitForIdle() } finally { clearTimeout(timer) }
      requireFact(!failures.length && actor && sessionManager.getSessionId() === sessionId, 'PI_CONTINUATION_FAILED')
      const persisted = pi.SessionManager.open(sessionManager.getSessionFile())
      const branch = persisted.getBranch()
      const messages = branch.filter(e => e.type === 'message').map(e => e.message)
      const starts = branch.filter(e => e.type === 'custom_message' && e.customType === 'gemux.handoff')
      requireFact(persisted.getSessionId() === sessionId && starts.length === 1 &&
        starts[0].details.delegation_id === actor.delegation_id && messages.filter(m => m.role === 'user').length === 1,
      'PI_CONTINUATION_NOT_AUTOMATIC')
      const assistants = messages.filter(m => m.role === 'assistant')
      requireFact(assistants.length === count() && assistants.at(-1)?.stopReason === 'stop' &&
        assistants.every(m => m.model === model.id && m.provider === model.provider && ['toolUse', 'stop'].includes(m.stopReason)),
      'PI_ASSISTANT_NOT_CONFIRMED')
      const calls = assistants.flatMap(m => m.content.filter(c => c.type === 'toolCall'))
      const results = messages.filter(m => m.role === 'toolResult')
      const work = receipts.slice(2).filter(r => r.request.action !== 'acknowledge')
      requireFact(calls.length && calls.length === results.length && results.length === work.length &&
        new Set(calls.map(call => call.id)).size === calls.length, 'PI_TOOL_COUNT_MISMATCH')
      for (const [index, call] of calls.entries()) {
        const result = results[index]
        const { request, response } = work[index]
        const tool = request.action === 'finish_handoff' ? 'finish_handoff' : request.tool
        requireFact(call.name === 'gemux_takeover' && result.toolName === call.name && !result.isError &&
          call.id === result.toolCallId && call.arguments?.delegation_id === actor.delegation_id &&
          call.arguments.tool === tool && isDeepStrictEqual(result.details, response.takeover_result ?? response),
        'PI_TOOL_RECEIPT_MISMATCH')
      }
      const body = assistants.at(-1).content.filter(c => c.type === 'text').map(c => c.text).join('').trim()
      return { receipts, work, body, handoff: starts[0].details }
    }
    const command = async text => {
      const prior = count()
      const from = sessionManager.getLeafEntry()?.id
      await session.prompt(text)
      if (failures.length) {
        const error = failures.shift()
        const code = /^gemux: ([A-Z_]+)$/.exec(error?.message)?.[1]
        requireFact(false, code || 'PI_COMMAND_FAILED')
      }
      const visible = manager => manager.getBranch().filter(e =>
        e.type === 'custom_message' && e.customType === 'gemux' && e.display &&
        e.details?.delegation_id === actor?.delegation_id)
      const messages = visible(sessionManager)
      const entry = messages.at(-1)
      requireFact(entry && sessionManager.getLeafEntry()?.id !== from && count() === prior, 'PI_RECEIPT_UNCONFIRMED')
      const persisted = visible(pi.SessionManager.open(sessionManager.getSessionFile()))
      requireFact(persisted.at(-1)?.id === entry.id && persisted.at(-1)?.content === entry.content,
        'PI_RECEIPT_NOT_PERSISTED')
      if (entry.details.delivery) requireFact(persisted.filter(e => e.details.delivery).length === 1, 'DUPLICATE_DELIVERY')
      return entry
    }
    const generate = async text => {
      requireFact(model && session.model?.id === model.id && session.model.provider === model.provider, 'NO_PI_MODEL')
      requireFact(sessionManager.getSessionId() === sessionId, 'PI_OWNER_CHANGED')
      const before = count()
      const timer = setTimeout(() => { void session.abort() }, 150_000)
      try { await session.prompt(text) } finally { clearTimeout(timer) }
      const message = sessionManager.getLeafEntry().message
      requireFact(message?.role === 'assistant' && count() === before + 1 &&
        message.stopReason === 'stop' && message.model === model.id && message.provider === model.provider,
      'PI_ASSISTANT_NOT_CONFIRMED')
      const body = message.content.filter(c => c.type === 'text').map(c => c.text).join('').trim()
      requireFact(body.length <= 4096, 'INVALID_PI_ANSWER')
      try { return JSON.parse(body.replace(/^```(?:json)?\s*|\s*```$/gi, '')) }
      catch { requireFact(false, 'INVALID_PI_ANSWER') }
    }
    return {
      get actor() { return actor }, command, generate, count, runAutomatic, owner: short(sessionId),
      async takeover(tool, args) {
        const response = await remote.north(actor, 'delegate_turn', {
          action: 'takeover', delegation_id: actor.delegation_id, tool, args,
        })
        return response.takeover_result
      },
      async review(notes, paths) {
        const delegation_id = randomId()
        const reviewer = { ...actor, delegation_id, modes: ['readonly'] }
        observe(reviewer)
        return remote.north(reviewer, 'cross_review', { paths, focus_notes: notes, delegation_id })
      },
      dispose: () => session.dispose(),
    }
  } catch (error) { session.dispose(); throw error }
}
