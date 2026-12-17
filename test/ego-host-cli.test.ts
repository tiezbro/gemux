import { execFileSync } from 'node:child_process'
import { randomBytes, createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'

const host = new URL('../scripts/ego-host.mjs', import.meta.url)
const account = createHash('sha256').update('owner@example.test').digest('hex')
const base = {binding_id:'bindingA',appMention:'@gemux',preferences:{mode:'task',model:'neon'}}
const text = 'Call claim_turn with turn_id="turn_' + randomBytes(16).toString('hex') + '". Follow the task and use submit_turn to finish.'
const queryHash = createHash('sha256').update(text).digest('hex')
const receipt={chatId:'chatA',receipt:1,mode:'task',queryHash}
const wake = () => ({text,deadline:Date.now()+60_000,authorize:vi.fn(async()=>{})})

it('shows supported CLI options without needing a pairing, a login, or the retired swap test', () => {
  const result = execFileSync(process.execPath,[fileURLToPath(host),'--help'],{encoding:'utf8'})
  expect(result).toContain('--pair')
  expect(result).toContain('--once')
  expect(result).not.toContain('--check-pair')
})

async function cli() {
  const {createEgoPort} = await import('../scripts/ego-host.mjs' as string)
  const event = vi.fn()
  const drive = vi.fn(async (request:Record<string,unknown>):Promise<Record<string,unknown>>=>{
    if (request.op==='open') return {label:'p2',queries:request.chatId?1:0,mode:'task',model:'Neon'}
    if (request.op==='send') return receipt
    if (request.op==='close') return {closed:true}
    return {}
  })
  const port = createEgoPort({space:'12',account,anchor:'p1',drive,event})
  return {port,drive,event}
}

it('reserves a single page, checks authorization inside the send queue, and reuses only its bound chat',async()=>{
  const {port,drive,event} = await cli()
  const first = port.open(base)
  await expect(port.open(base)).rejects.toThrow()
  const id = await first
  const input = wake()
  expect(await port.send(id,input)).toMatchObject(receipt)
  expect(input.authorize).toHaveBeenCalledTimes(2)
  await expect(port.send(id,input)).rejects.toThrow()
  await port.inspect(id,receipt)
  await port.release(id,true)
  expect(drive.mock.calls.map(c=>c[0].op)).toEqual(['open','prepare','send','inspect'])
  expect(JSON.stringify([drive.mock.calls[0],drive.mock.calls.at(-1),event.mock.calls])).not.toContain(text)
  await expect(port.open({...base,binding_id:'bindingB',chatId:'chatA'})).rejects.toThrow()
  await expect(port.open({...base,chatId:'otherChat'})).rejects.toThrow()
  await port.open({...base,chatId:'chatA',boundMode:'task'})
  expect(drive.mock.calls.at(-1)?.[0]).toMatchObject({page:'p2',chatId:'chatA',queryHash,account})
})

it('does not send a prepared ticket on revocation or close an unconfirmed page',async()=>{
  const {port,drive} = await cli()
  const id = await port.open(base)
  const input = wake()
  input.authorize.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('revoked'))
  await expect(port.send(id,input)).rejects.toThrow('revoked')
  await port.release(id,false)
  await port.retire(async(ids:string[])=>ids)
  expect(drive.mock.calls.map(c=>c[0].op)).toEqual(['open','prepare'])
})

it.each([{mode:'chat'},{thinking:'high'},{thinking:'default'},{allow_chat_fallback:false},{allow_chat_fallback:true},
  {model:'constructor'}])('rejects unsupported browser preferences before reserving a page %o',async patch=>{
  const {port,drive}=await cli()
  await expect(port.open({...base,preferences:{...base.preferences,...patch}})).rejects.toThrow('MODEL_UNAVAILABLE')
  expect(drive).not.toHaveBeenCalled()
})

