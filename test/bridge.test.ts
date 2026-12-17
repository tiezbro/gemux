import { test, expect, vi, type TestContext } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startDaemon } from '../src/daemon.js'
import type { HostBridgeOptions } from '../src/browser/bridge.js'
import { BridgeClient, type BridgeJob } from '../src/browser/bridge-client.js'

function hex() { return randomBytes(32).toString('hex') }

async function fixture(t: TestContext, options: Partial<HostBridgeOptions> = {}, cmd = 'gemux:assert', review = 'off') {
  const base = await mkdtemp(join(tmpdir(), 'gemux-host-'))
  t.onTestFinished(() => rm(base, { recursive: true, force: true }))
  const paths = await Promise.all(['a', 'b'].map(async dir => {
    const path = join(base, dir)
    await mkdir(path)
    await writeFile(join(path, 'probe.json'), '40')
    return path
  }))
  const configPath = join(base, 'gemux.yaml')
  const config = {
    server: { admin_token: '${ADMIN}', mcp_secret: '${SOUTH}' },
    upstream_agents: [{ id: 'pi', type: 'native', adapter: 'pi', token: '${PI}', workspaces: ['a','b'] }],
    workspaces: {
      a: { root: paths[0], trusted: true, review, modes: ['readonly','patch'], allowed_write_globs: ['probe.json'],
        presets: { check: { cmd, usage: ['verify'], kind: 'test', inputs: ['probe.json'] } },
        gatekeeper: { verify_presets: ['check'] } },
      b: { root: paths[1] },
    },
  }
  await writeFile(configPath, JSON.stringify(config))
  const token = hex()
  const optionsForBridge = { token, capacity: 3, port: 0,
    checks: [{ root: paths[0], paths: ['probe.json'], check: files =>
    files['probe.json'] === '42' ? { passed: 1, assertions: [] } : {
      passed: 0, assertions: [{ file:'probe.json',line:1,column:1,message:'Expected 42' }],
    } }], ...options } satisfies HostBridgeOptions & { port: number }
  const restartOptions = {
    configPath, stateDir: join(base, 'state'), env: { ADMIN: hex(), SOUTH: hex(), PI: hex() },
    testLoopback: true, bridge: optionsForBridge,
  }
  const daemon = await startDaemon(restartOptions)
  const bridge = daemon.bridge!
  const url = bridge.url!
  t.onTestFinished(() => daemon.close())
  const client = new BridgeClient({ url, token })
  expect(bridge.connected).toBe(false)
  expect(await client.poll()).toBeNull()
  expect(bridge.connected).toBe(true)
  const actor = (i: number) => ({ agent:'pi', caller:'dev', trigger:'manual' as const,
    cwd: paths[i], session_id: 'same' })
  async function start(i: number, id: string, mode: 'readonly'|'patch' = 'readonly') {
    const pending = daemon.engine.north(actor(i), 'delegate_turn', {
      delegation_id: id, prompt: 'unique'+i, mode,
    })
    let job: BridgeJob | null = null
    await vi.waitFor(async () => { job = await client.poll(); expect(job).not.toBeNull() }, { interval: 20, timeout: 3000 })
    const wake = job! as BridgeJob
    const page = randomUUID(), chat = wake.chatId ?? randomUUID()
    const confirm = async () => {
      await client.arm(wake, page)
      await client.confirm(wake, page, chat)
    }
    const transport = new StreamableHTTPClientTransport(new URL(daemon.southUrl))
    const native = new Client({name:'native',version:'1'})
    await native.connect(transport)
    t.onTestFinished(() => native.close())
    const tool = async (name: string, args: Record<string, unknown> = {}) =>
      native.callTool({name, arguments:{ turn_id: wake.turn_id, ...args }}) as Promise<{
        isError: boolean; structuredContent: Record<string, unknown>
      }>
    return { pending, wake, page, chat, tool, confirm }
  }
  return { bridge, configPath, token, actor, url, paths, client, daemon, start, restartOptions }
}

