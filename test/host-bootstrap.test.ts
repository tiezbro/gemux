import { expect, it, vi, type TestContext } from 'vitest'
import { createHash, randomBytes } from 'node:crypto'
import { runInNewContext } from 'node:vm'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { privateHosts } from '../src/hosts/host-pair.js'
import { HostPairs } from '../src/browser/host-pairs.js'

const worker=await import('../scripts/ego-worker.mjs' as string)
const host=await import('../scripts/ego-host.mjs' as string)
const cli=fileURLToPath(new URL('../scripts/ego-host.mjs',import.meta.url))
const name='gemux dedicated'
const hex=()=>randomBytes(32).toString('hex')
const hash=(s:string)=>createHash('sha256').update(s).digest('hex')
const account=hash('owner@example.test')
const home='https://gemini.google.com/app'
const setup={op:'setup',name}

async function folder(t:TestContext) {
  const dir=await mkdtemp(join(tmpdir(),'host-setup-'))
  t.onTestFinished(()=>rm(dir,{recursive:true,force:true}))
  return dir
}

// Only the small DOM contract needed to inspect an empty Gemini home. No real
// browser, network traffic, user session, credential or service manager.
function fixture() {
  const state={url:'about:blank',owners:['owner@example.test'],hiddenOwner:false,openedBy:'agent',draft:'',present:false,ownership:'agent'}
  const dom=(innerText:string)=>({offsetWidth:5,offsetHeight:5,innerText,querySelectorAll:()=>[],getAttribute:()=>innerText})
  const page={
    label:'p1',url:()=>state.url,goto:vi.fn(async(url:string)=>{state.url=url}),waitForSelector:vi.fn(),
    evaluate:(fn:Function,args:object)=>runInNewContext('('+fn.toString()+')(args)',{
      args,crypto,TextEncoder,location:new URL(state.url),getComputedStyle:()=>({visibility:'visible'}),
      document:{querySelectorAll:(s:string)=>s.includes('aria-label*="Google"')?state.owners.map((id,i)=>({...dom(id),offsetWidth:state.hiddenOwner&&i===0?0:5})):
        s.includes('ql-editor')?[dom(state.draft)]:[]},
    }),
  }
  const list=async()=>state.present?[{id:41,name,ownership:state.ownership}]:[]
  const task={
    name,spaceId:41,get ownership(){return state.ownership},
    tabs:async()=>[{label:page.label,url:state.url,openedBy:state.openedBy,page}],
  }
  const bind=vi.fn(async()=>{state.present=true;return task})
  const launch=(id:number,req:object)=>worker.driveInSpace(id,req,list,bind)
  return {state,page,task,list,bind,launch}
}

it('creates one named home and can re-check the original blank page without opening another',async()=>{
  const {page,launch,bind}=fixture()
  const ready={space:41,anchor:'p1',account}
  await expect(launch(0,setup)).resolves.toMatchObject(ready)
  expect(bind).toHaveBeenCalledWith(name)
  expect(page.goto).toHaveBeenCalledWith(home)
  await expect(launch(0,{...setup,account})).resolves.toMatchObject(ready)
  expect(bind).toHaveBeenCalledWith(41)
  expect(page.goto).toHaveBeenCalledOnce()
})

it('leaves the protected Chrome start tab alone and reuses the dedicated Gemini page on restart',async()=>{
  const {state,page,task,launch}=fixture()
  const first={label:'p1',url:vi.fn(()=>{throw Error('Not allowed')}),goto:vi.fn()}
  const blank={label:'p1',openedBy:'agent',page:first,url:'chrome://newtab/'}
  const created=vi.fn(async()=>{page.label='p2';return page})
  Object.assign(task,{newPage:created,tabs:async()=>[blank,...(created.mock.calls.length?
    [{label:page.label,url:state.url,openedBy:'agent',page}]:[])]})
  await expect(launch(0,setup)).resolves.toMatchObject({anchor:'p2',account})
  await expect(launch(0,{op:'home',name,account})).resolves.toMatchObject({anchor:'p2'})
  expect(first.url).not.toHaveBeenCalled()
  expect(first.goto).not.toHaveBeenCalled()
  expect(created).toHaveBeenCalledOnce()
  expect(page.goto).toHaveBeenCalledOnce()
})

