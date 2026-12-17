import { createHash, randomBytes } from 'node:crypto'
import { chmod, lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi, type TestContext } from 'vitest'
import { HostPairs } from '../src/browser/host-pairs.js'
import { privateHosts } from '../src/hosts/host-pair.js'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../scripts/ego-host.mjs', import.meta.url))

it('documents private-network discovery and rejects ambiguous connection options before invoking Ego Lite', () => {
  const help = spawnSync(process.execPath, [cli, '--help'], {encoding: 'utf8'})
  expect(help.status).toBe(0)
  expect(help.stdout).toContain('--discover')
  expect(help.stdout).toContain('--remote')
  expect(help.stdout).toContain('--resume-pair')
  for (const args of [
    ['--resume-pair','--remote','auto','--key','example','--pair','--space','1'],
    ['--discover', '--pair'], ['--remote', 'auto', '--url', 'http://127.0.0.1:8791', '--space-name', 'test', '--key', 'example'],
    ['--remote', 'auto', '--space', '1', '--key', 'example'],
  ]) {
    const result = spawnSync(process.execPath, [cli, ...args], {encoding: 'utf8'})
    expect(result.status).toBe(2)
  }
})

const target='https://dev.example.ts.net:8443'
const dev={ID:'nFoo', DNSName:'dev.example.ts.net.', UserID:23, Online:true, TailscaleIPs:['100.100.0.1']}
function network(peers: object[]) {
  return async()=>({BackendState:'Running', CurrentTailnet:{MagicDNSSuffix:'example.ts.net'},
    Self: {ID:'nMe', UserID:23, HostName:'machine'}, Peer:Object.fromEntries(peers.map((peer,i)=>[i,peer]))})
}
const api=()=>import('../scripts/host-pair.mjs' as string)

it('limits discovery to same-owner private peers and returns only confirmed gemux origins', async()=>{
  const {discoverHosts}=await api()
  const sent:unknown[]=[]
  const status=network([
    dev, {...dev,ID:'nOther',DNSName:'other.example.ts.net.'},
    {...dev,Online:false},{...dev,Expired:true},{...dev,UserID:19},{...dev,Tags:['tag:app']},
    {...dev,ShareeNode:true},{...dev,AltSharerUserID:19},{...dev,ID:'nMe'},
    {...dev,DNSName:'notexample.ts.net'},{...dev,DNSName:'dev.another.ts.net.'},
    {...dev,TailscaleIPs:['127.0.0.1','8.8.8.8']},
  ])
  const request=async({origin,ip}:{origin:string,ip:string},path:string,body:unknown)=>{
    sent.push([origin,ip,path,body])
    return origin===target ? {service:'gemux',protocol:1} : {service:'gemux',protocol:2}
  }
  expect(await discoverHosts({hosts:()=>privateHosts(status),request})).toEqual([target])
  expect(sent).toEqual([[target,'100.100.0.1','/host/discover',undefined],
    ['https://other.example.ts.net:8443','100.100.0.1','/host/discover',undefined]])
})

const hex=()=>randomBytes(32).toString('hex')
const discovery={service:'gemux',protocol:1}
const hosts=()=>privateHosts(network([dev]))
async function directory(t:TestContext) {
  const d=await mkdtemp(join(tmpdir(),'gemux-private-'))
  t.onTestFinished(()=>rm(d,{recursive:true,force:true}))
  return d
}

it('pairs the only authorized server, waits for approval, pins the account and restores without resending the key',async t=>{
  const {pairRemote,readRemote}=await api()
  const d=await directory(t)
  const pairs=await HostPairs.open(d)
  const key=join(d,'host'), account=hex(), events:object[]=[]
  const request=async(_peer:unknown,path:string,body:unknown)=>{
    if(path==='/host/discover')return discovery
    expect(path).toBe('/host/pair')
    return pairs.offer('user',body)
  }
  const sleep=async()=>{
    const [{id}]=pairs.snapshot().pending
    expect(events).toContainEqual(expect.objectContaining({event:'waiting-approval',id}))
    await expect(lstat(key)).rejects.toMatchObject({code:'ENOENT'})
    pairs.change({action:'approve',previous:null,id},()=>true)
  }
  await pairRemote({remote:'auto',key,account,event:(e:object)=>events.push(e)}, {hosts,request,sleep})
  expect(await readRemote(key,'auto')).toEqual({origin:target,account,nodeId:(await hosts())[0].nodeId,token:pairs.keyFor('user')})
  expect((await lstat(key)).mode&0o077).toBe(0)
  expect(JSON.stringify(events)).not.toContain(account)
  expect(JSON.stringify(events)).not.toContain(pairs.keyFor('user'))
  await expect(readRemote(key,'https://other.example.ts.net:8443')).rejects.toThrow('DEVICE_MISMATCH')
  const raw=await readFile(key,'utf8')
  await writeFile(key,raw.replace(account,hex()))
  await expect(readRemote(key,target)).rejects.toThrow('DEVICE_MISMATCH')
})