it.each([{mode:'chat',model:'Neon'},{mode:'task',model:'Auto'},{mode:'task',model:'自动'},
  {mode:'task',model:'Carbon'}])('refuses a substituted mode or model reported by the worker %o',async selected=>{
  const {port,drive}=await cli()
  drive.mockResolvedValueOnce({...selected,label:'p2',queries:0})
  await expect(port.open(base)).rejects.toThrow('MODEL_UNAVAILABLE')
  expect(port.size).toBe(0)
  expect(drive).toHaveBeenCalledOnce()
})

it('retains legacy Chat receipts for archival only, even if an incoming job claims Task',async()=>{
  const {createEgoPort}=await import('../scripts/ego-host.mjs' as string)
  const drive=vi.fn(async()=>({closed:true}))
  const restored=[{...receipt,mode:'chat',binding:base.binding_id,appMention:base.appMention}]
  const port=createEgoPort({account,space:12,anchor:'p1',restored,inventory:[{chatId:'chatA',page:'p2'}],drive,event:vi.fn()})
  await expect(port.open({...base,chatId:'chatA',boundMode:'task'})).rejects.toThrow('MODEL_UNAVAILABLE')
  expect(drive).not.toHaveBeenCalled()
  await port.retire(async(ids:string[])=>ids)
  expect(port.size).toBe(0)
  expect(drive).toHaveBeenCalledWith(expect.objectContaining({op:'close',archived:true,chatId:'chatA'}))
})

it('closes only confirmed idle archived pages, retaining pages where closure is unsafe',async()=>{
  const {port,drive} = await cli()
  const id = await port.open(base)
  await port.send(id,wake())
  const all = async (ids:string[])=>ids
  await port.retire(all)
  await port.release(id,true)
  await port.retire(async()=>[])
  expect(drive.mock.calls.map(c=>c[0].op)).not.toContain('close')
  drive.mockRejectedValueOnce(new Error('PAGE_DRAFT'))
  await port.retire(all)
  await port.retire(all)
  await port.retire(all)
  expect(drive.mock.calls.map(c=>c[0].op)).toEqual(['open','prepare','send','close','close'])
})

it('never forwards the host credential or unrelated job fields into the worker',async()=>{
  const {port,drive,event} = await cli()
  const id=await port.open({...base,token:'private credential',turn_id:'private ticket',delegation_id:'private context'})
  await port.send(id,wake())
  expect(JSON.stringify([drive.mock.calls,event.mock.calls])).not.toContain('private')
  expect(JSON.stringify(event.mock.calls)).not.toContain('turn_')
})

it('protects idle account pins and sends no VM credentials or wake text in Ego command arguments',async()=>{
  const { EventEmitter }=await import('node:events')
  const { PassThrough }=await import('node:stream')
  const io={write:vi.fn(async()=>{}),read:vi.fn(async()=>account)}
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()})
  const spawn=vi.fn(()=>child)
  const {runEgo,pinAccount}=await import('../scripts/ego-host.mjs' as string)
  expect(await pinAccount('key',account,true,io)).toBe(account)
  expect(io.write).toHaveBeenCalledWith('key.account',account+'\n',{flag:'wx',mode:0o600})
  io.write.mockRejectedValueOnce(Object.assign(new Error('taken'),{code:'EEXIST'}))
  await expect(pinAccount('key','f'.repeat(64),true,io)).rejects.toThrow('PAGE_MISMATCH')
  const out=runEgo(12,{op:'prepare',page:'p2',text},spawn)
  expect(spawn).toHaveBeenCalledWith('ego-browser',['nodejs'],expect.anything())
  expect(JSON.stringify(spawn.mock.calls)).not.toContain('turn_')
  const input=child.stdin.read().toString()
  expect(input).toContain('turn_')
  expect(input).not.toContain('key.account')
  child.stdout.write('GEMUX:'+JSON.stringify({error:text})+'\n')
  child.stderr.write(text)
  child.emit('close',0)
  await expect(out).rejects.toThrow('HOST_FAILURE')
})

