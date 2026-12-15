// node scripts/pi-smoke.mjs /path/to/@earendil-works/pi-coding-agent [--source] [--handoff|--takeover]
// The Pi SDK and both MCP listeners are real. The executor and optional model are offline fixtures.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

function stage() {
  const dir = process.argv[2] && resolve(process.argv[2])
  if (!dir || !existsSync(join(dir, 'dist/index.js')) ||
      JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name !== '@earendil-works/pi-coding-agent') {
    throw new Error('Pass the root directory of an installed @earendil-works/pi-coding-agent package.')
  }
  const cwd = mkdtempSync(join(tmpdir(), 'gemux-pi-smoke-'))
  try {
    const source = process.argv.some(a => a === '--source' || a === '--takeover') ? ['--import', import.meta.resolve('tsx')] : []
    execFileSync(process.execPath, [...source, import.meta.filename, dir, '--isolated', ...process.argv.slice(3)], {
      cwd, timeout: 60_000, stdio: 'inherit',
      env: {
        PATH: process.env.PATH, HOME: cwd, PI_OFFLINE: '1', PI_CODING_AGENT_DIR: join(cwd, 'agent'),
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      },
    })
  } finally {
    rmSync(cwd, { force: true, recursive: true })
  }
}

// A deterministic provider exercises Pi's actual tool validation, lifecycle
// hooks and persistence. No developer action runs in this provider.
async function syntheticModel(ModelRuntime, agentDir) {
  const sdkRoot = realpathSync(process.argv[2])
  const ai = [join(sdkRoot, 'node_modules', '@earendil-works'), join(sdkRoot, '..')]
    .map(base => join(base, 'pi-ai', 'dist', 'index.js')).find(existsSync)
  assert.ok(ai, 'The takeover smoke needs the SDK’s pi-ai package.')
  const { createAssistantMessageEventStream } = await import(pathToFileURL(ai).href)
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'), modelsPath: null, modelsStorePath: join(agentDir, 'cache.json'),
    allowModelNetwork: false, refreshOnCreate: false,
  })
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  let calls = 0
  modelRuntime.registerProvider('gemux-fixture', {
    api: 'gemux-fixture', baseUrl: 'https://fixture.invalid', apiKey: 'offline',
    models: [{ id: 'offline', name: 'Offline', reasoning: false, input: ['text'], cost, contextWindow: 65536, maxTokens: 1024 }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream()
      const message = {
        role: 'assistant', api: model.api, provider: model.provider, model: model.id,
        usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
        stopReason: 'pending', timestamp: Date.now(), content: [],
      }
      const partial = { contentIndex: 0, partial: message }
      stream.push({ type: 'start', partial: message })
      const delegation_id = JSON.stringify(context.messages).match(/with delegation_id ([a-f0-9-]+)/)?.[1]
      const prior = context.messages.filter(m => m.role === 'toolResult')
      const read = prior[0] && !prior[0].isError ? JSON.parse(prior[0].content[0].text).items?.[0] : undefined
      const next = [
        ['batch_read', { items: [{ path: 'test.txt' }] }],
        ['safe_patch', { plan_version: 1, step_id: 'change', edits: [{
          path: 'test.txt', old_str: read?.text, new_str: 'After takeover.', expected_sha256: read?.sha256,
        }] }],
        ['submit_turn', { action: 'verify' }],
        ['finish_handoff', { body: 'Verified by Pi.' }],
      ][calls++]
      if (next && delegation_id && !prior.some(m => m.isError)) {
        const [tool, args] = next
        const toolCall = { type: 'toolCall', id: 'fixture-' + calls, name: 'gemux_takeover', arguments: { delegation_id, tool, args } }
        message.content.push(toolCall)
        stream.push({ type: 'toolcall_start', ...partial })
        stream.push({ type: 'toolcall_delta', delta: JSON.stringify(toolCall.arguments), ...partial })
        stream.push({ type: 'toolcall_end', toolCall, ...partial })
        message.stopReason = 'toolUse'
      } else {
        const text = prior.at(-1)?.content[0].text || 'No tool outcome'
        message.content.push({ type: 'text', text })
        stream.push({ type: 'text_start', ...partial })
        stream.push({ type: 'text_delta', delta: text, ...partial })
        stream.push({ type: 'text_end', content: text, ...partial })
        message.stopReason = 'stop'
      }
      stream.push({ type: 'done', reason: message.stopReason, message })
      stream.end()
      return stream
    },
  })
  const model = modelRuntime.getModel('gemux-fixture', 'offline')
  assert.ok(model)
  return { modelRuntime, model, tools: ['read', 'edit', 'gemux_takeover'] }
}

