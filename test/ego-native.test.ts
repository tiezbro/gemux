import { createHash, randomBytes } from 'node:crypto'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'
import { runGeminiHost } from '../src/hosts/gemini.js'
import type { BridgeJob } from '../src/browser/bridge-client.js'

// Exercise the serialized Ego evaluate callbacks against a small, deterministic DOM.
// No browser process, cookies, VM bridge or network access.
const { drive } = await import('../scripts/ego-worker.mjs' as string)
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const origin = 'https://gemini.google.com'
const appMention = '@gemux'
const preferences = {mode:'task', model:'neon'}
const account = sha('owner@example.test')
const ticket = 'turn_' + randomBytes(16).toString('hex')
const text = 'Call claim_turn with turn_id="' + ticket + '". Follow the task and use submit_turn to finish.'

function fixture(chatId?:string) {
  const dom = {
    account:'owner@example.test', chatId, mode:'任务', model:'Neon', draft:'', chips:[] as string[],
    users:chatId ? ['Previous question'] : [], candidates:['Gemux'], busy:false, approval:false,
    sends:0, closed:false, suffix:'', taskAvailable:true, dialog:false, menu:'', disabled:false, focused:true,
    models:['日常帮助\n4 Hydrogen','更深入的分析\n4 Neon','代码和复杂工作\n4 Carbon'], staleResponse:false,
    pending:[] as string[], attached:[] as string[], extraFile:'', inputs:1, repeatTicket:false, screenReaderLabel:false,
    redirect:'', captcha:false, login:false, permissionRows:[] as string[],
  }
  const url = () => dom.redirect || origin + '/app' + (dom.chatId ? '/' + dom.chatId : '')
  function node(innerText:string, attrs:Record<string,string>={}, click=()=>{}, find: (s:string)=>any[] = ()=>[]) {
    return {
      innerText, textContent:innerText, offsetWidth:20, offsetHeight:20, disabled:false, hidden:false, click,
      getAttribute:(key:string)=>attrs[key] ?? null, getClientRects:()=>[{}],
      querySelectorAll:find, querySelector:(s:string)=>find(s)[0], contains:()=>dom.focused,
      compareDocumentPosition:()=>dom.staleResponse?2:4,
    }
  }
  const editor = node('',{},undefined,s=>s.includes('inline-chip')||s.includes('contenteditable=false')
    ? dom.chips.map(chip=>node(chip)) : [])
  Object.defineProperties(editor,{
    innerText:{get:()=>dom.draft}, textContent:{get:()=>dom.draft},
  })
  const send = () => {
    dom.sends++
    dom.users.push(dom.draft + dom.suffix)
    if (dom.repeatTicket) dom.users[0]=dom.draft
    dom.attached=[...dom.pending,...(dom.extraFile?[dom.extraFile]:[])]
    dom.pending=[]
    dom.chatId ??= 'newChat'
    dom.draft = ''
    dom.chips = []
  }
  function find(s:string):any[] {
    if (s.includes('captcha-form') && dom.captcha) return [node('verification')]
    if (s==='a,button' && dom.login) return [node('Sign in')]
    if (s.includes('ql-editor')) return [editor]
    if (s.includes('aria-label*="Google"')) return [node('',{'aria-label':'Google Account ('+dom.account+')'})]
    if (s==='button[aria-pressed]') {
      const label=dom.mode==='Chat'?'Task':'任务'
      return dom.taskAvailable ? [node(label,{},()=>{dom.mode=label;dom.model='Neon'})] : []
    }
    if (s.includes('aria-pressed')) return dom.mode ? [node(dom.mode,{'aria-pressed':'true'})] : []
    if (s.includes('bard-mode-menu-button')) return [node(dom.model,{},()=>{dom.menu='model'})]
    if (s==='user-query,model-response') {
      return find('user-query').flatMap((user,index)=>{
        const choice=dom.permissionRows[index]
        const response=node('',{},undefined,sel=>choice && sel.includes('remy-confirmation-card-v2') ?
          [{...node(choice,{'aria-disabled':'true'}),disabled:true}] : [])
        return [{...user,tagName:'USER-QUERY'},{...response,tagName:'MODEL-RESPONSE'}]
      })
    }
    if (s==='button' && dom.permissionRows.length && !dom.approval) {
      return dom.permissionRows.map(choice=>({...node(choice,{'aria-disabled':'true'}),disabled:true}))
    }
    if (s==='user-query') return dom.users.map(value=>node((dom.screenReaderLabel?'你说 '+value:'')+value,{},undefined,
      sel=>sel.includes('query-text-line')?[node(value)]:sel.includes('screen-reader')?[node('你说 '+value)]
      :dom.attached.map(name=>node('',{'aria-label':name}))))
    if (s.includes('input[type=file]')) return Array.from({length:dom.inputs},()=>({
      files:[] as File[], multiple:true, accept:'text/plain',
      dispatchEvent(){ dom.pending=this.files.map(f=>f.name) },
    }))
    if (s.includes('aria-label^="close "')) return dom.pending.map(n=>node('',{'aria-label':'close '+n.replace(/\.txt$/,'')}))
    if (s.includes('model-response')) return dom.users.map(()=>node('',{},undefined,sel=>
      sel.includes('button')?[node('',{'aria-label':'Good response'})]:[]))
    if (s.includes('停止')) return dom.busy ? [node('',{'aria-label':'停止回答'})] : []
    if (s.includes('发送')) return [{...node('',{'aria-label':'发送'},send),disabled:dom.disabled}]
    if (s.includes('dialog')) return dom.dialog ? [node('dialog')] : []
    if (s.includes('menuitemradio')) return dom.menu==='model' ? dom.models.map(s=>node(s)) : []
    if (s.includes('menuitem')||s.includes('role=option')) {
      return dom.draft.toLowerCase()===appMention ? dom.candidates.map(name=>node(name,{'role':'menuitem','aria-label':name},()=>{
        dom.chips=[name]
        dom.draft=name
      })) : []
    }
    if (s.includes('button') && dom.approval) return [node('始终允许',{'aria-label':'始终允许'})]
    return []
  }
  const document = {
    activeElement:editor, querySelectorAll:find, querySelector:(s:string)=>find(s)[0],
    getSelection:()=>({isCollapsed:true,rangeCount:1,anchorNode:editor}),
    execCommand:(op:string,_ui:boolean,value:string)=>{
      if (op!=='insertText') return false
      dom.draft+=value
      return true
    },
  }
  function evaluate(callback:Function, argument?:unknown) {
    return runInNewContext('('+callback.toString()+')(argument)', {
      document, location:new URL(url()), argument, crypto, TextEncoder, getComputedStyle:()=>({visibility:'visible'}),
      File,Event,atob,DataTransfer:class {
        files:File[]=[]
        items={add:(f:File)=>this.files.push(f)}
      },
      Node:{DOCUMENT_POSITION_FOLLOWING:4}, __name:(fn:Function)=>fn,
    })
  }
  const page = {
    label:'p2', openedBy:'agent', url, goto:vi.fn(), evaluate, focus:vi.fn(),
    waitForSelector:vi.fn(), waitForFunction:vi.fn(),
    keyboard: {
      press:async (key:string)=>{if(key==='Escape')dom.menu=''},
      insertText:async (value:string)=>{dom.draft+=value},
    },
    click:async (s:string)=>{
      if (s.includes('bard-mode-menu-button')) dom.menu='model'
      for (const name of ['Neon','自动','Auto','Carbon','Hydrogen']) {
        if (s.includes('menuitemradio')&&s.includes(name)) {dom.model=name;dom.menu=''}
      }
      if (s.includes('menuitem')&&s.includes('Gemux')) {dom.chips=['Gemux'];dom.draft='Gemux'}
    },
    close:async ()=>{dom.closed=true},
  }
  const task = {
    ownership:'agent', page:()=>page, newPage:async ()=>page,
    tabs:async ()=>[{label:page.label,openedBy:page.openedBy,url:url(),page}],
  }
  const target = {chatId, preferences, appMention, account, boundMode:chatId?'task':undefined}
  const open = async () => {
    const opened = await drive(task,{...target,op:'open'})
    return {...target,...opened,page:opened.label,deadline:Date.now()+60_000,text}
  }
  return {dom,page,task,open,target}
}

