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

async function fixture(t: TestContext) {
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
  const offered = {name:'browser', token:hex(), account:hex(), version:'0.2.0'}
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
  return {client, approve, claim, id, wire, drop, site, secret, bridge, config, source, configPath}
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