test('issues tickets only to the paired host and blocks page conflicts and replay', async t => {
  const { client, start, daemon, token, url } = await fixture(t)
  const a = await start(0,'A'), b = await start(1,'B')
  expect(JSON.stringify(a.wake)).not.toContain('unique0')
  expect(a.wake).not.toHaveProperty('executor')
  expect(await a.tool('claim_turn')).toMatchObject({isError:true, structuredContent:{code:'FORBIDDEN'}})
  await a.confirm()
  await expect(client.arm(b.wake,a.page)).rejects.toMatchObject({ code:'PAGE_CONFLICT' })
  await b.confirm()
  expect(await new BridgeClient({token, url}).active(a.wake,a.page,a.chat)).toBe(false)
  expect(await client.active(a.wake,b.page,a.chat)).toBe(false)
  expect(await client.active(a.wake,a.page,b.chat)).toBe(false)
  expect(await client.archived([a.wake.binding_id])).toEqual([])
  expect((await fetch(daemon.southUrl,{method:'POST',headers:{authorization:'Bearer '+token}})).status).toBe(401)
  for (const [i,x] of [a,b].entries()) {
    expect((await x.tool('claim_turn')).structuredContent.prompt).toBe('unique'+i)
    expect(await x.tool('submit_turn',{action:'deliver',operation_id:'reply',body:'done'+i})).toMatchObject({isError:false})
    await expect(x.pending).resolves.toMatchObject({status:'completed',result:{body:'done'+i}})
    expect(await client.active(x.wake,x.page,x.chat)).toBe(false)
    await expect(x.tool('claim_turn')).resolves.toMatchObject({isError:true,structuredContent:{code:'FORBIDDEN'}})
  }
  const next = await start(0,'next')
  expect(next.wake.chatId).toBe(a.chat)
  await client.arm(next.wake,next.page)
  await expect(client.confirm(next.wake,next.page,b.chat)).rejects.toMatchObject({code:'PAGE_MISMATCH'})
  await client.fail(next.wake,'WEB_UNAVAILABLE')
  expect(await next.pending).toMatchObject({status:'recovering'})
})

test('fixed host assertions run only for the registered tree and cannot launch a command', async t => {
  const { start } = await fixture(t)
  const job = await start(0,'edit','patch')
  await job.confirm()
  expect((await job.tool('claim_turn')).structuredContent.capabilities).toMatchObject({ verification:'ready',manual_presets:[] })
  const path = 'probe.json'
  const plan = {version:1,steps:['edit','fix'].map(id=>({id,description:id,paths:[path]}))}
  const submit = (action:string, operation_id:string, rest={})=>job.tool('submit_turn',{action,operation_id,...rest})
  expect(await submit('plan','plan',{plan})).toMatchObject({isError:false})
  for (const [i,step_id] of ['edit','fix'].entries()) {
    const read = await job.tool('batch_read',{items:[{path}]})
    const [item] = read.structuredContent.items as {sha256:string}[]
    const result = await job.tool('safe_patch',{operation_id:step_id,step_id,plan_version:1,
      edits:[{path,expected_sha256:item.sha256,old_str:String(40+i),new_str:String(41+i)}]})
    expect(result).toMatchObject({isError:false})
    expect(await submit('verify','verify'+i)).toMatchObject({isError:false,structuredContent:{accepted:i===1}})
  }
  await submit('deliver','done',{body:'42'})
  expect(await job.pending).toMatchObject({status:'completed'})
})