it('treats repeated approval prompts as requiring a person, never accepts them',async()=>{
  const {port,drive,event}=await cli()
  const id=await port.open(base)
  await port.send(id,wake())
  vi.useFakeTimers()
  try {
    drive.mockResolvedValue({approval:true})
    await port.inspect(id,receipt)
    expect(event).toHaveBeenCalledWith(expect.objectContaining({event:'approval-pending',label:'p2'}))
    vi.advanceTimersByTime(25_001)
    await port.inspect(id,receipt)
    await port.inspect(id,receipt)
    expect(event.mock.calls.filter(c=>c[0].event==='needs-human')).toHaveLength(1)
    drive.mockResolvedValue({approval:false})
    await port.inspect(id,receipt)
    expect(event).toHaveBeenCalledWith(expect.objectContaining({event:'approval-cleared',label:'p2'}))
    expect(drive.mock.calls.map(c=>c[0].op)).toEqual(['open','prepare','send','inspect','inspect','inspect','inspect'])
    expect(JSON.stringify(event.mock.calls)).not.toMatch(/turn_|chatA|bindingA|@gemux/)
  } finally {
    vi.useRealTimers()
  }
})

it('stops browser interaction on explicit user takeover without treating it as dispatch loss',async()=>{
  const {port,drive,event}=await cli()
  const id=await port.open(base)
  await port.send(id,wake())
  drive.mockRejectedValueOnce(Object.assign(new Error('ownership'),{code:'PAGE_APPROVAL'}))
  await port.inspect(id,receipt)
  await port.inspect(id,receipt)
  await port.release(id,true)
  await port.retire(async(ids:string[])=>ids)
  expect(drive.mock.calls.map(c=>c[0].op)).toEqual(['open','prepare','send','inspect'])
  expect(event).toHaveBeenCalledWith(expect.objectContaining({event:'user-control',label:'p2'}))
})

it('reads the single framed Ego result from stderr without forwarding diagnostics',async()=>{
  const {EventEmitter}=await import('node:events')
  const {PassThrough}=await import('node:stream')
  const {runEgo}=await import('../scripts/ego-host.mjs' as string)
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()})
  const out=runEgo(12,{op:'account',page:'p1'},()=>child)
  child.stderr.write(text+'\nGEMUX:'+JSON.stringify({result:{account}})+'\n')
  child.stderr.write('x'.repeat(600))
  child.emit('close',0)
  expect(await out).toEqual({account})
})

it('serializes complete wake composition across bindings while native execution stays parallel',async()=>{
  const {port,drive}=await cli()
  const a=await port.open(base)
  const b=port.open({...base,binding_id:'bindingB'})
  drive.mockImplementation(async request=>{
    if(request.op==='open') return {label:'p3',mode:'task',model:'Neon',queries:0}
    if(request.op==='send') return request.page==='p2'?receipt:{...receipt,chatId:'chatB'}
    return {}
  })
  await new Promise(resolve=>setImmediate(resolve))
  expect(drive.mock.calls.map(c=>c[0].op)).toEqual(['open'])
  await port.send(a,wake())
  const second=await b
  await port.send(second,wake())
  expect(drive.mock.calls.map(c=>c[0].op)).toEqual(['open','prepare','send','open','prepare','send'])
  await port.inspect(a,receipt)
  await port.inspect(second,{...receipt,chatId:'chatB'})
  await port.release(a,true)
  await port.release(second,true)
})
it('skips cancelled and expired openings without exposing their tickets or breaking the next lock',async()=>{
  const {port,drive}=await cli()
  const a=await port.open(base)
  const cancel=new AbortController()
  const b=port.open({...base,binding_id:'bindingB'},{signal:cancel.signal})
  cancel.abort()
  await expect(b).rejects.toThrow('WEB_UNAVAILABLE')
  await expect(port.open({...base,binding_id:'bindingC'},{deadline:1})).rejects.toThrow('WEB_UNAVAILABLE')
  expect(drive).toHaveBeenCalledTimes(1)
  await port.release(a,false)
  drive.mockResolvedValueOnce({label:'p3',mode:'task',model:'Neon',queries:0})
  expect(await port.open({...base,binding_id:'bindingD'})).toBe('ego.12.p3')
})
it('unblocks the next binding after a failed send without retrying the first',async()=>{
  const {port,drive}=await cli()
  const a=await port.open(base)
  drive.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('uncertain'))
  await expect(port.send(a,wake())).rejects.toThrow('uncertain')
  await port.release(a,false)
  drive.mockResolvedValueOnce({label:'p3',mode:'task',model:'Neon',queries:0})
  expect(await port.open({...base,binding_id:'bindingB'})).toBe('ego.12.p3')
  expect(drive.mock.calls.map(c=>c[0].op)).toEqual(['open','prepare','send','open'])
})

