import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, request, type IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { afterEach, expect, it, vi, type TestContext } from 'vitest'
import { BridgeClient } from '../src/browser/bridge-client.js'
import { HostBridge } from '../src/browser/bridge.js'
import { HostPairs } from '../src/browser/host-pairs.js'
import { ConfigManager } from '../src/config/manager.js'
import { createConsoleApi } from '../src/control/console.js'
import { Engine, type JobData, type TurnData } from '../src/core/engine.js'
import { Store } from '../src/store/repositories.js'

const io = vi.hoisted(() => ({ hosts:vi.fn(), https:vi.fn(), clipboard:vi.fn() }))
vi.mock('../src/hosts/host-pair.js', () => ({ privateHosts:io.hosts }))
vi.mock('node:https', () => ({request:io.https}))
vi.mock('../src/control-web/connector.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/control-web/connector.js')>(), systemClipboard:io.clipboard,
}))

const hex = () => randomBytes(32).toString('hex')
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks() })

async function fixture(t: TestContext, account: string | null = hex()) {
  const dir = await mkdtemp(join(tmpdir(), 'gemux-claim-'))
  t.onTestFinished(() => rm(dir, {recursive:true,force:true}))
  const stateDir = join(dir,'state')
  const configPath = join(dir,'config.yaml')
  const peer = { origin:'https://server.demo.ts.net:8443', ip:'100.91.32.23', nodeId:hex() }
  const site = 'https://service.example.test'
  const secret = hex()
  const source = {
    server:{ public_host:'127.0.0.1',mcp_secret:'${SOUTH}',admin_token:'${ADMIN}' },
    bridge:{ port:8791,private_origin:peer.origin,public_origin:site },
    upstream_agents:[], workspaces:{},
  }
  await writeFile(configPath,JSON.stringify(source))
  const config = await ConfigManager.open(configPath, {stateDir,env:{SOUTH:secret,ADMIN:hex()}})
  t.onTestFinished(() => config.close())
  const store = new Store<JobData, TurnData>(stateDir)
  const engine = new Engine({config, store})
  t.onTestFinished(async()=>{ await engine.close(); store.close() })
  const pairs = await HostPairs.open(stateDir)
  const bridge = new HostBridge({token:hex(),pairs,pages:store.pages})
  const api = createConsoleApi({config,store,engine,bridge})
  const identity = 'member@example.test'
  const offered = {name:'browser', token:hex(), account, version:'0.2.0'}
  const { id } = pairs.offer(identity,offered)
  bridge.changeDevice({action:'approve',id,previous:null})
  pairs.offer(identity,{...offered,activate:true})
  const wire: string[] = []
  const drop = { reply:false }
  const gateway = createServer((req,res)=>void bridge.remote(req,res,identity))
  gateway.listen(0,'127.0.0.1')
  await once(gateway,'listening')
  const address = gateway.address()
  if (!address || typeof address==='string') throw Error()
  t.onTestFinished(async()=>{gateway.close();gateway.closeAllConnections();await bridge.close()})
  io.hosts.mockResolvedValue([peer])
  io.https.mockImplementation(({method,path,headers}, receive: (res: IncomingMessage)=>void) =>
    request({hostname:'127.0.0.1',port:address.port,method,path,headers},res=>{
      if (method === 'POST' && drop.reply) {
        drop.reply = false
        res.statusCode = 503
      }
      const body: Buffer[] = []
      res.on('data',chunk=>body.push(chunk))
      res.on('end',()=>{
        wire.push(Buffer.concat(body).toString())
        receive(Object.assign(Readable.from(body), {
          statusCode:res.statusCode,headers:res.headers,complete:res.complete,
        }) as IncomingMessage)
      })
    }))
  const claim = async () => {
    const view = await (await api.request('/overview')).text()
    expect(view).not.toContain(secret)
    return JSON.parse(view).connections.host.connectorClaim
  }
  const approve = (requestId: string, device=id) => api.request('/device/connector',{
    method:'POST', headers:{'content-type':'application/json'},
    body:JSON.stringify({id:requestId,device,confirmed:true}),
  })
  const client = () => new BridgeClient({url:peer.origin,nodeId:peer.nodeId,token:offered.token,remote:true})
  const state = async () => (await (await api.request('/overview')).json()).connections.host
  const copy = (challenge: string, confirmed=true, device=id) => api.request('/device/copy', {
    method:'POST', headers:{'content-type':'application/json'},
    body:JSON.stringify({device,confirmed,challenge}),
  })
  return {client, approve, claim, id, wire, drop, site, secret, bridge, config, source, configPath, state, copy}
}