it.each([
  ['https://www.google.com/sorry/index?continue=private','PAGE_UNUSUAL_TRAFFIC'],
  ['https://accounts.google.com/v3/signin/identifier','PAGE_LOGIN'],
  ['https://www.google.com/recaptcha/api2/bframe','PAGE_CAPTCHA'],
  ['captcha','PAGE_CAPTCHA'], ['login','PAGE_LOGIN'],
])('blocks the entire space on a real authentication UI marker %s',async (redirect,code)=>{
  const {task,page,dom}=fixture()
  if (redirect==='captcha') dom.captcha=true
  else if (redirect==='login') dom.login=true
  else dom.redirect=redirect
  await expect(drive(task,{op:'account',page:'p2'})).rejects.toMatchObject({code})
  expect(dom.sends).toBe(0)
  expect(page.goto).not.toHaveBeenCalled()
})
it('stops before waiting on the editor when a new page redirected to an unusual-traffic check',async()=>{
  const {dom,open,page}=fixture()
  page.goto.mockImplementationOnce(()=>{dom.redirect='https://www.google.com/sorry/'})
  await expect(open()).rejects.toMatchObject({code:'PAGE_UNUSUAL_TRAFFIC'})
  expect(page.waitForSelector).not.toHaveBeenCalled()
  expect(dom.sends).toBe(0)
})

it.each([undefined,'originalChat'])('selects the native app and sends exactly one wake on %s', async chatId => {
  const {task,open,dom,page} = fixture(chatId)
  const args = await open()
  expect(dom.chips).toEqual(['Gemux'])
  expect(dom.draft).not.toContain(ticket)
  await drive(task,{...args,op:'prepare'})
  expect(dom.sends).toBe(0)
  const result = await drive(task,{...args,op:'send'})
  expect(dom.sends).toBe(1)
  expect(result).toMatchObject({chatId:chatId??'newChat',receipt:chatId?2:1,queryHash:sha(text)})
  expect(JSON.stringify(result)).not.toContain(ticket)
  if(chatId) expect(page.goto).not.toHaveBeenCalled()
  await expect(drive(task,{...args,op:'send'})).rejects.toThrow()
  expect(dom.sends).toBe(1)
})

it.each(['other app', 'duplicate options', 'unsaved draft', 'manual control', 'wrong account', 'duplicate tab'])(
  'never exposes a ticket on %s', async reason => {
    const {task,dom,page,open} = fixture('originalChat')
    if (reason==='other app') dom.candidates=['Gemux2']
    if (reason==='duplicate options') dom.candidates=['Gemux','gemux']
    if (reason==='unsaved draft') dom.draft='personal'
    if (reason==='manual control') task.ownership='user'
    if (reason==='wrong account') dom.account='other@example.test'
    if (reason==='duplicate tab') {
      const prior = await task.tabs()
      task.tabs=async()=>[...prior,{...prior[0]!,label:'p3'}]
    }
    await expect(open()).rejects.toThrow()
    expect(dom.draft).not.toContain(ticket)
    expect(page.goto).not.toHaveBeenCalled()
    expect(dom.sends).toBe(0)
  })

it.each(['account','chat','chip','draft','busy','dialog','disabled','mode','model','history','deadline'])(
  'rechecks the complete editor and page on the single click after %s changed', async change => {
    const {dom,task,open} = fixture('originalChat')
    const args = await open()
    await drive(task,{...args,op:'prepare'})
    if(change==='account') dom.account='other@example.test'
    if(change==='chat') dom.chatId='otherChat'
    if(change==='chip') dom.chips=['Other']
    if(change==='draft') dom.draft+=' injected'
    if(change==='busy') dom.busy=true
    if(change==='dialog') dom.dialog=true
    if(change==='disabled') dom.disabled=true
    if(change==='mode') dom.mode='对话'
    if(change==='model') dom.model='Carbon'
    if(change==='history') dom.users.push('someone else')
    if(change==='deadline') args.deadline=1
    await expect(drive(task,{...args,op:'send'})).rejects.toThrow()
    expect(dom.sends).toBe(0)
  })

it('rejects a matching ticket with any extra submitted text without trying to resend', async () => {
  const {dom,task,open} = fixture()
  const args = await open()
  await drive(task,{...args,op:'prepare'})
  dom.suffix=' injected'
  await expect(drive(task,{...args,op:'send'})).rejects.toThrow()
  expect(dom.sends).toBe(1)
})