it('reports only known failing browser phases and sanitized codes',async()=>{
  const {port,drive,event}=await cli()
  const id=await port.open(base)
  drive.mockRejectedValueOnce(Object.assign(new Error(text),{code:'PAGE_DRAFT',phase:'selected'}))
  await expect(port.send(id,wake())).rejects.toThrow()
  expect(event).toHaveBeenCalledWith(expect.objectContaining({
    event:'browser-error',label:'p2',op:'prepare',phase:'selected',reason:'PAGE_DRAFT',
  }))
  expect(JSON.stringify(event.mock.calls)).not.toMatch(/turn_|Gemux South/)
  drive.mockRejectedValueOnce(Object.assign(new Error(text),{code:text,phase:text}))
  await expect(port.open({...base,binding_id:'other'})).rejects.toThrow()
  expect(JSON.stringify(event.mock.calls)).not.toMatch(/turn_|Gemux South/)
})

it('records a verified replacement label while retaining the bridge lease identity',async()=>{
  const {port,drive}=await cli()
  const id=await port.open(base)
  await port.send(id,wake())
  drive.mockResolvedValueOnce({label:'p7',approval:false})
  await port.inspect(id,receipt)
  await port.inspect(id,receipt)
  expect(drive.mock.calls.at(-1)?.[0]).toMatchObject({page:'p7',chatId:'chatA'})
  await port.release(id,true)
  await port.retire(async(ids:string[])=>ids)
  expect(drive.mock.calls.at(-1)?.[0]).toMatchObject({page:'p7',op:'close'})
})
it.each(['active','draft','idle'])('honors maxTabs while protecting a page that is %s',async state=>{
  const {port,drive}=await cli()
  const id=await port.open({...base,maxTabs:1})
  await port.send(id,wake())
  if(state!=='active') await port.release(id,true)
  drive.mockImplementation(async request=>{
    if(request.op==='close') {
      if(state==='draft') throw new Error('PAGE_DRAFT')
      return {closed:true}
    }
    return {label:'p3',queries:0,model:'Neon',mode:'task'}
  })
  const next=port.open({...base,binding_id:'other',maxTabs:1})
  if(state==='idle') expect(await next).toBe('ego.12.p3')
  else await expect(next).rejects.toThrow('PAGE_CAPACITY')
  expect(drive.mock.calls.filter(c=>c[0].op==='open').length).toBe(state==='idle'?2:1)
  expect(drive.mock.calls.filter(c=>c[0].op==='close').length).toBe(state==='active'?0:1)
})

it('does not block the send queue behind another sleeping inspection',async()=>{
  const {port,drive}=await cli()
  const id=await port.open(base)
  await port.send(id,wake())
  let resolve!:(v:Record<string,unknown>)=>void
  const pending=new Promise<Record<string,unknown>>(done=>{resolve=done})
  drive.mockReturnValueOnce(pending).mockResolvedValueOnce({label:'p3',queries:0,model:'Neon',mode:'task'})
  const inspect=port.inspect(id,receipt)
  const next=port.open({...base,binding_id:'bindingB'})
  await new Promise(done=>setImmediate(done))
  try {expect(drive.mock.calls.map(c=>c[0].op)).toEqual(['open','prepare','send','inspect','open'])}
  finally { resolve({});await inspect;await next }
})