it('delivers the link only once to the requesting Host command, never to the console or a regular poll', async t=>{
  const {client,approve,claim,id,wire,site,secret} = await fixture(t)
  const host = client()
  const offer = await host.requestConnector()
  expect(offer.device).toBe(id)
  expect(await claim()).toEqual({...offer,approved:false})
  expect(await host.copyConnector()).toBe(false)
  expect(io.clipboard).not.toHaveBeenCalled()
  expect((await approve(offer.id,hex().slice(0,16))).status).toBe(409)
  const res = await approve(offer.id)
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({approved:true})
  expect((await approve(offer.id)).status).toBe(409)
  await expect(client().requestConnector()).rejects.toThrow()
  expect(await client().poll()).toBeNull()
  const attempts = await Promise.allSettled([host.copyConnector(),host.copyConnector()])
  expect(attempts.filter(a=>a.status==='fulfilled' && a.value===true)).toHaveLength(1)
  expect(io.clipboard).toHaveBeenCalledExactlyOnceWith(site+'/mcp/'+secret)
  expect(wire.length).toBeGreaterThan(2)
  expect(wire.join()).not.toContain(secret)
  expect(wire.join()).not.toContain(site)
  expect(await claim()).toBeUndefined()
  await expect(host.copyConnector()).rejects.toThrow()
})

it('invalidates an approval after a configuration change even if the original values return', async t=>{
  const {client,approve,claim,config,configPath,source} = await fixture(t)
  const host = client()
  const {id} = await host.requestConnector()
  expect((await approve(id)).status).toBe(200)
  await writeFile(configPath,JSON.stringify({...source,server:{...source.server,app_mention:'@Changed'}}))
  expect(await config.reload()).toBe(true)
  await writeFile(configPath,JSON.stringify(source))
  expect(await config.reload()).toBe(true)
  expect(await claim()).toBeUndefined()
  await expect(host.copyConnector()).rejects.toThrow()
  expect(io.clipboard).not.toHaveBeenCalled()
})

it('expires claims and clears approvals on device revocation',async t=>{
  const {client,approve,claim,bridge} = await fixture(t)
  vi.useFakeTimers({toFake:['Date']})
  const host = client()
  const first = await host.requestConnector()
  vi.setSystemTime(Date.now()+61_000)
  expect((await approve(first.id)).status).toBe(409)
  expect(await claim()).toBeUndefined()
  await expect(host.copyConnector()).rejects.toThrow()
  const second = await host.requestConnector()
  expect((await approve(second.id)).status).toBe(200)
  bridge.changeDevice({action:'revoke',id:second.device})
  expect(await claim()).toBeUndefined()
  await expect(host.copyConnector()).rejects.toThrow()
  expect(io.clipboard).not.toHaveBeenCalled()
})

it('never replays a lost connector response or an uncertain clipboard effect',async t=>{
  const {client,approve,claim,drop} = await fixture(t)
  const host = client()
  const first = await host.requestConnector()
  expect((await approve(first.id)).status).toBe(200)
  drop.reply = true
  await expect(host.copyConnector()).rejects.toThrow()
  await expect(host.copyConnector()).rejects.toThrow()
  expect(await claim()).toBeUndefined()
  expect(io.clipboard).not.toHaveBeenCalled()
  io.clipboard.mockRejectedValueOnce(new Error('private clipboard'))
  const second = await host.requestConnector()
  expect((await approve(second.id)).status).toBe(200)
  await expect(host.copyConnector()).rejects.toMatchObject({code:'CONNECTOR_COPY_FAILED'})
  await expect(host.copyConnector()).rejects.toThrow()
  expect(io.clipboard).toHaveBeenCalledTimes(1)
})