it('hands login to the user and resumes the same space only after control returns',async t=>{
  const d=await folder(t),key=join(d,'key')
  await writeFile(key,hex(),{mode:0o600})
  const {state,task,launch,bind,page}=fixture()
  const handOff=vi.fn(async()=>{state.ownership='agentDelegatedToUser'})
  Object.assign(task,{handOff})
  const installer=vi.fn(async()=>({active:true}))
  const io={launch,installer,event:vi.fn()}
  const options={key,name,install:true}
  state.owners=[]
  await expect(host.setupHost(options,io)).rejects.toMatchObject({code:'PAGE_LOGIN'})
  expect(handOff).toHaveBeenCalledOnce()
  expect(installer).not.toHaveBeenCalled()
  await expect(readFile(key+'.account')).rejects.toMatchObject({code:'ENOENT'})
  await expect(host.setupHost(options,io)).rejects.toMatchObject({code:'EGO_SPACE_NOT_OWNED'})
  expect(bind).toHaveBeenCalledOnce()
  state.ownership='agent'
  state.url='https://gemini.google.com/u/0/app/?hl=zh-CN'
  state.owners=['owner@example.test']
  await host.setupHost(options,io)
  expect(bind).toHaveBeenLastCalledWith(41)
  expect(page.goto).toHaveBeenCalledOnce()
  expect(installer).toHaveBeenCalledOnce()
  expect((await readFile(key+'.account','utf8')).trim()).toBe(account)
  await expect(launch(0,{op:'home',name,account})).resolves.toMatchObject({space:41,anchor:'p1'})
})

it('hands a Google Accounts redirect back only in explicit setup and never signs in automatically',async()=>{
  const {state,task,launch,page}=fixture()
  state.present=true
  state.url='https://accounts.google.com/v3/signin/identifier'
  const handOff=vi.fn()
  Object.assign(task,{handOff})
  await expect(launch(0,{op:'home',name,account})).rejects.toMatchObject({code:'PAGE_LOGIN'})
  expect(handOff).not.toHaveBeenCalled()
  await expect(launch(0,setup)).rejects.toMatchObject({code:'PAGE_LOGIN'})
  expect(handOff).toHaveBeenCalledOnce()
  expect(page.goto).not.toHaveBeenCalled()
})

it.each(['foreign','taken over','draft','ambiguous owner','wrong account','login'])('refuses %s during first-run setup without navigation',async cause=>{
  const {state,page,launch}=fixture()
  state.present=true;state.url=home
  if(cause==='foreign') state.openedBy='unknown'
  if(cause==='taken over') state.ownership='user'
  if(cause==='draft') state.draft='keep my draft'
  if(cause==='ambiguous owner') state.owners.push('second@example.test')
  if(cause==='wrong account') state.owners=['other@example.test']
  if(cause==='login') state.owners=[]
  await expect(launch(0,{...setup,account})).rejects.toMatchObject({code:({
    foreign:'PAGE_MISMATCH','taken over':'EGO_SPACE_NOT_OWNED',draft:'PAGE_DRAFT','ambiguous owner':'PAGE_LOGIN',
    'wrong account':'PAGE_MISMATCH',login:'PAGE_LOGIN',
  })[cause]})
  expect(page.goto).not.toHaveBeenCalled()
})

it('bootstraps from a numeric-ID-free CLI and uses the current named Ego API without exposing credentials',async t=>{
  const d=await folder(t),key=join(d,'key'),token=hex()
  await writeFile(key,token,{mode:0o600})
  // Only this synthetic script can be reached on the child PATH.
  const fake=`#!${process.execPath}
const {readFileSync}=require('node:fs')
const code=readFileSync(0,'utf8')
if(process.argv[2]!=='nodejs' || code.includes('${token}'))process.exit(12)
let created=false, active='about:blank'
global.listTaskSpaces=()=>created?[{name:'demo',ownership:'agent',id:41}]:[]
const page={label:'p1',openedBy:'agent',url:()=>active,goto:async url=>{active=url},
  waitForSelector:async()=>{},evaluate:async(fn,options)=>{
    if(options.action!=='account'&&options.action!=='home')throw Error()
    return {account:'${account}'}
  }}
global.createTaskSpace=name=>{
  if(created || name!=='demo')throw Error()
  created=true
  return {ownership:'agent',spaceId:41,name,tabs:()=>[{url:active,page,label:'p1',openedBy:'agent'}]}
}
new (Object.getPrototypeOf(async function(){}).constructor)(code)()
`
  await writeFile(join(d,'ego-browser'),fake,{mode:0o700})
  const run=()=>spawnSync(process.execPath,[cli,'--setup','--space-name','demo','--key',key],{
    env:{PATH:d,HOME:d,TMPDIR:d},encoding:'utf8',timeout:4000,killSignal:'SIGKILL',
  })
  const result=run()
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('setup-ready')
  expect(result.stdout+result.stderr).not.toContain(token)
  expect(result.stdout+result.stderr).not.toContain(account)
  expect((await readFile(key+'.account','utf8')).trim()).toBe(account)
  expect(await readFile(key,'utf8')).toBe(token)
  expect(run().status).toBe(0)
})

