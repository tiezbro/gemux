import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, expect, it, vi } from 'vitest'
import { load } from '../src/config/file.js'
import { problem } from '../src/config/schema.js'
import { startDaemon } from '../src/daemon.js'
import type { Actor, NorthInputs, ToolHost } from '../src/mcp/contracts.js'
import { listenMcp } from '../src/mcp/server.js'

const cleanup: (() => Promise<void>)[] = []
// A flagged Vitest worker can import SQLite even when a fresh child cannot.
const nodeArgs = [...process.execArgv.filter(flag => flag === '--experimental-sqlite'),
  '--import', createRequire(import.meta.url).resolve('tsx'), '--input-type=module', '-e']

// Observe outgoing MCP notifications at the HTTP boundary. A process can
// exit before a spurious cancellation reaches the daemon, masking the bug.
const observeCancellation = `
  const request = globalThis.fetch
  const active = new Map()
  let cancellations = 0
  globalThis.fetch = (url, init) => {
    if (typeof init?.body === 'string') {
      const frame = JSON.parse(init.body)
      const session = new Headers(init.headers).get('mcp-session-id')
      if (frame.method === 'tools/call') active.set(session, frame.id)
      if (frame.method === 'notifications/cancelled' && active.get(session) === frame.params.requestId) cancellations++
    }
    return request(url, init)
  }
  process.stdin.once('end', () => setImmediate(() => console.error('stdio-eof:' + cancellations)))
`
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
})

async function fixture(explicit = true) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'gemux-stdio-')))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'gemux.yaml')
  const envFile = join(dir, 'private.env')
  const cwd = join(dir, 'workspace')
  await mkdir(cwd)
  const token = 'synthetic-stdio-agent-token-'.repeat(2)
  await writeFile(envFile, ['TEST_SECRET=' + '1'.repeat(64), 'TEST_ADMIN=' + '2'.repeat(64), 'TEST_AGENT=' + token].join('\n'))
  await writeFile(configPath, JSON.stringify({
    server: { mcp_secret: '${TEST_SECRET}', admin_token: '${TEST_ADMIN}', delegation: 'auto' },
    workspaces: { local: { root: cwd, trusted: true, delegation: 'auto' } },
    upstream_agents: [{
      id: 'host', token: '${TEST_AGENT}', type: 'native', adapter: 'stdio', workspaces: ['local'], delegation: 'auto',
      ...(explicit && { modes: ['readonly', 'patch', 'exec'] }),
    }],
  }))
  const { config } = await load(configPath, { envFile })
  const calls: { actor: Actor, name: keyof NorthInputs, args: NorthInputs[keyof NorthInputs] }[] = []
  const ongoing: { signal?: AbortSignal, finish: () => void }[] = []
  const denied = async () => { throw problem('FORBIDDEN') }
  const host: ToolHost = {
    south: denied, status: denied, cancel: denied,
    async north(actor, name, args, signal) {
      calls.push({ actor, name, args })
      if ('prompt' in args && args.prompt === 'hold') {
        await new Promise<void>(finish => ongoing.push({ signal, finish }))
      }
      if (name === 'reset_session') return { status: 'registered', page_cleanup: 'not_requested' }
      if ('prompt' in args && args.prompt === 'fail') throw problem('CONFIG_REVOKED')
      return {
        delegation_id: actor.delegation_id, status: 'completed', owner: 'developer', next_action: 'none',
        result: { summary: 'ok' },
      }
    },
  }
  const server = await listenMcp({ config: () => config, host, testLoopback: true })
  cleanup.push(server.close)
  async function connect(env: Record<string, string>, roots?: string[], testLoopbackUrl = server.northUrl,
    onEof?: (cancelled: number) => void) {
    const settings = { configPath, envFile, agent: 'host', testLoopbackUrl }
    const source = new URL('../src/hosts/stdio.ts', import.meta.url).href
    const command = 'import { runStdioHost } from ' + JSON.stringify(source) + '\nawait runStdioHost(' + JSON.stringify(settings) + ')' +
      (onEof ? observeCancellation : '')
    const transport = new StdioClientTransport({
      command: process.execPath, cwd, env: { ...env, HOME: dir },
      args: [...nodeArgs, command], stderr: onEof ? 'pipe' : 'inherit',
    })
    if (onEof) {
      const stderr = transport.stderr
      if (!(stderr instanceof Readable)) throw new Error('Missing child observation stream')
      createInterface({ input: stderr }).on('line', line => {
        if (line.startsWith('stdio-eof:')) onEof(Number(line.slice('stdio-eof:'.length)))
      })
    }
    const client = new Client({ name: 'synthetic-host', version: '1' }, { capabilities: roots ? { roots: {} } : {} })
    if (roots) client.setRequestHandler(ListRootsRequestSchema,
      () => ({ roots: roots.map(path => ({ uri: pathToFileURL(path).href })) }))
    cleanup.push(() => client.close())
    await client.connect(transport, { timeout: 5000 })
    return client
  }
  function hook(host: string, input: unknown) {
    const source = new URL('../src/hosts/stdio-hook.ts', import.meta.url).href
    const settings = { configPath, envFile, agent: 'host', host }
    const command = 'import { runHostHook } from ' + JSON.stringify(source) + '\nawait runHostHook(' + JSON.stringify(settings) + ')'
    const output = execFileSync(process.execPath, [...nodeArgs, command], {
      cwd, env: { HOME: dir, PATH: process.env.PATH }, input: JSON.stringify(input), encoding: 'utf8', timeout: 5000,
    })
    return JSON.parse(output)
  }
  return { connect, hook, calls, cwd, token, configPath, envFile, dir, ongoing }
}

