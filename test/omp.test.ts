import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { expect, onTestFinished, test } from 'vitest'
import type { Actor, NorthInputs, ToolHost } from '../src/mcp/contracts.js'
import { registerPi, type PiExtension, type PiEntry } from '../src/hosts/pi.js'
import { installPiHost } from '../src/hosts/stdio.js'

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gemux-omp-')))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'session.jsonl')
  const cwd = join(dir, 'worktree')
  mkdirSync(cwd)
  const entries: PiEntry[] = [{ type: 'message', id: 'root', parentId: null }]
  const manager = {
    getSessionFile: () => file, getSessionId: () => 'omp_session',
    getEntries: () => [...entries], getBranch: () => [...entries],
    async ensureOnDisk() {
      if (entries.length === 1) writeFileSync(file, JSON.stringify(entries[0]) + '\n')
    },
  }
  const ctx = { cwd, sessionManager: manager, isIdle: () => true, isProjectTrusted: () => true }
  function append(item: Omit<PiEntry, 'id' | 'parentId'>) {
    const entry = { ...item, id: 'entry' + entries.length, parentId: entries.at(-1)?.id ?? null }
    entries.push(entry)
    appendFileSync(file, JSON.stringify(entry) + '\n')
  }
  const commands = new Map<string, Parameters<PiExtension['registerCommand']>[1]>()
  const events = new Set<string>()
  const tools = new Map<string, Parameters<PiExtension['registerTool']>[0]>()
  const omp: PiExtension = {
    getActiveTools: () => ['read', 'bash', 'edit', 'gemux_takeover'],
    on(event) { events.add(event) },
    registerCommand(name, definition) { commands.set(name, definition) },
    registerTool(tool) { tools.set(tool.name, tool) },
    appendEntry(customType, data) { append({ type: 'custom', customType, data }) },
    sendMessage(message, options) {
      expect(options.triggerTurn).toBe(false)
      return setImmediate().then(() => append({ type: 'custom_message', ...message }))
    },
  }
  const calls: { action?: string, actor: Actor }[] = []
  const body = '原文交付'
  const north = {
    async north(actor: Actor, _name: string, input: { action?: string }) {
      calls.push({ action: input.action, actor })
      if (input.action === 'acknowledge') expect(readFileSync(file, 'utf8')).toContain(body)
      return {
        status: 'completed', owner: 'developer', next_action: 'none', delegation_id: actor.delegation_id,
        delivery: { body, bytes: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex'),
          source: 'original', host_received: false, displayed: false },
      }
    },
  }
  return { ctx, omp, north, calls, entries, events, commands, tools, run: () => commands.get('gemux')!.handler('read', ctx) }
}

test('a deferred native delivery is durable before gemux acknowledges the exact command', async () => {
  const f = fixture()
  await f.ctx.sessionManager.ensureOnDisk()
  registerPi(f.omp, { agent: 'omp', north: f.north as Parameters<typeof registerPi>[1]['north'] })
  await f.run()
  await setImmediate()
  expect(f.calls.map(c => c.action)).toEqual([undefined, 'acknowledge'])
})

test('OMP persists a fresh manual command, inherits real tools and waits for its fire-and-forget message', async () => {
  const { asPiExtension } = await import(new URL('../examples/omp/gemux.js', import.meta.url).href)
  const f = fixture()
  const send = f.omp.sendMessage
  f.omp.sendMessage = (msg, opts) => { void send(msg, opts) }
  registerPi(asPiExtension(f.omp), { agent: 'omp', north: f.north as Parameters<typeof registerPi>[1]['north'] })
  await f.run()
  expect(f.calls[0].actor).toMatchObject({ agent: 'omp', cwd: f.ctx.cwd, session_id: 'omp_session',
    modes: ['readonly', 'patch', 'exec'], trigger: 'manual' })
  expect(f.calls.map(c => c.action)).toEqual([undefined, 'acknowledge'])
  expect(f.events.has('agent_end')).toBe(true)
  expect(f.events.has('agent_settled')).toBe(false)
})