it('resumes an approved remote setup after interruption and never posts a paired key again',async t=>{
  const d=await folder(t)
  const key=join(d,'remote')
  const pairs=await HostPairs.open(d)
  const {launch,state}=fixture()
  const hosts=()=>privateHosts(async()=>({
    BackendState:'Running',MagicDNSSuffix:'example.ts.net',Self:{ID:'nMe',UserID:32},
    Peer:{node:{ID:'nOne',DNSName:'dev.example.ts.net.',UserID:32,Online:true,TailscaleIPs:['100.99.0.1']}},
  }))
  let interrupted=false
  const request=vi.fn(async (_peer:unknown,path:string,body:Record<string,unknown>)=>{
    if(path==='/host/discover')return {service:'gemux',protocol:1}
    if(body.activate && !interrupted) {
      interrupted=true
      throw Error('simulated interruption')
    }
    const result=pairs.offer('user',body)
    if(result.state==='pending') pairs.change({action:'approve',id:result.id,previous:null},()=>true)
    return result
  })
  const installer=vi.fn(async()=>({active:true}))
  const event=vi.fn()
  const io={launch,pairing:{hosts,request,sleep:async()=>{}},event,installer}
  const opts={remote:'auto',name,key,install:true}
  await expect(host.setupHost(opts,io)).rejects.toThrow('simulated interruption')
  expect(installer).not.toHaveBeenCalled()
  const record=await readFile(key,'utf8')
  expect(pairs.keyFor('user')).toBeUndefined()
  await host.setupHost(opts,io)
  expect(pairs.keyFor('user')).toBe(JSON.parse(record).token)
  expect(installer).toHaveBeenCalledWith(expect.objectContaining({name,key,remote:'auto'}))
  expect(event).toHaveBeenLastCalledWith(expect.objectContaining({event:'setup-ready',mode:'remote',service:'active'}))
  request.mockClear()
  await host.setupHost({...opts,install:false},io)
  expect(request).not.toHaveBeenCalled()
  expect(await readFile(key,'utf8')).toBe(record)
  expect(JSON.stringify(event.mock.calls)).not.toContain(account)
  expect(JSON.stringify(event.mock.calls)).not.toContain(JSON.parse(record).token)
  state.owners=['wrong@example.test']
  await expect(host.setupHost(opts,io)).rejects.toThrow('PAGE_MISMATCH')
  expect(installer).toHaveBeenCalledOnce()
})

it('requires an explicit setup command for service installation and rejects conflicting CLI modes',()=>{
  for(const args of [
    ['--setup','--remote','auto','--url','http://127.0.0.1:8791'],
    ['--setup','--once','1'],['--setup','--space','5'],['--setup','--anchor','p2'],
    ['--setup','--pair'],['--setup','--url','https://example.test'],['--install-service'],
  ]){
    const result=spawnSync(process.execPath,[cli,...args,'--space-name','demo','--key','test'],{
      encoding:'utf8',timeout:4000,env:{PATH:'',HOME:''},killSignal:'SIGKILL',
    })
    expect(result.status).toBe(2)
    expect(result.stdout).toContain('--setup')
  }
})

function mixedSpace() {
  const f=fixture()
  f.state.present=true
  const prior={goto:vi.fn(),close:vi.fn(),evaluate:vi.fn()}
  const tabs=['chrome://newtab/','https://gemini.google.com/connected/apps','https://gemini.google.com/app/original'].map((url,i)=>
    ({url,label:'p'+(i+1),openedBy:'agent',page:{...prior,label:'p'+(i+1)}}))
  f.page.label='p4'
  const newPage=vi.fn(async()=>f.page)
  Object.assign(f.task,{newPage,tabs:async()=>[...tabs,...(newPage.mock.calls.length?
    [{url:f.state.url,label:f.page.label,openedBy:'agent',page:f.page}]:[])]})
  return {...f,prior,tabs,newPage}
}