it('carries only launcher evidence over real stdio and loopback HTTP, preserving the daemon reply', async () => {
  const { connect, calls, cwd, token } = await fixture()
  const actor = {
    caller: 'child', parent: 'parent', controller: 'main', session_id: 'saved', branch_id: 'fork',
    cwd, trigger: 'manual', modes: ['readonly', 'patch'],
  }
  const client = await connect({ GEMUX_HOST_CONTEXT: JSON.stringify(actor) })
  expect(client.getServerVersion()?.icons?.[0].src.startsWith('data:image/png;base64,')).toBe(true)
  const { tools } = await client.listTools()
  expect(tools.map(t => t.name).sort()).toEqual(['cross_review', 'delegate_turn', 'reset_session'])
  expect(JSON.stringify(tools)).not.toContain(token)
  expect(tools.find(t => t.name === 'delegate_turn')?.inputSchema.properties).not.toHaveProperty('session_id')
  const reply = await client.callTool({ name: 'delegate_turn', arguments: { prompt: 'do work', mode: 'patch' } })
  expect(reply).toMatchObject({ isError: false, structuredContent: { status: 'completed', result: { summary: 'ok' } } })
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ name: 'delegate_turn', actor: { ...actor, agent: 'host' }, args: { prompt: 'do work' } })
  expect(reply.structuredContent).toMatchObject({ delegation_id: calls[0].actor.delegation_id })
  const failure = await client.callTool({ name: 'delegate_turn', arguments: { prompt: 'fail' } })
  expect(failure).toMatchObject({ isError: true, structuredContent: { code: 'CONFIG_REVOKED', retryable: false } })
  expect(JSON.stringify([reply, failure])).not.toContain(token)
})

it('forwards explicit MCP cancellation while leaving an interrupted connection recoverable', async () => {
  const { connect, ongoing, cwd } = await fixture()
  const actor = { caller: 'trusted', session_id: 'saved', cwd, modes: ['readonly'], trigger: 'manual' }
  let observed!: (count: number) => void
  const eof = new Promise<number>(resolve => { observed = resolve })
  const client = await connect({ GEMUX_HOST_CONTEXT: JSON.stringify(actor) }, undefined, undefined, observed)
  const call = (signal?: AbortSignal) => client.callTool(
    { name: 'delegate_turn', arguments: { prompt: 'hold' } }, undefined, { signal }).catch(() => undefined)
  const controller = new AbortController()
  const first = call(controller.signal)
  await vi.waitFor(() => expect(ongoing).toHaveLength(1))
  const second = call()
  await vi.waitFor(() => expect(ongoing).toHaveLength(2))
  controller.abort()
  await vi.waitFor(() => expect(ongoing[0].signal?.aborted).toBe(true))
  expect(ongoing[1].signal?.aborted).toBe(false)
  ongoing[0].finish()
  await first
  // Wait for the actual child to consume EOF, release the daemon-side hold,
  // and check again after teardown so a late cancellation cannot escape.
  const closing = client.close()
  try {
    expect(await eof).toBe(1)
    expect(ongoing[1].signal?.aborted).toBe(false)
  } finally {
    ongoing[1].finish()
    await Promise.all([second, closing])
  }
  expect(ongoing[1].signal?.aborted).toBe(false)
})

