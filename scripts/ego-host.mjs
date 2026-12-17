#!/usr/bin/env node
// Run beside Ego Lite. Local forwarding and approved Tailscale hosts use distinct credentials.
import { spawn, spawnSync } from 'node:child_process'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { constants, realpathSync } from 'node:fs'
import { lstat, open, writeFile, rename, unlink } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { dirname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { taskModelLabels } from './ego-worker.mjs'
import { discoverHosts, pairRemote, readRemote, resumePair, saveRemoteAccount, validOrigin } from './host-pair.mjs'

const log = record => console.log(JSON.stringify({time:new Date().toISOString(),...record}))
const tabLimit = 7 // One of Ego's eight page slots is reserved for account pairing.
const short = text => createHash('sha256').update(text).digest('hex').slice(0,16)
const failure = code => Object.assign(new Error(code),{code})
const human = {
  PAGE_LOGIN:'Google 账号需要本人登录或核实。',
  PAGE_CAPTCHA:'Google 显示验证码，请本人在该页面处理。',
  PAGE_UNUSUAL_TRAFFIC:'Google 提示异常流量，请等待限制解除，避免重复刷新。',
  EGO_SPACE_MISSING:'已配对的 Ego 空间不存在，请核实专用空间。',
  EGO_SPACE_NOT_OWNED:'该 Ego 空间已移交或不再由宿主管理。',
}
const pageLabel = label => /^p[1-9]\d*$/.test(label) ? label : undefined
const humanPrompt = (space,reason,label) => ({
  event:'needs-human',space:Number(space),label:pageLabel(label),reason,
  hint:human[reason]+' 已暂停此空间的浏览器操作和新派单，处理后请交还给 Agent，常驻宿主将重新核实。',
})
const diagnostics = new Set([...Object.keys(human),'PRIVATE_KEY_REQUIRED','PAGE_MISMATCH','PAGE_APPROVAL','PAGE_DRAFT',
  'PAGE_NOT_READY','PAGE_CAPACITY','EGO_UNAVAILABLE','EGO_PAGE_UNRESPONSIVE','EGO_PAGE_EVALUATION_TIMED_OUT',
  'MODEL_UNAVAILABLE','ATTACHMENT_CHANGED','ATTACHMENT_FORBIDDEN','BRIDGE_AUTH','BRIDGE_IN_USE',
  'INVALID_BRIDGE_TOKEN','INVALID_BRIDGE_URL','FORBIDDEN','ENOENT','EACCES','ELOOP','BROWSER_OPERATION',
  'EGO_SPACE_PROBE_FAILED','TAILNET_UNAVAILABLE','HOST_UNREACHABLE','NO_SERVER','MULTIPLE_SERVERS',
  'DISCOVERY_LIMIT','PAIRING_FILE_IN_USE','PAIRING_TIMEOUT','PAIRING_REFUSED','DEVICE_MISMATCH','NO_PENDING_PAIR'])
const delayed = code => typeof code==='string' && /^EGO_PAGE_(?:[A-Z0-9]+_)*(?:TIMED_OUT|UNRESPONSIVE)$/.test(code)
const safeCode = e => diagnostics.has(e?.code) ? e.code : delayed(e?.code) ? 'EGO_PAGE_TIMED_OUT' : 'HOST_FAILURE'
const phases = new Set(['account','open','ownership','handback','preferences','empty','application','choose','selected',
  'authorize','prepare','upload','send','receipt','inspect','close'])
const usage = [
  'node scripts/ego-host.mjs --setup --space-name NAME --key PRIVATE_FILE [--remote auto|HTTPS_ORIGIN | --url LOOPBACK] [--install-service]',
  'node scripts/ego-host.mjs (--space ID [--pair --anchor p1] | --space-name NAME) --key PRIVATE_FILE [--url http://127.0.0.1:8791] [--once N]',
  'node scripts/ego-host.mjs --discover',
  'node scripts/ego-host.mjs --remote auto|HTTPS_ORIGIN --pair --space ID [--anchor p1] --key NEW_PRIVATE_FILE',
  'node scripts/ego-host.mjs --remote auto|HTTPS_ORIGIN --resume-pair --key PRIVATE_FILE',
  'node scripts/ego-host.mjs --remote auto|HTTPS_ORIGIN --space-name NAME --key PRIVATE_FILE [--once N]',
].join('\n')

async function secret(file,limit=4096) {
  const f = await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const info = await f.stat()
    if (!info.isFile() || info.uid!==process.getuid() || (info.mode&0o077) || info.nlink!==1 || info.size>limit) {
      throw failure('PRIVATE_KEY_REQUIRED')
    }
    return (await f.readFile('utf8')).trim()
  } finally { await f.close() }
}