test('retires the separate reviewer page after delivery and never wakes it when the original session is restored', async t => {
  const {start, actor, daemon, client, bridge} = await fixture(t, {}, 'gemux:assert', 'required')
  const id='independent'
  const a=await start(0,id,'patch')
  await a.confirm()
  await a.tool('claim_turn')
  const path='probe.json'
  const plan={version:1,steps:[{id:'edit',description:'edit',paths:[path]}]}
  await a.tool('submit_turn',{action:'plan',operation_id:'plan',plan})
  const read=await a.tool('batch_read',{items:[{path}]})
  const [item]=read.structuredContent.items as {sha256:string}[]
  await a.tool('safe_patch',{operation_id:'edit',plan_version:1,step_id:'edit',
    edits:[{path,expected_sha256:item.sha256,old_str:'40',new_str:'42'}]})
  await a.tool('submit_turn',{action:'verify',operation_id:'verify'})
  await a.tool('submit_turn',{action:'deliver',operation_id:'deliver',body:'ready'})
  let next: BridgeJob | null = null
  await vi.waitFor(async()=>{next=await client.poll();expect(next).not.toBeNull()})
  const reviewer=next! as BridgeJob
  expect(reviewer.role).toBe('reviewer')
  expect(reviewer.binding_id).not.toBe(a.wake.binding_id)
  await client.arm(reviewer,'review-tab')
  await client.confirm(reviewer,'review-tab','review-chat','task')
  const ids=[a.wake.binding_id,reviewer.binding_id]
  expect(await client.archived(ids)).toEqual([])
  const turn_id=reviewer.turn_id
  expect((await a.tool('claim_turn',{turn_id})).structuredContent.mode).toBe('readonly')
  await a.tool('batch_read',{turn_id,items:[{path}]})
  await a.tool('submit_turn',{turn_id,action:'deliver',operation_id:'review',body:'independent',
    review:{verdict:'APPROVE',findings:[]}})
  expect(await a.pending).toMatchObject({status:'completed',delivery:{body:'ready'},review:{approved:true}})
  expect(await client.archived(ids)).toEqual([reviewer.binding_id])
  // An older host can have left the review page open before the upgrade.
  await bridge.unarchive(reviewer.binding_id)
  await daemon.engine.setArchived(actor(0),id,true)
  expect(await client.archived(ids)).toEqual(ids)
  await daemon.engine.setArchived(actor(0),id,false)
  expect(await client.archived(ids)).toEqual([reviewer.binding_id])
})

test('a lost write acknowledgment revokes the channel and returns only unfinished work', async t => {
  const { start, paths } = await fixture(t, {onTool: async e=>e.tool==='safe_patch'?'disconnect':undefined})
  const job=await start(0,'interrupted','patch')
  await job.confirm()
  await job.tool('claim_turn')
  const path='probe.json'
  await job.tool('submit_turn',{action:'plan',operation_id:'plan',plan:{version:1,steps:[{id:'edit',description:'Edit',paths:[path]}]}})
  const read=await job.tool('batch_read',{items:[{path}]})
  const [item]=read.structuredContent.items as {sha256:string}[]
  await expect(job.tool('safe_patch',{operation_id:'edit',step_id:'edit',plan_version:1,
    edits:[{path,expected_sha256:item.sha256,old_str:'40',new_str:'42'}]})).resolves.toMatchObject({isError:true,structuredContent:{code:'ACK_LOST'}})
  expect(await job.pending).toMatchObject({status:'waiting',next_action:'handoff_required'})
  expect(await readFile(join(paths[0],path),'utf8')).toBe('42')
  await expect(job.tool('claim_turn')).resolves.toMatchObject({isError:true,structuredContent:{code:'FORBIDDEN'}})
})

test('a differently configured command never gains authority via an assertion callback', async t=>{
  const {start,client}=await fixture(t,{},process.execPath)
  const job=await start(0,'untrusted','patch')
  await job.confirm()
  expect((await job.tool('claim_turn')).structuredContent.capabilities).toMatchObject({verification:'unavailable'})
  await client.fail(job.wake,'DISPATCH_FAILED')
  expect(await job.pending).toMatchObject({status:'waiting',next_action:'handoff_required'})
})