it('does not enable remote copying for local Bridge clients',async()=>{
  const client = new BridgeClient({token:hex(),url:'http://127.0.0.1:8791'})
  await expect(client.requestConnector()).rejects.toMatchObject({code:'FORBIDDEN'})
  expect(io.https).not.toHaveBeenCalled()
  expect(io.clipboard).not.toHaveBeenCalled()
})

it('copies only on a confirmed live Host request and reports the actual clipboard outcome once',async t=>{
  const f=await fixture(t)
  await f.bridge.listen({port:0})
  const host=f.client()
  await host.poll(7)
  expect((await f.state()).canCopy).toBe(false)
  await host.poll(7,true)
  const {copyChallenge,canCopy}=await f.state()
  expect(canCopy).toBe(true)
  expect((await f.copy(copyChallenge,false)).ok).toBe(false)
  expect((await f.copy(copyChallenge,true,hex().slice(0,16))).ok).toBe(false)
  await host.poll(7,true)
  expect(io.clipboard).not.toHaveBeenCalled()
  const pending=f.copy(copyChallenge)
  await vi.waitFor(async()=>expect((await f.state()).canCopy).toBe(false))
  await expect(f.client().poll(7,true)).rejects.toThrow()
  await expect(host.poll(7,true)).resolves.toBeNull()
  expect(await (await pending).json()).toEqual({copied:true})
  expect((await f.copy(copyChallenge)).ok).toBe(false)
  await host.poll(7,true)
  expect(io.clipboard).toHaveBeenCalledExactlyOnceWith(f.site+'/mcp/'+f.secret)
  expect(f.wire.join()).not.toContain(f.secret)
  expect(f.wire.join()).not.toContain(f.site)

  io.clipboard.mockRejectedValueOnce(new Error('private data'))
  const failure=f.copy((await f.state()).copyChallenge)
  await vi.waitFor(async()=>expect((await f.state()).canCopy).toBe(false))
  await host.poll(7,true)
  expect(await (await failure).json()).toEqual({error:'CONNECTOR_COPY_FAILED'})
  await host.poll(7,true)
  expect(io.clipboard).toHaveBeenCalledTimes(2)
})

it('invalidates a queued resident copy when revoked and does not steal a command approval',async t=>{
  const f=await fixture(t)
  await f.bridge.listen({port:0})
  const host=f.client()
  await host.poll(7,true)
  const stale=(await f.state()).copyChallenge
  const command=f.client()
  const offer=await command.requestConnector()
  expect((await f.copy(stale)).ok).toBe(false)
  await f.approve(offer.id)
  await host.poll(7,true)
  expect(io.clipboard).not.toHaveBeenCalled()
  expect(await command.copyConnector()).toBe(true)
  const pending=f.copy((await f.state()).copyChallenge)
  await vi.waitFor(async()=>expect((await f.state()).canCopy).toBe(false))
  f.bridge.changeDevice({action:'revoke',id:f.id})
  expect((await pending).ok).toBe(false)
  await expect(host.poll(7,true)).rejects.toThrow()
  expect(io.clipboard).toHaveBeenCalledOnce()
})

it('does not resend a lost clipboard response when the resident reconnects',async t=>{
  const f=await fixture(t)
  await f.bridge.listen({port:0})
  const host=f.client()
  await host.poll(7,true)
  const challenge=(await f.state()).copyChallenge
  const pending=f.copy(challenge)
  await vi.waitFor(async()=>expect((await f.state()).canCopy).toBe(false))
  f.drop.reply=true
  await expect(host.poll(7,true)).rejects.toThrow()
  await expect(host.poll(7,true)).resolves.toBeNull()
  expect(io.clipboard).not.toHaveBeenCalled()
  await f.bridge.close()
  expect(await (await pending).json()).toEqual({error:'CONNECTOR_UNCONFIRMED'})
})

it('rejects a stale click and invalidates queued copy on network configuration changes',async t=>{
  const f=await fixture(t)
  await f.bridge.listen({port:0})
  const host=f.client()
  await host.poll(7,true)
  const before=(await f.state()).copyChallenge
  const change=async (mention: string)=>{
    await writeFile(f.configPath,JSON.stringify({...f.source,server:{...f.source.server,app_mention:mention}}))
    expect(await f.config.reload()).toBe(true)
  }
  await change('@Changed')
  expect((await f.copy(before)).ok).toBe(false)
  const pending=f.copy((await f.state()).copyChallenge)
  await vi.waitFor(async()=>expect((await f.state()).canCopy).toBe(false))
  await change('@Renamed')
  expect((await pending).ok).toBe(false)
  await host.poll(7,true)
  expect(io.clipboard).not.toHaveBeenCalled()
})