export async function pinAccount(key, observed, pair, io={read:secret,write:writeFile}) {
  if (!/^[a-f0-9]{64}$/.test(observed)) throw failure('PAGE_LOGIN')
  const file = key+'.account'
  if (pair) {
    try { await io.write(file,observed+'\n',{flag:'wx',mode:0o600}) }
    catch (e) { if (e.code!=='EEXIST') throw e }
  }
  if (await io.read(file)!==observed) throw failure('PAGE_MISMATCH')
  return observed
}

// Runs in Ego's runtime. Resolve a numeric handle to one agent-owned name
// before using its 2.3 API. driveInSpace rechecks the returned handle.
async function bindSpace(id) {
  if (typeof id==='string') return typeof createTaskSpace==='function' ? createTaskSpace(id) : taskSpace(id)
  if (typeof useTaskSpace!=='function') return taskSpace(id)
  const spaces=await listTaskSpaces()
  const matches=spaces.filter(s=>s.id===id)
  const entry=matches[0]
  if (matches.length!==1 || entry.ownership!=='agent' || !entry.name ||
      spaces.filter(s=>s.name===entry.name).length!==1) {
    throw Object.assign(new Error(),{code:'EGO_SPACE_NOT_OWNED'})
  }
  return useTaskSpace(entry.name)
}

// Supply worker data via stdin only. Never pass the bridge key, a ticket, or
// attachment data as command-line arguments or copy raw CLI diagnostics to logs.
export function runEgo(space, input, launch=spawn) {
  return new Promise((resolve,reject)=>{
    const child = launch('ego-browser',['nodejs'],{stdio:['pipe','pipe','pipe'],timeout:input.op==='space'?4500:65_000,
      env:{HOME:process.env.HOME,PATH:process.env.PATH,TMPDIR:process.env.TMPDIR,LANG:process.env.LANG}})
    const mod = new URL('ego-worker.mjs',import.meta.url)
    const code = 'const {driveInSpace}=await import('+JSON.stringify(mod.href)+');'+
      'try{const result=await driveInSpace('+Number(space)+',JSON.parse('+JSON.stringify(JSON.stringify(input))+'),'+
      '()=>listTaskSpaces(),'+bindSpace.toString()+');console.log("GEMUX:"+JSON.stringify({result}));}'+
      'catch(e){console.log("GEMUX:"+JSON.stringify({error:e.code || "BROWSER_OPERATION",phase:e.phase,label:e.label}))}'
    let data='', error=''
    child.stdin.on('error',()=>{})
    child.on('error',()=>reject(failure('EGO_UNAVAILABLE')))
    child.stdout.setEncoding('utf8').on('data',part=>{data+=part; if (data.length+error.length>600000) child.kill()})
    child.stderr.setEncoding('utf8').on('data',part=>{error+=part; if (data.length+error.length>600000) child.kill()})
    child.on('close',status=>{
      // Ego may route console.log to stderr. Never merge partial lines across streams.
      const lines=[...data.split('\n'),...error.split('\n')].filter(x=>x.startsWith('GEMUX:'))
      try {
        if (lines.length!==1 || status!==0) throw failure(/user.?control|hand.?off|unassigned|agentDelegatedToUser|user.?owned/i.test(error)?'PAGE_APPROVAL':'EGO_UNAVAILABLE')
        const output=JSON.parse(lines[0].slice(6))
        if (output.error) throw Object.assign(failure(output.error),{phase:output.phase,label:output.label})
        resolve(output.result)
      } catch (e) { reject(Object.assign(failure(safeCode(e)),{phase:phases.has(e.phase)?e.phase:input.op,label:pageLabel(e.label)})) }
    })
    child.stdin.end(code+'\n')
  })
}