test('a ticket from an unconfirmed draft stays inert if sending fails', async t => {
  const { client, start } = await fixture(t)
  const run = await start(0,'pending')
  await client.arm(run.wake,run.page)
  expect(await client.active(run.wake,run.page)).toBe(true)
  const early = run.tool('claim_turn')
  await client.fail(run.wake,'SEND_UNCONFIRMED')
  const result = await early
  expect(result.isError).toBe(true)
  expect(JSON.stringify(result)).not.toContain('unique0')
  expect(await run.pending).toMatchObject({status:'recovering'})
})

test('the host rejects unsigned peers, forwarded traffic and replay of an authenticated request', async t => {
  const { client, bridge, url } = await fixture(t)
  const original = globalThis.fetch
  expect((await original(url+'/bridge', {headers:{origin:'http://localhost'}})).status).toBe(403)
  expect((await original(url+'/bridge', {headers:{'X-Forwarded-For':'127.0.0.1'}})).status).toBe(403)
  await expect(new BridgeClient({token:hex(),url}).poll()).rejects.toMatchObject({code:'BRIDGE_AUTH'})
  const replay: number[] = []
  const spy = vi.spyOn(globalThis,'fetch').mockImplementation(async (target,init)=>{
    const first = await original(target,init)
    if (String(target)===url+'/bridge' && init?.method==='POST') replay.push((await original(target,init)).status)
    return first
  })
  try {
    expect(await client.poll()).toBeNull()
    expect(replay).toEqual([403])
    expect(bridge.connected).toBe(true)
  } finally { spy.mockRestore() }
})

test('an authenticated cancellation must not return a file already in the relay', async t => {
  let unblock!: () => void
  const hold = new Promise<void>(done => { unblock=done })
  let arrive!: () => void
  const arrived = new Promise<void>(done => { arrive=done })
  const { daemon, start, actor, client } = await fixture(t,{
    onTool: async ({tool}) => { if(tool==='batch_read') { arrive(); await hold } },
  })
  const task=await start(0,'cancel')
  await task.confirm()
  await task.tool('claim_turn')
  const late=task.tool('batch_read',{items:[{path:'probe.json'}]})
  await arrived
  try {
    await daemon.engine.cancel(actor(0),'cancel')
    expect(await task.pending).toMatchObject({status:'cancelled'})
    expect(await client.active(task.wake,task.page,task.chat)).toBe(false)
  } finally { unblock() }
  await expect(late).resolves.toMatchObject({isError:true,structuredContent:{code:'FORBIDDEN'}})
})

test('host disappearance after a claim revokes the old channel before upstream handoff', async t => {
  const { bridge, client, start } = await fixture(t)
  const task=await start(0,'offline')
  await task.confirm()
  await task.tool('claim_turn')
  await bridge.close()
  expect(bridge.connected).toBe(false)
  expect(await task.pending).toMatchObject({status:'waiting',next_action:'handoff_required'})
  await expect(client.active(task.wake,task.page,task.chat)).rejects.toThrow()
})

test('a configured bridge offline before the first send returns the original task only to its own caller', async t => {
  const { daemon, bridge, actor } = await fixture(t)
  await bridge.close()
  const { engine } = daemon
  const request = { delegation_id: 'not-sent', prompt: 'Inspect the local file' }
  const original = actor(0)
  const result = await engine.north(original, 'delegate_turn', request)
  expect(result).toMatchObject({
    status: 'waiting', owner: 'upstream', next_action: 'handoff_required',
    handoff: { fault: true, reason: 'NOT_CONNECTED' },
  })
  expect(engine.primaryLinked).toBe(false)
  expect(bridge.activeSlots).toBe(0)
  await expect(engine.takeover(actor(1), request.delegation_id, 'claim_turn', {}))
    .rejects.toMatchObject({ code: 'FORBIDDEN' })
  expect(await engine.takeover(original, request.delegation_id, 'claim_turn', {})).toMatchObject({
    role: 'upstream', prompt: request.prompt,
  })
  const finish = { action: 'finish_handoff', delegation_id: request.delegation_id, operation_id: 'return', body: 'Inspected' } as const
  const completed = await engine.north(original, 'delegate_turn', finish)
  expect(completed).toMatchObject({ status: 'completed', owner: 'upstream', delivery: { body: finish.body } })
  expect(await engine.north(original, 'delegate_turn', request)).toEqual(completed)
})

