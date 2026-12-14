import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test } from 'vitest'
import type { Actor, NorthInputs, ToolHost } from '../src/mcp/contracts.js'
import { parseConfig } from '../src/config/schema.js'
import { listenMcp } from '../src/mcp/server.js'
import { createPiNorth, registerPi, type PiExtension, type PiEntry } from '../src/hosts/pi.js'

function piFixture(north: ToolHost['north']) {
  const events = new Map<string, () => void>()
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
    get cwd() { return session.cwd },
    isProjectTrusted: () => session.trusted,
    sessionManager: {
      getSessionFile: () => session.file, getSessionId: () => session.id, getBranch: () => [...branch], getEntries: () => [...entries],
    },
  }
  const pi: PiExtension = {
    on(event, handler) { events.set(event, handler) },
    registerCommand(name, definition) { commands.set(name, definition) },
    registerTool(definition) { tools.set(definition.name, definition) },
    appendEntry(customType, data) {
      const entry = { type: 'custom', id: 'e' + entries.length, parentId: branch.at(-1)?.id ?? null, customType, data }
      entries.push(entry)
      branch.push(entry)
      if (session.persist && session.file) appendFileSync(session.file, JSON.stringify(entry) + '\n')
    },
    sendMessage(message, options) { messages.push({ content: message.content, triggerTurn: options?.triggerTurn }) },
  }
  registerPi(pi, { agent: 'pi', north: { north } })
  const run = (name: string, text: string) => commands.get(name)!.handler(text, ctx)
  return { pi, ctx, run, events, entries, commands, tools, messages, file, session, switchTo: (n: number) => { branch = entries.slice(0, n) } }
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
  for (const url of ['https://external.invalid/upstream/mcp', server.southUrl, server.northUrl + '?other']) {
    expect(() => createPiNorth({ ...direct, testLoopbackUrl: url })).toThrow('INVALID_CONFIG')
  }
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
