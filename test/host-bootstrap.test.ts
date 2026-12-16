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
  const state={url:'about:blank',owners:['owner@example.test'],openedBy:'agent',draft:'',present:false,ownership:'agent'}
  const dom=(innerText:string)=>({offsetWidth:5,offsetHeight:5,innerText,querySelectorAll:()=>[],getAttribute:()=>innerText})
  const page={
    label:'p1',url:()=>state.url,goto:vi.fn(async(url:string)=>{state.url=url}),waitForSelector:vi.fn(),
    evaluate:(fn:Function,args:object)=>runInNewContext('('+fn.toString()+')(args)',{
      args,crypto,TextEncoder,location:new URL(state.url),getComputedStyle:()=>({visibility:'visible'}),
      document:{querySelectorAll:(s:string)=>s.includes('aria-label*="Google"')?state.owners.map(dom):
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