it.each(['PAGE_CAPTCHA','PAGE_LOGIN','PAGE_UNUSUAL_TRAFFIC'])('keeps the space paused after %s and never retries the browser',async code=>{
  const {port,drive,event}=await cli()
  const id=await port.open(base)
  await port.send(id,wake())
  drive.mockRejectedValueOnce(Object.assign(new Error('private redirect'),{code,label:'p9'}))
  await port.inspect(id,receipt)
  await port.inspect(id,receipt)
  await expect(port.open({...base,binding_id:'other'})).rejects.toThrow(code)
  await port.release(id,true)
  await port.retire(async(ids:string[])=>ids)
  expect(drive.mock.calls.map(c=>c[0].op)).toEqual(['open','prepare','send','inspect'])
  expect(port.paused).toBe(true)
  expect(event).toHaveBeenCalledWith(expect.objectContaining({event:'needs-human',reason:code,label:'p9'}))
  expect(JSON.stringify(event.mock.calls)).not.toContain('private redirect')
})
it('reports verified and protected business pages on the authenticated archive heartbeat',async()=>{
  const {port}=await cli()
  const archived=vi.fn(async(ids:string[])=>ids)
  await port.retire(archived)
  expect(archived).toHaveBeenLastCalledWith([],0)
  const id=await port.open(base)
  await port.retire(archived)
  expect(archived).toHaveBeenLastCalledWith([],1)
  await port.send(id,wake())
  await port.release(id,true)
  await port.retire(archived)
  expect(archived).toHaveBeenLastCalledWith(['bindingA'],1)
  expect(port.size).toBe(0)
})

it('distinguishes confirmed archival from capacity eviction when permitting wake',async()=>{
  const {port,drive}=await cli()
  const id=await port.open(base)
  await port.send(id,wake())
  await port.release(id,true)
  drive.mockRejectedValueOnce(new Error('PAGE_NOT_READY'))
  await expect(port.open({...base,binding_id:'B',maxTabs:1})).rejects.toThrow('PAGE_CAPACITY')
  await port.retire(async(ids:string[])=>ids)
  expect(drive.mock.calls.filter(([r])=>r.op==='close').map(([r])=>r.archived)).toEqual([false,true])
})

it('does not hold unrelated dispatches behind an archived renderer',async()=>{
  const {port,drive}=await cli()
  const id=await port.open(base)
  await port.send(id,wake())
  await port.release(id,true)
  let done!:(v:Record<string,unknown>)=>void
  drive.mockReturnValueOnce(new Promise(resolve=>{ done=resolve }))
    .mockResolvedValueOnce({label:'p3',queries:0,mode:'task',model:'Neon'})
  const sweep=port.retire(async(ids:string[])=>ids)
  await new Promise(resolve=>setImmediate(resolve))
  const second=port.open({...base,binding_id:'B'})
  await new Promise(resolve=>setImmediate(resolve))
  try { expect(drive.mock.calls.map(([r])=>r.op)).toEqual(['open','prepare','send','close','open']) }
  finally { done({closed:true}); await sweep; await second }
})