it('adds one verified home after handback alongside a protected start tab, Gemini settings and a prior chat',async()=>{
  const {launch,prior,state,newPage,page}=mixedSpace()
  const req={op:'home',name,account}
  state.ownership='agentDelegatedToUser'
  await expect(launch(0,req)).rejects.toThrow('EGO_SPACE_NOT_OWNED')
  expect(newPage).not.toHaveBeenCalled()
  state.ownership='agent'
  for(let i=0;i<2;i++) await expect(launch(0,req)).resolves.toMatchObject({
    anchor:'p4',inventory:[{page:'p3',chatId:'original'}]})
  expect(newPage).toHaveBeenCalledOnce()
  expect(page.goto).toHaveBeenCalledWith(home)
  for(const action of Object.values(prior)) expect(action).not.toHaveBeenCalled()
})

it.each(['user tab','outside origin','login','full','unpaired','ownership changed','account changed'])(
  'protects mixed space with %s', async cause=>{
    const {launch,prior,state,tabs,newPage,page}=mixedSpace()
    if(cause==='user tab') tabs[1].openedBy='unknown'
    if(cause==='outside origin') tabs[1].url='https://gemini.google.com.example.test/apps'
    if(cause==='login') tabs[1].url='https://accounts.google.com/'
    if(cause==='full') while(tabs.length<8) tabs.push({...tabs[1],label:'p'+(tabs.length+1)})
    if(cause==='ownership changed') newPage.mockImplementationOnce(async()=>{state.ownership='user';return page})
    if(cause==='account changed') state.owners=['other@example.test']
    await expect(launch(0,cause==='unpaired'?setup:{op:'home',name,account})).rejects.toThrow()
    if(cause!=='account changed') expect(page.goto).not.toHaveBeenCalled()
    for(const action of Object.values(prior)) expect(action).not.toHaveBeenCalled()
  })

it('resident Host waits for handback without claiming the space or polling the bridge',async()=>{
  const {state,launch,bind}=fixture()
  state.present=true
  state.url=home
  const bridge={blocked:vi.fn(async()=>{}),poll:vi.fn()}
  const opts={name,account}
  const port=await host.connectEgo(opts,launch,vi.fn())
  state.ownership='agentDelegatedToUser'
  await port.poll(bridge)
  expect(port.waitingForHandback).toBe(true)
  const exit=process.exitCode
  try {
    await host.serve(bridge,port,new AbortController(),{},vi.fn())
    expect(process.exitCode).toBe(exit)
  } finally {process.exitCode=exit}
  expect(bridge.blocked).not.toHaveBeenCalled()
  expect(bridge.poll).not.toHaveBeenCalled()
  await expect(host.connectEgo(opts,launch,vi.fn())).rejects.toMatchObject({code:'EGO_SPACE_NOT_OWNED',phase:'handback'})
  expect(bind).toHaveBeenCalledOnce()
  state.ownership='agent'
  const resumed=await host.connectEgo(opts,launch,vi.fn())
  await resumed.poll(bridge)
  expect(bridge.poll).toHaveBeenCalledOnce()
})

it.each(['auto',undefined])('keeps non-claiming heartbeats during user control and re-verifies before resuming (remote %s)',async remote=>{
  const {state,launch,bind}=fixture()
  state.present=true
  state.url=home
  const stop=new AbortController()
  const bridge={
    blocked:vi.fn(async()=>{}),
    heartbeat:vi.fn(async(_state:string)=>{}),
    poll:vi.fn(async()=>{stop.abort();return null}),
  }
  // Take over after account verification, before the first claim.
  const connect=async()=>{
    const port=await host.connectEgo({name,account},launch,vi.fn())
    if(bind.mock.calls.length===1) state.ownership='agentDelegatedToUser'
    return port
  }
  const wait=vi.fn(async(ms:number)=>{
    expect(ms).toBe(5000)
    expect(bind).toHaveBeenCalledOnce()
    expect(bridge.poll).not.toHaveBeenCalled()
    expect(bridge.heartbeat).toHaveBeenLastCalledWith('handback',expect.any(Object))
    if(wait.mock.calls.length===3) state.ownership='agent'
    if(wait.mock.calls.length>3) stop.abort()
  })
  await host.serveNamed(bridge,stop,{remote},vi.fn(),connect,wait)
  expect(bridge.heartbeat).toHaveBeenLastCalledWith('ready',expect.objectContaining({accountVerifiedAt:expect.any(Number)}))
  expect(bridge.blocked).not.toHaveBeenCalled()
  expect(bind).toHaveBeenCalledTimes(2)
  expect(bridge.poll).toHaveBeenCalledExactlyOnceWith(7)
})