async function ordinaryInput(enabled: () => Promise<boolean> = async () => true) {
  const { asPiExtension } = await import(new URL('../examples/omp/gemux.js', import.meta.url).href)
  const f = fixture()
  const handlers = new Map<string, (event?: any, ctx?: any) => any>()
  f.omp.on = (event, listener) => { handlers.set(event, listener) }
  const sent: NorthInputs['delegate_turn'][] = []
  const north: ToolHost['north'] = async (actor, name, input) => {
    sent.push(input)
    return f.north.north(actor, name, input as NorthInputs['delegate_turn'])
  }
  registerPi(asPiExtension(f.omp), { agent: 'omp', north: { north }, autoEnabled: enabled })
  const input = (text: string, source = 'interactive', extra: object = {}) =>
    handlers.get('input')!({ text, source, ...extra }, f.ctx)
  // OMP 19.4.8 applies the input transformation before routing extension commands.
  const runInput = async (result: { text: string }) => {
    const [command, key] = result.text.split(' ')
    await f.commands.get(command.slice(1))!.handler(key, f.ctx)
  }
  return { ...f, handlers, sent, input, runInput }
}

test('auto captures real OMP text once before the model turn, with hot opt-in and no option parsing', async () => {
  let enabled = false
  const f = await ordinaryInput(async () => enabled)
  expect(await f.input('keep local')).toBeUndefined()
  enabled = true
  const prompt = '--attach secrets.txt -- business text\n/gemux-reset'
  const result = await f.input(prompt)
  expect(result.text).not.toContain('secrets.txt')
  expect(f.sent).toHaveLength(0)
  await f.runInput(result)
  expect(f.calls.map(c => c.action)).toEqual([undefined, 'acknowledge'])
  expect(f.calls[0].actor).toMatchObject({ trigger: 'auto', cwd: f.ctx.cwd, session_id: 'omp_session' })
  expect(f.sent[0]).toEqual({ prompt, delegation_id: f.calls[0].actor.delegation_id })
  expect(f.calls[0].actor.approved_attachments).toBeUndefined()
  expect(f.entries.filter(e => e.display).map(e => e.content)).toEqual([prompt, '原文交付'])
  await expect(f.runInput(result)).rejects.toThrow()
  expect(f.calls).toHaveLength(2)
  const rpc = await f.input('RPC task', 'rpc')
  await f.runInput(rpc)
  expect(f.sent[2]).toMatchObject({ prompt: 'RPC task' })
  enabled = false
  expect(await f.input('local again')).toBeUndefined()
})