it('never forwards existing secrets, fresh secrets for ambiguous targets or invalid service URLs',async t=>{
  const {pairRemote}=await api()
  const folder=await directory(t)
  const key=join(folder,'key'), account=hex(), secret=hex()
  const subject={key,account,remote:'auto'}
  const calls:unknown[]=[]
  const two=network([dev,{...dev,ID:'nAnother',DNSName:'two.example.ts.net.'}])
  const opts={hosts:()=>privateHosts(two),request:async (_peer:unknown,path:string)=>{
    calls.push(path)
    return discovery
  }}
  for (const remote of ['https://dev.example.ts.net',target+'/','https://user@dev.example.ts.net:8443','http://127.0.0.1:8791']) {
    await expect(pairRemote({...subject,remote},opts)).rejects.toThrow('INVALID_BRIDGE_URL')
  }
  await writeFile(key,secret,{mode:0o600})
  await expect(pairRemote(subject,opts)).rejects.toThrow('PAIRING_FILE_IN_USE')
  await expect(pairRemote({...subject,key:join(folder,'fresh'),account:'bad-pin'},opts)).rejects.toThrow('PAGE_LOGIN')
  expect(calls).toEqual([])
  await expect(pairRemote({...subject,key:join(folder,'new')},opts)).rejects.toThrow('MULTIPLE_SERVERS')
  expect(calls).toEqual(['/host/discover','/host/discover'])
  expect(await readFile(key,'utf8')).toBe(secret)
})

it('rejects non-private credential destinations and does not follow symlinks',async t=>{
  const {pairRemote}=await api()
  const folder=await directory(t)
  const account=hex(), key=join(folder,'key')
  await chmod(folder,0o755)
  await expect(pairRemote({key,account,remote:'auto'},{hosts:async()=>[]})).rejects.toThrow('PRIVATE_KEY_REQUIRED')
  await chmod(folder,0o700)
  await symlink(join(folder,'missing'),key)
  await expect(pairRemote({key,account,remote:'auto'},{hosts:async()=>[]})).rejects.toThrow('PAIRING_FILE_IN_USE')
  await expect(lstat(join(folder,'missing'))).rejects.toMatchObject({code:'ENOENT'})
})

it('validates remote CLI options and credentials before touching a browser or loading legacy state',async t=>{
  const d=await directory(t)
  const key=join(d,'key')
  const secret=hex()
  await writeFile(key,secret,{mode:0o600})
  const run=(args:string[])=>spawnSync(process.execPath,[cli,...args,'--key',key],{
    env:{PATH:d,HOME:d},encoding:'utf8',timeout:4000,killSignal:'SIGKILL',
  })
  expect(run(['--pair','--remote','https://dev.example.ts.net','--space','1']).status).toBe(2)
  const existing=run(['--remote','auto','--space-name','test'])
  expect(existing.status).toBe(1)
  expect(existing.stdout).toContain('PRIVATE_KEY_REQUIRED')
  expect(existing.stdout+existing.stderr).not.toContain(secret)
})

it('does not persist a mismatched approval receipt and cleans up a cancelled request',async t=>{
  const {pairRemote}=await api()
  const d=await directory(t)
  const key=join(d,'host')
  const options={remote:'auto',key,account:hex(),event:()=>{}}
  const request=async (_peer:unknown,path:string)=>path==='/host/discover'?discovery:{id:'deadbeef',state:'paired'}
  await expect(pairRemote(options,{hosts,request})).rejects.toThrow('DEVICE_MISMATCH')
  const stop=new AbortController()
  const pairs=await HostPairs.open(d)
  await expect(pairRemote({...options,signal:stop.signal},{
    hosts, request:async (_peer:unknown,path:string,body:unknown)=>path==='/host/discover'?discovery:pairs.offer('owner',body),
    sleep:async()=>stop.abort(),
  })).rejects.toThrow()
  expect(await readdir(d)).toEqual([])
})