it('retains a busy or modified page and closes only the clean verified conversation', async () => {
  const {dom,task,open} = fixture()
  const args = await open()
  await drive(task,{...args,op:'prepare'})
  const result = await drive(task,{...args,op:'send'})
  const close = () => drive(task,{...args,...result,op:'close'}).catch(()=>{})
  dom.busy=true
  await close()
  expect(dom.closed).toBe(false)
  dom.busy=false
  dom.staleResponse=true
  await close()
  expect(dom.closed).toBe(false)
  dom.staleResponse=false
  dom.approval=true
  await close()
  expect(dom.closed).toBe(false)
  dom.approval=false
  dom.draft='personal'
  await close()
  expect(dom.closed).toBe(false)
  dom.draft=''
  await close()
  expect(dom.closed).toBe(true)
})

it.each(['对话','Chat'])('switches a new composer from %s to Task before selecting the app',async initial=>{
  const {dom,task,open}=fixture()
  dom.mode=initial
  dom.model='Neon\n高'
  const args=await open()
  expect(args).toMatchObject({mode:'task',model:'Neon'})
  expect(dom.mode).toMatch(/^(任务|Task)$/)
  await drive(task,{...args,op:'prepare'})
  expect(await drive(task,{...args,op:'send'})).toMatchObject({mode:'task'})
  expect(dom.sends).toBe(1)
})

it('never sends in the default mode when the Task selector is unavailable', async () => {
  const {dom,open}=fixture()
  dom.mode='对话'
  dom.taskAvailable=false
  await expect(open()).rejects.toThrow('MODEL_UNAVAILABLE')
  expect(dom.draft).toBe('')
  expect(dom.sends).toBe(0)
})

it.each(['explicit Chat','conflicting page','unproven legacy page'])('never converts a bound %s into a Task', async kind => {
  const {dom,open,target}=fixture('existing')
  if (kind==='explicit Chat') target.boundMode='chat'
  if (kind==='conflicting page') dom.mode='对话'
  if (kind==='unproven legacy page') {
    target.boundMode=undefined
    dom.mode=''
  }
  const prior=dom.mode
  await expect(open()).rejects.toThrow('MODEL_UNAVAILABLE')
  expect(dom.mode).toBe(prior)
  expect(dom.draft).toBe('')
  expect(dom.sends).toBe(0)
})

it('accepts an unmarked conversation only when the page proves Task',async()=>{
  const {open,target}=fixture('existing')
  target.boundMode=undefined
  expect(await open()).toMatchObject({mode:'task',model:'Neon'})
})
it('uses the persisted mode when Gemini hides the mode chooser on an existing conversation', async () => {
  const {dom,open,task} = fixture('originalChat')
  dom.mode=''
  const args = await open()
  await drive(task,{...args,op:'prepare'})
  expect(await drive(task,{...args,op:'send'})).toMatchObject({mode:'task',chatId:'originalChat'})
})
it('stops before inserting a ticket in a manually redirected editor', async () => {
  const {dom,open,task} = fixture()
  const args = await open()
  dom.chatId='anotherChat'
  await expect(drive(task,{...args,op:'prepare'})).rejects.toThrow()
  expect(dom.draft).not.toContain(ticket)
})

it('selects Neon from the full Task menu label, including Gemini’s model generation', async () => {
  const {dom,open} = fixture()
  dom.model='Carbon'
  expect((await open()).model).toBe('Neon')
})

it('does not substitute Auto for a missing model, even with an Auto menu item',async()=>{
  const {dom,open} = fixture()
  dom.model='Carbon'
  dom.models=['自动\n根据需求调整回答','代码和复杂工作\n4 Carbon']
  await expect(open()).rejects.toThrow('MODEL_UNAVAILABLE')
  expect(dom.model).toBe('Carbon')
  expect(dom.draft).toBe('')
})

it.each([['auto','自动'],['auto','Auto'],['carbon','Carbon'],['hydrogen','Hydrogen']])(
  'selects %s in Task only when the request explicitly specifies %s',async (name,label)=>{
    const {dom,open,target}=fixture()
    target.preferences={...preferences,model:name}
    if (name==='auto') dom.models.push(label+'\nAdapt to task')
    expect(await open()).toMatchObject({mode:'task',model:label})
})

it('will not insert the ticket after losing editor focus', async () => {
  const {dom,open,task} = fixture()
  const args=await open()
  dom.focused=false
  await expect(drive(task,{...args,op:'prepare'})).rejects.toThrow()
  expect(dom.draft).not.toContain(ticket)
})

it('refuses a ticket that also appeared in an earlier message',async()=>{
  const {dom,open,task}=fixture('originalChat')
  const args=await open()
  await drive(task,{...args,op:'prepare'})
  dom.repeatTicket=true
  await expect(drive(task,{...args,op:'send'})).rejects.toThrow()
  expect(dom.sends).toBe(1)
})

it('counts visible query lines only when Gemini duplicates the prompt in the screen-reader heading',async()=>{
  const {dom,open,task,target}=fixture()
  target.appMention='@Gemux South'
  dom.candidates=['Gemux South']
  dom.screenReaderLabel=true
  const args=await open()
  await drive(task,{...args,op:'prepare'})
  const sent=await drive(task,{...args,op:'send'})
  expect(sent).toMatchObject({chatId:'newChat',queryHash:sha(text)})
  const current = () => drive(task,{...args,...sent,op:'inspect'})
  expect(await current()).toEqual({approval:false,settled:true})
  dom.busy=true
  expect(await current()).not.toHaveProperty('settled',true)
  dom.busy=false
  dom.approval=true
  expect(await current()).not.toHaveProperty('settled',true)
  dom.approval=false
  dom.staleResponse=true
  expect(await current()).not.toHaveProperty('settled',true)
  expect(dom.sends).toBe(1)
})

it.each(['accepted','ambiguous input','unexpected receipt'])('checks the exact in-memory text attachment set on %s',async outcome=>{
  const {dom,task,open}=fixture()
  const args={...await open(),names:['approved.txt']}
  await drive(task,{...args,op:'prepare'})
  const attachments=[{name:'approved.txt',mimeType:'text/plain',base64:Buffer.from('approved').toString('base64')}]
  if(outcome==='ambiguous input') dom.inputs=2
  const uploaded=drive(task,{...args,attachments,op:'upload'})
  if(outcome==='ambiguous input') {
    await expect(uploaded).rejects.toThrow()
    expect(dom.pending).toEqual([])
    return
  }
  await uploaded
  expect(dom.pending).toEqual(args.names)
  if(outcome==='unexpected receipt') dom.extraFile='unapproved.txt'
  const result=drive(task,{...args,op:'send'})
  if(outcome==='unexpected receipt') await expect(result).rejects.toThrow()
  else expect(await result).toMatchObject({chatId:'newChat',queryHash:sha(text)})
  expect(dom.sends).toBe(1)
})