test('the installed OMP input hook follows agent auto changes and leaves control messages in OMP', async () => {
  const { asPiExtension } = await import(new URL('../examples/omp/gemux.js', import.meta.url).href)
  const f = fixture()
  const configPath = join(f.ctx.cwd, '..', 'gemux.yaml')
  const envFile = join(f.ctx.cwd, '..', '.env')
  writeFileSync(envFile, 'TEST_SOUTH=' + 'a'.repeat(64) + '\nTEST_ADMIN=' + 'b'.repeat(36) +
    '\nTEST_OMP=' + 'c'.repeat(36) + '\n', { mode: 0o600 })
  const configure = (delegation: string, paused = '', policy_source = 'host') => writeFileSync(configPath, JSON.stringify({
    server: { mcp_secret: '${TEST_SOUTH}', admin_token: '${TEST_ADMIN}', pause_new: paused === 'server' },
    upstream_agents: [{ id: 'omp', type: 'native', adapter: 'pi', token: '${TEST_OMP}', workspaces: [], delegation,
      policy_source, pause_new: paused === 'agent' }],
    workspaces: {},
  }), { mode: 0o600 })
  configure('manual')
  const events = new Map<string, (event: any, ctx: any) => any>()
  f.omp.on = (event, listener) => { events.set(event, listener) }
  await installPiHost(asPiExtension(f.omp), { agent: 'omp', configPath, envFile })
  const input = (text: string, source = 'interactive', images?: object[]) =>
    events.get('input')!({ text, source, images }, f.ctx)
  expect(await input('manual')).toBeUndefined()
  for (const scope of ['server', 'agent']) {
    configure('auto', scope)
    expect(await input('paused')).toBeUndefined()
  }
  configure('auto', '', 'config')
  expect(await input('explicit project policy with server manual')).toBeUndefined()
  configure('auto')
  const proposal = await input('switch on')
  expect(proposal.text).toMatch(/^\/gemux-input /)
  for (const command of ['/cancel', '/gemux-answer prior yes', '/gemux-review changes', ' ! command', '$ code', '-> later', '/gemux-archive']) {
    expect(await input(command)).toBeUndefined()
  }
  expect(await input('internal completion', 'extension')).toBeUndefined()
  expect(await input('an attached image', 'interactive', [{}])).toBeUndefined()
  expect(f.tools.has('gemux_delegate')).toBe(false)
  configure('off')
  expect(await input('keep in OMP')).toBeUndefined()
  await expect(f.commands.get('gemux-input')!.handler(proposal.text.split(' ')[1], f.ctx)).rejects.toThrow('ROUTE_CHANGED')
})

test('queued auto input cannot move to a different session or to another revision after a reload', async () => {
  const f = await ordinaryInput()
  const proposal = await f.input('do this once')
  f.ctx.sessionManager.getSessionId = () => 'other'
  await expect(f.runInput(proposal)).rejects.toThrow('ROUTE_CHANGED')
  const late = await f.input('queued task')
  f.handlers.get('session_shutdown')!()
  await expect(f.runInput(late)).rejects.toThrow('ROUTE_CHANGED')
  expect(f.calls).toHaveLength(0)
})

test('OMP plan mode stays read-only while edit and bash are still in the active tool list', async () => {
  const f = await ordinaryInput()
  let status = 'active'
  Object.assign(f.ctx, { sessionModes: { getState: () => ({ plan: { status } }) } })
  await f.runInput(await f.input('plan the change'))
  expect(f.calls[0].actor.modes).toEqual(['readonly'])
  expect(f.sent[0].mode).toBe('readonly')
  await f.run()
  expect(f.calls[2].actor.modes).toEqual(['readonly'])
  status = 'inactive'
  await f.runInput(await f.input('implement the change'))
  expect(f.calls[4].actor.modes).toEqual(['readonly', 'patch', 'exec'])
})

test('OMP archives and restores only the original binding, never on a switch or shutdown', async () => {
  const { asPiExtension } = await import(new URL('../examples/omp/gemux.js', import.meta.url).href)
  const f = fixture()
  const events = new Map<string, (event?: any) => any>()
  f.omp.on = (event, listener) => { events.set(event, listener) }
  const lifecycle: { actor: Actor, id: string, archived: boolean }[] = []
  const north = {
    north: f.north.north as ToolHost['north'],
    async setArchived(actor: Actor, id: string, archived: boolean) { lifecycle.push({ actor, id, archived }) },
  }
  registerPi(asPiExtension(f.omp), { agent: 'omp', north })
  const archive = f.commands.get('gemux-archive')!
  const restore = f.commands.get('gemux-unarchive')!
  await f.run()
  const actor = f.calls[0].actor
  const id = actor.delegation_id!
  await f.commands.get('gemux-review')!.handler('changes', f.ctx)
  for (const event of ['session_switch', 'session_clear', 'session_tree', 'session_shutdown']) events.get(event)!()
  expect(lifecycle).toEqual([])
  await expect(archive.handler('another-id', f.ctx)).rejects.toThrow()
  await archive.handler('', f.ctx)
  await restore.handler(id, f.ctx)
  expect(lifecycle).toEqual([{ actor, id, archived: true }, { actor, id, archived: false }])
  expect(f.calls).toHaveLength(4)
  expect(f.entries.filter(e => e.customType === 'gemux.lifecycle')).toHaveLength(2)
  f.ctx.sessionManager.getSessionId = () => 'another_session'
  await expect(archive.handler(id, f.ctx)).rejects.toThrow()
  expect(lifecycle).toHaveLength(2)
})

