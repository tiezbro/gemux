import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test } from 'vitest'
import type { Actor, NorthInputs, ToolHost } from '../src/mcp/contracts.js'
import { parseConfig } from '../src/config/schema.js'
import { startDaemon } from '../src/daemon.js'
import { fixedChecks } from '../src/gatekeeper/host-check.js'
import { listenMcp } from '../src/mcp/server.js'
import { createPiNorth, registerPi, type PiExtension, type PiEntry } from '../src/hosts/pi.js'

function piFixture(north: ToolHost['north'], active?: string[]) {
  const events = new Map<string, (event?: { toolName?: string, input?: unknown }) => unknown>()
  const commands = new Map<string, Parameters<PiExtension['registerCommand']>[1]>()
  const tools = new Map<string, Parameters<PiExtension['registerTool']>[0]>()
  const messages: Array<{ content: string; triggerTurn?: boolean }> = []
  const dir = mkdtempSync(join(tmpdir(), 'gemux-pi-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'session.jsonl')
  const entries: PiEntry[] = [{ type: 'message', id: 'root', parentId: null }]
  let branch = [...entries]
  const session = { id: 'session_1', cwd: join(dir, 'fixture'), trusted: true, file: file as string | undefined, persist: true }
  mkdirSync(session.cwd)
  writeFileSync(file, JSON.stringify({ type: 'session', id: session.id }) + '\n' + JSON.stringify(entries[0]) + '\n')
  const ctx = {
    model: active && { id: 'synthetic' },
    get cwd() { return session.cwd },
    isProjectTrusted: () => session.trusted,
    sessionManager: {
      getSessionFile: () => session.file, getSessionId: () => session.id, getBranch: () => [...branch], getEntries: () => [...entries],
    },
  }
  const append = (record: Omit<PiEntry, 'id' | 'parentId'>) => {
    const entry = { ...record, id: 'e' + entries.length, parentId: branch.at(-1)?.id ?? null }
    entries.push(entry)
    branch.push(entry)
    if (session.persist && session.file) appendFileSync(session.file, JSON.stringify(entry) + '\n')
  }
  const pi: PiExtension = {
    getActiveTools: active && (() => active),
    on(event, handler) { events.set(event, handler) },
    registerCommand(name, definition) { commands.set(name, definition) },
    registerTool(definition) { tools.set(definition.name, definition) },
    appendEntry(customType, data) { append({ type: 'custom', customType, data }) },
    sendMessage(message, options) {
      messages.push({ content: message.content, triggerTurn: options?.triggerTurn })
      if (active) append({ type: 'custom_message', ...message })
    },
  }
  registerPi(pi, { agent: 'pi', north: { north } })
  const run = (name: string, text: string) => commands.get(name)!.handler(text, ctx)
  return { pi, ctx, run, events, entries, commands, tools, messages, file, session, append, switchTo: (n: number) => { branch = entries.slice(0, n) } }
}

function delivered(actor: Actor, body = 'Completed.') {
  return {
    delegation_id: actor.delegation_id, status: 'completed', owner: 'developer', next_action: 'none',
    delivery: {
      body, bytes: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex'),
      source: 'original', host_received: false, displayed: false,
    },
  }
}

test('Pi command delegates in the host session and returns the verified body without a model turn', async () => {
  const calls: { actor: Actor, args: NorthInputs['delegate_turn'] }[] = []
  const host = piFixture(async (actor, name, args) => {
    expect(name).toBe('delegate_turn')
    calls.push({ actor, args })
    return delivered(actor, '原样\n交付')
  })
  expect(host.tools.size).toBe(0)
  await host.run('gemux', 'Inspect the tests')
  expect(calls).toMatchObject([{
    actor: { agent: 'pi', trigger: 'manual', cwd: host.session.cwd, session_id: 'session_1', modes: ['readonly'] },
    args: { prompt: 'Inspect the tests', delegation_id: calls[0].actor.delegation_id, mode: 'readonly' },
  }])
  expect(host.messages).toEqual([{ content: '原样\n交付', triggerTurn: false }])
})

test('Pi inherits enabled host tools on each new delegation and keeps an explicit read-only request narrow', async () => {
  const calls: { actor: Actor, args: NorthInputs['delegate_turn'] }[] = []
  const host = piFixture(async (actor, _, args) => {
    calls.push({ actor, args })
    return delivered(actor)
  })
  let tools = ['read', 'write', 'edit', 'bash']
  host.pi.getActiveTools = () => tools
  await host.run('gemux', 'Implement')
  await host.run('gemux', '--readonly Inspect')
  tools = ['read']
  await host.run('gemux', 'Check')
  expect(calls[0].actor.modes).toEqual(['readonly', 'patch', 'exec'])
  expect(calls[0].args.mode).toBeUndefined()
  expect(calls[1].args).toMatchObject({ mode: 'readonly', prompt: 'Inspect' })
  expect(calls[2].actor.modes).toEqual(['readonly'])
  await expect(host.run('gemux-resume', calls[0].actor.delegation_id!)).rejects.toThrow('ROUTE_DENIED')
})

test('Pi follows the native branch, suppresses late output after a switch and refuses untrusted sessions', async () => {
  const calls: Actor[] = []
  let switchOnReply = false
  const host = piFixture(async actor => {
    calls.push(actor)
    if (switchOnReply) host.session.id = 'elsewhere'
    return delivered(actor)
  })
  await host.run('gemux', 'A')
  await host.run('gemux', 'A')
  expect(calls[0].delegation_id).not.toBe(calls[1].delegation_id)
  expect(calls[0].branch_id).toEqual(calls[1].branch_id)
  host.switchTo(1)
  await host.run('gemux', 'A')
  expect(calls[2].branch_id).not.toEqual(calls[0].branch_id)
  switchOnReply = true
  await host.run('gemux', 'Late result')
  expect(host.messages).toHaveLength(3)
  host.session.trusted = false
  await expect(host.run('gemux', 'Refuse')).rejects.toThrow('ROUTE_DENIED')
  expect(calls).toHaveLength(4)
})

test('manual review chooses one explicit scope and reset retries rotate only the current binding once', async () => {
  const calls: { actor: Actor, name: string, args: NorthInputs[keyof NorthInputs] }[] = []
  const host = piFixture(async (actor, name, args) => {
    calls.push({ actor, name, args })
    if (name === 'reset_session') return { status: 'applied', page_cleanup: 'not_requested' }
    return delivered(actor)
  })
  await expect(host.run('gemux-review', '')).rejects.toThrow('REVIEW_SCOPE_REQUIRED')
  await host.run('gemux-review', 'path docs/sample note.md')
  await host.run('gemux-review', 'changes')
  await host.run('gemux-review', 'base main')
  await host.run('gemux-review', 'source original')
  expect(calls.slice(0, 4)).toMatchObject([
    { name: 'cross_review', args: { paths: ['docs/sample note.md'] } },
    { name: 'cross_review', args: { current_changes: true } },
    { name: 'cross_review', args: { base_ref: 'main' } },
    { name: 'cross_review', args: { source_delegation_id: 'original' } },
  ])
  await host.run('gemux-reset', 'Keep the goal')
  await host.run('gemux-reset', 'Keep the goal')
  expect(calls[4]).toMatchObject({ name: 'reset_session', args: { operation_id: expect.any(String), handoff_summary: 'Keep the goal' } })
  expect(calls[5].args).toEqual(calls[4].args)
  expect(host.messages.every(message => message.triggerTurn === false)).toBe(true)
})

test('a clean review reports NO_CHANGES without fabricating a delivery or an approval', async () => {
  const calls: string[] = []
  const host = piFixture(async (actor, name) => {
    calls.push(name)
    return {
      delegation_id: actor.delegation_id, owner: 'reviewer', status: 'completed', next_action: 'none',
      result: { reason: 'NO_CHANGES', files_changed: [] },
    }
  }, ['read'])
  await host.run('gemux-review', 'changes')
  expect(host.messages).toEqual([{ content: expect.stringContaining('NO_CHANGES'), triggerTurn: false }])
  expect(host.messages[0].content).not.toContain('APPROVE')
  expect(calls).toEqual(['cross_review'])
})

test('only manually selected relative text attachments are approved for the current command', async () => {
  const calls: { actor: Actor, args: NorthInputs['delegate_turn'] }[] = []
  const north: ToolHost['north'] = async (actor, _, args) => {
    calls.push({ actor, args })
    return delivered(actor)
  }
  const host = piFixture(north)
  await host.run('gemux', '--readonly --attach "my file.txt" --attach src/a.ts -- inspect this')
  const paths = ['my file.txt', 'src/a.ts']
  expect(calls[0]).toMatchObject({
    actor: { approved_attachments: paths, trigger: 'manual' },
    args: { attachments: paths, mode: 'readonly', prompt: 'inspect this' },
  })
  for (const bad of ['../a', '/tmp/a', '@0/a', 'a/../b']) {
    await expect(host.run('gemux', '--attach ' + bad + ' -- inspect')).rejects.toThrow('ATTACHMENT_FORBIDDEN')
  }
  registerPi(host.pi, { agent: 'pi', north: { north }, allowAuto: true })
  await host.tools.get('gemux_delegate')!.execute('auto', { prompt: '--attach src/a.ts -- inspect' }, undefined, null, host.ctx)
  expect(calls[1].actor.approved_attachments).toBeUndefined()
  expect(calls[1].args.attachments).toBeUndefined()
})

test('Pi acknowledges only native persisted delivery and retries a lost acknowledgement without replaying the body', async () => {
  const actions: unknown[] = []
  let confirmed = false
  const north: ToolHost['north'] = async (actor, _, args) => {
    actions.push(args)
    const result = delivered(actor, '原文\n')
    if ('action' in args && args.action === 'acknowledge') {
      expect(readFileSync(host.file, 'utf8')).toContain('"type":"custom_message"')
      if (!confirmed) {
        confirmed = true
        throw Error('lost reply')
      }
      result.delivery.host_received = true
    }
    return result
  }
  const host = piFixture(north, ['read'])
  await host.run('gemux', 'Read')
  const delegation_id = (actions[0] as Actor).delegation_id!
  const ack = {
    action: 'acknowledge', delegation_id,
    receipt_sha256: createHash('sha256').update('原文\n').digest('hex'),
  }
  expect(actions[1]).toEqual(ack)
  registerPi(host.pi, { agent: 'pi', north: { north } })
  await host.run('gemux-resume', delegation_id)
  expect(actions.slice(2)).toEqual([{ action: 'resume', delegation_id }, ack])
  expect(host.messages).toEqual([{ content: '原文\n', triggerTurn: false }])
})

test('Pi waits for a durable automatic tool result before sending an acknowledgement', async () => {
  const actions: unknown[] = []
  const north: ToolHost['north'] = async (actor, _, args) => {
    actions.push(args)
    return delivered(actor)
  }
  const host = piFixture(north, ['read', 'gemux_delegate'])
  registerPi(host.pi, { agent: 'pi', north: { north }, allowAuto: true })
  const result = await host.tools.get('gemux_delegate')!.execute('call', { prompt: 'Inspect' }, undefined, null, host.ctx)
  expect(actions).toHaveLength(1)
  host.append({ type: 'message', message: { role: 'toolResult', toolName: 'gemux_delegate', details: result.details } })
  await host.events.get('turn_end')?.()
  await host.events.get('agent_settled')?.()
  expect(actions).toHaveLength(2)
  expect(actions[1]).toMatchObject({ action: 'acknowledge', delegation_id: (result.details as Actor).delegation_id })
  expect(host.messages).toHaveLength(0)
})

test('Pi returns clarification to its original command and resumes the same recorded delegation', async () => {
  const calls: { actor: Actor, args: NorthInputs['delegate_turn'] }[] = []
  const host = piFixture(async (actor, _, args) => {
    calls.push({ actor, args })
    if (calls.length === 1) return {
      delegation_id: actor.delegation_id, owner: 'developer', status: 'waiting',
      next_action: 'needs_input', question_id: 'q1', question: 'Keep the header?',
    }
    return delivered(actor)
  })
  await host.run('gemux', 'Inspect export')
  const id = calls[0].actor.delegation_id!
  expect(host.messages[0].content).toContain('Keep the header?')
  expect(host.messages[0].content).toContain('/gemux-answer ' + id)
  await host.run('gemux-answer', id + ' Keep the header')
  expect(calls[1].args).toMatchObject({
    delegation_id: id, operation_id: expect.any(String), action: 'answer', answer: 'Keep the header', question_id: 'q1',
  })
  await host.run('gemux-resume', id)
  expect(calls[2].actor).toEqual(calls[0].actor)
  expect(calls[2].args).toEqual({ delegation_id: id, action: 'resume' })
  await expect(host.run('gemux-resume', 'not_mine')).rejects.toThrow('ROUTE_DENIED')
  expect(calls).toHaveLength(3)
})

test('Pi allows automatic tools only by host opt-in, rejects routing arguments, and binds the native call ID', async () => {
  const calls: Actor[] = []
  const north: ToolHost['north'] = async actor => {
    calls.push(actor)
    return {
      status: 'waiting', owner: 'upstream', delegation_id: actor.delegation_id, next_action: 'handoff_required',
      handoff: { plan: { version: 3 }, completed: ['edit'], files_changed: ['a.txt'] },
    }
  }
  const host = piFixture(north)
  registerPi(host.pi, { agent: 'pi', north: { north }, allowAuto: true })
  const tool = host.tools.get('gemux_delegate')!
  for (const key of ['cwd', 'workspace', 'session_id', 'mode', 'trigger', 'delegation_id']) {
    await expect(tool.execute('native-1', { prompt: 'Read', [key]: 'other' }, undefined, null, host.ctx)).rejects.toThrow('INVALID_REQUEST')
  }
  const run = (call: string) => tool.execute(call, { prompt: 'Read' }, undefined, null, host.ctx)
  const reply = await run('native-1')
  await run('native-1')
  await run('native-2')
  expect(reply.details).toMatchObject({ next_action: 'handoff_required', handoff: { completed: ['edit'] } })
  expect(reply.content[0].text).toContain('a.txt')
  expect(calls[0].trigger).toBe('auto')
  expect(calls[0].delegation_id).toBe(calls[1].delegation_id)
  expect(calls[0].delegation_id).not.toBe(calls[2].delegation_id)
  expect(host.messages).toEqual([])
})

test('Pi does not deliver a mismatched body, leak a transport error, or implicitly retry', async () => {
  const host = piFixture(async actor => ({ ...delivered(actor), delegation_id: 'elsewhere' }))
  await expect(host.run('gemux', 'Read')).rejects.toThrow('INVALID_RESULT')
  let attempts = 0
  const interrupted = piFixture(async () => {
    attempts++
    throw Error('Unexpected sensitive path')
  })
  await expect(interrupted.run('gemux', 'Read')).rejects.toThrow(/^gemux: no confirmed result. Check \/gemux-resume [a-f0-9-]+$/)
  expect(attempts).toBe(1)
})

test('one authenticated Pi invocation reaches the real loopback MCP listener with trusted branch and worktree', async t => {
  const token = 'p'.repeat(36)
  const config = parseConfig({
    server: { admin_token: 'a'.repeat(32), mcp_secret: 'e'.repeat(64) },
    upstream_agents: [{ id: 'pi', type: 'native', adapter: 'pi', token, workspaces: [] }], workspaces: {},
  })
  const actors: Actor[] = []
  const server = await listenMcp({
    testLoopback: true, config: () => config,
    host: {
      async north(actor) {
        if (actors.length) throw Object.assign(new Error('sensitive diagnostics'), { code: 'NOT_CONNECTED' })
        actors.push(actor)
        return delivered(actor)
      },
      async south() { throw Error('not used') },
      async cancel() { throw Error('not used') },
      async status() { throw Error('not used') },
    },
  })
  t.onTestFinished(server.close)
  const direct = { agent: 'pi', token, testLoopbackUrl: server.northUrl }
  const host = piFixture(createPiNorth(direct).north)
  await host.run('gemux', 'Check')
  expect(actors).toMatchObject([{ agent: 'pi', session_id: 'session_1', cwd: host.session.cwd, trigger: 'manual' }])
  expect(host.messages[0].content).toBe('Completed.')
  expect(JSON.stringify(host.entries)).not.toContain(token)
  await expect(host.run('gemux', 'Second')).rejects.toThrow(/^gemux: NOT_CONNECTED$/)
  await expect(host.run('gemux', 'Retry')).rejects.toMatchObject({ result: {
    code: 'NOT_CONNECTED', next_action: 'reconcile', started: null, committed: null, retryable: false,
  } })
  for (const url of ['https://external.invalid/upstream/mcp', server.southUrl, server.northUrl + '?other']) {
    expect(() => createPiNorth({ ...direct, testLoopbackUrl: url })).toThrow('INVALID_CONFIG')
  }
})

test('a revoked Pi editing capability cancels an outstanding request over loopback MCP', async t => {
  const token = 'p'.repeat(36)
  const config = parseConfig({
    server: { admin_token: 'a'.repeat(32), mcp_secret: 'e'.repeat(64) },
    upstream_agents: [{ id: 'pi', type: 'native', adapter: 'pi', token, workspaces: [] }], workspaces: {},
  })
  const tools = ['read', 'edit']
  let cancelled = false
  const server = await listenMcp({ testLoopback: true, config: () => config, host: {
    async north(actor, _, _input, signal) {
      tools.pop()
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 1500)
        signal?.addEventListener('abort', () => { clearTimeout(timer); cancelled = true; resolve() }, { once: true })
      })
      return delivered(actor, 'late')
    },
    async south() { throw Error() }, async cancel() { throw Error() }, async status() { throw Error() },
  } })
  t.onTestFinished(server.close)
  const host = piFixture(createPiNorth({ agent: 'pi', token, testLoopbackUrl: server.northUrl }).north, tools)
  await expect(host.run('gemux', 'Implement')).rejects.toThrow('CONFIG_REVOKED')
  await expect.poll(() => cancelled).toBe(true)
  expect(host.messages).toHaveLength(0)
})