it('connects native host, queued CLI and DOM worker through first send, reuse, loss and archive',async()=>{
  const {createEgoPort}=await import('../scripts/ego-host.mjs' as string)
  const {dom,task,page}=fixture()
  const trace=vi.fn()
  const port=createEgoPort({space:'5',account,anchor:'p1',drive:(args:unknown)=>drive(task,args),event:trace})
  const bridge={
    arm:vi.fn(async()=>({})), confirm:vi.fn(async()=>{}),
    active:vi.fn(async(_job:BridgeJob,_page:string,chat?:string)=>!chat), fail:vi.fn(async()=>{}),
  }
  const job:BridgeJob={
    stage_id:'stage',binding_id:'binding',delegation_id:'delegation',role:'developer',appMention,
    preferences:{...preferences,mode:'task',model:'neon'},deadline:Date.now()+60_000,turn_id:ticket,
  }
  await runGeminiHost({job,port,bridge,trace})
  expect(bridge.confirm).toHaveBeenCalledWith(job,'ego.5.p2','newChat','task')
  const next={...job,stage_id:'stage2',turn_id:'turn_'+randomBytes(16).toString('hex'),chatId:'newChat',boundMode:'task' as const}
  dom.mode=''
  await runGeminiHost({job:next,port,bridge,trace})
  expect(bridge.confirm).toHaveBeenCalledWith(next,'ego.5.p2','newChat','task')
  expect(dom.users.map(u=>u.match(/turn_[a-f0-9]{32}/)?.[0])).toEqual([job.turn_id,next.turn_id])
  expect(page.goto).toHaveBeenCalledTimes(1)
  expect(bridge.fail).not.toHaveBeenCalled()
  expect(JSON.stringify(trace.mock.calls)).not.toContain('turn_')
  dom.account='other@example.test'
  await port.retire(async(ids:string[])=>ids)
  expect(dom.closed).toBe(false)
  dom.account='owner@example.test'
  await port.retire(async(ids:string[])=>ids)
  expect(dom.closed).toBe(true)
})

it.each([['Gemux South'], ['Gemux South','Gemux'], ['Gemux South','gemux south'], ['Gemux'], ['Gemux Southern']])(
  'filters by @gemux but requires a unique complete display name %s', async (a:string,b?:string) => {
    const {dom,task,target,open} = fixture()
    target.appMention='@Gemux South'
    dom.candidates=[a,b].filter((v):v is string=>!!v)
    if (a!=='Gemux South' || b==='gemux south') {
      await expect(open()).rejects.toThrow()
      expect(dom.draft).not.toContain(ticket)
      return
    }
    const args=await open()
    expect(dom.chips).toEqual(['Gemux South'])
    await drive(task,{...args,op:'prepare'})
    const result=await drive(task,{...args,op:'send'})
    expect(result).toMatchObject({queryHash:sha(text)})
    expect(dom.users[0]).toBe('Gemux South '+text)
  })

it('uses the unique agent-owned tab when the supplied page handle omits openedBy',async()=>{
  const {task,page,open}=fixture()
  const [tab]=await task.tabs()
  task.tabs=async()=>[tab!]
  Reflect.deleteProperty(page,'openedBy')
  expect(await drive(task,{op:'account',page:'p2'})).toEqual({account})
  const args=await open()
  await drive(task,{...args,op:'prepare'})
  expect(await drive(task,{...args,op:'send'})).toMatchObject({queryHash:sha(text)})
})
it('blocks a non-agent tab even when the supplied page handle claims ownership',async()=>{
  const {task}=fixture()
  const [tab]=await task.tabs()
  task.tabs=async()=>[{...tab!,openedBy:'unknown'}]
  await expect(drive(task,{op:'account',page:'p2'})).rejects.toThrow()
})

it('reuses a synchronized exact application-only chip in a fresh owned page without typing a second mention',async()=>{
  const {dom,page,target,open,task}=fixture()
  const tabs=task.tabs
  task.tabs=async()=>{ task.tabs=tabs; return [] }
  target.appMention='@Gemux South'
  dom.chips=['Gemux South']
  dom.draft='Gemux South'
  const typing=vi.spyOn(page.keyboard,'insertText')
  const args=await open()
  expect(typing).not.toHaveBeenCalled()
  expect(dom.draft).toBe('Gemux South')
  await drive(task,{...args,op:'prepare'})
  expect(await drive(task,{...args,op:'send'})).toMatchObject({queryHash:sha(text)})
})
it.each(['extra text','plain text','duplicate','other','existing conversation','attachment'])(
  'never clears or sends an ambiguous synchronized draft with %s',async kind=>{
    const {dom,target,open,task}=fixture(kind==='existing conversation'?'old':undefined)
    const tabs=task.tabs
    if (!dom.chatId) task.tabs=async()=>{ task.tabs=tabs; return [] }
    target.appMention='@Gemux South'
    dom.draft='Gemux South'
    dom.chips=['Gemux South']
    if(kind==='extra text') dom.draft+=' keep personal text'
    if(kind==='plain text') dom.chips=[]
    if(kind==='other') dom.chips=['Gemux']
    if(kind==='duplicate') dom.chips.push('Gemux South')
    if(kind==='attachment') dom.pending=['personal.txt']
    const before=dom.draft
    await expect(open()).rejects.toThrow()
    expect(dom.draft).toBe(before)
    expect(dom.sends).toBe(0)
  })
it('uses the fresh managed tab entry when the cached page handle is stale',async()=>{
  const {task,page}=fixture()
  task.page=()=>({...page,openedBy:'unknown'})
  expect(await drive(task,{op:'account',page:'p2'})).toEqual({account})
})