it('uses the first released slot even if an older archived page remains suspended',async()=>{
  const {port,drive}=await cli()
  const a=await port.open({...base,maxTabs:2})
  await port.send(a,wake())
  await port.release(a,true)
  let done!:(v:Record<string,unknown>)=>void
  const gate=new Promise<Record<string,unknown>>(resolve=>{done=resolve})
  drive.mockImplementation(async request=>{
    if(request.op==='open') return {label:request.chatId?'p2':'p3',mode:'task',model:'Neon',queries:0}
    if(request.op==='send') return {...receipt,chatId:'chatB'}
    if(request.op==='close') return request.page==='p2'?gate:{closed:true}
    return {}
  })
  const b=await port.open({...base,binding_id:'B',maxTabs:2})
  await port.send(b,wake())
  await port.release(b,true)
  let releaseB!:(v:Record<string,unknown>)=>void
  const second=new Promise<Record<string,unknown>>(resolve=>{releaseB=resolve})
  drive.mockReturnValueOnce(gate).mockReturnValueOnce(second)
  const sweep=port.retire(async(ids:string[])=>ids)
  await new Promise(resolve=>setImmediate(resolve))
  const next=port.open({...base,binding_id:'C',maxTabs:2})
  await new Promise(resolve=>setImmediate(resolve))
  releaseB({closed:true})
  await new Promise(resolve=>setImmediate(resolve))
  try {expect(drive.mock.calls.at(-1)?.[0].op).toBe('open')}
  finally {done({closed:true}); await sweep; await next}
})

it.each(['EGO_SPACE_MISSING','EGO_SPACE_NOT_OWNED'])('stops polling and emits a sanitized stable reason on %s',async code=>{
  const {port,drive,event}=await cli()
  const bridge={poll:vi.fn(async()=>null),archived:vi.fn(async()=>[])}
  drive.mockResolvedValueOnce({owned:true}).mockRejectedValueOnce(Object.assign(new Error(text),{code}))
  await port.poll(bridge)
  await port.poll(bridge)
  await port.poll(bridge)
  expect(port.paused).toBe(true)
  expect(bridge.poll).toHaveBeenCalledOnce()
  expect(bridge.archived).not.toHaveBeenCalled()
  expect(drive.mock.calls.map(([r])=>r)).toEqual([{op:'space'},{op:'space'}])
  expect(event).toHaveBeenCalledWith(expect.objectContaining({event:'needs-human',space:12,reason:code}))
  expect(JSON.stringify(event.mock.calls)).not.toContain('turn_')
})

it('a lost space maintains only existing leases and never revives an idle host',async()=>{
  const {port,drive}=await cli()
  const bridge={poll:vi.fn(),archived:vi.fn(async()=>[])}
  drive.mockRejectedValueOnce(Object.assign(new Error('ownership'),{code:'EGO_SPACE_NOT_OWNED'}))
  await port.poll(bridge,{pending:true})
  await port.poll(bridge,{pending:true})
  await port.poll(bridge)
  expect(bridge.poll).not.toHaveBeenCalled()
  expect(bridge.archived).toHaveBeenCalledTimes(2)
  expect(bridge.archived).toHaveBeenCalledWith([],0)
  expect(drive).toHaveBeenCalledOnce()
})

it('a transient Ego failure cannot claim a job until a fresh ownership check succeeds',async()=>{
  const {port,drive}=await cli()
  const bridge={poll:vi.fn(async()=>null),archived:vi.fn(async()=>[])}
  drive.mockRejectedValueOnce(Object.assign(new Error('Ego down'),{code:'EGO_UNAVAILABLE'}))
    .mockResolvedValueOnce({owned:true})
  await expect(port.poll(bridge)).rejects.toMatchObject({code:'EGO_SPACE_PROBE_FAILED'})
  expect(bridge.poll).not.toHaveBeenCalled()
  expect(port.paused).toBe(false)
  await port.poll(bridge)
  expect(bridge.poll).toHaveBeenCalledOnce()
})