it('pairs concurrent Codex calls with their own host metadata, preserves the original ID on retry and narrows permissions', async () => {
  const { connect, calls, cwd } = await fixture()
  const client = await connect({ GEMUX_HOST: 'codex' })
  const metadata = (threadId: string, mode: string) => ({
    threadId, callId: 'native-call', 'x-codex-turn-metadata': { thread_id: threadId, sandbox_mode: mode },
  })
  const call = (thread: string, profile: string, mode: string) => client.callTool({
    name: 'delegate_turn', arguments: { prompt: 'same', mode }, _meta: metadata(thread, profile),
  })
  const [a, b] = await Promise.all([
    call('thread-A', 'workspace-write', 'patch'), call('thread-B', 'read-only', 'readonly'),
  ])
  expect(a.isError).toBe(false)
  expect(b.isError).toBe(false)
  expect(calls).toHaveLength(2)
  const first = calls.find(c => c.actor.session_id === 'thread-A')!
  const second = calls.find(c => c.actor.session_id === 'thread-B')!
  expect(first.actor).toMatchObject({ cwd, trigger: 'auto', modes: ['readonly', 'patch', 'exec'] })
  expect(second.actor).toMatchObject({ cwd, trigger: 'auto', modes: ['readonly'] })
  expect(first.actor.caller).not.toBe(second.actor.caller)
  expect(first.actor.delegation_id).not.toBe(second.actor.delegation_id)
  expect((await call('thread-A', 'workspace-write', 'patch')).structuredContent).toEqual(a.structuredContent)
  expect(await call('thread-B', 'read-only', 'patch')).toMatchObject({ isError: true, structuredContent: { code: 'ROUTE_DENIED' } })
  expect(calls).toHaveLength(3)
})

it('limits Claude startup IDs to isolated tasks, with continuation restricted to the same original delegation', async () => {
  const { connect, calls, cwd } = await fixture()
  const client = await connect({ GEMUX_HOST: 'claude', CLAUDE_CODE_SESSION_ID: 'launch', CLAUDE_PROJECT_DIR: cwd })
  const first = await client.callTool({ name: 'delegate_turn', arguments: { prompt: 'first' } })
  expect(first.isError).toBe(false)
  expect((await client.callTool({ name: 'delegate_turn', arguments: { prompt: 'second' } })).isError).toBe(false)
  const delegation_id = calls[0].actor.delegation_id
  expect((await client.callTool({ name: 'delegate_turn', arguments: { action: 'resume', delegation_id } })).isError).toBe(false)
  expect(calls[0].actor.session_id).not.toBe(calls[1].actor.session_id)
  expect(calls[0].actor).toEqual(calls[2].actor)
  expect(calls[0].actor).toMatchObject({ trigger: 'auto', modes: ['readonly'] })
  const unconfirmed = await client.callTool({ name: 'reset_session', arguments: { operation_id: 'rotate' } })
  expect(unconfirmed).toMatchObject({ isError: true, structuredContent: { code: 'HOST_CONTEXT_REQUIRED' } })
  expect(calls).toHaveLength(3)
})

it('allows tool listing but no dispatch or synthetic receipt without an authenticated host context', async () => {
  const { connect, calls } = await fixture()
  const client = await connect({ GEMUX_HOST: 'antigravity' })
  expect((await client.listTools()).tools).toHaveLength(3)
  const refused = await client.callTool({ name: 'delegate_turn', arguments: { prompt: 'do work' }, _meta: { threadId: 'fake' } })
  expect(refused).toMatchObject({
    isError: true, structuredContent: { code: 'HOST_CONTEXT_REQUIRED', started: false, committed: false, next_action: 'none' },
  })
  for (const params of [
    { prompt: 'do work', caller: 'user' }, { prompt: 'do work', session_id: 'user' },
    { prompt: 'do work', workspace: 'local' }, { prompt: 'do work', trigger: 'manual' },
    { action: 'acknowledge', delegation_id: 'fake', displayed: true, receipt_sha256: 'a'.repeat(64) },
  ]) {
    await expect(client.callTool({ name: 'delegate_turn', arguments: params })).rejects.toMatchObject({ code: -32602 })
  }
  expect(calls).toHaveLength(0)
})

it('checks client roots per call, refuses ambiguous roots and preserves original caller restrictions for review and reset', async () => {
  const { connect, calls, cwd } = await fixture()
  const roots = [cwd, tmpdir()]
  const context = { caller: 'trusted', session_id: 'a', cwd, modes: ['readonly'], trigger: 'manual' }
  const client = await connect({ GEMUX_HOST_CONTEXT: JSON.stringify(context) }, roots)
  const review = () => client.callTool({ name: 'cross_review', arguments: { paths: ['value.txt'] } })
  expect(await review()).toMatchObject({ isError: true, structuredContent: { code: 'ROUTE_DENIED' } })
  expect(calls).toHaveLength(0)
  roots.pop()
  expect((await review()).isError).toBe(false)
  expect((await client.callTool({ name: 'reset_session', arguments: { operation_id: 'rotate' } })).isError).toBe(false)
  expect(calls).toMatchObject([{ name: 'cross_review', actor: context }, { name: 'reset_session', actor: context }])
})