it('recovers a sleeping managed tab by exact confirmed chat and receipt without another send',async()=>{
  const {dom,task,page,open}=fixture()
  const args=await open()
  await drive(task,{...args,op:'prepare'})
  const sent=await drive(task,{...args,op:'send'})
  const resumed={...page,label:'p7'}
  const tab={label:'p7',openedBy:'agent',title:'💤',url:page.url(),page:resumed}
  task.tabs=async()=>[tab]
  const state={...args,...sent,boundMode:'task',page:'p2'}
  expect(await drive(task,{...state,op:'inspect'})).toMatchObject({approval:false,label:'p7'})
  dom.account='unexpected@example.test'
  await expect(drive(task,{...state,op:'inspect'})).rejects.toThrow('PAGE_MISMATCH')
  dom.account='owner@example.test'
  expect(await drive(task,{...state,op:'open'})).toMatchObject({label:'p7'})
  expect(dom.sends).toBe(1)
  expect(page.goto).toHaveBeenCalledTimes(1)
})
it.each(['unmanaged','duplicate','wrong query','different URL','before receipt'])(
  'never adopts a replacement tab with %s',async kind=>{
    const {dom,task,page,open}=fixture()
    const args=await open()
    await drive(task,{...args,op:'prepare'})
    const sent=kind==='before receipt'?{}:await drive(task,{...args,op:'send'})
    const replacement={...page,label:'p8'}
    const tab={label:replacement.label,openedBy:kind==='unmanaged'?'unknown':'agent',
      url:kind==='different URL'?origin+'/app/wrong':page.url(),page:replacement,title:'💤'}
    task.tabs=async()=>kind==='duplicate'?[tab,{...tab,label:'p9'}]:[tab]
    if(kind==='wrong query') dom.users[0]+=' changed'
    await expect(drive(task,{...args,...sent,op:kind==='before receipt'?'send':'inspect'})).rejects.toThrow()
    expect(dom.sends).toBe(kind==='before receipt'?0:1)
    expect(dom.closed).toBe(false)
  })
it('does not use or close a sleeping home page as a confirmed conversation',async()=>{
  const {dom,task,page,open}=fixture()
  const args=await open()
  await drive(task,{...args,op:'prepare'})
  const sent=await drive(task,{...args,op:'send'})
  const state={...args,...sent}
  task.tabs=async()=>[{label:'p8',openedBy:'agent',title:'💤',url:origin+'/app',page:{...page,label:'p8'}}]
  expect(await drive(task,{...state,op:'inspect'})).toMatchObject({suspended:true})
  expect(await drive(task,{...state,op:'close'})).toMatchObject({missing:true})
  expect(dom.closed).toBe(false)
  expect(dom.sends).toBe(1)
})
it('closes a relabelled archived conversation only with a verified account and latest receipt',async()=>{
  const {dom,task,page,open}=fixture()
  const args=await open()
  await drive(task,{...args,op:'prepare'})
  const sent=await drive(task,{...args,op:'send'})
  const req={...args,...sent,op:'close'}
  task.tabs=async()=>[{label:'p7',openedBy:'agent',title:'',url:page.url(),page:{...page,label:'p7'}}]
  dom.draft='personal draft'
  await expect(drive(task,req)).rejects.toThrow('PAGE_DRAFT')
  expect(dom.closed).toBe(false)
  dom.draft=''
  await drive(task,req)
  expect(dom.closed).toBe(true)
})

async function discardedConversation() {
  const {dom, page, task, open} = fixture()
  const args = await open()
  await drive(task,{...args,op:'prepare'})
  const sent = await drive(task,{...args,op:'send'})
  const req = {...args,...sent,op:'close',archived:true,anchor:'p1'}
  const restored = {...page,label:'p66'}
  const other = {label:'p66',targetId:'target-66',openedBy:'agent',title:'Gemini',url:page.url(),page:restored}
  const discarded = {...page,label:'p64',goto:vi.fn(),evaluate:vi.fn(async()=>{
    throw Object.assign(new Error('sleeping'),{code:'EGO_PAGE_EVALUATION_TIMED_OUT'})
  })}
  const tab = {label:'p64',targetId:'target-64',openedBy:'agent',title:'💤 Gemini',url:page.url(),page:discarded}
  task.tabs=async()=>[tab]
  discarded.goto.mockImplementation(async()=>{
    task.tabs=async()=>[other]
    throw new Error('Session with given id not found')
  })
  return {dom,page,task,req,tab,other,discarded}
}

it('resumes after Gemini recorded completed tool approvals as extra user-query rows',async()=>{
  const {dom,task,open}=fixture()
  const args=await open()
  await drive(task,{...args,op:'prepare'})
  const sent=await drive(task,{...args,op:'send'})
  dom.permissionRows=['Always allow','始终允许','允许一次']
  dom.users.push(...dom.permissionRows)
  const req={...args,...sent,boundMode:'task'}
  await expect(drive(task,{...req,op:'inspect'})).resolves.toMatchObject({approval:false,settled:true})
  dom.approval=true
  await expect(drive(task,{...req,op:'open'})).rejects.toThrow('PAGE_APPROVAL')
  dom.approval=false
  await expect(drive(task,{...req,op:'open'})).resolves.toMatchObject({queries:1})
  expect(dom.sends).toBe(1)
})

it.each(['Always allow','普通消息'])('never skips an actual user follow-up %s without a matching native confirmation card',async followup=>{
  const {dom,task,open}=fixture()
  const args=await open()
  await drive(task,{...args,op:'prepare'})
  const sent=await drive(task,{...args,op:'send'})
  dom.permissionRows=['始终允许']
  dom.users.push('始终允许',followup)
  await expect(drive(task,{...args,...sent,boundMode:'task',op:'open'})).rejects.toThrow('PAGE_MISMATCH')
  expect(dom.sends).toBe(1)
})

it('resumes a confirmed Task chat whose sleeping Page.url times out, without replaying the wake',async()=>{
  const {task,dom,discarded,req,tab,other} = await discardedConversation()
  const timeout=Object.assign(new Error('page.url'),{code:'EGO_PAGE_EVALUATION_TIMED_OUT'})
  discarded.url=()=>{throw timeout}
  const opened=await drive(task,{...req,op:'open',archived:false,preferences,boundMode:'task',page:tab.label})
  expect(opened).toMatchObject({label:other.label,mode:'task',queries:1})
  expect(discarded.goto).toHaveBeenCalledOnce()
  expect(dom.closed).toBe(false)
  expect(dom.sends).toBe(1)
})