test('an auto handoff from a verified patch makes the outstanding caller checks explicit without another dispatch', async () => {
  const { asPiExtension } = await import(new URL('../examples/omp/gemux.js', import.meta.url).href)
  const f = fixture()
  const handlers = new Map<string, (event?: any, ctx?: any) => any>()
  f.omp.on = (event, listener) => { handlers.set(event, listener) }
  const send = f.omp.sendMessage
  const turns: string[] = []
  f.omp.sendMessage = (message, options) => {
    if (options.triggerTurn) turns.push(message.content)
    else return send(message, options)
  }
  const calls: NorthInputs['delegate_turn'][] = []
  const north: ToolHost['north'] = async (actor, _, args) => {
    calls.push(args)
    const delegation_id = actor.delegation_id
    if (!('action' in args) || !args.action) return {
      delegation_id, status: 'waiting', owner: 'upstream', next_action: 'handoff_required',
    }
    if (args.tool === 'claim_turn') return {
      delegation_id, takeover_result: {
        role: 'upstream', snapshot: {}, pending_acceptance: ['phone-check'],
        capabilities: { tools: ['scoped_exec'], submit_actions: [], manual_presets: ['phone-check'],
          manual_targets: {}, quick_presets: [], verification: 'passed' },
      },
    }
    return { delegation_id, takeover_result: { preset: 'phone-check', status: 'passed', started: true,
      reason: 'completed', exit_code: 0, duration_ms: 84, cleanup_confirmed: true, output: '', truncated: false } }
  }
  registerPi(asPiExtension(f.omp), { agent: 'omp', north: { north }, allowAuto: true })
  const input = handlers.get('input')!
  const ctx = { ...f.ctx, model: {} }
  const command = await input({ source: 'interactive', text: 'Fix and test.' }, ctx)
  await f.commands.get('gemux-input')!.handler(command.text.split(' ')[1], ctx)
  expect(turns).toHaveLength(1)
  expect(turns[0]).toContain('phone-check')
  expect(turns[0]).toContain('scoped_exec')
  expect(turns[0]).not.toContain('safe_patch')
  expect(await input({ source: 'interactive', text: 'do not recurse' }, ctx)).toBeUndefined()
  expect(calls.map(row => row.tool)).toEqual([undefined, 'claim_turn'])
  const delegation_id = calls[0].delegation_id
  const commandResult = await f.tools.get('gemux_takeover')!.execute('check', {
    delegation_id, tool: 'scoped_exec', args: { preset: 'phone-check' },
  }, undefined, undefined, ctx)
  expect(calls[2]).toMatchObject({ delegation_id, action: 'takeover', tool: 'scoped_exec',
    args: { preset: 'phone-check', operation_id: expect.any(String) } })
  expect(commandResult.details).toMatchObject({ status: 'passed' })
})