test('an unsolicited callback can only narrow the fixed capabilities', async t => {
  const { start, client } = await fixture(t, { allowTool: ({ tool }) => tool !== 'safe_patch' })
  const job = await start(0,'limited','patch')
  await job.confirm()
  expect((await job.tool('claim_turn')).isError).toBe(false)
  expect(await job.tool('safe_patch',{operation_id:'blocked',plan_version:1,step_id:'no',edits:[{path:'new',create:true,old_str:'',new_str:'new'}]})).toMatchObject({isError:true,structuredContent:{code:'FORBIDDEN'}})
  await client.fail(job.wake,'DISPATCH_FAILED')
  expect(await job.pending).toMatchObject({status:'waiting',next_action:'handoff_required'})
})

test('native MCP routes by turn_id after confirmed delivery, across new transports and reused sessions', async t => {
  const { client, start, daemon } = await fixture(t)
  const open = async () => {
    const c = new Client({ name:'native', version:'1' })
    t.onTestFinished(() => c.close())
    const transport = new StreamableHTTPClientTransport(new URL(daemon.southUrl))
    await c.connect(transport)
    return c
  }
  const first = await open()
  expect((await first.listTools()).tools).toHaveLength(9)
  const a = await start(0, 'aa'), b = await start(1, 'bb')
  const claim = (ticket:string) => first.callTool({ name:'claim_turn', arguments:{turn_id:ticket} })
  expect((await claim(b.wake.turn_id)).isError).toBe(true)
  await client.arm(a.wake, a.page)
  const pending = claim(a.wake.turn_id)
  await b.confirm()
  expect((await claim(b.wake.turn_id)).structuredContent).toMatchObject({prompt:'unique1'})
  await client.confirm(a.wake,a.page,a.chat)
  expect((await pending).structuredContent).toMatchObject({prompt:'unique0'})
  const next = await open()
  for (const [i, job] of [a,b].entries()) {
    const turn_id = job.wake.turn_id
    const result = await next.callTool({name:'batch_read', arguments:{turn_id,items:[{path:'probe.json'}]}})
    expect(result.structuredContent).toMatchObject({items:[{text:'40'}]})
    expect(JSON.stringify(result)).not.toContain(turn_id)
    const receipt = await first.callTool({ name:'submit_turn',
      arguments:{turn_id,action:'deliver',body:'answer'+i,operation_id:'end'} })
    expect(receipt.isError).toBe(false)
    expect(await job.pending).toMatchObject({ status:'completed',delivery:{body:'answer'+i} })
    expect((await claim(turn_id)).isError).toBe(true)
  }
})

test('the original Pi process continues on the same northbound MCP connection contract and records receipt once', async t => {
  const { start, client, daemon, actor } = await fixture(t)
  const run = await start(0,'transfer')
  await run.confirm()
  await run.tool('claim_turn')
  await client.fail(run.wake,'DISPATCH_FAILED')
  expect(await run.pending).toMatchObject({status:'waiting', next_action:'handoff_required'})
  const take = { action:'takeover' as const, delegation_id:'transfer', tool:'claim_turn', args:{} }
  await expect(daemon.engine.north(actor(1),'delegate_turn', take)).rejects.toMatchObject({code:'FORBIDDEN'})
  await expect(daemon.engine.north(actor(0),'delegate_turn', take))
    .resolves.toMatchObject({delegation_id:'transfer',takeover_result:{role:'upstream'}})
  const result = await daemon.engine.north(actor(0),'delegate_turn', {
    action:'finish_handoff',delegation_id:'transfer',operation_id:'done',body:'resolved',
  }) as {delivery:{sha256:string}}
  const ack = {action:'acknowledge' as const,delegation_id:'transfer',receipt_sha256:result.delivery.sha256}
  await expect(daemon.engine.north(actor(0),'delegate_turn',{...ack,receipt_sha256:'0'.repeat(64)}))
    .rejects.toMatchObject({code:'FORBIDDEN'})
  for(let i=0;i<2;i++) await expect(daemon.engine.north(actor(0),'delegate_turn',ack))
    .resolves.toMatchObject({delivery:{host_received:true,displayed:false}})
})