/** Keep one page per binding. Serialize interaction with Ego, not native MCP execution. */
export function createEgoPort({space,account,anchor,drive,event=log,named=false,save,restored=[],inventory=[]}) {
  const tabs = new Map(), opening = new Map()
  // An on-disk receipt alone never authorizes closing a tab. Reconcile it
  // with the live, owned inventory, then recheck its exact wake in the DOM.
  for (const {binding,chatId,mode,appMention,receipt,queryHash,names} of restored) {
    const matches=inventory.filter(t=>t.chatId===chatId)
    if (matches.length!==1 || !pageLabel(matches[0].page) || matches[0].page===anchor ||
        tabs.has(binding) || [...tabs.values()].some(t=>t.data.chatId===chatId)) continue
    const page=matches[0].page
    const data={account,anchor,page,chatId,mode,appMention,receipt,queryHash,names}
    tabs.set(binding,{binding,id:'ego.'+space+'.'+page,confirmed:true,busy:false,receipt,data})
  }
  let saving=Promise.resolve()
  function persist() {
    if (!save) return
    saving=saving.then(()=>save([...tabs.values()].filter(t=>t.confirmed && !t.userControl)
      .map(({binding,data:{chatId,mode,appMention,receipt,queryHash,names}})=>
        ({binding,chatId,mode,appMention,receipt,queryHash,names}))))
      .catch(()=>event({event:'receipt-save-failed'}))
    return saving
  }
  let paused, waitingForHandback=false, pauseState
  function ensureRunning() { if (paused) throw failure(paused.startsWith('EGO_SPACE_')?'PAGE_APPROVAL':paused) }
  let queue = Promise.resolve()
  // Gemini can synchronize drafts between new tabs. Hold the composer from
  // acquisition through the single send receipt, never through tool execution.
  let composer = Promise.resolve()
  async function acquire(binding,limit,{deadline,signal}={}) {
    let unlock
    const check=()=>{
      if (signal?.aborted || (deadline!==undefined && deadline<=Date.now())) throw failure('WEB_UNAVAILABLE')
    }
    let timer,abort
    try {
      check()
      const cancelled=new Promise((_,reject)=>{
        abort=()=>reject(failure('WEB_UNAVAILABLE'))
        signal?.addEventListener('abort',abort,{once:true})
        if (deadline!==undefined) timer=setTimeout(abort,Math.min(deadline-Date.now(),2_147_483_647))
      })
      // A binding being closed must settle first. For a new binding at
      // capacity any freed slot suffices. Neither wait reserves the composer.
      const old=tabs.get(binding)
      if (old?.closing) await Promise.race([old.closing,cancelled])
      while (!tabs.has(binding) && tabs.size>=limit) {
        const closing=[...tabs.values()].map(entry=>entry.closing).filter(Boolean)
        if (!closing.length) break
        await Promise.race([...closing,cancelled])
      }
      check()
      const previous=composer
      const done=new Promise(resolve=>{unlock=resolve})
      composer=previous.then(()=>done)
      await Promise.race([previous,cancelled])
      check()
      return {check,unlock}
    } catch (e) {
      unlock?.()
      throw e
    } finally {
      clearTimeout(timer)
      if (abort) signal?.removeEventListener('abort',abort)
    }
  }
  function run(input, authorize) {
    const execute = async()=>{
      ensureRunning()
      let phase='authorize'
      try {
        await authorize?.()
        ensureRunning()
        phase=input.op
        return await drive(input)
      } catch (e) {
        if (!paused && (Object.hasOwn(human,e?.code) || (named && e?.code==='PAGE_MISMATCH' && e.phase==='account'))) {
          pauseState=browserState(e)
          paused=e.code
          waitingForHandback=named && paused==='EGO_SPACE_NOT_OWNED' && e.phase==='handback'
          if (pauseState==='account_mismatch') event({event:'account-mismatch',space:Number(space)})
          else if (waitingForHandback) event({event:'waiting-for-handback',space:Number(space),
            hint:'请在专用空间点击「交还给 Agent」，宿主将在核实账号后自动恢复。'})
          else event(named && paused==='EGO_SPACE_MISSING'
            ? {event:'space-lost',space:Number(space)} : humanPrompt(space,paused,e.label??input.page))
        }
        if (input.op==='space' || (input.op==='inspect' && delayed(e?.code))) throw e
        event({event:'browser-error',op:input.op,phase:phases.has(e?.phase)?e.phase:phase,
          label:/^p[1-9]\d*$/.test(input.page)?input.page:undefined,reason:safeCode(e)})
        // Preserve the existing bridge's unsent refusal for the small race
        // between a successful metadata probe and the first page action.
        if (paused?.startsWith('EGO_SPACE_')) throw failure('PAGE_APPROVAL')
        throw e
      }
    }
    // Inspection and retirement never compose. A discarded page must not
    // hold the send queue for another binding.
    if (input.op==='inspect' || input.op==='close' || input.op==='space') return execute()
    const next = queue.then(execute)
    queue = next.catch(()=>{})
    return next
  }
  const byId = id => {
    const tab = [...tabs.values()].find(t=>t.id===id && t.busy)
    if (!tab) throw failure('PAGE_MISMATCH')
    return tab
  }
  function available(binding,chatId,page) {
    if (opening.has(binding)) throw failure('PAGE_NOT_READY')
    if ([...tabs].some(([other,t])=>other!==binding && ((page && (t.data.page===page || t.id==='ego.'+space+'.'+page)) ||
        (chatId && t.data.chatId===chatId))) || (chatId && [...opening].some(([b,c])=>b!==binding&&c===chatId))) {
      throw failure('PAGE_MISMATCH')
    }
  }
  const notice=(tab,kind,hint)=>event({event:kind,space:Number(space),label:tab.data.page,reason:'PAGE_APPROVAL',hint})
  function observeApproval(tab,pending) {
    if (!pending) {
      if (tab.approval) notice(tab,'approval-cleared','审批卡已经消失，等待原单工具回执。')
      tab.approval=undefined
    } else if (!tab.approval) {
      tab.approval={since:Date.now(),notified:false}
      notice(tab,'approval-pending','请在此 Ego 页面核对 Gemini 的应用和操作，由本人决定是否授权。原任务仍在等待。')
    } else if (!tab.approval.notified && Date.now()-tab.approval.since>=25_000) {
      tab.approval.notified=true
      notice(tab,'needs-human','此页面仍需本人处理授权。保留原任务至原截止时间或撤权，不会重复派单。')
    }
  }
  const idle = ([binding,t])=>!opening.has(binding)&&!t.busy&&t.confirmed&&!t.closing&&!t.userControl
  async function retire(binding,tab,kind) {
    if (tabs.get(binding)!==tab || !idle([binding,tab])) return
    tab.closing=run({...tab.data,op:'close',archived:kind==='archived' && !tab.approval}).then(result=>{
      if ((result.closed || result.missing) && tabs.get(binding)===tab) {
        tabs.delete(binding)
        event({event:result.missing?'page-missing':kind,binding:short(binding),page:short(tab.id)})
        return persist()
      }
    }).catch(()=>event({event:'kept-page',page:short(tab.id)})).finally(()=>{tab.closing=undefined})
    await tab.closing
  }
  return {
    get recoverable() { return named && paused==='EGO_SPACE_MISSING' },
    get waitingForHandback() { return waitingForHandback },
    get space() { return space },
    get size() { return tabs.size },
    get paused() { return !!paused },
    get blockReason() { return paused },
    get pauseState() { return pauseState },
    async poll(bridge,{pending=false,allowClaim=true,signal,presence}={}) {
      if (!paused && allowClaim && !signal?.aborted) {
        try {
          const state=await run({op:'space'})
          if (state?.owned!==true) throw failure('EGO_SPACE_PROBE_FAILED')
        } catch {
          // A CLI timeout proves neither ownership nor permanent removal.
          // Keep only an already issued lease; retry just the metadata check.
          await presence?.update(pauseState??'unavailable')
          if (!paused) {
            if (pending) await bridge.archived([],tabs.size)
            throw failure('EGO_SPACE_PROBE_FAILED')
          }
        }
        if (!paused && !signal?.aborted) await presence?.update('ready')
        if (!paused && !signal?.aborted) return bridge.poll(tabLimit)
      }
      if (paused) await presence?.update(pauseState)
      if (pending) await bridge.archived([],tabs.size)
      return null
    },
    async open({binding_id:binding,chatId,boundMode,preferences,appMention,maxTabs=tabLimit},scope) {
      ensureRunning()
      const requested=taskModelLabels(preferences,boundMode)
      available(binding,chatId)
      opening.set(binding,chatId)
      let lease
      try {
        if (!Number.isSafeInteger(maxTabs) || maxTabs<1) throw failure('PAGE_CAPACITY')
        const limit=Math.min(tabLimit,maxTabs)
        lease=await acquire(binding,limit,scope)
        const prior=tabs.get(binding)
        if (prior?.userControl) throw failure('PAGE_APPROVAL')
        if (prior && (prior.busy || !prior.confirmed)) throw failure('PAGE_NOT_READY')
        if (prior && prior.data.chatId!==chatId) throw failure('PAGE_MISMATCH')
        if (prior?.data.mode!==undefined && prior.data.mode!=='task') throw failure('MODEL_UNAVAILABLE')
        // Reclaim only verified idle pages in least-recently-used order.
        if (!prior && tabs.size>=limit) {
          for (const [key,entry] of [...tabs]) {
            lease.check()
            if (!entry.closing) await retire(key,entry,'page-released')
            if (tabs.size<limit) break
          }
          if (tabs.size>=limit) throw failure('PAGE_CAPACITY')
        }
        const request={account,anchor,chatId,boundMode,preferences,appMention}
        const r=await run({...prior?.data,...request,op:'open'},lease.check)
        lease.check()
        if (!/^p[1-9]\d*$/.test(r.label) || r.label===anchor || !Number.isSafeInteger(r.queries) ||
            (chatId ? r.queries<1 : r.queries!==0)) throw failure('PAGE_MISMATCH')
        if (r.mode!=='task' || !requested.includes(r.model)) throw failure('MODEL_UNAVAILABLE')
        opening.delete(binding)
        available(binding,chatId,r.label)
        const id='ego.'+space+'.'+r.label
        const data={...request,page:r.label,queries:r.queries,mode:r.mode,model:r.model}
        tabs.delete(binding)
        tabs.set(binding,{id,binding,busy:true,data,lease})
        event({event:'opened',binding:short(binding),page:short(id),mode:r.mode,model:r.model})
        lease=undefined
        return id
      } finally { lease?.unlock(); opening.delete(binding) }
    },
    async send(id,{text,deadline,attachments,authorize}) {
      const tab=byId(id)
      if (tab.pending) throw failure('PAGE_NOT_READY')
      tab.pending=true
      try {
        const guard=async()=>{tab.lease.check();await authorize();tab.lease.check()}
        const names=attachments?.map(f=>f.name) ?? []
        const intent={...tab.data,text,deadline,names}
        await run({...intent,op:'prepare'},guard)
        if (names.length) await run({...intent,op:'upload',attachments},guard)
        const {chatId,receipt,queryHash,mode,approval}=await run({...intent,op:'send'},guard)
        available(tab.binding,chatId,tab.data.page)
        if ((tab.data.chatId && tab.data.chatId!==chatId) || receipt!==tab.data.queries+1 || mode!==tab.data.mode) {
          throw failure('PAGE_MISMATCH')
        }
        observeApproval(tab,approval)
        tab.receipt=receipt
        Object.assign(tab.data,{chatId,receipt,queryHash,names})
        return {chatId,receipt,queryHash,mode}
      } finally {
        tab.lease.unlock()
        tab.lease=undefined
      }
    },
    async inspect(id,receipt) {
      const tab=byId(id)
      if (tab.data.queryHash!==receipt.queryHash || tab.data.chatId!==receipt.chatId ||
          tab.receipt!==receipt.receipt) throw failure('PAGE_MISMATCH')
      if (tab.userControl || paused) return
      try {
        const check=await run({...tab.data,op:'inspect'})
        if (paused || !tab.busy || tabs.get(tab.binding)!==tab) return
        if (check.suspended) {
          if (!tab.suspended) event({event:'page-suspended',page:short(tab.id)})
          tab.suspended=true
          return
        }
        if (check.label) {
          if (!/^p[1-9]\d*$/.test(check.label) || check.label===anchor) throw failure('PAGE_MISMATCH')
          available(tab.binding,tab.data.chatId,check.label)
          tab.data.page=check.label
          tab.data.receipt=check.receipt ?? tab.data.receipt
          event({event:'page-restored',page:short(tab.id),label:check.label})
        }
        tab.suspended=false
        observeApproval(tab,check.approval)
        if (check.settled && !check.approval) return {settled:true}
      } catch (e) {
        if (paused || !tab.busy || tabs.get(tab.binding)!==tab) return
        if (e.code!=='PAGE_APPROVAL') throw e
        // Do not reclaim or touch a handed-off page. Only the existing native
        // call can continue, under the original server deadline and grant.
        tab.userControl=true
        notice(tab,'user-control','此页面已交给本人处理。宿主停止操作页面，原任务仍受原期限和撤权控制。')
      }
    },
    async release(id,confirmed) {
      const tab=byId(id)
      tab.lease?.unlock()
      tab.lease=undefined
      tab.confirmed=confirmed && !!tab.data.queryHash
      tab.busy=false
      await persist()
    },
    async retire(archived) {
      if (paused) return
      const group=[...tabs].filter(idle)
      const retired=new Set(await archived(group.map(([binding])=>binding),tabs.size))
      await Promise.all(group.filter(([binding])=>retired.has(binding))
        .map(([binding,tab])=>retire(binding,tab,'archived')))
    },
  }
}