it.each([
  ['PAGE_LOGIN','login'], ['PAGE_CAPTCHA','captcha'], ['PAGE_UNUSUAL_TRAFFIC','unusual_traffic'],
  ['EGO_UNAVAILABLE','unavailable'], ['PAGE_MISMATCH','account_mismatch'],
])('keeps independent heartbeats during %s and never claims until verified',async (code,expected)=>{
  vi.useFakeTimers()
  const stop=new AbortController()
  const bridge={heartbeat:vi.fn(async(_state:string)=>{}),poll:vi.fn(async()=>{stop.abort();return null})}
  const {state,launch}=fixture()
  state.present=true
  state.url=home
  const connect=vi.fn(async()=>host.connectEgo({name,account},launch,vi.fn()))
    .mockImplementationOnce(async()=>{
      await vi.advanceTimersByTimeAsync(25_000)
      expect(bridge.heartbeat.mock.calls.length).toBeGreaterThanOrEqual(5)
      throw Object.assign(Error(code),{code,phase:'account'})
    })
  const wait=async()=>{
    expect(bridge.poll).not.toHaveBeenCalled()
    expect(bridge.heartbeat).toHaveBeenLastCalledWith(expected,expect.any(Object))
    await vi.advanceTimersByTimeAsync(25_000)
    expect(bridge.heartbeat.mock.calls.filter(([s])=>s===expected).length).toBeGreaterThanOrEqual(5)
  }
  try {
    await host.serveNamed(bridge,stop,{},vi.fn(),connect,wait)
    expect(bridge.heartbeat).toHaveBeenLastCalledWith('ready',expect.objectContaining({accountVerifiedAt:expect.any(Number)}))
    expect(bridge.poll).toHaveBeenCalledExactlyOnceWith(7)
    expect(vi.getTimerCount()).toBe(0)
  } finally {stop.abort();vi.useRealTimers()}
})

it.each(['PAGE_LOGIN','PAGE_CAPTCHA','PAGE_UNUSUAL_TRAFFIC','PAGE_MISMATCH'])(
  'does not carry stale account evidence into a handback following %s',async code=>{
    const {state,launch}=fixture()
    state.present=true
    state.url=home
    const stop=new AbortController()
    const bridge={heartbeat:vi.fn(async()=>{}),poll:vi.fn()}
    let entered=false
    const connect=async()=>{
      if (entered) return host.connectEgo({name,account},launch,vi.fn())
      entered=true
      return host.connectEgo({name,account},(id:number,input:object)=>{
        if(id) throw Object.assign(Error(code),{code,phase:'account'})
        return launch(id,input)
      },vi.fn())
    }
    const wait=async()=>{
      if(state.ownership==='agentDelegatedToUser') stop.abort()
      state.ownership='agentDelegatedToUser'
    }
    await host.serveNamed(bridge,stop,{},vi.fn(),connect,wait)
    expect(bridge.poll).not.toHaveBeenCalled()
    expect(bridge.heartbeat).toHaveBeenLastCalledWith('handback',expect.objectContaining({accountVerifiedAt:undefined}))
  })