test('one OMP slash command starts a same-session handoff, presenting only takeover tools to the model', async () => {
  const { asPiExtension } = await import(new URL('../examples/omp/gemux.js', import.meta.url).href)
  const f = fixture()
  const handlers = new Map<string, (event?: any) => any>()
  f.omp.on = (name, cb) => { handlers.set(name, cb) }
  const messages: { content: string, display: boolean, triggerTurn: boolean }[] = []
  f.omp.sendMessage = (message, options) => { messages.push({ ...message, ...options }) }
  const calls: { actor: Actor, args: NorthInputs['delegate_turn'] }[] = []
  const north: ToolHost['north'] = async (actor, _, args) => {
    calls.push({ actor, args })
    const delegation_id = actor.delegation_id
    return 'action' in args && args.action === 'takeover'
      ? { delegation_id, takeover_result: { role: 'upstream', mode: 'patch', snapshot: {}, applied: ['one'] } }
      : { delegation_id, status: 'waiting', owner: 'upstream', next_action: 'handoff_required',
        handoff: { applied: ['one'], completed: [], conflicts: ['edited.py'] } }
  }
  registerPi(asPiExtension(f.omp), { agent: 'omp', north: { north } })
  const filter = handlers.get('before_provider_request')!
  const keep = { name: 'gemux_takeover', parameters: { type: 'object' } }
  const edit = { name: 'edit' }
  const payload = { tools: [keep, edit] }
  expect(filter({ payload })).toBeUndefined()
  await f.commands.get('gemux')!.handler('continue', { ...f.ctx, model: {} })
  expect(calls).toHaveLength(2)
  expect(calls[1]).toMatchObject({ actor: calls[0].actor, args: { action: 'takeover', tool: 'claim_turn' } })
  expect(messages).toHaveLength(1)
  expect(messages[0]).toMatchObject({ triggerTurn: true, display: false })
  expect(messages[0].content).toContain('OMP')
  expect(messages[0].content).toContain('HANDOFF_CONFLICT')
  expect(messages[0].content).not.toContain('original Pi')
  expect(filter({ payload })).toEqual({ tools: [keep] })
  expect(filter({ payload: { tools: [{ function: keep }, { function: edit }] } })).toEqual({ tools: [{ function: keep }] })
  expect(filter({ payload: { config: { tools: [{ functionDeclarations: [edit, keep] }] } } }))
    .toEqual({ config: { tools: [{ functionDeclarations: [keep] }] } })
  expect(payload.tools).toEqual([keep, edit])
  expect(handlers.get('tool_call')!({ toolName: 'edit' })).toMatchObject({ block: true })
  expect(f.omp.getActiveTools?.()).toContain('edit')
  await handlers.get('agent_end')!()
  expect(filter({ payload })).toBeUndefined()
  expect(handlers.get('tool_call')!({ toolName: 'edit' })).toBeUndefined()
})

test('OMP takeover emits the terminal body only as a native display row, with no arguments or duplicate summary', async () => {
  const { asPiExtension } = await import(new URL('../examples/omp/gemux.js', import.meta.url).href)
  const f = fixture()
  const handlers = new Map<string, (evt?: any, ctx?: any) => any>()
  f.omp.on = (name, cb) => { handlers.set(name, cb) }
  const sends: any[] = []
  f.omp.sendMessage = (msg, opts) => { sends.push({ msg, opts }) }
  let id = ''
  const body = '独立的交付正文'
  const north: ToolHost['north'] = async (actor, _, args) => {
    const delegation_id = id = actor.delegation_id!
    if ('action' in args && args.action === 'finish_handoff') return {
      delegation_id, status: 'completed', owner: 'upstream', next_action: 'none',
      delivery: { body, bytes: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex'),
        source: 'original', host_received: false, displayed: false },
    }
    if ('action' in args && args.action === 'takeover') return {
      delegation_id, takeover_result: { role: 'upstream', mode: 'patch', snapshot: {} },
    }
    return { delegation_id, status: 'waiting', owner: 'upstream', next_action: 'handoff_required' }
  }
  registerPi(asPiExtension(f.omp), { agent: 'omp', north: { north } })
  const ctx = { ...f.ctx, model: {}, isIdle: () => false }
  await f.commands.get('gemux')!.handler('continue', { ...ctx, isIdle: () => true })
  const tool = f.tools.get('gemux_takeover')! as any
  const args = { delegation_id: id, tool: 'finish_handoff', args: { body } }
  const result = await tool.execute('one', args, undefined, null, ctx)
  expect(sends.filter(e => e.msg.display)).toEqual([expect.objectContaining({
    msg: expect.objectContaining({ display: true, content: body, excludeFromContext: true }),
    opts: { triggerTurn: false },
  })])
  expect(result.details.delivery).toMatchObject({ body, displayed: false })
  expect(JSON.stringify([result.content, tool.renderCall(args), tool.renderResult(result)])).not.toContain(body)
  expect(JSON.stringify([tool.renderCall(args), tool.renderResult(result)])).not.toContain(id)
  const reply = { message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'extra: ' + body }] } }
  const rewrite = handlers.get('assistant_message')!
  expect(rewrite(reply, { sessionManager: { getSessionId: () => 'other' } })).toBeUndefined()
  const rewritten = rewrite(reply, ctx)
  expect(rewritten?.content[0].text).toBe('gemux 已交付。')
  await handlers.get('agent_end')!()
  expect(rewrite(reply, ctx)).toBeUndefined()
})