export async function connectEgo({name,account,receipts},launch=runEgo,event=log) {
  const {space,anchor,inventory}=await launch(0,{op:'home',name,account})
  if (!Number.isSafeInteger(space) || space<=0 || !pageLabel(anchor)) throw failure('PAGE_MISMATCH')
  const drive=input=>launch(space,{...input,spaceName:name})
  const restored=await receipts?.load()
  return createEgoPort({space,account,anchor,drive,event,named:true,inventory,restored,save:receipts?.save})
}

// Private, bounded, authenticated index of confirmed tabs. No ticket,
// prompt, model output, cookie or browser credential is persisted here.
export function receiptStore(file,key,name,account) {
  const mac=rows=>createHmac('sha256',key).update(JSON.stringify(['ego-pages-v1',name,account,rows])).digest('hex')
  return {
    async load() {
      try {
        const {rows,signature}=JSON.parse(await secret(file,65536))
        if (Array.isArray(rows) && rows.length<=tabLimit && signature===mac(rows)) return rows
      } catch (e) { if (e.code==='ENOENT') return [] }
      throw failure('PAGE_MISMATCH')
    },
    async save(rows) {
      const temp=file+'.'+randomUUID()
      try {
        await writeFile(temp,JSON.stringify({rows,signature:mac(rows)}),{mode:0o600,flag:'wx',flush:true})
        await rename(temp,file)
      } finally { await unlink(temp).catch(()=>{}) }
    },
  }
}