it('never overwrites a file created during an approval round trip',async t=>{
  const {pairRemote}=await api()
  const d=await directory(t)
  const key=join(d,'host')
  const pairs=await HostPairs.open(d)
  const request=async (_peer:unknown,path:string,body:unknown)=>{
    if(path==='/host/discover')return discovery
    const {id}=pairs.offer('user',body)
    pairs.change({action:'approve',id,previous:null},()=>true)
    await writeFile(key,'other-device',{mode:0o600,flag:'wx'})
    return pairs.offer('user',body)
  }
  await expect(pairRemote({remote:target,key,account:hex(),event:()=>{}},{hosts, request})).rejects.toMatchObject({code:'EEXIST'})
  expect(await readFile(key,'utf8')).toBe('other-device')
  expect(pairs.keyFor('user')).toBeUndefined()
})

it('recovers an approval response lost in transit using only the same short-lived pairing attempt',async t=>{
  const {pairRemote,readRemote}=await api()
  const d=await directory(t)
  const key=join(d,'host')
  const pairs=await HostPairs.open(d)
  const request=async (_peer:unknown,path:string,body:unknown)=>{
    if(path==='/host/discover')return discovery
    const result=pairs.offer('user',body)
    if(result.state!=='pending')return result
    pairs.change({action:'approve',id:result.id,previous:null},()=>true)
    throw Object.assign(new Error('disconnect'),{code:'HOST_UNREACHABLE'})
  }
  await pairRemote({remote:target,key,account:hex(),event:()=>{}},{hosts,request,sleep:async()=>{}})
  expect((await readRemote(key,'auto')).token).toBe(pairs.keyFor('user'))
})

it('activates only after durable publication and resumes solely to the same server on lost acknowledgement', async t=>{
  const {pairRemote,readRemote,resumePair}=await api()
  const key=join(await directory(t),'host')
  const account=hex()
  const session={key,remote:'auto',account,event:()=>{}}
  let stage='initial'
  let prior:Record<string,unknown>|undefined
  const request=async(_peer:unknown,path:string,body:Record<string,unknown>)=>{
    if(path==='/host/discover')return discovery
    const id=createHash('sha256').update(String(body.token)).digest('hex').slice(0,16)
    if(stage==='initial'){
      expect(body.activate).toBeUndefined()
      await expect(lstat(key)).rejects.toMatchObject({code:'ENOENT'})
      stage='approved'
      prior=body
      return {state:'approved',id}
    }
    expect(body).toEqual({...prior,activate:true})
    expect(await readRemote(key,'auto')).toMatchObject({origin:target,token:body.token,account})
    if(stage==='approved'){
      stage='lost'
      throw Error('interrupted')
    }
    stage='done'
    return {state:'paired',id}
  }
  await expect(pairRemote(session,{hosts,request})).rejects.toThrow('interrupted')
  expect(stage).toBe('lost')
  const different=()=>privateHosts(network([{...dev,ID:'changed-node'}]))
  await expect(resumePair(session,{hosts:different,request})).rejects.toThrow('DEVICE_MISMATCH')
  expect(stage).toBe('lost')
  await resumePair(session,{hosts,request})
  expect(stage).toBe('done')
  await expect(resumePair(session,{hosts,request})).rejects.toThrow('NO_PENDING_PAIR')
})

it('refuses to publish requests from an expired local device',async()=>{
  const status=await network([dev])()
  await expect(privateHosts(async()=>({...status, Self:{...status.Self,Expired:true}}))).rejects.toMatchObject({code:'TAILNET_UNAVAILABLE'})
})