it.each(['unconfirmed','foreign','no stable target','user control','wrong latest query','draft','account switch'])(
  'prevents a new send on a discarded Task chat with %s',async kind=>{
    const {task,dom,discarded,req,tab,other} = await discardedConversation()
    discarded.url=()=>{throw Object.assign(new Error('sleeping'),{code:'EGO_PAGE_EVALUATION_TIMED_OUT'})}
    const open={...req,op:'open',archived:false,preferences,boundMode:'task',page:tab.label}
    if (kind==='unconfirmed') delete open.queryHash
    if (kind==='foreign') tab.openedBy='unknown'
    if (kind==='no stable target') tab.targetId=''
    if (kind==='user control') task.ownership='user'
    discarded.goto.mockImplementation(async()=>{
      task.tabs=async()=>[other]
      if (kind==='wrong latest query') dom.users[0]+=' changed'
      if (kind==='draft') dom.draft='keep'
      if (kind==='account switch') dom.account='other@example.test'
    })
    await expect(drive(task,open)).rejects.toThrow()
    if (['unconfirmed','foreign','no stable target','user control'].includes(kind)) expect(discarded.goto).not.toHaveBeenCalled()
    expect(dom.sends).toBe(1)
    expect(dom.closed).toBe(false)
  })

it('reacquires an archived discarded chat after goto invalidates its old Ego handle',async()=>{
  const {task,dom,discarded,req,tab} = await discardedConversation()
  await expect(drive(task,req)).resolves.toMatchObject({closed:true})
  expect(discarded.goto.mock.calls[0][0]).toBe(tab.url)
  expect(discarded.goto).toHaveBeenCalledTimes(1)
  expect(dom.sends).toBe(1)
  expect(dom.closed).toBe(true)
})

it.each(['inspect','eviction','same label','ordinary title','ambiguous sleep','uncertain target','unknown owner','home','login','duplicate','uncertain error','no prior page','missing account'])(
  'does not revive an archived candidate with %s',async kind=>{
    const {dom,task,req,tab,discarded} = await discardedConversation()
    if (kind==='inspect') req.op='inspect'
    if (kind==='eviction') req.archived=false
    if (kind==='same label') req.page=tab.label
    if (kind==='no prior page') req.page=undefined
    if (kind==='missing account') req.account=undefined
    if (kind==='ordinary title') tab.title='User note about sleeping 💤'
    if (kind==='ambiguous sleep') tab.title=''
    if (kind==='uncertain target') tab.targetId=''
    if (kind==='unknown owner') tab.openedBy='unknown'
    if (kind==='home') tab.url=origin+'/app'
    if (kind==='login') tab.url='https://accounts.google.com/signin'
    if (kind==='duplicate') task.tabs=async()=>[tab,{...tab,label:'p80'}]
    if (kind==='uncertain error') discarded.evaluate.mockRejectedValueOnce(new Error('Timeout'))
    await drive(task,req).catch(()=>{})
    expect(discarded.goto).not.toHaveBeenCalled()
    expect(dom.closed).toBe(false)
    expect(dom.sends).toBe(1)
  })

it.each(['changed account','draft','approval','busy','stale response','wrong last wake','changed receipt',
  'duplicate chat','human takeover','different chat','unknown owner','login redirect','captcha'])(
  'after archival wake retains pages with %s',async kind=>{
    const {dom,task,req,other,discarded} = await discardedConversation()
    discarded.goto.mockImplementation(async()=>{
      task.tabs=async()=>[other]
      if (kind==='changed account') dom.account='changed@example.test'
      if (kind==='draft') dom.draft='private unsent text'
      if (kind==='approval') dom.approval=true
      if (kind==='busy') dom.busy=true
      if (kind==='stale response') dom.staleResponse=true
      if (kind==='wrong last wake') dom.users[0]+=' stale'
      if (kind==='changed receipt') dom.users.unshift('another message')
      if (kind==='duplicate chat') task.tabs=async()=>[other,{...other,label:'p95'}]
      if (kind==='human takeover') task.ownership='user'
      if (kind==='different chat') other.url=origin+'/app/other'
      if (kind==='unknown owner') other.openedBy='user'
      if (kind==='login redirect') other.url='https://accounts.google.com/signin'
      if (kind==='captcha') dom.captcha=true
    })
    await expect(drive(task,req)).rejects.toThrow()
    expect(discarded.goto).toHaveBeenCalledOnce()
    expect(dom.closed).toBe(false)
    expect(dom.sends).toBe(1)
  })

it('an accessible draft on a sleep-prefixed relabelled page prevents navigation',async()=>{
  const {dom,page,task,req,tab,discarded}=await discardedConversation()
  dom.draft='do not replace this'
  task.tabs=async()=>[{...tab,page:{...page,label:tab.label}}]
  await expect(drive(task,req)).rejects.toThrow('PAGE_DRAFT')
  expect(discarded.goto).not.toHaveBeenCalled()
  expect(dom.closed).toBe(false)
})

it('probes only space ownership without binding the space or waking sleeping pages',async()=>{
  const {driveInSpace}=await import('../scripts/ego-worker.mjs' as string)
  const list=vi.fn(async()=>[{id:31,ownership:'agent',title:'💤'}])
  const bind=vi.fn()
  expect(await driveInSpace(31,{op:'space'},list,bind)).toEqual({owned:true})
  expect(list).toHaveBeenCalledOnce()
  expect(bind).not.toHaveBeenCalled()
})

it.each(['missing','user','unassigned','agentDelegatedToUser'])('stops before binding a %s space',async owner=>{
  const {driveInSpace}=await import('../scripts/ego-worker.mjs' as string)
  const list=vi.fn(async()=>[{id:99,ownership:'agent'},...(owner==='missing'?[]:[{id:31,ownership:owner}])])
  const bind=vi.fn()
  for (const op of ['space','account','open','send']) {
    await expect(driveInSpace(31,{op},list,bind)).rejects.toMatchObject({
      code:owner==='missing'?'EGO_SPACE_MISSING':'EGO_SPACE_NOT_OWNED',phase:'ownership',
    })
  }
  expect(bind).not.toHaveBeenCalled()
})

it('classifies loss between the ownership probe and bind without a second acquisition',async()=>{
  const {driveInSpace}=await import('../scripts/ego-worker.mjs' as string)
  const list=vi.fn(async()=>[] as object[]).mockResolvedValueOnce([{id:31,ownership:'agent'}])
  const bind=vi.fn(async()=>{ throw Error('private CLI details') })
  await expect(driveInSpace(31,{op:'open'},list,bind)).rejects.toMatchObject({code:'EGO_SPACE_MISSING'})
  expect(bind).toHaveBeenCalledOnce()
})