it('refuses mismatched metadata or a sandbox escalation even when an ambient override is present', async () => {
  const { connect, calls, cwd } = await fixture()
  const override = { caller: 'other', session_id: 'saved', cwd, modes: ['readonly', 'patch'], trigger: 'manual' }
  const client = await connect({ GEMUX_HOST: 'codex', GEMUX_HOST_CONTEXT: JSON.stringify(override) })
  const call = (_meta: Record<string, unknown>) => client.callTool({
    name: 'delegate_turn', arguments: { prompt: 'do work', mode: 'patch' }, _meta,
  })
  expect(await call({})).toMatchObject({ isError: true, structuredContent: { code: 'HOST_CONTEXT_REQUIRED' } })
  expect(await call({ threadId: 'x', 'x-codex-turn-metadata': { thread_id: 'y' } }))
    .toMatchObject({ isError: true, structuredContent: { code: 'HOST_CONTEXT_INVALID' } })
  expect(await call({ threadId: 'x' })).toMatchObject({ isError: true, structuredContent: { code: 'ROUTE_DENIED' } })
  expect(calls).toHaveLength(0)
})

it('accepts a host-issued Claude PreToolUse reference once for the original tool and inputs without approving permissions', { timeout: 30_000 }, async () => {
  const { connect, hook, calls, cwd, token } = await fixture()
  const client = await connect({ GEMUX_HOST: 'claude', GEMUX_HOOK_REQUIRED: '1' })
  const tool_input = { prompt: 'edit this', mode: 'patch' }
  const event = {
    hook_event_name: 'PreToolUse', session_id: 'active-chat', cwd, permission_mode: 'acceptEdits',
    tool_name: 'mcp__gemux__delegate_turn', mcp_server: { name: 'gemux', source: 'user' },
    tool_use_id: 'native-call', tool_input,
  }
  const reply = hook('claude', event)
  expect(reply.hookSpecificOutput).not.toHaveProperty('permissionDecision')
  const args = reply.hookSpecificOutput.updatedInput
  expect(args).toMatchObject({ ...tool_input, gemux_context: expect.stringMatching(/^[0-9a-f]{32}$/) })
  expect(JSON.stringify(reply)).not.toContain(token)
  const execute = () => client.callTool({ name: 'delegate_turn', arguments: args })
  expect((await execute()).isError).toBe(false)
  expect(calls[0]).toMatchObject({ actor: { session_id: 'active-chat', cwd, trigger: 'auto', modes: ['readonly', 'patch'] }, args: tool_input })
  expect(calls[0].args).not.toHaveProperty('gemux_context')
  expect((await execute()).isError).toBe(true)
  expect(calls).toHaveLength(1)
  const tampered = hook('claude', { ...event, tool_use_id: 'second' }).hookSpecificOutput.updatedInput
  const changed = await client.callTool({ name: 'delegate_turn', arguments: { ...tampered, prompt: 'other' } })
  expect(changed).toMatchObject({ isError: true, structuredContent: { code: 'HOST_CONTEXT_INVALID' } })
  expect(hook('claude', { ...event, mcp_server: { name: 'gemux', source: 'project' } }))
    .toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
  expect(hook('claude', { ...event, tool_name: 'mcp__other__delegate_turn' })).toEqual({})
  expect(calls).toHaveLength(1)
})

it.each([true, false])('honors the Antigravity hook workspace and explicit agent grant (%s), without inheriting parent access', { timeout: 30_000 }, async explicit => {
  const { connect, hook, calls, cwd, token } = await fixture(explicit)
  const client = await connect({ GEMUX_HOST: 'antigravity', GEMUX_HOOK_REQUIRED: '1' })
  const subdir = join(cwd, 'scope')
  await mkdir(subdir)
  const invoke = (conversationId: string, mode: string) => {
    const args = { prompt: 'same', mode }
    const event = {
      hookEventName: 'PreToolUse', conversationId, cwd: subdir, rootConversationId: 'main', workspacePaths: [cwd],
      toolCall: { id: 'original-call', name: 'mcp_gemux_delegate_turn', args },
    }
    const result = hook('antigravity', event)
    expect(result).toEqual({ overwrite: { gemux_context: expect.stringMatching(/^[a-f0-9]{32}$/) } })
    expect(JSON.stringify(result)).not.toContain(token)
    return client.callTool({ name: 'delegate_turn', arguments: { ...args, ...result.overwrite } })
  }
  expect((await invoke('main', 'patch')).isError).toBe(!explicit)
  expect((await invoke('child', 'patch')).isError).toBe(true)
  expect((await invoke('child', 'readonly')).isError).toBe(false)
  expect(calls.at(-1)?.actor).toMatchObject({
    cwd: subdir, trigger: 'auto', session_id: 'child', controller: expect.any(String), modes: ['readonly'],
  })
  expect(calls).toHaveLength(explicit ? 2 : 1)
})