it('the serialized idle probe needs only the inventory and returns a stable missing-space code',async()=>{
  const {EventEmitter}=await import('node:events')
  const {PassThrough}=await import('node:stream')
  const {runEgo}=await import('../scripts/ego-host.mjs' as string)
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()})
  const launch=vi.fn(()=>child)
  const attempt=runEgo(31,{op:'space'},launch)
  const input=child.stdin.read().toString()
  const response=execFileSync(process.execPath,['--input-type=module','-'],{
    input:'const listTaskSpaces=async()=>[{id:77,ownership:"agent"}];\n'+input,encoding:'utf8',
  })
  child.stdout.write(response)
  child.emit('close',0)
  await expect(attempt).rejects.toMatchObject({code:'EGO_SPACE_MISSING',phase:'ownership'})
  expect(launch).toHaveBeenCalledWith('ego-browser',['nodejs'],expect.objectContaining({timeout:4500}))
  expect(input).not.toMatch(/takeOverTaskSpace|claimTaskSpace|\.newPage\(/)
})

it('rechecks shutdown state after a slow ownership probe before polling',async()=>{
  const {port,drive}=await cli()
  const bridge={poll:vi.fn(),archived:vi.fn()}
  const stop=new AbortController()
  drive.mockImplementationOnce(async()=>{stop.abort();return {owned:true}})
  await port.poll(bridge,{signal:stop.signal})
  expect(bridge.poll).not.toHaveBeenCalled()
  expect(bridge.archived).not.toHaveBeenCalled()
})

it('a disappeared space discovered at open suppresses all later sends and claims',async()=>{
  const {port,drive,event}=await cli()
  drive.mockRejectedValueOnce(Object.assign(new Error('lost'),{code:'EGO_SPACE_MISSING'}))
  await expect(port.open(base)).rejects.toMatchObject({code:'PAGE_APPROVAL'})
  await expect(port.open({...base,binding_id:'other'})).rejects.toMatchObject({code:'PAGE_APPROVAL'})
  const bridge={poll:vi.fn(),archived:vi.fn()}
  await port.poll(bridge)
  expect(bridge.poll).not.toHaveBeenCalled()
  expect(drive).toHaveBeenCalledOnce()
  expect(event).toHaveBeenCalledWith(expect.objectContaining({event:'needs-human',reason:'EGO_SPACE_MISSING'}))
})

it('recovers a lost named space on the original pin only and leaves user-owned spaces alone',async()=>{
  const { connectEgo }=await import('../scripts/ego-host.mjs' as string)
  const opts={name:'gemux private',key:'local',account}
  const calls: Array<[number,Record<string,unknown>]> = []
  let next=14
  const launch=async(space:number,req:Record<string,unknown>)=>{
    calls.push([space,req])
    if (req.op==='home') return {space:next,anchor:'p4'}
    if (space===14) throw Object.assign(Error('missing'),{code:'EGO_SPACE_MISSING'})
    return {owned:true}
  }
  const event=vi.fn(), bridge={poll:vi.fn(),archived:vi.fn()}
  const a=await connectEgo(opts,launch,event)
  await a.poll(bridge)
  expect(bridge.poll).not.toHaveBeenCalled()
  expect(a.recoverable).toBe(true)
  next=21
  const b=await connectEgo(opts,launch,event)
  await b.poll(bridge)
  expect(calls.map(([id])=>id)).toEqual([0,14,0,21])
  expect(bridge.poll).toHaveBeenCalledOnce()
  expect(calls[2][1]).toEqual({op:'home',name:opts.name,account})
  expect(calls[3][1].spaceName).toBe(opts.name)
  const blocked=await connectEgo(opts,async (n:number,r:Record<string,unknown>)=>{
    if (n===0) return launch(n,r)
    throw Object.assign(Error('lost control'),{code:'EGO_SPACE_NOT_OWNED'})
  },event)
  await blocked.poll(bridge)
  expect(blocked.paused).toBe(true)
  expect(blocked.recoverable).toBe(false)
  expect(bridge.poll).toHaveBeenCalledOnce()
})

