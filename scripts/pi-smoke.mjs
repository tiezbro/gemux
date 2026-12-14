// From a built checkout: node scripts/pi-smoke.mjs /path/to/node_modules/@earendil-works/pi-coding-agent [--handoff]
// Uses an existing Pi SDK (tested on 1.10.0). Only the Gemini executor is synthetic.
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
    execFileSync(process.execPath, [import.meta.filename, dir, '--isolated', ...process.argv.slice(3)], {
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

async function verify() {
  const handoff = process.argv[4] === '--handoff'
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
  const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } =
    await import(pathToFileURL(join(process.argv[2], 'dist/index.js')).href)
  const { startDaemon, registerPi, createPiNorth } = await import('../dist/index.js')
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
  writeFileSync(configPath, JSON.stringify({
    server: { mcp_secret: '${SOUTH}', admin_token: '${ADMIN}' },
    upstream_agents: [{ id: agent, type: 'native', adapter: 'pi', token: '${HOST}', workspaces: ['demo'] }],
    workspaces: { demo: { root: cwd, turn_timeout_sec: 10 } },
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
      assert.equal(claim.mode, 'readonly')
      const { items } = await south('batch_read', { items: [{ path: 'test.txt' }] })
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
    dispatcher: { dispatch, stop() {}, async probe() { return 'stopped' } },
  })
  let session
  try {
    for (const url of [daemon.northUrl, daemon.southUrl]) allowed.add(new URL(url).origin)
    const remote = createPiNorth({ agent, token: env.HOST, testLoopbackUrl: daemon.northUrl })
    const sessionManager = SessionManager.create(cwd, resolve('sessions'))
    let admitted = 0
    const north = {
      north(actor, name, args, signal) {
        admitted++
        const saved = SessionManager.open(sessionManager.getSessionFile()).getBranch()
        assert.ok(saved.some(e => e.type === 'custom' && e.customType === 'gemux.receipt' &&
          e.data.delegation_id === actor.delegation_id && e.data.branch_id === actor.branch_id))
        return remote.north(actor, name, args, signal)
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
    const host = await createAgentSession({ ...options, sessionManager, resourceLoader, noTools: 'all' })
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
      const recovered = await command('/gemux-resume ' + first.details.delegation_id)
      assert.equal(recovered.content, body)
      assert.equal(wakes, 2)
      const question = await command('/gemux Clarify')
      assert.equal(question.details.next_action, 'needs_input')
      const answer = await command('/gemux-answer ' + question.details.delegation_id + ' yes')
      assert.equal(answer.details.delegation_id, question.details.delegation_id)
      assert.equal(answer.content, body)
      assert.equal(wakes, 4)
    }
    assert.equal(admitted, handoff ? 3 : 5)
    assert.equal(sessionManager.getEntries().some(entry => entry.message?.role === 'assistant'), false)
    assert.equal(refused, 0)
    console.log(`Pi SDK, both loopback MCP endpoints, synthetic executor: ${admitted} commands, ${wakes} wakes, 0 model turns.`)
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