it.each([
  new Error('Protocol error (Runtime.callFunctionOn): Session with given id not found.'),
  new Error('Protocol error (Runtime.evaluate): Target closed'),
  Object.assign(new Error('discarded'),{code:'EGO_PAGE_DISCARDED'}),
  Object.assign(new Error('lost connection'),{code:'EGO_PAGE_UNRESPONSIVE'}),
  Object.assign(new Error('timed out'),{code:'EGO_PAGE_EVALUATION_TIMED_OUT'}),
])('keeps the confirmed native job alive when a stale CDP handle is replaced by its sleeping chat (%s)',async error=>{
  const {dom,task,req,discarded,tab}=await discardedConversation()
  const stale={...discarded,label:req.page,evaluate:vi.fn(async()=>{throw error})}
  const first={...tab,label:req.page,title:'Gemini',targetId:'active',page:stale}
  const list=vi.fn(async()=>[tab]).mockResolvedValueOnce([first])
  task.tabs=list
  expect(await drive(task,{...req,op:'inspect'})).toEqual({suspended:true})
  expect(list).toHaveBeenCalledTimes(2)
  expect(discarded.goto).not.toHaveBeenCalled()
  expect(discarded.evaluate).not.toHaveBeenCalled()
  expect(dom.sends).toBe(1)
  expect(dom.closed).toBe(false)
})

it.each(['old URL','selector','inventory','new label again','final inventory'])(
  'suspends only the verified relabelled chat when the stale handle fails at %s',async point=>{
    const {dom,task,req,tab,discarded,other,page} = await discardedConversation()
    const lost=Object.assign(new Error('Protocol error: Session with given id not found.'),{code:'EGO_CDP_ERROR'})
    other.title='💤 Gemini'
    if (point==='inventory') task.tabs=vi.fn(async()=>[tab]).mockRejectedValueOnce(lost)
    if (point==='old URL') task.tabs=async()=>[{...tab,page:{...discarded,url:()=>{throw lost}}}]
    if (point==='selector') discarded.waitForSelector.mockRejectedValueOnce(lost)
    if (point==='new label again') discarded.evaluate.mockImplementationOnce(async()=>{task.tabs=async()=>[other];throw lost})
    if (point==='final inventory') {
      // The just-verified p64 is discarded when checking its unique ownership.
      task.tabs=vi.fn(async()=>[other]).mockResolvedValueOnce([{...tab,title:'Gemini',page:{...page,label:'p64'}}])
    }
    await expect(drive(task,{...req,op:'inspect'})).resolves.toEqual({suspended:true})
    expect(discarded.goto).not.toHaveBeenCalled()
    expect(dom.sends).toBe(1)
    expect(dom.closed).toBe(false)
  })

it.each(['missing','chat mismatch','duplicate','reused old label','unmanaged','anchor','not sleeping','wrong origin',
  'unidentified','user space','login','wrong account','draft','uncertain'])(
  'does not convert %s into suspended just because a renderer failed',async kind=>{
    const {task,req,discarded,tab,other} = await discardedConversation()
    other.title='💤 Gemini'
    discarded.evaluate.mockImplementationOnce(async()=>{
      task.tabs=async()=>[other]
      if(kind==='missing') task.tabs=async()=>[]
      if(kind==='duplicate') task.tabs=async()=>[tab,other]
      if(kind==='reused old label') task.tabs=async()=>[other,{...tab,label:req.page,url:origin+'/app/different'}]
      if(kind==='chat mismatch') other.url=origin+'/app/different'
      if(kind==='unmanaged') other.openedBy='user'
      if(kind==='anchor') other.label='p1'
      if(kind==='not sleeping') other.title='ordinary chat'
      if(kind==='wrong origin') other.url='https://example.test/app/'+req.chatId
      if(kind==='unidentified') other.url=origin+'/app'
      if(kind==='user space') task.ownership='user'
      if(kind==='login') other.url='https://accounts.google.com/'
      if(kind==='wrong account') throw Object.assign(new Error('Target closed'),{code:'PAGE_MISMATCH'})
      if(kind==='draft') throw Object.assign(new Error('Target closed'),{code:'PAGE_DRAFT'})
      if(kind==='uncertain') throw new Error('unrelated DOM exception')
      throw new Error('Target closed')
    })
    await expect(drive(task,{...req,op:'inspect'})).rejects.toThrow()
    expect(discarded.goto).not.toHaveBeenCalled()
  })

it('retains ordinary same-label delayed inspection semantics without labelling it a chat mismatch',async()=>{
  const {dom,task,req,tab,discarded}=await discardedConversation()
  task.tabs=async()=>[{...tab,title:'Gemini',label:req.page,page:{...discarded,label:req.page}}]
  await expect(drive(task,{...req,op:'inspect'})).rejects.toMatchObject({code:'EGO_PAGE_EVALUATION_TIMED_OUT'})
  expect(dom.sends).toBe(1)
  expect(discarded.goto).not.toHaveBeenCalled()
})

it('rechecks fresh inventory after an inspection-only binding lost its handle',async()=>{
  const {driveInSpace}=await import('../scripts/ego-worker.mjs' as string)
  const {task,dom,req,discarded}=await discardedConversation()
  const list=vi.fn(async()=>[{id:31,ownership:'agent'}])
  const bind=vi.fn(async()=>({...task,spaceId:31})).mockRejectedValueOnce(new Error('Target closed'))
  expect(await driveInSpace(31,{...req,op:'inspect'},list,bind)).toEqual({suspended:true})
  expect(discarded.goto).not.toHaveBeenCalled()
  expect(discarded.evaluate).not.toHaveBeenCalled()
  expect(dom.sends).toBe(1)
})