it('runs each claimed job through the browser host after resolving a named space',async()=>{
  const { serve } = await import('../scripts/ego-host.mjs' as string)
  const stop = new AbortController()
  const job = {stage_id:'stage',binding_id:'binding'}
  const port={poll:vi.fn(async()=>job),retire:vi.fn(async()=>{}),paused:false}
  const run=vi.fn(async()=>{stop.abort()})
  const log=vi.spyOn(console,'log').mockImplementation(()=>{})
  try {
    await serve({},port,stop,{once:'1'},run)
    expect(run).toHaveBeenCalledWith(expect.objectContaining({job,port,signal:stop.signal}))
    expect(port.poll).toHaveBeenCalledOnce()
  }finally{log.mockRestore()}
})

it('keeps just the last verified browser receipt across host restarts and closes only its own archived page',async()=>{
  const {createEgoPort}=await import('../scripts/ego-host.mjs' as string)
  let saved: any[]=[]
  const save=async (rows:any[])=>{saved=rows}
  const drive=vi.fn(async ({op}:any)=>op==='open'?{label:'p2',queries:0,mode:'task',model:'Neon'}:
    op==='send'?receipt:op==='close'?{closed:true}:{})
  const opts={space:35,anchor:'p1',account,drive,save,event:()=>{}}
  const host=createEgoPort(opts)
  const page=await host.open(base)
  await host.send(page,wake())
  await host.release(page,true)
  expect(saved).toHaveLength(1)
  expect(JSON.stringify(saved)).not.toContain('turn_')
  const empty=createEgoPort({...opts,restored:saved,inventory:[]})
  expect(empty.size).toBe(0)
  const resumed=createEgoPort({...opts,restored:saved,inventory:[{chatId:'chatA',page:'p4'}]})
  expect(resumed.size).toBe(1)
  const archived=vi.fn(async()=>[base.binding_id])
  await resumed.retire(archived)
  expect(archived).toHaveBeenCalledWith([base.binding_id],1)
  expect(drive).toHaveBeenLastCalledWith(expect.objectContaining({op:'close',archived:true,queryHash,chatId:'chatA'}))
  expect(saved).toHaveLength(0)
})

it('does not reuse a receipt from another account, dedicated space, or tampered binding',async t=>{
  const {receiptStore}=await import('../scripts/ego-host.mjs' as string)
  const {mkdtemp,rm,readFile,writeFile,stat}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const root=await mkdtemp(join(tmpdir(),'gemux-host-'))
  t.onTestFinished(()=>rm(root,{recursive:true,force:true}))
  const file=join(root,'pages')
  const key=randomBytes(32).toString('hex')
  const store=receiptStore(file,key,'home',account)
  const pages=[{binding:'original',...receipt}]
  expect(await store.load()).toEqual([])
  await store.save(pages)
  expect(await store.load()).toEqual(pages)
  expect((await stat(file)).mode&0o077).toBe(0)
  await expect(receiptStore(file,key,'wrong',account).load()).rejects.toThrow('PAGE_MISMATCH')
  await expect(receiptStore(file,key,'home','0'.repeat(64)).load()).rejects.toThrow('PAGE_MISMATCH')
  await writeFile(file,(await readFile(file,'utf8')).replace('original','wrong'))
  await expect(store.load()).rejects.toThrow('PAGE_MISMATCH')
})

it('reports a changed account but does not treat unrelated page mismatches as logout',async()=>{
  const {createEgoPort}=await import('../scripts/ego-host.mjs' as string)
  const drive=vi.fn().mockRejectedValueOnce(Object.assign(Error(),{code:'PAGE_MISMATCH',phase:'open'}))
    .mockRejectedValueOnce(Object.assign(Error(),{code:'PAGE_MISMATCH',phase:'account'}))
  const port=createEgoPort({space:12,account,anchor:'p1',drive,event:vi.fn(),named:true})
  await expect(port.open(base)).rejects.toThrow()
  expect(port.paused).toBe(false)
  await expect(port.open(base)).rejects.toThrow()
  const bridge={poll:vi.fn()}
  const presence={update:vi.fn()}
  await port.poll(bridge,{presence})
  expect(bridge.poll).not.toHaveBeenCalled()
  expect(presence.update).toHaveBeenCalledWith('account_mismatch')
})