it('pairs and installs before login, then binds on handback without a second approval or premature claim',async t=>{
  const dir=await folder(t),key=join(dir,'remote')
  const pairs=await HostPairs.open(dir)
  const {readRemote}=await import('../scripts/host-pair.mjs' as string)
  const {launch,task,state,bind}=fixture()
  state.owners=[]
  Object.assign(task,{handOff:async()=>{state.ownership='agentDelegatedToUser'}})
  const approvals=vi.fn()
  const request=async(_:unknown,path:string,body:Record<string,unknown>)=>{
    if(path==='/host/discover')return {service:'gemux',protocol:1,deferredAccount:true}
    expect(body.account).toBeNull()
    const offer=pairs.offer('owner',body)
    if(offer.state==='pending') {
      approvals()
      pairs.change({action:'approve',id:offer.id,previous:null},()=>true)
    }
    return offer
  }
  const pairing={request,hosts:async()=>[{origin:'https://dev.example.ts.net:8443',nodeId:account}],sleep:async()=>{}}
  const installer=vi.fn(async()=>({active:true}))
  const event=vi.fn()
  const opts={remote:'auto',name,key,install:true}
  await host.setupHost(opts,{launch,event,installer,pairing})
  expect(installer).toHaveBeenCalledOnce()
  expect(bind).not.toHaveBeenCalled()
  expect(event).toHaveBeenLastCalledWith(expect.objectContaining({event:'setup-ready',awaitingAccount:true,service:'active'}))
  const device=await readRemote(key,'auto')
  expect(device.account).toBeNull()
  expect(pairs.keyFor('owner')).toBe(device.token)
  const stop=new AbortController()
  const bridge={
    bindAccount:vi.fn(async(value:string)=>{pairs.bindAccount(device.token,value)}),
    heartbeat:vi.fn(async()=>{}),poll:vi.fn(async()=>{stop.abort();return null}),
  }
  const connect=()=>host.connectDevice({...opts,device,bridge},launch,event)
  const wait=vi.fn(async()=>{
    expect(bridge.poll).not.toHaveBeenCalled()
    expect(bridge.bindAccount).not.toHaveBeenCalled()
    expect(bind).toHaveBeenCalledOnce()
    if(wait.mock.calls.length===1) {
      expect(bridge.heartbeat).toHaveBeenLastCalledWith('login',expect.any(Object))
      state.owners=['owner@example.test']
    } else {
      expect(bridge.heartbeat).toHaveBeenLastCalledWith('handback',expect.any(Object))
      state.ownership='agent'
      if(wait.mock.calls.length>2)stop.abort()
    }
  })
  await host.serveNamed(bridge,stop,opts,vi.fn(),connect,wait)
  expect(bridge.bindAccount).toHaveBeenCalledExactlyOnceWith(account)
  expect(bridge.poll).toHaveBeenCalledExactlyOnceWith(7)
  expect(pairs.awaitingAccount).toBe(false)
  expect(approvals).toHaveBeenCalledOnce()
  expect((await readRemote(key,'auto')).account).toBe(account)
  state.owners=['other@example.test']
  await expect(host.setupHost(opts,{launch,event,installer,pairing})).rejects.toThrow('PAGE_MISMATCH')
  expect((await readRemote(key,'auto')).account).toBe(account)
  expect(JSON.stringify(event.mock.calls)).not.toContain(account)
})

it('allows a paired first login to finish on Gemini settings without navigating existing pages',async()=>{
  const {launch,prior,state,newPage}=mixedSpace()
  state.ownership='agentDelegatedToUser'
  const request={...setup,paired:true}
  await expect(launch(0,request)).rejects.toMatchObject({phase:'handback'})
  expect(newPage).not.toHaveBeenCalled()
  state.ownership='agent'
  await expect(launch(0,request)).resolves.toMatchObject({account,anchor:'p4'})
  for(const action of Object.values(prior)) expect(action).not.toHaveBeenCalled()
})

it('never promotes a device when binding is refused or the receipt is lost', async()=>{
  const {launch}=fixture()
  const bridge={bindAccount:vi.fn().mockRejectedValueOnce({code:'DEVICE_MISMATCH'}).mockRejectedValueOnce({code:'HOST_UNREACHABLE'})}
  const device={account:null}
  const attempt=()=>host.connectDevice({name,device,bridge},launch,vi.fn())
  await expect(attempt()).rejects.toMatchObject({code:'PAGE_MISMATCH',phase:'account'})
  expect(device.account).toBeNull()
  await expect(attempt()).rejects.toMatchObject({code:'HOST_UNREACHABLE'})
  expect(device.account).toBeNull()
})

it('accepts the same Google identity in hidden and visible controls without handing the space back',async()=>{
  const {state,task,launch}=fixture()
  const handOff=vi.fn()
  Object.assign(task,{handOff})
  state.owners=['Google Account (OWNER@example.test)','Google Account (owner@example.test)']
  await expect(launch(0,{...setup,paired:true})).resolves.toMatchObject({account})
  state.hiddenOwner=true
  state.owners[0]='stale@example.test'
  await expect(launch(0,{...setup,paired:true})).resolves.toMatchObject({account})
  expect(handOff).not.toHaveBeenCalled()
  state.hiddenOwner=false
  for(const other of ['Google @','second@example.test']){
    state.owners=['owner@example.test',other]
    await expect(launch(0,{...setup,paired:true})).rejects.toMatchObject({code:'PAGE_LOGIN'})
  }
})