test('pins a pause report to the authenticated host and clears it only after a new healthy poll', async t => {
  const { bridge, client, url, token } = await fixture(t)
  const next = new BridgeClient({ url, token })
  await expect(next.blocked('PAGE_UNUSUAL_TRAFFIC')).rejects.toThrow()
  expect(bridge.connected).toBe(true)
  expect(bridge.blockReason).toBeUndefined()
  await expect(client.blocked('other unsafe text' as never)).rejects.toThrow()
  expect(bridge.connected).toBe(true)
  await client.blocked('PAGE_UNUSUAL_TRAFFIC')
  expect(bridge.connected).toBe(false)
  expect(bridge.blockReason).toBe('PAGE_UNUSUAL_TRAFFIC')
  expect(await next.poll()).toBeNull()
  expect(bridge.connected).toBe(true)
  expect(bridge.blockReason).toBeUndefined()
})

test('only a confirmed, unclaimed developer wake can be retired on an ended-page heartbeat', async t => {
  const {start, client, token, url} = await fixture(t)
  const a = await start(0,'unclaimed-response')
  await client.arm(a.wake,a.page)
  expect(await client.active(a.wake,a.page,undefined,true)).toBe(true)
  await client.confirm(a.wake,a.page,a.chat)
  expect(await new BridgeClient({url,token}).active(a.wake,a.page,a.chat,true)).toBe(false)
  expect(await client.active(a.wake,a.page,a.chat+'x',true)).toBe(false)
  expect(await client.active(a.wake,a.page,a.chat)).toBe(true)
  expect(await client.active(a.wake,a.page,a.chat,true)).toBe(false)
  expect(await a.pending).toMatchObject({status:'waiting',owner:'upstream',next_action:'handoff_required',
    handoff:{reason:'NO_NATIVE_CLAIM',fault:true}})
  expect(await a.tool('claim_turn')).toMatchObject({isError:true})
  const b=await start(1,'claimed-response')
  await b.confirm()
  expect((await b.tool('claim_turn')).structuredContent.prompt).toBe('unique1')
  expect(await client.active(b.wake,b.page,b.chat,true)).toBe(true)
  await b.tool('submit_turn',{action:'deliver',operation_id:'done',body:'delivered'})
  expect(await b.pending).toMatchObject({status:'completed'})
})

test('a confirmed native receipt keeps setup complete after restart with an offline Host', async t => {
  const { start, daemon, actor, restartOptions } = await fixture(t)
  const job = await start(0, 'setup-probe')
  await job.confirm()
  await job.tool('claim_turn')
  await job.tool('submit_turn', {action:'deliver', operation_id:'end', body:'complete'})
  const result = await job.pending as {delivery:{sha256:string}}
  expect(daemon.engine.setupComplete).toBe(false)
  await daemon.engine.north(actor(0), 'delegate_turn', {
    action:'acknowledge', delegation_id:'setup-probe', receipt_sha256:result.delivery.sha256,
  })
  expect(daemon.engine.setupComplete).toBe(true)
  await daemon.close()
  const restarted = await startDaemon(restartOptions)
  t.onTestFinished(() => restarted.close())
  expect(restarted.bridge?.connected).toBe(false)
  expect(restarted.engine.setupComplete).toBe(true)
  expect(restarted.engine.primaryLinked).toBe(true)
})