async function installHostService({key,name,remote,url}) {
  const {hostService}=await import('./host-service.mjs')
  const args=['install','--space-name='+name,'--key',resolve(key)]
  if (remote) args.push('--remote',remote)
  if (url) args.push('--url',url)
  return hostService(args,{
    home:realpathSync(userInfo().homedir),platform:process.platform,
    packageDir:dirname(import.meta.dirname),spawn:spawnSync,
  })
}

async function exists(path) {
  try { await lstat(path);return true }
  catch (e) { if(e.code==='ENOENT') return false; throw e }
}

function checkedAccount(ready,expected) {
  if (!Number.isSafeInteger(ready.space) || ready.space<1 || !pageLabel(ready.anchor) ||
      !/^[a-f0-9]{64}$/.test(ready.account) || (expected && expected!==ready.account)) throw failure('PAGE_MISMATCH')
  return ready.account
}

// This is a finite bootstrap, never the job polling loop. Tailscale and
// service credentials stay in the parent, outside Ego's script environment.
export async function setupHost({key,name,remote,url,install,signal},
    {launch=runEgo,event=log,pairing,installer=installHostService}={}) {
  let device,account
  if (remote) {
    if (await exists(key)) device=await readRemote(key,remote)
    account=device?.account
  } else {
    if (!/^[a-f0-9]{64}$/.test(await secret(key))) throw failure('INVALID_BRIDGE_TOKEN')
    if (await exists(key+'.account')) account=await secret(key+'.account')
  }
  const verifyAccount=async()=>{
    const ready=await launch(0,{op:'setup',name,account}).catch(e=>{
      if (Object.hasOwn(human,e.code)) event({...humanPrompt(0,e.code,e.label),
        hint:human[e.code]+' 处理后在原空间保留空白 Gemini 首页，点击「交还给 Agent」，再运行相同的初始化命令。'})
      throw e
    })
    signal?.throwIfAborted()
    return checkedAccount(ready,account)
  }
  if (!remote) await pinAccount(key,await verifyAccount(),true)
  else if (!device) await pairRemote({remote,key,account:null,event,signal,verifyAccount},pairing)
  else {
    if (account) await verifyAccount()
    if (await exists(key+'.pending')) await resumePair({remote,key,event,signal},pairing)
  }
  signal?.throwIfAborted()
  const awaitingAccount=!!remote && !account && (await readRemote(key,remote)).account===null
  const service=install ? await installer({key,name,remote,url}) : undefined
  event({event:'setup-ready',mode:remote?'remote':'local',reused:!!device || !!account,awaitingAccount,
    service:service?.active?'active':'not-checked',
    hint:!install?'使用相同参数加 --install-service 注册用户后台服务。':
      awaitingAccount?'设备已配对。请在专用空间核实 Google 账号、关联应用和权限，交还给 Agent 后自动绑定。':'请在连接页核实 Host 心跳和真实委派。'})
}