async function verify() {
  const takeover = process.argv.includes('--takeover')
  const handoff = takeover || process.argv.includes('--handoff')
  const originalFetch = globalThis.fetch
  const allowed = new Set()
  let refused = 0
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (!allowed.has(url.origin)) {
      refused++
      throw new Error('Offline Pi smoke test refused a non-fixture request')
    }
    return originalFetch(input, { ...init, redirect: 'error' })
  }
  const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
    await import(pathToFileURL(join(process.argv[2], 'dist/index.js')).href)
  const { startDaemon, registerPi, createPiNorth } = process.argv.includes('--source')
    ? { ...await import('../src/daemon.ts'), ...await import('../src/hosts/pi.ts') }
    : await import('../dist/index.js')
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
  const cwd = resolve('fixture')
  const agentDir = resolve('agent')
  mkdirSync(cwd)
  mkdirSync(agentDir)
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd })
  const body = 'Read from the synthetic worktree.\n'
  writeFileSync(join(cwd, 'test.txt'), body)
  const configPath = resolve('fixture.yaml')
  const agent = 'pi'
  const token = () => randomBytes(32).toString('hex')
  const env = { HOST: token(), SOUTH: token(), ADMIN: token() }
  const paths = ['test.txt']
  const verification = takeover ? (await import('../src/gatekeeper/host-check.ts')).fixedChecks([{
    root: cwd, paths, check(files) {
      return files['test.txt'] === 'After takeover.' ? { passed: 1, assertions: [] }
        : { passed: 0, assertions: [{ file: 'test.txt', line: 1, column: 1, message: 'Missing change' }] }
    },
  }]) : undefined
  writeFileSync(configPath, JSON.stringify({
    server: { mcp_secret: '${SOUTH}', admin_token: '${ADMIN}' },
    upstream_agents: [{ id: agent, type: 'native', adapter: 'pi', token: '${HOST}', workspaces: ['demo'] }],
    workspaces: { demo: takeover ? {
      root: cwd, trusted: true, modes: ['readonly', 'patch'], allowed_write_globs: paths, turn_timeout_sec: 15,
      presets: { fixture: { cmd: 'gemux:assert', kind: 'test', usage: ['verify'], min_tests: 1, inputs: paths } },
      gatekeeper: { verify_presets: ['fixture'] },
    } : { root: cwd, turn_timeout_sec: 10 } },
  }))
  let wakes = 0
  async function dispatch({ turn_id, executor }) {
    wakes++
    const client = new Client({ name: 'synthetic-executor', version: '1' })
    async function south(name, args) {
      const reply = await client.callTool({ name, arguments: { turn_id, ...args } })
      assert.equal(reply.isError, false, name)
      return reply.structuredContent
    }
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(daemon.southUrl), {
        requestInit: { headers: { authorization: 'Bearer ' + executor } },
      }))
      const claim = await south('claim_turn')
      assert.equal(claim.mode, takeover ? 'patch' : 'readonly')
      const { items } = await south('batch_read', { items: [{ path: 'test.txt' }] })
      if (takeover) await south('submit_turn', {
        action: 'plan', operation_id: 'plan', plan: { version: 1, steps: [{ id: 'change', description: 'Update test.txt', paths }] },
      })
      if (handoff) {
        await south('submit_turn', { action: 'handoff', operation_id: 'return', reason: 'Needs local confirmation' })
      } else {
        await south('submit_turn', claim.prompt === 'Clarify'
          ? { action: 'clarify', operation_id: 'ask', question: 'Keep the header?' }
          : { action: 'deliver', operation_id: 'reply', body: items[0].text })
      }
    } finally { await client.close() }
  }
  const daemon = await startDaemon({
    configPath, stateDir: resolve('state'), env, testLoopback: true,
    dispatcher: { dispatch, verification, stop() {}, async probe() { return 'stopped' } },
  })
  let session
  try {
    for (const url of [daemon.northUrl, daemon.southUrl]) allowed.add(new URL(url).origin)
    const remote = createPiNorth({ agent, token: env.HOST, testLoopbackUrl: daemon.northUrl })
    const sessionManager = SessionManager.create(cwd, resolve('sessions'))
    let admitted = 0
    const acknowledged = new Set()
    const north = {
      async north(actor, name, args, signal) {
        if (args.action !== 'acknowledge') admitted++
        const saved = SessionManager.open(sessionManager.getSessionFile()).getBranch()
        assert.ok(saved.some(e => e.type === 'custom' && e.customType === 'gemux.receipt' &&
          e.data.delegation_id === actor.delegation_id && e.data.branch_id === actor.branch_id))
        const result = await remote.north(actor, name, args, signal)
        if (args.action === 'acknowledge' && result.delivery?.host_received && !result.delivery.displayed &&
            result.delivery.sha256 === args.receipt_sha256) acknowledged.add(actor.delegation_id)
        return result
      },
    }
    const options = { cwd, agentDir, settingsManager: SettingsManager.inMemory({}, { projectTrusted: true }) }
    const resourceLoader = new DefaultResourceLoader({
      ...options, noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
      disabledBuiltinExtensions: ['mcp', 'llama.cpp', 'codemode', 'tool-search'],
      extensionFactories: [pi => registerPi(pi, { agent, north })],
    })
    await resourceLoader.reload()
    assert.equal(resourceLoader.getExtensions().errors.length, 0)
    const selected = takeover ? await syntheticModel(ModelRuntime, agentDir) : { noTools: 'all' }
    const host = await createAgentSession({ ...options, sessionManager, resourceLoader, ...selected })
    session = host.session
    const failures = []
    await session.bindExtensions({ onError(event) { failures.push(event.error) } })
    // Pi does not save custom entries alone. Confirm rejection before dispatch,
    // then use the SDK to seed a real session file without invoking a model.
    await session.prompt('/gemux No saved session')
    assert.equal(failures.length, 1)
    assert.match(failures.pop(), /saved Pi session/)
    assert.equal(admitted, 0)
    assert.equal(wakes, 0)
    sessionManager.appendMessage({ role: 'user', content: 'Synthetic history', timestamp: Date.now() })
    if (takeover) {
      await session.prompt('/gemux Implement the synthetic change')
      await session.waitForIdle()
      assert.deepEqual(failures, [])
      const branch = SessionManager.open(sessionManager.getSessionFile()).getBranch()
      const messages = branch.filter(e => e.type === 'message').map(e => e.message)
      const results = messages.filter(m => m.role === 'toolResult')
      assert.equal(messages.filter(m => m.role === 'user').length, 1)
      assert.equal(messages.filter(m => m.role === 'assistant').length, 5)
      assert.equal(results.filter(r => r.toolName === 'gemux_takeover' && !r.isError).length, 4)
      assert.equal(results.at(-1).details.status, 'completed')
      assert.equal(results.at(-1).details.owner, 'upstream')
      assert.equal(readFileSync(join(cwd, 'test.txt'), 'utf8'), 'After takeover.')
      assert.equal(acknowledged.size, 1)
      assert.equal(wakes, 1)
      assert.equal(refused, 0)
      console.log('Pi SDK, both loopback MCP endpoints, synthetic executor and model: 1 wake, 4 takeover tools, 1 verified change, 1 durable receipt.')
      return
    }
    const command = async text => {
      await session.prompt(text)
      assert.equal(failures.length, 0, 'Pi extension command failed')
      const entry = sessionManager.getLeafEntry()
      assert.equal(entry.customType, 'gemux')
      assert.equal(entry.display, true)
      return entry
    }
    const first = await command('/gemux First command')
    if (handoff) {
      assert.equal(first.details.next_action, 'handoff_required')
      const recovered = await command('/gemux-resume ' + first.details.delegation_id)
      assert.equal(recovered.details.owner, 'upstream')
      const done = await command('/gemux-finish ' + first.details.delegation_id + ' Checked locally')
      assert.equal(done.details.delegation_id, first.details.delegation_id)
      assert.equal(done.details.status, 'completed')
      assert.equal(done.content, 'Checked locally')
      assert.equal(wakes, 1)
    } else {
      assert.equal(first.content, body)
      const second = await command('/gemux Second command')
      assert.ok(first.details.binding_id)
      assert.equal(first.details.binding_id, second.details.binding_id)
      await session.prompt('/gemux-resume ' + first.details.delegation_id)
      assert.equal(failures.length, 0)
      const persisted = SessionManager.open(sessionManager.getSessionFile()).getBranch()
      assert.deepEqual(persisted.filter(e => e.customType === 'gemux' &&
        e.details.delegation_id === first.details.delegation_id).map(e => e.content), [body])
      assert.equal(wakes, 2)
      const question = await command('/gemux Clarify')
      assert.equal(question.details.next_action, 'needs_input')
      const answer = await command('/gemux-answer ' + question.details.delegation_id + ' yes')
      assert.equal(answer.details.delegation_id, question.details.delegation_id)
      assert.equal(answer.content, body)
      assert.equal(wakes, 4)
    }
    assert.equal(admitted, handoff ? 3 : 5)
    assert.equal(acknowledged.size, handoff ? 1 : 3)
    assert.equal(sessionManager.getEntries().some(entry => entry.message?.role === 'assistant'), false)
    assert.equal(refused, 0)
    console.log(`Pi SDK, both loopback MCP endpoints, synthetic executor: ${admitted} commands, ${wakes} wakes, ${acknowledged.size} durable receipts, 0 model turns.`)
  } finally {
    session?.dispose()
    await daemon.close()
  }
}

if (process.argv[3] === '--isolated') {
  assert.equal(process.env.PI_OFFLINE, '1')
  assert.match(basename(process.cwd()), /^gemux-pi-smoke-[\w-]+$/)
  assert.equal(realpathSync(process.env.HOME), process.cwd())
  assert.equal(process.env.PI_CODING_AGENT_DIR, join(process.env.HOME, 'agent'))
  await verify()
} else stage()