it('keeps the confirmed bridge lease until the VM ends the job after a discarded-handle race',async()=>{
  const {createEgoPort}=await import('../scripts/ego-host.mjs' as string)
  const {dom,task,page}=fixture()
  const trace=vi.fn()
  const port=createEgoPort({space:'5',account,anchor:'p1',drive:(args:unknown)=>drive(task,args),event:trace})
  let checked=false
  const bridge={
    arm:vi.fn(async()=>({})),
    confirm:vi.fn(async()=>{
      const replacement={...page,label:'p6',evaluate:()=>{throw new Error('Target closed')}}
      const tab={label:'p6',title:'💤 Gemini',targetId:'discarded',openedBy:'agent',url:page.url(),page:replacement}
      task.tabs=async()=>[tab]
    }),
    active:vi.fn(async(_job:BridgeJob,_page:string,chat?:string)=>{
      if (!chat) return true
      if (checked) return false
      checked=true
      return true
    }),
    fail:vi.fn(async()=>{}),
  }
  const job:BridgeJob={
    stage_id:'stage',binding_id:'binding',delegation_id:'delegation',role:'developer',appMention,
    preferences:{...preferences,mode:'task',model:'neon'},deadline:Date.now()+60_000,turn_id:ticket,
  }
  await runGeminiHost({job,port,bridge,trace})
  expect(bridge.confirm).toHaveBeenCalledOnce()
  expect(bridge.fail).not.toHaveBeenCalled()
  expect(trace.mock.calls.map(([x])=>x.event)).toEqual(expect.arrayContaining(['confirmed','page-suspended','inactive']))
  expect(dom.sends).toBe(1)
  expect(dom.closed).toBe(false)
  expect(page.goto).toHaveBeenCalledTimes(1)
})

it('resolves a named, pinned Ego home after the numeric space changes without claiming a foreign tab', async () => {
  const { driveInSpace } = await import('../scripts/ego-worker.mjs' as string)
  const { task, page, dom } = fixture()
  const name = 'gemux dedicated'
  const request = { op:'home', name, account }
  let entries = [{name,id:151,ownership:'agent'}]
  const find = () => entries
  const bind = vi.fn(async () => ({...task, name,spaceId:151}))
  await expect(driveInSpace(0,request,find,bind)).resolves.toMatchObject({space:151,anchor:'p2'})
  expect(bind).toHaveBeenCalledWith(151)
  expect(page.goto).not.toHaveBeenCalled()
  entries = [{name,id:151,ownership:'user'}]
  await expect(driveInSpace(0,request,find,bind)).rejects.toMatchObject({code:'EGO_SPACE_NOT_OWNED'})
  expect(bind).toHaveBeenCalledTimes(1)
  entries = [{name,id:151,ownership:'agent'}]
  dom.account = 'somebody-else@example.test'
  await expect(driveInSpace(0,request,find,bind)).rejects.toMatchObject({code:'PAGE_MISMATCH'})
  dom.account = 'owner@example.test'
  dom.draft = 'leave this alone'
  await expect(driveInSpace(0,request,find,bind)).rejects.toMatchObject({code:'PAGE_DRAFT'})
  expect(dom.sends).toBe(0)
  expect(dom.closed).toBe(false)
})

it('wakes a discarded, double-checked dedicated home without evaluating its discarded renderer',async()=>{
  const { driveInSpace } = await import('../scripts/ego-worker.mjs' as string)
  const {task,page} = fixture()
  const name='Ego service'
  const req={op:'home',name,account}
  const entries=()=>[{id:17,name,ownership:'agent'}]
  let asleep=true
  const url=origin+'/app'
  const sleepingPage={...page,url:async()=>{
    if (asleep) throw Object.assign(Error('discarded'),{code:'EGO_PAGE_EVALUATION_TIMED_OUT'})
    return url
  },goto:vi.fn(async()=>{asleep=false})}
  const bind=async()=>({...task,name,spaceId:17,tabs:async()=>[{
    label:'p2',url,title:asleep?'💤 Gemini':'Gemini',openedBy:'agent',targetId:'home-tab',page:sleepingPage,
  }]})
  await expect(driveInSpace(0,req,entries,bind)).resolves.toMatchObject({anchor:'p2'})
  expect(sleepingPage.goto).toHaveBeenCalledOnce()
})

it('keeps a confirmed job on the pinned sleeping chat when Ego reports the exact history selector timeout',async()=>{
  const {task,dom,req,discarded}=await discardedConversation()
  const timeout=new Error('page.waitForSelector timed out after 2500ms: user-query .query-text-line')
  discarded.waitForSelector.mockRejectedValueOnce(timeout)
  await expect(drive(task,{...req,op:'inspect'})).resolves.toEqual({suspended:true})
  expect(discarded.goto).not.toHaveBeenCalled()
  expect(dom.sends).toBe(1)
  discarded.waitForSelector.mockRejectedValueOnce(timeout)
  await expect(drive(task,req)).resolves.toEqual({closed:true})
  expect(dom.sends).toBe(1)
})

it('closes an archived relabelled chat after a renderer URL timeout only after verifying the wake again',async()=>{
  const {task,dom,req,discarded} = await discardedConversation()
  discarded.url=()=>{ throw Object.assign(new Error('no renderer'),{code:'EGO_PAGE_EVALUATION_TIMED_OUT'}) }
  await expect(drive(task,req)).resolves.toEqual({closed:true})
  expect(dom.sends).toBe(1)
  expect(discarded.goto).toHaveBeenCalledOnce()
})

it.each(['Neon\n高','Neon\nHigh','Neon\n高\nother'])('does not accept a tiered label %s as Neon',async label=>{
  const {dom,open}=fixture()
  dom.model=label
  dom.models=[]
  await expect(open()).rejects.toThrow('MODEL_UNAVAILABLE')
  expect(dom.sends).toBe(0)
})

it.each([{mode:'chat'},{thinking:'high'},{thinking:'default'},{allow_chat_fallback:true},{allow_chat_fallback:false}])(
  'rejects retired preferences %o before page access and on a forged send',async field=>{
    const {task,target,page,dom,open}=fixture()
    const invalid={...preferences,...field}
    await expect(drive(task,{...target,op:'open',preferences:invalid})).rejects.toThrow('MODEL_UNAVAILABLE')
    expect(page.goto).not.toHaveBeenCalled()
    const args=await open()
    await drive(task,{...args,op:'prepare'})
    await expect(drive(task,{...args,op:'send',preferences:invalid})).rejects.toThrow('MODEL_UNAVAILABLE')
    expect(dom.sends).toBe(0)
  })

it.each(['mode','model','boundMode'])('refuses a forged %s from a compromised worker caller before exposing a ticket',async kind=>{
  const {task,dom,open}=fixture()
  const args=await open()
  if (kind==='mode') { args.mode='chat';dom.mode='对话' }
  if (kind==='model') dom.model=args.model='Auto'
  if (kind==='boundMode') args.boundMode='chat'
  await expect(drive(task,{...args,op:'prepare'})).rejects.toThrow('MODEL_UNAVAILABLE')
  expect(dom.draft).not.toContain(ticket)
  expect(dom.sends).toBe(0)
})