async function main() {
  const {values:v}=parseArgs({options:{
    space:{type:'string'}, 'space-name':{type:'string'}, key:{type:'string'}, url:{type:'string'},
    discover:{type:'boolean'}, remote:{type:'string'}, 'resume-pair':{type:'boolean'},
    setup:{type:'boolean'}, 'install-service':{type:'boolean'},
    pair:{type:'boolean'}, anchor:{type:'string'}, once:{type:'string'}, help:{type:'boolean'},
  }})
  if (v.discover && Object.keys(v).length===1) return log({event:'discovered',origins:await discoverHosts()})
  if (v['resume-pair'] && v.key && (v.remote==='auto' || validOrigin(v.remote)) && Object.keys(v).length===3) {
    return resumePair({remote:v.remote,key:v.key,event:log})
  }
  const setupInvalid=v.setup ? (!v['space-name'] || v.anchor!==undefined || v.once!==undefined ||
    (v.url!==undefined && (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(v.url)||!URL.canParse(v.url))))
    : v['install-service']
  v.anchor??='p1'
  const name=v['space-name']
  const invalid=name===undefined ? (!/^[1-9]\d*$/.test(v.space??'') || !Number.isSafeInteger(Number(v.space)))
    : (!name.trim() || name.length>100 || /[\x00-\x1f]/.test(name) || v.pair || v.space!==undefined)
  if (v.help || v.discover || v['resume-pair'] || !v.key || invalid || setupInvalid || (v.remote!==undefined &&
      ((v.remote!=='auto' && !validOrigin(v.remote)) || v.url!==undefined || (!name && (!v.pair || v.once)))) ||
      !/^p[1-9]\d*$/.test(v.anchor) || (v.once!==undefined&&!/^[1-9]\d?$/.test(v.once))) {
    console.log(usage)
    process.exitCode=v.help?0:2
    return
  }
  const stop=new AbortController()
  process.on('SIGTERM',()=>stop.abort())
  process.on('SIGINT',()=>stop.abort())
  if (v.setup) return setupHost({key:v.key,name,remote:v.remote,url:v.url,install:v['install-service'],signal:stop.signal})
  const drive=input=>runEgo(v.space,input)
  const observe=()=>drive({op:'account',page:v.anchor}).catch(e=>{
    if (Object.hasOwn(human,e.code)) log(humanPrompt(v.space,e.code,e.label??v.anchor))
    throw e
  })
  if (v.remote && v.pair) {
    const {account}=await observe()
    return pairRemote({remote:v.remote,key:v.key,account,event:log,signal:stop.signal})
  }
  const device=v.remote ? await readRemote(v.key,v.remote) : undefined
  const token=device?.token??await secret(v.key)
  const {BridgeClient,runGeminiHost}=await import('../dist/index.js')
  const bridge=new BridgeClient({token,url:device?.origin??v.url??'http://127.0.0.1:8791',remote:!!device,nodeId:device?.nodeId})
  if (!name) {
    const observed=await observe()
    const account=await pinAccount(v.key,observed.account,v.pair)
    const port=createEgoPort({space:v.space,anchor:v.anchor,account,drive})
    return serve(bridge,port,stop,v,runGeminiHost)
  }
  const localAccount=device?undefined:await secret(v.key+'.account')
  const version=spawnSync('ego-browser',['--version'],{encoding:'utf8',timeout:2500,maxBuffer:4096})
  const browserVersion=version.status===0?(version.stdout+'\n'+version.stderr).match(/^ego-browser (\d+(?:\.\d+){1,5})\s*$/m)?.[1]:undefined
  return serveNamed(bridge,stop,{...v,browserVersion},runGeminiHost,()=>connectDevice({name,device,key:v.key,bridge,token,localAccount}))
}

