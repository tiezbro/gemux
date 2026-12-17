// Client side of the private browser host handshake. No account or device
// credential is included in a discovery request or returned to the console.
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, open, readFile, unlink, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { request as httpsRequest } from 'node:https'

const failure = code => Object.assign(new Error(code), {code})
export function validOrigin(value) {
  return typeof value === 'string' && value.length <= 266 &&
    /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2,}ts\.net:8443$/.test(value)
}

// Connect directly to the address reported by the local network client.
// Preserve the DNS name for HTTPS verification and Serve's virtual host.
// No redirects, HTTP proxy, public DNS fallback or cookie jar.
function request({origin,ip}, path, body, signal) {
  return new Promise((resolve,reject)=>{
    const {hostname,host}=new URL(origin)
    const payload=body===undefined ? undefined : JSON.stringify(body)
    const fail=()=>reject(failure('HOST_UNREACHABLE'))
    const req=httpsRequest({
      agent:false, hostname:ip, servername:hostname, port:8443, path, signal,
      method:payload?'POST':'GET', rejectUnauthorized:true,
      headers:{host,accept:'application/json',...(payload?{'content-type':'application/json',
        'content-length':Buffer.byteLength(payload)}:{})},
    },res=>{
      let data=''
      res.on('error',fail)
      if (res.statusCode!==200 || !/^application\/json(?:;|$)/i.test(res.headers['content-type']??'')) {
        reject(failure(res.statusCode>=500?'HOST_UNREACHABLE':'PAIRING_REFUSED'))
        res.destroy()
        return
      }
      res.setEncoding('utf8')
      res.on('data',chunk=>{
        data+=chunk
        if(data.length>4096) {reject(failure('PAIRING_REFUSED'));res.destroy()}
      })
      res.on('end',()=>{
        try {resolve(JSON.parse(data))} catch {reject(failure('PAIRING_REFUSED'))}
      })
    })
    req.on('error',fail)
    req.end(payload)
  })
}

async function localHosts() {
  const {privateHosts}=await import('../dist/index.js')
  return privateHosts()
}

async function discover({hosts=localHosts, request:send=request, signal}={}, selected='auto') {
  if(selected!=='auto' && !validOrigin(selected)) throw failure('INVALID_BRIDGE_URL')
  const peers=(await hosts()).filter(peer=>selected==='auto' || peer.origin===selected)
  if (peers.length>24) throw failure('DISCOVERY_LIMIT')
  const matches=[]
  for(let i=0;i<peers.length;i+=4) {
    signal?.throwIfAborted()
    await Promise.all(peers.slice(i,i+4).map(async peer=>{
      const timeout=AbortSignal.timeout(2000)
      const result=await send(peer,'/host/discover',undefined,signal?AbortSignal.any([signal,timeout]):timeout)
        .catch(()=>null)
      if(result?.service==='gemux' && result.protocol===1) matches.push({...peer,deferredAccount:result.deferredAccount===true})
    }))
  }
  return matches.sort((a,b)=>a.origin.localeCompare(b.origin))
}

export async function discoverHosts(options) {
  return (await discover(options)).map(peer=>peer.origin)
}

const hex=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value)
const fingerprint=token=>createHash('sha256').update(token).digest('hex').slice(0,16)
const tag=({token,origin,account,nodeId},extra=null)=>createHmac('sha256',token)
  .update(JSON.stringify(['gemux-host-v1',origin,account,nodeId,extra])).digest('hex')
const ttl=300_000

async function privateDirectory(file) {
  const dir=await lstat(dirname(file))
  if(!dir.isDirectory() || dir.uid!==process.getuid() || dir.mode&0o077) throw failure('PRIVATE_KEY_REQUIRED')
}

async function readRecord(key) {
  const file=await open(key,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const st=await file.stat()
    if(!st.isFile() || st.uid!==process.getuid() || st.mode&0o077 || st.nlink!==1 || st.size>4096) {
      throw failure('PRIVATE_KEY_REQUIRED')
    }
    const text=await file.readFile('utf8')
    if(!text.startsWith('{')) throw failure('PRIVATE_KEY_REQUIRED')
    try {return JSON.parse(text)} catch {throw failure('DEVICE_MISMATCH')}
  } finally { await file.close() }
}

export async function readRemote(key,remote) {
  await privateDirectory(key)
  const data=await readRecord(key)
  const {token,origin,account,nodeId}=data
  if(!hex(token) || (account!==null && !hex(account)) || !hex(nodeId) || !validOrigin(origin) ||
      (remote!=='auto' && remote!==origin) || tag(data)!==data.tag) throw failure('DEVICE_MISMATCH')
  if(account===null) {
    const pin=await readRecord(key+'.account').catch(e=>{if(e.code!=='ENOENT') throw e})
    if(pin!==undefined) {
      if(!hex(pin?.account) || pin.tag!==tag(data,['bind-account',pin.account])) throw failure('DEVICE_MISMATCH')
      return {token,origin,account:pin.account,nodeId}
    }
  }
  return {token,origin,account,nodeId}
}

// Publish the server-confirmed pin without rewriting the pairing credential.
// Interrupted activation can repeat an identical bind but can never change it.
export async function saveRemoteAccount(key,device,account) {
  if(device.account!==null || !hex(account)) throw failure('DEVICE_MISMATCH')
  const current=await readRemote(key,device.origin)
  if(current.token!==device.token || current.nodeId!==device.nodeId) throw failure('DEVICE_MISMATCH')
  const temp=key+'.'+randomUUID()
  const pin={account,tag:tag(device,['bind-account',account])}
  await writeFile(temp,JSON.stringify(pin),{flag:'wx',mode:0o600,flush:true})
  try { await link(temp,key+'.account') }
  catch(e) {if(e.code!=='EEXIST') throw e}
  finally {await unlink(temp)}
  await syncFolder(key)
  const saved=await readRemote(key,device.origin)
  if(saved.token!==device.token || saved.account!==account) throw failure('DEVICE_MISMATCH')
}