it('does not route clipboard data or grant execution on a remote device heartbeat', async t=>{
  const f=await fixture(t)
  await f.bridge.listen({port:0})
  const host=f.client()
  await host.poll(7,true)
  const challenge=(await f.state()).copyChallenge
  expect(challenge).toBeTruthy()
  await host.heartbeat('handback')
  expect(f.bridge.waitingForHandback).toBe(true)
  expect(f.bridge.connected).toBe(false)
  expect(f.bridge.hostTabLimit).toBeUndefined()
  expect((await f.state()).copyChallenge).toBeUndefined()
  await expect(f.client().poll(7,true)).rejects.toThrow()
  await expect(f.client().heartbeat('handback')).rejects.toThrow()
  expect(io.clipboard).not.toHaveBeenCalled()
  expect(f.wire.join()).not.toContain(f.secret)
  await host.heartbeat('ready')
  await host.poll(7,true)
  expect(f.bridge.connected).toBe(true)
  expect(f.bridge.waitingForHandback).toBe(false)
})

it('expires handback when the Host disappears and clears it on device removal', async t=>{
  const f=await fixture(t)
  await f.bridge.listen({port:0})
  await f.client().heartbeat('handback')
  expect(f.bridge.online).toBe(true)
  vi.useFakeTimers({toFake:['Date']})
  vi.setSystemTime(Date.now()+21_000)
  expect(f.bridge.waitingForHandback).toBe(false)
  expect(f.bridge.copyChallenge).toBeUndefined()
  await f.client().heartbeat('handback')
  expect(f.bridge.waitingForHandback).toBe(true)
  f.bridge.changeDevice({action:'revoke',id:f.id})
  expect(f.bridge.waitingForHandback).toBe(false)
  expect(f.bridge.copyChallenge).toBeUndefined()
})

it('expires execution and legacy clipboard capability even while ready heartbeats continue',async t=>{
  const f=await fixture(t)
  await f.bridge.listen({port:0})
  const host=f.client()
  await host.poll(7,true)
  expect(f.bridge.copyChallenge).toBeTruthy()
  vi.useFakeTimers({toFake:['Date']})
  vi.setSystemTime(Date.now()+12_000)
  await host.heartbeat('ready')
  vi.setSystemTime(Date.now()+12_000)
  await host.heartbeat('ready')
  expect(f.bridge.online).toBe(true)
  expect(f.bridge.connected).toBe(false)
  expect(f.bridge.copyChallenge).toBeUndefined()
})

it('restricts a deferred Host to presence until its signed account binding succeeds',async t=>{
  const f=await fixture(t,null)
  await f.bridge.listen({port:0})
  const host=f.client()
  await host.heartbeat('ready',{accountVerifiedAt:Date.now()})
  expect(f.bridge.online).toBe(true)
  expect(f.bridge.connected).toBe(false)
  expect(f.bridge.state).toBe('login')
  expect(f.bridge.browserEvidence?.accountVerifiedAt).toBeUndefined()
  await expect(host.poll(7,true)).rejects.toMatchObject({code:'ACCOUNT_REQUIRED'})
  await expect(host.archived(['project'],1)).rejects.toThrow()
  await expect(host.requestConnector()).rejects.toThrow()
  const account=hex()
  await host.bindAccount(account)
  await host.bindAccount(account)
  await expect(host.bindAccount(hex())).rejects.toMatchObject({code:'DEVICE_MISMATCH'})
  expect(f.bridge.devices?.current?.accountBound).toBe(true)
  expect(f.bridge.connected).toBe(false)
  await host.heartbeat('ready',{accountVerifiedAt:Date.now()})
  expect(await host.poll(7)).toBeNull()
  expect(f.bridge.connected).toBe(true)
  expect(f.wire.join()).not.toContain(account)
  f.bridge.changeDevice({action:'revoke',id:f.id})
  await expect(host.bindAccount(account)).rejects.toThrow()
  await expect(host.poll()).rejects.toThrow()
})