test('Pi refuses a missing, volatile or silently failed session record before dispatch', async () => {
  let requests = 0
  const host = piFixture(async actor => {
    requests++
    const rows = readFileSync(host.file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(rows.at(-1)).toMatchObject({ customType: 'gemux.receipt', data: { delegation_id: actor.delegation_id } })
    return delivered(actor)
  })
  host.session.file = undefined
  await expect(host.run('gemux', 'In memory')).rejects.toThrow('saved Pi session')
  host.session.file = host.file
  host.session.persist = false
  await expect(host.run('gemux', 'Silent failure')).rejects.toThrow('saved Pi session')
  expect(requests).toBe(0)
  host.session.persist = true
  await host.run('gemux', 'Persistent')
  expect(requests).toBe(1)
  rmSync(host.file)
  await expect(host.run('gemux', 'Missing file')).rejects.toThrow('saved Pi session')
  expect(requests).toBe(1)
})

test('Pi session shutdown cannot deliver a late reply into the next extension runtime', async () => {
  const host = piFixture(async actor => {
    host.events.get('session_shutdown')?.()
    return delivered(actor)
  })
  await host.run('gemux', 'Read')
  expect(host.messages).toEqual([])
})

test('Pi can finish a confirmed upstream handoff only from its original branch, preserving the delegation after resume', async () => {
  const calls: { actor: Actor, args: NorthInputs['delegate_turn'] }[] = []
  const host = piFixture(async (actor, _, args) => {
    calls.push({ actor, args })
    if ('action' in args && args.action === 'finish_handoff') return delivered(actor, 'Checked')
    return {
      delegation_id: actor.delegation_id, status: 'waiting', owner: 'upstream', next_action: 'handoff_required',
      handoff: { reason: 'Local validation', completed: ['read'], files_changed: [] },
    }
  })
  await host.run('gemux', 'Check locally')
  const id = calls[0].actor.delegation_id!
  expect(host.messages[0].content).toContain('/gemux-finish ' + id)
  await host.run('gemux-resume', id)
  await expect(host.run('gemux-finish', 'other-id Claimed')).rejects.toThrow('ROUTE_DENIED')
  await host.run('gemux-finish', id + ' Checked')
  expect(calls[2].actor).toEqual(calls[0].actor)
  expect(calls[2].args).toEqual({
    action: 'finish_handoff', delegation_id: id, body: 'Checked', operation_id: expect.any(String),
  })
  await expect(host.run('gemux-finish', id + ' Again')).rejects.toThrow('INVALID_REQUEST')
  expect(calls).toHaveLength(3)
  expect(host.messages.at(-1)?.content).toBe('Checked')
})

test('Pi distinguishes a pending upstream handoff from a developer status or another native branch', async () => {
  let id = ''
  let count = 0
  const host = piFixture(async actor => {
    id = actor.delegation_id!
    count++
    return { delegation_id: id, status: 'waiting', owner: 'developer', next_action: 'handoff_required' }
  })
  await host.run('gemux', 'Inspect')
  await expect(host.run('gemux-finish', id + ' Completed')).rejects.toThrow('INVALID_REQUEST')
  host.switchTo(1)
  await expect(host.run('gemux-finish', id + ' Completed')).rejects.toThrow('ROUTE_DENIED')
  expect(count).toBe(1)
})

test('the original Pi session continues from the server checkpoint with no second delegation or user turn', async () => {
  const calls: { actor: Actor, args: NorthInputs['delegate_turn'] }[] = []
  const north: ToolHost['north'] = async (actor, _, params) => {
    const args: NorthInputs['delegate_turn'] = params
    calls.push({ actor, args })
    const delegation_id = actor.delegation_id
    if (args.action === 'finish_handoff') return { ...delivered(actor, 'Verified'), owner: 'upstream' }
    if (args.action === 'takeover') {
      return { delegation_id, takeover_result: args.tool === 'claim_turn'
        ? { role: 'upstream', mode: 'patch', prompt: 'Implement both changes', snapshot: {}, applied: ['step1'] }
        : { accepted: true, verification_errors: [] } }
    }
    return {
      delegation_id, status: 'waiting', owner: 'upstream', next_action: 'handoff_required',
      handoff: { reason: 'DISPATCH_FAILED', fault: true, applied: ['step1'], files_changed: ['first'] },
    }
  }
  const host = piFixture(north, ['read', 'edit', 'gemux_takeover', 'gemux_delegate'])
  registerPi(host.pi, { agent: 'pi', north: { north }, allowAuto: true })
  await host.run('gemux', 'Implement both changes')
  const original = calls[0].actor
  const delegation_id = original.delegation_id
  expect(calls[1]).toMatchObject({ actor: original, args: { action: 'takeover', delegation_id, tool: 'claim_turn', args: {} } })
  expect(host.messages).toHaveLength(1)
  expect(host.messages[0].triggerTurn).toBe(true)
  expect(host.messages[0].content).toContain('step1')
  const takeover = host.tools.get('gemux_takeover')!
  const run = (params: unknown) => takeover.execute('call-1', params, undefined, null, host.ctx)
  for (const bad of [
    { delegation_id: 'unknown', tool: 'claim_turn', args: {} },
    { delegation_id, tool: 'claim_turn', args: { turn_id: 'invented' } },
    { delegation_id, tool: 'submit_turn', args: { action: 'handoff' } },
    { delegation_id, tool: 'submit_turn', args: { action: 'verify', operation_id: 'forged' } },
  ]) await expect(run(bad)).rejects.toThrow()
  expect(await host.events.get('tool_call')?.({ toolName: 'edit' })).toMatchObject({ block: true })
  await expect(host.tools.get('gemux_delegate')!.execute('next', { prompt: 'Retry' }, undefined, null, host.ctx)).rejects.toThrow()
  expect(calls).toHaveLength(2)
  const check = await run({ delegation_id, tool: 'submit_turn', args: { action: 'verify' } })
  expect(check.details).toMatchObject({ accepted: true })
  expect(calls[2]).toMatchObject({ actor: original, args: {
    action: 'takeover', delegation_id, tool: 'submit_turn', args: { action: 'verify', operation_id: expect.any(String) },
  } })
  const done = await takeover.execute('call-2', { delegation_id, tool: 'finish_handoff', args: { body: 'Verified' } }, undefined, null, host.ctx)
  expect(done.details).toMatchObject({ status: 'completed', owner: 'upstream' })
  expect(calls[3]).toMatchObject({ actor: original, args: { action: 'finish_handoff', delegation_id, body: 'Verified' } })
  expect(host.messages).toHaveLength(1)
  await expect(run({ delegation_id, tool: 'claim_turn', args: {} })).rejects.toThrow()
  await expect(host.tools.get('gemux_delegate')!.execute('late', { prompt: 'Retry' }, undefined, null, host.ctx)).rejects.toThrow()
  await host.events.get('agent_settled')?.()
  expect(await host.events.get('tool_call')?.({ toolName: 'edit' })).toBeUndefined()
})

test('loopback MCP lets only the original Pi session finish a partial patch and verifies the exact final version', async t => {
  let remote: Pick<ToolHost, 'north'>
  const actors: Actor[] = []
  const host = piFixture(async (actor, name, args, signal) => {
    actors.push(actor)
    return remote.north(actor, name, args, signal)
  }, ['read', 'edit', 'gemux_takeover'])
  const root = realpathSync(host.session.cwd)
  const paths = ['first.txt', 'last.txt']
  const [first, last] = paths.map(path => join(root, path))
  for (const file of [first, last]) writeFileSync(file, 'before')
  const configPath = join(root, '..', 'config.yaml')
  const token = 'p'.repeat(32)
  writeFileSync(configPath, JSON.stringify({
    server: { mcp_secret: '${SOUTH}', admin_token: '${ADMIN}' },
    upstream_agents: [{ id: 'pi', type: 'native', adapter: 'pi', token: '${HOST}', workspaces: ['demo'] }],
    workspaces: { demo: {
      root, trusted: true, allowed_write_globs: paths, modes: ['readonly', 'patch'],
      presets: { fixture: { cmd: 'gemux:assert', kind: 'test', usage: ['verify'], min_tests: 2, inputs: paths } },
      gatekeeper: { verify_presets: ['fixture'] },
    } },
  }))
  const verification = fixedChecks([{ root, paths, check(files) {
    const assertions = paths.filter(file => files[file] !== 'after')
      .map(file => ({ file, line: 1, column: 1, message: 'Unfinished' }))
    return { passed: 2 - assertions.length, assertions }
  } }])
  let dispatches = 0
  let stopped = false
  let firstStamp: bigint | undefined
  const daemon = await startDaemon({
    stateDir: join(root, '..', 'state'), configPath, testLoopback: true,
    env: { HOST: token, SOUTH: 'd'.repeat(64), ADMIN: 'a'.repeat(32) },
    dispatcher: {
      verification, stop() { stopped = true }, async probe() { return stopped ? 'stopped' : 'unknown' },
      async dispatch({ executor, turn_id }) {
        dispatches++
        const call = daemon.engine.south.bind(daemon.engine)
        await call(executor, 'claim_turn', { turn_id })
        const { items } = await call(executor, 'batch_read', { turn_id, items: [{ path: paths[0] }] }) as { items: { sha256: string }[] }
        await call(executor, 'submit_turn', {
          turn_id, action: 'plan', operation_id: 'plan', plan: { version: 1, steps: [
            { id: 'first', description: 'First', paths: [paths[0]] },
            { id: 'last', description: 'Last', paths: [paths[1]], depends_on: ['first'] },
          ] },
        })
        await call(executor, 'safe_patch', {
          turn_id, operation_id: 'first', step_id: 'first', plan_version: 1,
          edits: [{ path: paths[0], expected_sha256: items[0].sha256, old_str: 'before', new_str: 'after' }],
        })
        firstStamp = statSync(first, { bigint: true }).mtimeNs
        await call(executor, 'submit_turn', { turn_id, operation_id: 'return', action: 'handoff', reason: 'Needs Pi' })
      },
    },
  })
  t.onTestFinished(daemon.close)
  remote = createPiNorth({ agent: 'pi', token, testLoopbackUrl: daemon.northUrl })
  await host.run('gemux', 'Change both from before to after')
  const original = actors[0]
  const delegation_id = original.delegation_id!
  expect(stopped).toBe(true)
  expect(host.messages[0]).toMatchObject({ triggerTurn: true })
  expect(host.messages[0].content).toContain('"applied":["first"]')
  await expect(remote.north({ ...original, session_id: 'other' }, 'delegate_turn', {
    action: 'takeover', delegation_id, tool: 'claim_turn', args: {},
  })).rejects.toThrow()
  const run = async (tool: string, args: unknown) => {
    const result = await host.tools.get('gemux_takeover')!.execute(tool, { delegation_id, tool, args }, undefined, null, host.ctx)
    return result.details
  }
  await expect(run('finish_handoff', { body: 'Unsupported success' })).rejects.toThrow('VERIFICATION_REQUIRED')
  const { items } = await run('batch_read', { items: paths.map(path => ({ path })) }) as { items: { text: string, sha256: string }[] }
  expect(items.map(item => item.text)).toEqual(['after', 'before'])
  const patch = {
    step_id: 'last', plan_version: 1,
    edits: [{ path: paths[1], expected_sha256: items[1].sha256, old_str: 'before', new_str: 'after' }],
  }
  const receipt = await run('safe_patch', patch)
  expect(receipt).toMatchObject({ changed: ['last.txt'] })
  expect(await run('safe_patch', patch)).toEqual(receipt)
  expect(await run('submit_turn', { action: 'verify' })).toMatchObject({ accepted: true })
  const done = await host.tools.get('gemux_takeover')!.execute('done', {
    delegation_id, tool: 'finish_handoff', args: { body: 'Checked both' },
  }, undefined, null, host.ctx)
  expect(done.details).toMatchObject({ delegation_id, status: 'completed', owner: 'upstream' })
  expect(statSync(first, { bigint: true }).mtimeNs).toBe(firstStamp)
  expect(readFileSync(last, 'utf8')).toBe('after')
  expect(dispatches).toBe(1)
  expect(actors.every(actor => actor.caller === original.caller && actor.delegation_id === delegation_id)).toBe(true)
})

test.each(['verify', 'finish', 'stale', 'other-host', 'unconfirmed'])(
  'only a confirmed OMP handoff conflict can reject its own delegation (%s)', async kind => {
    const { NorthRefusal } = await import('../src/hosts/pi-client.js')
    const calls: { actor: Actor, args: NorthInputs['delegate_turn'] }[] = []
    const north: ToolHost['north'] = async (actor, _, params) => {
      const args: NorthInputs['delegate_turn'] = params
      calls.push({ actor, args })
      const delegation_id = actor.delegation_id
      if (!args.action) return {
        delegation_id, status: 'waiting', owner: 'upstream', next_action: 'handoff_required',
        handoff: { conflicts: ['peer.py'], applied: ['one'] },
      }
      if (args.tool === 'claim_turn') return {
        delegation_id, takeover_result: { role: 'upstream', snapshot: {}, mode: 'patch' },
      }
      if (String(args.action) === 'reject_conflict') return {
        delegation_id, status: 'cancelled', next_action: 'none', error: { code: 'HANDOFF_CONFLICT' },
      }
      if (kind === 'unconfirmed') throw new Error('HANDOFF_CONFLICT')
      throw new NorthRefusal({ code: kind === 'stale' ? 'STALE_READ' : 'HANDOFF_CONFLICT',
        started: false, committed: false, next_action: 'reconcile', retryable: false })
    }
    const host = piFixture(north, ['edit', 'bash', 'gemux_takeover'])
    if (kind !== 'other-host') registerPi(host.pi, { agent: 'omp', north: { north } })
    await host.run('gemux', 'preserve peer work')
    const actor = calls[0].actor
    const delegation_id = actor.delegation_id
    const call = () => host.tools.get('gemux_takeover')!.execute('one', {
      delegation_id, tool: kind === 'finish' ? 'finish_handoff' : 'submit_turn',
      args: kind === 'finish' ? { body: 'unverified' } : { action: 'verify' },
    }, undefined, null, host.ctx)
    if (kind === 'verify' || kind === 'finish') {
      const result = await call()
      expect(result.details).toMatchObject({ delegation_id, status: 'cancelled', error: { code: 'HANDOFF_CONFLICT' } })
      expect(result.details).not.toHaveProperty('delivery')
      expect(result.content[0].text).toContain('HANDOFF_CONFLICT')
      expect(calls[3]).toEqual({ actor, args: { action: 'reject_conflict', delegation_id } })
      await expect(call()).rejects.toThrow('ROUTE_DENIED')
      expect(calls).toHaveLength(4)
    } else {
      await expect(call()).rejects.toThrow()
      expect(calls).toHaveLength(3)
    }
    expect(calls.filter(c => !c.args.action)).toHaveLength(1)
    expect(calls.some(c => c.args.action === 'acknowledge')).toBe(false)
  })