export async function connectDevice({name,device,key,bridge,token,localAccount},launch=runEgo,event=log) {
  if (device?.account===null) {
    const observed=checkedAccount(await launch(0,{op:'setup',name,paired:true}))
    try { await bridge.bindAccount(observed) }
    catch(e) {
      if (e.code==='DEVICE_MISMATCH') throw Object.assign(failure('PAGE_MISMATCH'),{phase:'account'})
      throw failure('HOST_UNREACHABLE')
    }
    await saveRemoteAccount(key,device,observed)
    device.account=observed
    event({event:'account-bound'})
  }
  const account=device?.account??localAccount
  if (!/^[a-f0-9]{64}$/.test(account)) throw failure('PRIVATE_KEY_REQUIRED')
  const receipts=receiptStore(key+'.pages',device?.token??token,name,account)
  return connectEgo({name,account,receipts},launch,event)
}

function browserState(error) {
  if (error.code==='EGO_SPACE_NOT_OWNED' && error.phase==='handback') return 'handback'
  if (error.code==='PAGE_MISMATCH' && error.phase==='account') return 'account_mismatch'
  if (error.code==='PAGE_LOGIN') return 'login'
  if (error.code==='PAGE_CAPTCHA') return 'captcha'
  if (error.code==='PAGE_UNUSUAL_TRAFFIC') return 'unusual_traffic'
  return 'unavailable'
}

// A browser call may last longer than the device lease. Serialize heartbeats
// independently and coalesce timer ticks so a stalled link cannot build a queue.
function devicePresence(bridge,stop,v) {
  let state='unavailable',accountVerifiedAt,queued=false,chain=Promise.resolve()
  const send=()=>{
    if (queued || stop.signal.aborted) return chain
    queued=true
    chain=chain.then(async()=>{
      queued=false
      if (stop.signal.aborted) return
      try {
        await bridge.heartbeat(state,{browserVersion:v.browserVersion,spaceName:v['space-name'],accountVerifiedAt})
      } catch(e) { log({event:'bridge-unavailable',reason:safeCode(e)}) }
    })
    return chain
  }
  const timer=setInterval(send,5000)
  send()
  return {
    verified(){accountVerifiedAt=Date.now()},
    update(next){
      if (['login','captcha','unusual_traffic','account_mismatch'].includes(next)) accountVerifiedAt=undefined
      if (state===next) return
      state=next
      return send()
    },
    close(){clearInterval(timer);return chain},
  }
}