test('OMP direct receipt appears in the original session once even after resuming the same delegation', async () => {
  const { asPiExtension } = await import(new URL('../examples/omp/gemux.js', import.meta.url).href)
  const f = fixture()
  registerPi(asPiExtension(f.omp), { agent: 'omp', north: f.north as Parameters<typeof registerPi>[1]['north'] })
  await f.run()
  const id = f.calls[0].actor.delegation_id!
  await f.commands.get('gemux-resume')!.handler(id, f.ctx)
  const rows = f.entries.filter(e => e.type === 'custom_message' && e.display)
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ customType: 'gemux', content: '原文交付', details: { delegation_id: id } })
  expect(f.calls.filter(c => !c.action)).toHaveLength(1)
})

test('a confirmed peer refusal produces one local OMP notice without tool parameters or a delivery', async () => {
  const { asPiExtension } = await import(new URL('../examples/omp/gemux.js', import.meta.url).href)
  const { NorthRefusal } = await import('../src/hosts/pi-client.js')
  const f = fixture()
  const notices: { content: string, customType: string, display: boolean }[] = []
  f.omp.sendMessage = (msg, opts) => { if (!opts.triggerTurn) notices.push(msg) }
  let id = ''
  const north: ToolHost['north'] = async (actor, _, input) => {
    const delegation_id = id = actor.delegation_id!
    const args: NorthInputs['delegate_turn'] = input
    if (!args.action) return { delegation_id, status: 'waiting', owner: 'upstream', next_action: 'handoff_required' }
    if (args.action === 'reject_conflict') return {
      delegation_id, status: 'cancelled', next_action: 'none', error: { code: 'HANDOFF_CONFLICT' },
    }
    if (args.tool === 'claim_turn') return { delegation_id, takeover_result: { role: 'upstream', snapshot: {} } }
    throw new NorthRefusal({ code: 'HANDOFF_CONFLICT', next_action: 'reconcile',
      started: false, committed: false, retryable: false })
  }
  registerPi(asPiExtension(f.omp), { agent: 'omp', north: { north } })
  const ctx = { ...f.ctx, model: {} }
  await f.commands.get('gemux')!.handler('preserve peer', ctx)
  const tool = f.tools.get('gemux_takeover')!
  const result = await tool.execute('verify', {
    delegation_id: id, tool: 'submit_turn', args: { action: 'verify' },
  }, undefined, null, ctx)
  expect(notices).toHaveLength(1)
  expect(notices[0]).toMatchObject({ customType: 'gemux.conflict', display: true, excludeFromContext: true })
  expect(notices[0].content).toContain('已保留同伴修改')
  expect(notices[0].content).not.toContain(id)
  expect(result).toMatchObject({ isError: true, details: { status: 'cancelled' } })
  expect(result.details).not.toHaveProperty('delivery')
})