test('local handback keeps a heartbeat but no execution or remote clipboard authority', async t => {
  const onConnect = vi.fn()
  const { bridge, client } = await fixture(t,{onConnect})
  await client.heartbeat('handback')
  await client.heartbeat('handback')
  expect(bridge.waitingForHandback).toBe(true)
  expect(bridge.lastHeartbeat).toBeTruthy()
  expect(bridge.connected).toBe(false)
  expect(bridge.copyChallenge).toBeUndefined()
  expect(onConnect).toHaveBeenCalledTimes(1)
  await client.heartbeat('ready')
  await client.poll()
  expect(onConnect).toHaveBeenCalledTimes(2)
  expect(bridge.connected).toBe(true)
})

test('handback refuses queued wakes without replay but cannot revoke an assigned wake', async t => {
  const { bridge, client, daemon, actor, start } = await fixture(t)
  const pending = daemon.engine.north(actor(0),'delegate_turn',{
    delegation_id:'queued',prompt:'queued before takeover',mode:'readonly',
  })
  await vi.waitFor(()=>expect(bridge.activeSlots).toBe(1))
  await client.heartbeat('handback')
  expect(bridge.waitingForHandback).toBe(true)
  await client.heartbeat('ready')
  expect(await client.poll()).toBeNull()
  expect(await pending).toMatchObject({status:'failed'})
  const job = await start(1,'assigned')
  await job.confirm()
  await client.heartbeat('handback')
  expect(bridge.connected).toBe(false)
  expect(bridge.activeSlots).toBe(1)
  await client.fail(job.wake,'DISPATCH_FAILED')
  expect(await job.pending).toMatchObject({status:'waiting'})
})

test('a device heartbeat alone cannot grant an execution lease or reenable paused work', async t => {
  const {bridge,client} = await fixture(t)
  for (const state of ['unavailable','login','captcha','unusual_traffic','account_mismatch'] as const) {
    await client.heartbeat(state)
    expect(bridge.online).toBe(true)
    expect(bridge.state).toBe(state)
    expect(await client.poll()).toBeNull()
    expect(bridge.connected).toBe(false)
    await client.heartbeat('ready')
    expect(bridge.connected).toBe(false)
    await client.poll()
    expect(bridge.connected).toBe(true)
  }
  await expect(client.heartbeat('bogus' as never)).rejects.toThrow()
})

test('the verification loop requires a successful native read and separate receipt and display evidence', async t => {
  const { verificationLoop } = await import('../src/control/verification-loop.js')
  const { start, daemon, actor } = await fixture(t)
  const store = daemon.engine['store']
  const evidence = () => verificationLoop(store).steps.map(step => step.status === 'ok')
  expect(evidence()).toEqual(Array(7).fill(false))
  const job = await start(0,'loop-test')
  await job.confirm()
  expect(evidence()).toEqual([true,false,false,false,false,false,false])
  await job.tool('claim_turn')
  await job.tool('batch_read',{items:[{path:'missing.txt'}]})
  expect(evidence()).toEqual([true,true,true,false,false,false,false])
  await job.tool('batch_read',{items:[{path:'probe.json'}]})
  await job.tool('submit_turn',{action:'deliver',operation_id:'reply',body:'private result'})
  const result = await job.pending as {delivery:{sha256:string}}
  expect(evidence()).toEqual([true,true,true,true,true,false,false])
  for (const displayed of [false,true]) {
    await daemon.engine.north(actor(0),'delegate_turn',{ action:'acknowledge', delegation_id:'loop-test',
      receipt_sha256:result.delivery.sha256, displayed })
    expect(evidence()).toEqual([true,true,true,true,true,true,displayed])
  }
  expect(JSON.stringify(verificationLoop(store))).not.toMatch(/private result|probe.json|unique0/)
})