it('blocks a missing managed hook and refuses to turn plan mode into delegated editing', async () => {
  const { connect, hook, calls, cwd } = await fixture()
  const client = await connect({
    GEMUX_HOST: 'claude', GEMUX_HOOK_REQUIRED: '1', CLAUDE_PROJECT_DIR: cwd, CLAUDE_CODE_SESSION_ID: 'launch',
  })
  const tool_input = { prompt: 'work' }
  expect(await client.callTool({ name: 'delegate_turn', arguments: tool_input }))
    .toMatchObject({ isError: true, structuredContent: { code: 'HOST_CONTEXT_REQUIRED' } })
  const event = {
    hook_event_name: 'PreToolUse', session_id: 'active-chat', cwd, permission_mode: 'plan',
    tool_name: 'mcp__gemux__delegate_turn', mcp_server: { name: 'gemux', source: 'user' },
    tool_use_id: 'native-call', tool_input: { ...tool_input, mode: 'patch' },
  }
  const args = hook('claude', event).hookSpecificOutput.updatedInput
  expect(await client.callTool({ name: 'delegate_turn', arguments: args }))
    .toMatchObject({ isError: true, structuredContent: { code: 'ROUTE_DENIED' } })
  expect(calls).toHaveLength(0)
})

it('routes concurrent hook-backed calls through the real daemon to distinct subdirectories and rejects cross-session resume',
  { timeout: 30_000 }, async () => {
    const { connect, hook, cwd, configPath, envFile, dir } = await fixture()
    const paths = [join(cwd, 'first'), join(cwd, 'second')]
    for (const [i, path] of paths.entries()) {
      await mkdir(path)
      await writeFile(join(path, 'note.txt'), 'own file ' + i)
    }
    let dispatched = 0
    const daemon = await startDaemon({
      configPath, envFile, stateDir: join(dir, 'state'), testLoopback: true,
      dispatcher: {
        async dispatch({ executor, turn_id }) {
          dispatched++
          const call = daemon.engine.south.bind(daemon.engine)
          await call(executor, 'claim_turn', { turn_id })
          const read = await call(executor, 'batch_read', { turn_id, items: [{ path: 'note.txt' }] }) as { items: { text: string }[] }
          await call(executor, 'submit_turn', { action: 'deliver', operation_id: 'result', turn_id, body: read.items[0].text })
        },
      },
    })
    cleanup.push(daemon.close)
    const client = await connect({ GEMUX_HOST: 'antigravity', GEMUX_HOOK_REQUIRED: '1' }, [cwd], daemon.northUrl)
    const run = (i: number, args: Record<string, unknown>) => {
      const conversationId = 'session-' + i
      const { overwrite } = hook('antigravity', {
        hookEventName: 'PreToolUse', conversationId, cwd: paths[i], rootConversationId: conversationId, workspacePaths: [cwd],
        toolCall: { id: 'native-call', name: 'mcp_gemux_delegate_turn', args },
      })
      return client.callTool({ name: 'delegate_turn', arguments: { ...args, ...overwrite } })
    }
    const replies = await Promise.all([0, 1].map(i => run(i, { prompt: 'read note.txt', mode: 'readonly' })))
    for (const [i, reply] of replies.entries()) {
      expect(reply).toMatchObject({
        isError: false, structuredContent: {
          status: 'completed', delivery: { body: 'own file ' + i, host_received: false, displayed: false },
        },
      })
    }
    const { delegation_id } = replies[0].structuredContent as Record<string, unknown>
    expect(await run(1, { action: 'resume', delegation_id })).toMatchObject({
      isError: true, structuredContent: { code: 'FORBIDDEN' },
    })
    expect(await run(0, { action: 'resume', delegation_id })).toMatchObject({ isError: false })
    expect(dispatched).toBe(2)
  })
