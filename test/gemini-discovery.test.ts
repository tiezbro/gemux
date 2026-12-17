import { readFileSync } from 'node:fs'
import { expect, it, onTestFinished, vi } from 'vitest'
import { parseConfig } from '../src/config/schema.js'
import { listenMcp } from '../src/mcp/server.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

it('lets a registered connector discover the catalog without ever invoking a project tool', async () => {
  const config=parseConfig({
    server:{admin_token:'a'.repeat(64),mcp_secret:'b'.repeat(64)},
    upstream_agents:[{id:'pi',token:'c'.repeat(64),workspaces:['demo']}],workspaces:{demo:{root:'/tmp'}},
  })
  const reject=vi.fn(async()=>{throw Error('unexpected invocation')})
  let current = config
  const app=await listenMcp({config:()=>current,testLoopback:true,
    nativeCall:async()=>{throw Object.assign(new Error(),{code:'FORBIDDEN'})},host:{north:reject,south:reject,status:reject,cancel:reject}})
  const transport=new StreamableHTTPClientTransport(new URL(app.southUrl))
  const client=new Client({name:'catalog',version:'1'})
  onTestFinished(async()=>{await client.close(); await app.close()})
  await client.connect(transport)
  // Initialize, ordinary probes, rejected credentials and RPC errors are
  // not catalog discovery. No project tool or Google identity is implied.
  const send = (url:string, method:string, headers:Record<string,string>={}) =>
    fetch(url,{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream',
      'mcp-session-id':transport.sessionId!,...headers},body:JSON.stringify({jsonrpc:'2.0',id:42,method})})
  expect((await fetch(app.southUrl+'/probe')).status).toBe(404)
  expect((await send(app.southUrl+'x','tools/list')).status).toBe(404)
  expect((await send(app.southUrl,'tools/list',{authorization:'Bearer denied'})).status).toBe(401)
  expect((await send(app.southUrl,'tools/list',{'mcp-session-id':'missing'})).status).toBe(404)
  expect((await (await send(app.southUrl,'tools/unknown')).json()).error).toBeTruthy()
  expect(app.catalogServedAt).toBeUndefined()
  const info = client.getServerVersion()
  expect(info?.name).toBe('gemux')
  expect(info?.icons).toHaveLength(1)
  const icon = info!.icons![0]
  expect(icon.mimeType).toBe('image/png')
  expect(icon.src.startsWith('data:image/png;base64,')).toBe(true)
  const logo = readFileSync(new URL('../assets/readme/gemux.png', import.meta.url))
  expect(Buffer.from(icon.src.split(',')[1], 'base64').equals(logo)).toBe(true)
  expect(icon.sizes).toEqual([`${logo.readUInt32BE(16)}x${logo.readUInt32BE(20)}`])
  const before = Date.now()
  expect((await client.listTools()).tools.length).toEqual(9)
  expect(app.catalogServedAt).toBeGreaterThanOrEqual(before)
  const reply=await client.callTool({name:'claim_turn',arguments:{turn_id:'turn_'+'1'.repeat(32)}})
  expect(reply.isError).toBe(true)
  expect(JSON.stringify(reply)).toContain('FORBIDDEN')
  expect(reject).not.toHaveBeenCalled()
  const bad=await fetch(app.southUrl,{method:'POST',headers:{'x-gemux-proof':'bad'},body:'{}'})
  expect(bad.status).toBe(401)
  current = {...config,server:{...config.server,app_mention:'@new'}}
  expect(app.catalogServedAt).toBeUndefined()
  current = {...config,bridge:{port:8791,public_origin:'https://changed.example.test'}}
  expect(app.catalogServedAt).toBeUndefined()
  current = {...config,server:{...config.server,mcp_secret:'d'.repeat(64)}}
  expect(app.catalogServedAt).toBeUndefined()
})

it('reclaims abandoned native transports without affecting an unrelated fresh connection', async t => {
  const config = parseConfig({server:{admin_token:'a'.repeat(64),mcp_secret:'b'.repeat(64)},upstream_agents:[],workspaces:{}})
  const unused = vi.fn(async () => { throw new Error('No tool was requested') })
  const app = await listenMcp({config:()=>config,testLoopback:true,nativeCall:unused,
    host:{north:unused,south:unused,status:unused,cancel:unused}})
  t.onTestFinished(()=>app.close())
  const make = async () => {
    const client = new Client({name:'transient',version:'1'})
    t.onTestFinished(()=>client.close())
    const transport = new StreamableHTTPClientTransport(new URL(app.southUrl))
    await client.connect(transport)
    return {client,id:transport.sessionId!}
  }
  // A normal SDK client also maintains a live GET stream. Use a single
  // initialize exchange to model a connector that never returns.
  const abandoned = await fetch(app.southUrl,{method:'POST',headers:{
    'content-type':'application/json', accept:'application/json, text/event-stream',
  },body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{
    protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'abandoned',version:'1'},
  }})})
  expect(abandoned.status).toBe(200)
  const id = abandoned.headers.get('mcp-session-id')
  expect(id).toBeTruthy()
  await abandoned.json()
  const premature = await fetch(app.southUrl,{method:'POST',headers:{
    'mcp-session-id':id!, 'content-type':'application/json', accept:'application/json, text/event-stream',
  },body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/list'})})
  expect((await premature.json()).error).toBeTruthy()
  expect(app.catalogServedAt).toBeUndefined()
  const now = Date.now()
  const time = vi.spyOn(Date,'now').mockImplementation(()=>now+2*60*60*1000)
  try {
    const next = await make()
    expect((await next.client.listTools()).tools).toHaveLength(9)
    const stale = await fetch(app.southUrl,{method:'DELETE',headers:{'mcp-session-id':id!}})
    expect(stale.status).toBe(404)
  } finally {time.mockRestore()}
})
