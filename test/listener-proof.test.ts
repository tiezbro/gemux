import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { expect, it, onTestFinished } from 'vitest'
import { parseConfig } from '../src/config/schema.js'
import { verifyListener, answerListenerCheck } from '../src/hosts/listener-proof.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { openConsole } from '../src/control-web/server.js'
import { listenMcp } from '../src/mcp/server.js'

const hex = () => randomBytes(32).toString('hex')

it.each(['public','private'] as const)('checks %s against the running instance without sending credentials', async kind => {
  const state = '/isolated/state'
  const config = parseConfig({
    server:{public_host:'127.0.0.1', mcp_secret:hex(),admin_token:hex()},
    bridge:{port:8791,public_origin:'https://demo.localtest.ts.net',private_origin:'https://demo.localtest.ts.net:8443'},
    upstream_agents:[],workspaces:{},
  })
  const requests: string[] = []
  let replay = ''
  const listener = createServer((req,res) => {
    requests.push(JSON.stringify([req.url,req.headers]))
    if (replay) return res.writeHead(204,{'x-gemux-response':replay}).end()
    if (!answerListenerCheck(req,res,kind,config,state)) res.writeHead(404).end()
    else replay = String(res.getHeader('x-gemux-response'))
  })
  listener.listen(0,'127.0.0.1')
  await once(listener,'listening')
  onTestFinished(()=>{listener.close();listener.closeAllConnections()})
  const local = listener.address()
  if (!local || typeof local === 'string') throw Error()
  const check = (side = kind, cfg = config, dir = state) => verifyListener(side, cfg, dir, local.port)
  expect(await check()).toBe(true)
  expect(await check()).toBe(false)
  replay = ''
  expect(await check(kind==='public'?'private':'public')).toBe(false)
  expect(await check(kind,config,state+'-other')).toBe(false)
  expect(await check(kind,{...config,server:{...config.server,mcp_secret:hex()}})).toBe(false)
  expect(await check(kind,{...config,bridge:{...config.bridge!,public_origin:'https://other.example.test'}})).toBe(false)
  for (const secret of [config.server.mcp_secret,config.server.admin_token,state,'demo.localtest']) {
    expect(requests.join()).not.toContain(secret)
  }
})

it('proves the private gateway and the dedicated public tool listener but not the admin socket', async t => {
  const dir=await mkdtemp(join(tmpdir(),'gemux-proof-'))
  t.onTestFinished(()=>rm(dir,{recursive:true,force:true}))
  const origin='https://machine.demo.ts.net:8443'
  const cfg=parseConfig({
    server:{public_host:'127.0.0.1',mcp_secret:hex(),admin_token:hex()},
    bridge:{port:8791,private_origin:origin,public_origin:'https://machine.demo.ts.net'},
    upstream_agents:[], workspaces:{},
  })
  const web=await openConsole({
    stateDir:dir,api:new Hono(),status:()=>({}),privateGateway:{origin,port:0,running:()=>cfg},
  })
  t.onTestFinished(()=>web.close())
  const mcp=await listenMcp({
    host:{north:async()=>{},south:async()=>{},status:async()=>{},cancel:async()=>{}},
    config:()=>cfg,testLoopback:true,console:web,stateDir:dir,
  })
  t.onTestFinished(()=>mcp.close())
  expect(await verifyListener('private',cfg,dir,web.privatePort)).toBe(true)
  expect(await verifyListener('public',cfg,dir,Number(new URL(mcp.southUrl).port))).toBe(true)
  expect(await verifyListener('private',cfg,dir,Number(new URL(mcp.northUrl).port))).toBe(false)
  expect(await verifyListener('public',cfg,dir,web.privatePort)).toBe(false)
})
