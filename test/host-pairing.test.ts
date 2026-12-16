import { HostBridge } from '../src/browser/bridge.js'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { it, vi, expect, type TestContext } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { HostPairs } from '../src/browser/host-pairs.js'
import { BridgeClient } from '../src/browser/bridge-client.js'
import { privateOrigin } from '../src/config/schema.js'

const hex = () => randomBytes(32).toString('hex')
async function temp(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(),'gemux-pairs-'))
  t.onTestFinished(() => rm(dir,{recursive:true,force:true}))
  return dir
}
const device = () => ({ name:'browser', version:'0.2.0', token:hex(), account:hex() })

it('requires approval and binds a persistent device to its private identity and account',async t=>{
  const dir = await temp(t)
  const first = device()
  const pairs = await HostPairs.open(dir)
  const { id, state } = pairs.offer('user',first)
  expect(state).toBe('pending')
  expect(pairs.keyFor('user')).toBeUndefined()
  expect(JSON.stringify(pairs.snapshot())).not.toContain(first.token)
  expect(JSON.stringify(pairs.snapshot())).not.toContain(first.account)
  expect(()=>pairs.change({action:'approve',id,previous:null},()=>false)).toThrow()
  pairs.change({action:'approve',id,previous:null},()=>true)
  expect(pairs.offer('user',first)).toEqual({id,state:'approved'})
  expect(pairs.keyFor('user')).toBeUndefined()
  expect(pairs.offer('user',{...first,activate:true})).toEqual({id,state:'paired'})
  expect(pairs.offer('user',{...first,activate:true})).toEqual({id,state:'paired'})
  const reopened = await HostPairs.open(dir)
  expect(reopened.keyFor('user')).toEqual(first.token)
  expect(reopened.keyFor('other')).toBeUndefined()
  expect(()=>reopened.offer('user',{...first,account:hex()})).toThrow()
  const replacement = {...first,token:hex()}
  const next = reopened.offer('user',replacement)
  expect(()=>reopened.offer('user',{...replacement,activate:true})).toThrow()
  expect(()=>reopened.change({action:'approve',id:next.id,previous:null},()=>true)).toThrow()
  reopened.change({action:'approve',id:next.id,previous:id},()=>true)
  expect(reopened.keyFor('user')).toBe(first.token)
  expect(()=>reopened.offer('user',{...replacement,activate:true},()=>false)).toThrow()
  reopened.offer('user',{...replacement,activate:true})
  expect(reopened.keyFor('user')).toBe(replacement.token)
  expect(()=>reopened.offer('user',first)).toThrow()
  reopened.change({action:'revoke',id:next.id},()=>false)
  const after = await HostPairs.open(dir)
  expect(after.keyFor('user')).toBeUndefined()
  expect(after.acceptsLegacy).toBe(false)
  expect(()=>after.offer('user',first)).toThrow()
  const restored = after.change({action:'local',previous:null},()=>true)
  expect(restored.current?.local).toBe(true)
  const key = join(dir,'local-host-'+restored.current!.id)
  const replacementKey = (await readFile(key,'utf8')).trim()
  expect(replacementKey).not.toBe(first.token)
  expect((await readFile(key+'.account','utf8')).trim()).toBe(first.account)
  const local = await HostPairs.open(dir)
  expect(local.localKey).toBe(replacementKey)
  expect(local.keyFor('user')).toBeUndefined()
  expect(local.acceptsLegacy).toBe(false)
})

it('expires approval without disrupting the running device', async t => {
  const pairs = await HostPairs.open(await temp(t))
  const first = device()
  const {id} = pairs.offer('user',first)
  pairs.change({action:'approve',id,previous:null},()=>true)
  vi.useFakeTimers({toFake:['Date']})
  try {
    vi.setSystemTime(Date.now()+301_000)
    expect(()=>pairs.offer('user',{...first,activate:true})).toThrow()
    expect(pairs.acceptsLegacy).toBe(true)
  } finally {vi.useRealTimers()}
})

it('requires an explicit private listener and never sends bridge credentials to a public origin',()=>{
  const token = hex()
  const url = 'https://machine.example.ts.net:8443'
  expect(privateOrigin.safeParse(url).success).toBe(true)
  expect(()=>new BridgeClient({token,url})).toThrow()
  expect(()=>new BridgeClient({token,url,remote:true,nodeId:hex()})).not.toThrow()
  for (const value of ['https://example.com','http://a.b.ts.net:8443','https://user@a.b.ts.net:8443',url+'/bridge',url+'#tag','https://a.b.ts.net']) {
    expect(privateOrigin.safeParse(value).success).toBe(false)
    expect(()=>new BridgeClient({url:value,token,remote:true,nodeId:hex()})).toThrow()
  }
})

it('serves only the approved device and disables both stale remote and legacy channels at handover',async t=>{
  const pairs = await HostPairs.open(await temp(t))
  const token = hex()
  const bridge = new HostBridge({token, pairs, pages: { load:()=>undefined, save:()=>{} }})
  const url = await bridge.listen({port:0})
  const local = new BridgeClient({url,token})
  expect(await local.poll()).toBeNull()
  let identity = 'user'
  const gateway = createServer((req,res)=>void bridge.remote(req,res,identity))
  gateway.listen(0,'127.0.0.1')
  await once(gateway,'listening')
  t.onTestFinished(async()=>{gateway.close();gateway.closeAllConnections();await bridge.close()})
  const location=gateway.address()
  if(!location || typeof location==='string')throw Error()
  const root='http://127.0.0.1:'+location.port
  const first=device()
  const host = new BridgeClient({url:root,token:first.token})
  const pair=async(activate?:true)=>fetch(root+'/host/pair',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...first,activate})})
  expect(await (await fetch(root+'/host/discover')).json()).toMatchObject({service:'gemux',protocol:1})
  const {id}=await (await pair()).json()
  await expect(host.poll()).rejects.toThrow()
  bridge.changeDevice({action:'approve',id,previous:null})
  expect(await local.poll()).toBeNull()
  expect(await (await pair()).json()).toEqual({state:'approved',id})
  expect(await (await pair(true)).json()).toEqual({state:'paired',id})
  await expect(local.poll()).rejects.toThrow()
  expect(bridge.connected).toBe(false)
  expect(await (await pair()).json()).toEqual({state:'paired',id})
  expect(await host.poll()).toBeNull()
  identity='other'
  await expect(host.poll()).rejects.toThrow()
  identity='user'
  expect(bridge.connected).toBe(true)
  bridge.changeDevice({action:'revoke',id})
  expect(bridge.connected).toBe(false)
  await expect(host.poll()).rejects.toThrow()
  await expect(local.poll()).rejects.toThrow()
  expect((await pair()).status).toBe(403)
})