it('recovers interrupted activation without a second approval, rejects stale retry metadata locally',async t=>{
  const {pairRemote,resumePair,readRemote}=await api()
  const d=await directory(t)
  const pairs=await HostPairs.open(d)
  const key=join(d,'key')
  const session={remote:'auto',key,account:hex(),event:()=>{}}
  let count=0
  const request=async (_peer:unknown,path:string,body:Record<string,unknown>)=>{
    if(path==='/host/discover')return discovery
    const result=pairs.offer('user',body)
    if(result.state==='pending') {
      pairs.change({action:'approve',id:result.id,previous:null},()=>true)
      expect(pairs.keyFor('user')).toBeUndefined()
    }
    if(result.state==='paired' && !count++) throw Error('simulated process exit')
    return result
  }
  await expect(pairRemote(session,{hosts,request,sleep:async()=>{}})).rejects.toThrow('simulated process exit')
  expect((await readRemote(key,'auto')).token).toBe(pairs.keyFor('user'))
  vi.useFakeTimers({toFake:['Date']})
  try {
    vi.setSystemTime(Date.now()+301_000)
    await expect(resumePair(session,{hosts,request})).rejects.toThrow('PAIRING_TIMEOUT')
    expect(count).toBe(1)
  } finally {vi.useRealTimers()}
  await resumePair(session,{hosts,request})
  expect(count).toBe(2)
  expect(pairs.snapshot().pending).toEqual([])
})

it('requires the original account before replacing a bound device even with deferred pairing',async t=>{
  const {pairRemote,readRemote}=await api()
  const dir=await directory(t)
  const pairs=await HostPairs.open(dir)
  const account=hex()
  const request=async(_peer:unknown,path:string,body:unknown)=>path==='/host/discover'
    ? {...discovery,deferredAccount:true} : pairs.offer('owner',body)
  const sleep=async()=>{
    const {current,pending}=pairs.snapshot()
    pairs.change({action:'approve',previous:current?.id??null,id:pending[0].id},()=>true)
  }
  const opts={remote:'auto',key:join(dir,'first'),account,event:vi.fn()}
  await pairRemote(opts,{hosts,request,sleep})
  const original=pairs.keyFor('owner')
  const next={...opts,key:join(dir,'second'),account:null,verifyAccount:vi.fn(async()=>hex())}
  await expect(pairRemote(next,{hosts,request,sleep})).rejects.toThrow('DEVICE_MISMATCH')
  expect(pairs.keyFor('owner')).toBe(original)
  expect(pairs.snapshot().pending).toEqual([])
  next.verifyAccount.mockResolvedValue(account)
  await pairRemote(next,{hosts,request,sleep})
  expect(next.verifyAccount).toHaveBeenCalledTimes(2)
  expect(pairs.keyFor('owner')).not.toBe(original)
  expect((await readRemote(next.key,'auto')).account).toBe(account)
})

it('preserves the original device file and authenticates its immutable deferred pin',async t=>{
  const {pairRemote,readRemote,saveRemoteAccount}=await api()
  const dir=await directory(t)
  const pairs=await HostPairs.open(dir)
  const key=join(dir,'remote')
  const request=async(_peer:unknown,path:string,body:unknown)=>path==='/host/discover'
    ? {...discovery,deferredAccount:true} : pairs.offer('owner',body)
  const sleep=async()=>{pairs.change({action:'approve',previous:null,id:pairs.snapshot().pending[0].id},()=>true)}
  const verifyAccount=vi.fn()
  await pairRemote({remote:'auto',key,account:null,event:vi.fn(),verifyAccount},{hosts,request,sleep})
  expect(verifyAccount).not.toHaveBeenCalled()
  const initial=await readFile(key,'utf8')
  const device=await readRemote(key,'auto')
  const pin=hex()
  pairs.bindAccount(device.token,pin)
  await saveRemoteAccount(key,device,pin)
  await saveRemoteAccount(key,device,pin)
  await expect(saveRemoteAccount(key,device,hex())).rejects.toThrow('DEVICE_MISMATCH')
  expect((await readRemote(key,'auto')).account).toBe(pin)
  expect(await readFile(key,'utf8')).toEqual(initial)
  expect((await lstat(key+'.account')).mode&0o077).toBe(0)
  const raw=await readFile(key+'.account','utf8')
  await writeFile(key+'.account',raw.replace(pin,hex()))
  await expect(readRemote(key,'auto')).rejects.toThrow('DEVICE_MISMATCH')
})