// The private marker authorizes a time-limited activation retry, never an
// ordinary credential upload. Publish with link(2) so a concurrent install
// cannot be overwritten. Flush both files and their directory before POST.
async function publish(key,record,name,version) {
  const options={flag:'wx',mode:0o600,flush:true}
  const until=Date.now()+ttl
  const marker={name,version,until,tag:tag(record,[name,version,until])}
  const temp=key+'.'+randomUUID()
  await writeFile(temp,JSON.stringify({...record,tag:tag(record)},null,2)+'\n',options)
  try {
    await writeFile(key+'.pending',JSON.stringify(marker),options)
    try { await link(temp,key) } catch(e) {
      await unlink(key+'.pending')
      throw e
    }
  } finally { await unlink(temp) }
}

async function syncFolder(key) {
  const dir=await open(dirname(key),constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW)
  try {await dir.sync()} finally {await dir.close()}
}

// Even in the same tailnet, rotating the server under an unchanged DNS name
// must not deliver a previously generated credential to a new device.
async function exchange(peer,body,signal,io) {
  const id=fingerprint(body.token)
  const send=io.request??request, sleep=io.sleep??wait
  let waiting=false
  while(!signal.aborted) {
    const same=(await (io.hosts??localHosts)()).filter(p=>p.origin===peer.origin)
    if(same.length!==1 || same[0].nodeId!==peer.nodeId) throw failure('DEVICE_MISMATCH')
    signal.throwIfAborted()
    let res
    try {
      res=await send(same[0],'/host/pair',body,AbortSignal.any([signal,AbortSignal.timeout(7000)]))
    } catch(e) {
      if(e.code!=='HOST_UNREACHABLE') throw e
      await sleep(2500,undefined,{signal})
      continue
    }
    if(res?.id!==id) throw failure('DEVICE_MISMATCH')
    if(body.activate) {
      if(res.state!=='paired') throw failure('PAIRING_REFUSED')
      return
    }
    if(body.account===null && res.state==='account-required') throw failure('ACCOUNT_REQUIRED')
    if(res.state==='approved') return
    if(res.state!=='pending') throw failure('PAIRING_REFUSED')
    if(!waiting) io.event({event:'waiting-approval',id,console:peer.origin+'/?page=connect'})
    waiting=true
    await sleep(2500,undefined,{signal})
  }
  signal.throwIfAborted()
}

export async function resumePair({remote,key,event,signal},io={}) {
  const record=await readRemote(key,remote)
  const {token,account}=record
  const {name,version,until,tag:seal}=await readRecord(key+'.pending').catch(e=>{
    if(e.code==='ENOENT') throw failure('NO_PENDING_PAIR')
    throw e
  })
  if(!Number.isSafeInteger(until) || tag(record,[name,version,until])!==seal) throw failure('DEVICE_MISMATCH')
  const left=until-Date.now()
  if(left<=0 || left>ttl) throw failure('PAIRING_TIMEOUT')
  const stop=AbortSignal.timeout(left)
  await syncFolder(key)
  try {
    await exchange(record,{token,account,name,version,activate:true},signal?AbortSignal.any([signal,stop]):stop,io)
  } catch(e) {
    if(stop.aborted) throw failure('PAIRING_TIMEOUT')
    throw e
  }
  await unlink(key+'.pending')
  event({event:'device-paired',id:fingerprint(token)})
}

export async function pairRemote({remote,key,account,event,signal,verifyAccount},io={}) {
  if(!hex(account) && !(account===null && typeof verifyAccount==='function')) throw failure('PAGE_LOGIN')
  await privateDirectory(key)
  for (const suffix of ['', '.account', '.pages', '.pending']) {
    const exists=await lstat(key+suffix).catch(e=>{if(e.code!=='ENOENT') throw e})
    if(exists) throw failure('PAIRING_FILE_IN_USE')
  }
  const peers=await discover({...io,signal},remote)
  if(peers.length!==1) throw failure(peers.length?'MULTIPLE_SERVERS':'NO_SERVER')
  const [peer]=peers
  if(!hex(peer.nodeId)) throw failure('DEVICE_MISMATCH')
  const token=randomBytes(32).toString('hex')
  const name=hostname().replace(/[^a-zA-Z0-9_.-]/g,'-').slice(0,63) || 'browser'
  const {version}=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'))
  const offer=async()=>{
    const stop=AbortSignal.timeout(ttl)
    try {
      await exchange(peer,{token,account,name,version},signal?AbortSignal.any([signal,stop]):stop,{...io,event})
    } catch(e) {
      if(stop.aborted) throw failure('PAIRING_TIMEOUT')
      throw e
    }
  }
  // A legacy server or a replacement of an already bound device needs
  // a verified account before approval. Never fall back on transport errors.
  const verify=async()=>{
    const pin=await verifyAccount()
    if(!hex(pin)) throw failure('PAGE_LOGIN')
    return pin
  }
  if(account===null && !peer.deferredAccount) account=await verify()
  try {await offer()}
  catch(e) {
    if(account!==null || e.code!=='ACCOUNT_REQUIRED') throw e
    account=await verify()
    await offer()
  }
  await publish(key,{origin:peer.origin,nodeId:peer.nodeId,token,account},name,version)
  event({event:'activating',id:fingerprint(token),hint:'如果应答中断，请以 --resume-pair --remote auto --key 原文件 继续配对。'})
  return resumePair({remote,key,signal,event},io)
}