export async function serveNamed(bridge,stop,v,runGeminiHost,connect,wait=sleep) {
  const presence=devicePresence(bridge,stop,v)
  try {
    // Retry only idle browser verification. No wake, send or tool call is replayed.
    let delay=1500
    while (!stop.signal.aborted) {
      let state
      try {
        const port=await connect()
        presence.verified()
        log({event:'space-verified',space:port.space})
        await serve(bridge,port,stop,v,runGeminiHost,presence)
        if (v.once || !port.paused) return
        state=port.pauseState
      } catch(e) {
        if (v.once || (!Object.hasOwn(human,e.code) && !delayed(e.code) &&
            !['EGO_UNAVAILABLE','HOST_UNREACHABLE','EGO_SPACE_PROBE_FAILED','PAGE_MISMATCH','PAGE_DRAFT',
              'PAGE_NOT_READY','PAGE_CAPACITY','PAGE_APPROVAL','BROWSER_OPERATION'].includes(e.code))) throw e
        state=browserState(e)
        if (state!=='handback') log({event:'space-retry',reason:safeCode(e)})
      }
      await presence.update(state)
      // While delegated, home() reads only the space list. Slow retries for
      // unavailable browsers and login challenges do not interrupt heartbeats.
      await wait(state==='handback'?5000:delay,undefined,{signal:stop.signal}).catch(e=>{
        if (!stop.signal.aborted) throw e
      })
      delay=state==='handback'?1500:Math.min(30_000,delay*2)
    }
  } finally { await presence.close() }
}

export async function serve(bridge,port,stop,v,runGeminiHost,presence) {
  const limit=v.once?Number(v.once):Infinity
  const jobs=new Map()
  let count=0, failures=0, paired=false, retirement, nextSweep=0
  const trace=e=>{ if (e.event==='stopped' && v.once) process.exitCode=1; log(e) }
  while (!stop.signal.aborted && ((!port.paused && count<limit) || jobs.size)) {
    try {
      // Once the requested jobs are running, maintain the lease without taking another wake.
      const job=await port.poll(bridge,{pending:jobs.size>0,allowClaim:count<limit,signal:stop.signal,presence})
      if (stop.signal.aborted || (port.paused && !jobs.size)) break
      if (!paired) log({event:'paired'})
      paired=true
      failures=0
      if (job) {
        count++
        log({event:'pending',stage:short(job.stage_id)})
        const prior=jobs.get(job.binding_id) ?? Promise.resolve()
        const current=prior.then(()=>runGeminiHost({job,bridge,port,trace,signal:stop.signal}))
          .catch(async e=>{
            log({event:'failed',reason:safeCode(e)})
            await bridge.fail(job,'DISPATCH_FAILED').catch(()=>{})
            if(v.once)process.exitCode=1
          })
          .finally(()=>{if(jobs.get(job.binding_id)===current)jobs.delete(job.binding_id)})
        jobs.set(job.binding_id,current)
      }
      if (!port.paused && !retirement && Date.now()>=nextSweep) {
        nextSweep=Date.now()+5000
        retirement=port.retire((ids,size)=>bridge.archived(ids,size)).catch(()=>log({event:'archive-check-failed'}))
          .finally(()=>{retirement=undefined})
      }
    } catch (e) {
      paired=false
      if (++failures===1) log({event:e?.code==='EGO_SPACE_PROBE_FAILED'?'space-unavailable':'bridge-unavailable',
        reason:safeCode(e),space:Number(port.space)})
      if (!jobs.size && v.once && failures>30) { process.exitCode=1; break }
    }
    // An idle host inspects only the space inventory, never a sleeping tab.
    // One lightweight check per sweep stays inside the 20s bridge lease.
    if (!stop.signal.aborted && (jobs.size || (!port.paused && count<limit))) await sleep(jobs.size?850:5000)
  }
  await Promise.allSettled([...jobs.values(),retirement])
  if (v.once || (!presence && !port.recoverable && !port.waitingForHandback)) {
    if (Object.hasOwn(human,port.blockReason)) await bridge.blocked(port.blockReason).catch(()=>{})
    if (port.paused) process.exitCode=1
  }
}

if (process.argv[1] && process.argv[1]!=='-' && pathToFileURL(realpathSync(process.argv[1])).href===import.meta.url) {
  main().catch(e=>{
    const reason=safeCode(e)
    const hint={
      MULTIPLE_SERVERS:'已发现多个开发主机。运行 --discover 查看候选入口，再将 --remote auto 替换为所选入口。',
      NO_SERVER:'未找到可用开发主机。请确认两端 Tailscale 身份、开发机 Serve 和私网访问权限，再重试。',
      PAIRING_TIMEOUT:'审批已超时。先核实开发机上的配对状态；尚未激活时使用新文件重新配对。',
      PAIRING_REFUSED:'审批已失效或未获授权。核实设备和账号后，使用新文件重新配对。',
      DEVICE_MISMATCH:'设备或凭据不匹配，请核实原设备。更换设备须使用新文件重新配对。',
      NO_PENDING_PAIR:'没有未完成的激活请求，请先核实已配对设备。',
    }[reason]
    log({event:'error',reason,hint})
    process.exitCode=1
  })
}
