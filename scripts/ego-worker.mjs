// Executed inside Ego's Node runtime. No bridge credentials, local paths or
// model responses enter the page protocol. Only the intended wake is submitted.
import { createHash } from 'node:crypto'
const sha = text => createHash('sha256').update(text).digest('hex')
const fail = (code,phase,label) => { throw Object.assign(new Error(code), {code,phase,label}) }
async function stage(phase,action) {
  try { return await action() }
  catch (e) { fail(e?.code ?? 'BROWSER_OPERATION',e?.phase ?? phase,e?.label) }
}
const origin = 'https://gemini.google.com'
const editor = 'div.ql-editor[contenteditable="true"]'
const accountLink = 'a[aria-label*="Google"][aria-label*="@"][href^="https://accounts.google.com/"]'
const modelButton = 'button[data-test-id="bard-mode-menu-button"]'
const modelNames = {auto:['自动','Auto'], neon:['Neon'], hydrogen:['Hydrogen'], carbon:['Carbon']}

// The daemon has already resolved the model. Neither the CLI nor its
// short-lived worker may widen that choice or reinterpret a retired mode.
export function taskModelLabels(preferences,boundMode) {
  if (!preferences || preferences.mode!=='task' || (boundMode!==undefined && boundMode!=='task') ||
      typeof preferences.model!=='string' || !Object.hasOwn(modelNames,preferences.model) ||
      Object.keys(preferences).some(k=>k!=='mode' && k!=='model')) fail('MODEL_UNAVAILABLE','preferences')
  return modelNames[preferences.model]
}

function checkRedirect(url,label) {
  if (!URL.canParse(url)) return
  const {hostname,pathname}=new URL(url)
  if (hostname==='accounts.google.com') fail('PAGE_LOGIN','account',label)
  if (['www.google.com','google.com'].includes(hostname) && /^\/sorry(?:\/|$)/.test(pathname)) {
    fail('PAGE_UNUSUAL_TRAFFIC','account',label)
  }
  if (['www.google.com','www.recaptcha.net'].includes(hostname) && /^\/recaptcha(?:\/|$)/.test(pathname)) {
    fail('PAGE_CAPTCHA','account',label)
  }
}

async function checkedTabs(task) {
  const tabs=await task.tabs()
  for (const tab of tabs) checkRedirect(tab.url,tab.label)
  return tabs
}

function conversation(url) {
  if (!URL.canParse(url)) return
  const u = new URL(url)
  return u.origin === origin && /^\/(?:u\/\d+\/)?app\/([a-zA-Z0-9_-]{1,128})\/?$/.exec(u.pathname)?.[1]
}
const sleeping = tab => tab.title==='' || /💤|休眠|睡眠|sleeping|discarded/i.test(tab.title)
function sleepingHome(tab,anchor) {
  if (!tab.label || tab.label===anchor || tab.openedBy!=='agent' || !sleeping(tab) || !URL.canParse(tab.url)) return false
  const u=new URL(tab.url)
  return u.origin===origin && /^\/(?:u\/\d+\/)?app\/?$/.test(u.pathname)
}

// Serialized into the page. Re-read the account after the asynchronous digest.
// No awaits or selector retargeting between final validation and insert/click.
async function observe({ action, editor, accountLink, modelButton, appMention, expected, intent }) {
  const visible = e => !!(e?.offsetWidth && e?.offsetHeight) && getComputedStyle(e).visibility === 'visible'
  const all = (s, root=document) => [...root.querySelectorAll(s)].filter(visible)
  const one = (s, root) => { const items = all(s,root); return items.length === 1 ? items[0] : undefined }
  const error = error => ({error})
  if (all('#captcha-form,iframe[src*="/recaptcha/api2/bframe"],iframe[src*="/recaptcha/enterprise/bframe"]').length) {
    return error('PAGE_CAPTCHA')
  }
  const owner = () => {
    if (all('a,button').some(e => /^(登录|Sign in)$/i.test(e.innerText.trim()))) return
    // Gemini may render several controls for the same signed-in account.
    const emails = new Set(all(accountLink).map(e =>
      e.getAttribute('aria-label')?.match(/[\w.+-]+@[\w.-]+/i)?.[0].toLowerCase()))
    if (emails.size === 1) return emails.values().next().value
  }
  const email = owner()
  if (!email) return error('PAGE_LOGIN')
  const hash = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(email))
  const account = [...new Uint8Array(hash)].map(b=>b.toString(16).padStart(2,'0')).join('')
  const route = /^\/(?:u\/\d+\/)?app(?:\/([a-zA-Z0-9_-]{1,128}))?\/?$/.exec(location.pathname)
  if (!route || location.origin !== 'https://gemini.google.com' || owner() !== email) return error('PAGE_MISMATCH')
  if (action === 'account') return {account}
  const chatId = route[1]
  const fresh = action === 'receipt' && !expected.chatId
  if (account !== expected.account) return {error:'PAGE_MISMATCH',accountMismatch:true}
  if (fresh ? !chatId : chatId !== expected.chatId) return error('PAGE_MISMATCH')
  const box = one(editor)
  const buttons = all('button')
  const permission = /^(始终允许|一律允许|仅允许一次|允许一次|Always allow|Allow once)$/i
  const approval = all('[role="dialog"],[role="alertdialog"]').length > 0 || buttons.some(button =>
    !button.disabled && button.getAttribute('aria-disabled')!=='true' && permission.test(button.innerText.trim()))
  const busy = all('button[aria-label^="停止"],button[aria-label^="Stop"]').length > 0
  const app = appMention.slice(1).toLowerCase()
  const isApp = s => s.replace(/^@/,'').toLowerCase() === app
  const normalize = s => s.replace(/\u00a0/g,' ').replace(/^[\u200b\ufeff\s]+|[\u200b\ufeff\s]+$/g,'')
  const withoutChip = s => {
    const end = app.length + (s.startsWith('@') ? 1 : 0)
    return isApp(s.slice(0,end)) && /^[\u200b\ufeff \n]/.test(s.slice(end))
      ? s.slice(end).replace(/^[\u200b\ufeff \n]+/,'') : s
  }
  const chips = box ? [...box.querySelectorAll('span.inline-chip [contenteditable=false]')] : []
  const chip = chips.length === 1 && isApp(normalize(chips[0].innerText))
  const draft = normalize(box?.innerText ?? '')
  const selected = all('button[aria-pressed=true]').map(b=>b.innerText.trim()).filter(s=>/^(任务|Task|对话|Chat)$/.test(s))
  if (selected.length > 1) return error('MODEL_UNAVAILABLE')
  // Gemini may hide the chooser inside a conversation. Only an existing
  // confirmed Task binding can supply the missing mode.
  const task = selected.length ? /^(任务|Task)$/.test(selected[0]) : chatId && expected.boundMode==='task'
  const mode = task ? 'task' : undefined
  const model = one(modelButton)?.innerText.trim()
  // Gemini repeats the prompt in an accessibility heading. Only the actual
  // query lines constitute the submitted message, including on earlier turns.
  const body = user => [...user.querySelectorAll('.query-text-line')].map(n=>n.innerText).join('\n')
  // Gemini records an approval click as another user-query after its native
  // card. Count the wake once. A typed reply alone is never proof of approval.
  const rows = [...document.querySelectorAll('user-query,model-response')]
  const history = rows.filter(row=>row.tagName==='USER-QUERY')
  const users = history.filter((user,index)=>{
    if (!index) return true
    const label=normalize(body(user))
    if (!permission.test(label)) return true
    const previous=rows[rows.indexOf(user)-1]
    if (previous?.tagName!=='MODEL-RESPONSE') return true
    const choices=previous.querySelectorAll('remy-confirmation-card-v2 button')
    return ![...choices].some(b=>b.disabled && b.getAttribute('aria-disabled')==='true' &&
      normalize(b.innerText)===label)
  })
  const queries = users.length
  const last = users.at(-1)
  const query = last ? withoutChip(normalize(body(last))) : ''
  const ticket = query.match(/turn_[0-9a-f]{32}/)?.[0]
  const unique = !!ticket && users.reduce((n,u)=>n + body(u).split(ticket).length - 1,0) === 1
  const files = all('button[aria-label^="close "],button[aria-label^="移除文件 "],button[aria-label^="Remove file "]')
    .map(b=>b.getAttribute('aria-label').replace(/^(close|移除文件|Remove file) /,''))
  const uploading = all('input-area-v2 [role="progressbar"],input-area-v2 [aria-busy=true]').length > 0
  const dirty = !!(draft || chips.length || files.length || uploading)
  if (action === 'home') {
    if (chatId || queries || busy || approval || !box) return error('PAGE_NOT_READY')
    if (dirty) return error('PAGE_DRAFT')
    return {account}
  }
  if (action === 'receipt' || action === 'inspect' || action === 'close') {
    if (action === 'receipt' && selected.length && !task) return error('MODEL_UNAVAILABLE')
    const names = expected.names ?? []
    const attached = last ? all('button[aria-label]',last).map(b=>b.getAttribute('aria-label'))
      .filter(label=>names.includes(label) || /\.[a-z0-9]{1,16}$/i.test(label)) : []
    if (!unique || names.length!==attached.length || !names.every(n=>attached.filter(a=>a===n).length===1)) {
      return error('PAGE_MISMATCH')
    }
    if (dirty) return error('PAGE_DRAFT')
    if (action === 'close' || action === 'inspect') {
      const response = [...document.querySelectorAll('model-response')].at(-1)
      const settled = !!box && !busy && !approval && !!response &&
        (history.at(-1).compareDocumentPosition(response) & Node.DOCUMENT_POSITION_FOLLOWING) &&
        all('button[aria-label]',response).some(button =>
        /^(答得好|答得不好|Good response|Bad response)$/i.test(button.getAttribute('aria-label')))
      if (action === 'close' && !settled) return error('PAGE_NOT_READY')
      if (action === 'inspect') return {chatId,queries,query,approval,settled}
    }
    return {chatId,queries,query,approval}
  }
  if (approval) return error('PAGE_APPROVAL')
  if (!box || busy || (!chatId && queries) || (chatId && !queries)) return error('PAGE_NOT_READY')
  if (action === 'empty') {
    const reuse = expected.fresh && !chatId && !queries && chip && isApp(draft) && !uploading && !files.length
    if (dirty && !reuse) return error('PAGE_DRAFT')
    return {mode,model,queries,reuse}
  }
  if (mode !== expected.mode || model !== expected.model) return error('MODEL_UNAVAILABLE')
  if (queries !== expected.queries) return error('PAGE_MISMATCH')
  if (action === 'choose') {
    if (draft.toLowerCase() !== '@'+app.split(' ')[0] || chips.length || files.length || uploading) return error('PAGE_DRAFT')
    const options = all('[role="menuitem"],[role="option"]').filter(b=>isApp(b.innerText.trim()))
    if (options.length !== 1 || options[0].disabled || options[0].getAttribute('aria-disabled') === 'true' ||
        !isApp(options[0].getAttribute('aria-label') ?? options[0].innerText.trim())) return error('PAGE_NOT_READY')
    options[0].click()
    return {}
  }
  if (!chip || uploading) return error('PAGE_MISMATCH')
  if (action === 'selected' || action === 'prepare') {
    if (files.length || !isApp(draft) || !box.contains(document.activeElement)) return error('PAGE_DRAFT')
    if (action === 'selected') return {}
    const caret = document.getSelection()
    if (!caret?.isCollapsed || caret.rangeCount!==1 || !box.contains(caret.anchorNode) ||
        Date.now() >= intent.deadline || users.some(u=>body(u).includes(intent.ticket))) return error('PAGE_MISMATCH')
    // Quill's native input path, with the caret already at the end of the selected mention.
    if (!document.execCommand('insertText',false,' '+intent.text)) return error('PAGE_NOT_READY')
    return {}
  }
  if (withoutChip(draft) !== intent.text || Date.now() >= intent.deadline) return error('PAGE_MISMATCH')
  if (action === 'upload') {
    const inputs = [...document.querySelectorAll('input[type=file]')].filter(e=>
      !e.disabled && (e.multiple || intent.files.length===1) && (!e.accept || e.accept.split(',').some(t=>
        ['.txt','text/plain','text/*','*/*'].includes(t.trim().toLowerCase()))))
    if (files.length || inputs.length !== 1) return error('ATTACHMENT_FORBIDDEN')
    const transfer = new DataTransfer()
    for (const item of intent.files) {
      const data = Uint8Array.from(atob(item.base64),c=>c.charCodeAt(0))
      transfer.items.add(new File([data],item.name,{type:'text/plain'}))
    }
    inputs[0].files = transfer.files
    inputs[0].dispatchEvent(new Event('change',{bubbles:true}))
    return {}
  }
  const names = expected.names ?? []
  const pending = [...files]
  for (const name of names) {
    const i = pending.findIndex(f=>f===name || f===name.replace(/\.[^.]+$/,''))
    if (i === -1) return error('ATTACHMENT_CHANGED')
    pending.splice(i,1)
  }
  if (pending.length) return error('ATTACHMENT_CHANGED')
  const send = one('button[aria-label="发送"],button[aria-label="Send"],button[aria-label="Send message"]')
  if (action !== 'send' || !send || send.disabled || send.getAttribute('aria-disabled') === 'true') return error('PAGE_NOT_READY')
  send.click()
  return {}
}

async function check(page, req, action, files) {
  const url = new URL(await page.url())
  checkRedirect(url.href,page.label)
  if (url.origin !== origin) fail('PAGE_LOGIN')
  const { account, chatId, boundMode, appMention, queries, mode, model, names, text, deadline } = req
  if (action!=='account' && action!=='receipt' && conversation(url.href)!==chatId) fail('PAGE_MISMATCH')
  const intent = ['prepare','upload','send'].includes(action) ? {
    text, deadline, ticket:text.match(/turn_[0-9a-f]{32}/)?.[0], files,
  } : undefined
  const state = await page.evaluate(observe, {
    action, editor, accountLink, modelButton, appMention,
    expected:{account,chatId,boundMode,queries,mode,model,names,fresh:req.fresh}, intent,
  })
  if (state.error) fail(state.error,state.accountMismatch?'account':action,page.label)
  if (state.query !== undefined) {
    const queryHash = sha(state.query)
    const expected = action === 'receipt' ? sha(text) : req.queryHash
    const count = action === 'receipt' ? queries + 1 : req.receipt
    // A reloaded history can initially contain fewer old messages. The
    // complete, unique last wake is mandatory even after a label change.
    if ((state.queries !== count && !req.restored) || queryHash !== expected) fail('PAGE_MISMATCH',action)
    return {chatId:state.chatId,receipt:state.queries,queryHash,approval:state.approval,
      ...(state.settled && {settled:true})}
  }
  return state
}

async function chooseTask(page) {
  const names = ['任务','Task']
  if (!await page.evaluate(names=>{
    const hits = [...document.querySelectorAll('button[aria-pressed]')].filter(e=>e.offsetWidth&&names.includes(e.innerText.trim()))
    if (hits.length!==1 || hits[0].disabled) return false
    hits[0].click()
    return true
  },names)) fail('MODEL_UNAVAILABLE')
  await page.waitForFunction(names=>[...document.querySelectorAll('button[aria-pressed=true]')].some(
    b=>b.offsetWidth&&names.includes(b.innerText.trim())),names,{timeout:7000})
}

async function selectPreferences(page,req,requested) {
  let state = await check(page,req,'empty')
  if (state.mode !== 'task') {
    if (req.chatId) fail('MODEL_UNAVAILABLE')
    await chooseTask(page)
    state = await check(page,req,'empty')
    if (state.mode!=='task') fail('MODEL_UNAVAILABLE')
  }
  if (!requested.includes(state.model)) {
    await page.click(modelButton,{label:'查看可用模型'})
    await page.waitForFunction(()=>[...document.querySelectorAll('[role=menuitemradio]')].some(e=>e.offsetWidth),
      undefined,{timeout:6000})
    const labels=await page.evaluate(()=>[...document.querySelectorAll('[role=menuitemradio]')].filter(e=>
      e.offsetWidth && !e.disabled && e.getAttribute('aria-disabled')!=='true').map(e=>{
        const label=e.innerText.trim().replace(/^check\s+/i,'')
        return /(?:^|\s)(Neon|Hydrogen|Carbon)$/.exec(label)?.[1] ?? /^(自动|Auto)(?:\s|$)/.exec(label)?.[1]
      }))
    const options=labels.filter(s=>requested.includes(s))
    if (options.length!==1) fail('MODEL_UNAVAILABLE')
    const [name]=options
    await page.click('loc=role:menuitemradio[name*="'+name+'"]',{label:'选择委派模型'})
    await page.waitForFunction(({modelButton,name})=>document.querySelector(modelButton)?.innerText.trim()===name,
      {modelButton,name},{timeout:7000})
  }
  const before = await check(page,req,'empty')
  if (before.mode !== 'task' || !requested.includes(before.model)) fail('MODEL_UNAVAILABLE')
  return before
}

async function selectApp(page,req) {
  await page.focus(editor)
  // Gemini sometimes synchronizes an app-only draft into a fresh tab. It
  // already contains the selected chip. Never clear or append to another draft.
  if (req.reuse) {
    await page.keyboard.press('End')
    await check(page,req,'selected')
    return
  }
  await page.keyboard.insertText('@')
  await page.waitForFunction(()=>[...document.querySelectorAll('[role=menuitem],[role=option]')].some(e=>e.offsetWidth),
    undefined,{timeout:6000})
  // Search by the first word. Only the unique full display name can be selected.
  await page.keyboard.insertText(req.appMention.slice(1).split(' ')[0].toLowerCase())
  await page.waitForFunction(name=>[...document.querySelectorAll('[role=menuitem],[role=option]')].some(
    e=>e.offsetWidth&&e.innerText.trim().replace(/^@/,'').toLowerCase()===name), req.appMention.slice(1).toLowerCase(),{timeout:6000})
  await check(page,req,'choose')
  await page.waitForSelector(editor+' span.inline-chip [contenteditable=false]',{state:'attached',timeout:6000})
  await check(page,req,'selected')
}

function owned(task,p,tabs) {
  if (task.ownership !== 'agent') fail('PAGE_APPROVAL')
  if (!p || !/^p\d+$/.test(p.label) || (p.openedBy!==undefined && p.openedBy!=='agent')) fail('PAGE_MISMATCH')
  // Current Ego returns openedBy on task.tabs(), not all Page handles.
  const matches=tabs.filter(tab=>tab.label===p.label)
  if (matches.length!==1 || matches[0].openedBy!=='agent') fail('PAGE_MISMATCH')
  return p
}
function current(task,tabs,label) {
  const tab=tabs.find(t=>t.label===label)
  if (!tab) fail('PAGE_MISMATCH','ownership')
  const p=tab.page?.label===label ? tab.page : task.page(label)
  if (p.label!==label) fail('PAGE_MISMATCH','ownership')
  return owned(task,p,tabs)
}
async function exclusive(task,page,chatId,inspection) {
  const tabs = await checkedTabs(task)
  if (inspection && !tabs.some(t=>t.label===page.label)) return suspendedChat(task,tabs,inspection)
  owned(task,page,tabs)
  if (inspection && tabs.some(t=>t.label===page.label && conversation(t.url)!==chatId)) fail('PAGE_MISMATCH')
  if (chatId && tabs.some(t=>t.label!==page.label && conversation(t.url)===chatId)) fail('PAGE_MISMATCH')
}

async function open(task,req) {
  const requested=taskModelLabels(req.preferences,req.boundMode)
  if (req.mode!==undefined && req.mode!=='task') fail('MODEL_UNAVAILABLE')
  if (req.appMention.length>65 || !/^@[A-Za-z0-9_.-]+(?: [A-Za-z0-9_.-]+)*$/.test(req.appMention) ||
      (req.chatId !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(req.chatId))) fail('PAGE_MISMATCH')
  const tabs = await checkedTabs(task)
  const matches = req.chatId ? tabs.filter(t=>conversation(t.url)===req.chatId) : []
  const prior = req.page && tabs.find(t=>t.label===req.page)
  if (matches.length>1 || (prior && prior!==matches[0]) ||
      (matches.length && (!matches[0].label || matches[0].label===req.anchor))) fail('PAGE_MISMATCH')
  if (!matches.length && tabs.length>=8) fail('PAGE_CAPACITY','open')
  let p = matches.length ? current(task,tabs,matches[0].label) : await task.newPage()
  if (p.label===req.anchor) fail('PAGE_MISMATCH','ownership')
  if (!matches.length) await exclusive(task,p,req.chatId)
  if (!matches.length) await p.goto(origin+'/app'+(req.chatId?'/'+req.chatId:''))
  try { checkRedirect(await p.url(),p.label) }
  catch (e) {
    // Only a fresh delegation can reopen a discarded conversation. Never
    // retry the editor, a send, or any tool operation after an uncertain result.
    const tab=matches[0]
    if (!tab?.targetId || !tab.title?.startsWith('💤') || req.boundMode!=='task' ||
        !/^p[1-9]\d*$/.test(req.page) || !/^[a-f0-9]{64}$/.test(req.queryHash) ||
        !/^[a-f0-9]{64}$/.test(req.account) || !Number.isSafeInteger(req.receipt) || req.receipt<1 ||
        !/^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\/[a-zA-Z0-9_-]+\/?$/.test(tab.url) ||
        !/^EGO_PAGE_(?:EVALUATION_TIMED_OUT|UNRESPONSIVE|DISCARDED)$/.test(e?.code)) throw e
    p=await reviveConfirmedPage(task,tab,req)
  }
  try {
    await p.waitForSelector(editor,{state:'visible',timeout:25_000})
    await p.waitForSelector(accountLink,{state:'attached',timeout:12_000})
  } catch (e) {
    await check(p,req,'account')
    throw e
  }
  if (req.chatId) await p.waitForSelector('user-query .query-text-line',{state:'attached',timeout:12_000})
  await exclusive(task,p,req.chatId)
  if (req.queryHash) await check(p,{...req,restored:p.label!==req.page},'inspect')
  const fresh = !matches.length && !req.chatId && !req.page && !tabs.some(t=>t.label===p.label)
  const before = await stage('preferences',()=>selectPreferences(p,{...req,fresh},requested))
  await stage('application',()=>selectApp(p,{...req,...before}))
  return {label:p.label,...before}
}

// A discarded Ego renderer can still answer the selector query from its
// stale snapshot. Verify the signed receipt again before reuse or archival.
async function reviveConfirmedPage(task,tab,req) {
  const select = async () => {
    const tabs=await checkedTabs(task)
    const matches=tabs.filter(t=>conversation(t.url)===req.chatId)
    const next=matches[0]
    if (matches.length!==1 || !next.label || next.label===req.anchor || next.url!==tab.url ||
        tabs.some(t=>(t.label===req.page || t.label===tab.label) && t!==next)) fail('PAGE_MISMATCH','ownership')
    return {tab:next,page:current(task,tabs,next.label)}
  }
  const before=await select()
  // select() has independently re-read the full URL from the browser.
  // The discarded renderer cannot reliably answer another Page.url().
  if (before.tab.label!==tab.label || before.tab.targetId!==tab.targetId ||
      !before.tab.title?.startsWith('💤')) fail('PAGE_MISMATCH','ownership')
  if (task.ownership!=='agent') fail('PAGE_APPROVAL')
  try { await before.page.goto(tab.url,{timeout:12_000}) }
  catch (e) {
    // Ego may replace both label and target while loading the same chat.
    if (!/Session with given id not found/i.test(e?.message)) throw e
  }
  const {page,tab:after}=await select()
  await page.waitForSelector(accountLink,{state:'attached',timeout:6000})
  await page.waitForSelector('user-query .query-text-line',{state:'attached',timeout:6000})
  await check(page,req,'close')
  const final=await select()
  if (final.tab.label!==after.label || final.tab.targetId!==after.targetId) fail('PAGE_MISMATCH','ownership')
  if (req.op==='open') return page
  await page.close()
  return {closed:true}
}

// Ego can discard a renderer between any two read-only CDP requests. Inspect
// the error here, before the CLI strips private transport details. A stale
// handle alone is never evidence of a sleeping conversation.
function staleHandle(e) {
  if (typeof e?.code==='string' && !/^(?:-\d+|EGO_CDP_ERROR|EGO_PROTOCOL_ERROR|BROWSER_OPERATION)$/.test(e.code)) {
    return /^EGO_(?:PAGE|TARGET|SESSION|TAB)_(?:(?:[A-Z]+_)*TIMED_OUT|UNRESPONSIVE|DISCARDED|NOT_FOUND|DETACHED|CLOSED)$/.test(e.code)
  }
  return /Session with given id not found|Target closed|Target page, context or browser has been closed|Session closed|No target with given id|Execution context was destroyed|Cannot find context with specified id/i.test(e?.message)
}

function suspendedChat(task,tabs,req,original) {
  if (task.ownership!=='agent') fail('PAGE_APPROVAL')
  const matches=tabs.filter(t=>conversation(t.url)===req.chatId)
  const tab=matches[0]
  // A still-present original page may just be slow. Preserve the existing
  // host timeout classification, without claiming it has been replaced.
  if (original && matches.length===1 && tab.label===req.page && tab.label!==req.anchor &&
      tab.openedBy==='agent' && tabs.filter(t=>t.label===req.page).length===1) throw original
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(req.chatId) || !/^[0-9a-f]{64}$/.test(req.queryHash) ||
      !Number.isSafeInteger(req.receipt) || req.receipt<1 || !/^[0-9a-f]{64}$/.test(req.account) ||
      !/^p[1-9]\d*$/.test(req.page) || tabs.some(t=>t.label===req.page) || matches.length!==1 ||
      !/^p[1-9]\d*$/.test(tab.label) || tab.label===req.anchor || !tab.targetId ||
      tab.openedBy!=='agent' || !tab.title?.startsWith('💤') ||
      tabs.filter(t=>t.label===tab.label || t.targetId===tab.targetId).length!==1 ||
      !/^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\/[a-zA-Z0-9_-]+\/?$/.test(tab.url)) {
    fail('PAGE_MISMATCH','ownership')
  }
  return {suspended:true}
}

// This branch is read-only until archival. Never retarget a draft or a send.
async function confirmed(task,tabs,req) {
  if (!req.chatId || !/^[0-9a-f]{64}$/.test(req.queryHash) || !Number.isSafeInteger(req.receipt) || req.receipt<1) {
    fail('PAGE_MISMATCH','ownership')
  }
  const old=tabs.find(t=>t.label===req.page)
  const matches=tabs.filter(t=>conversation(t.url)===req.chatId)
  if (matches.length>1 || (old && old!==matches[0])) fail('PAGE_MISMATCH','ownership')
  const tab=matches[0]
  if (!tab) {
    if (req.op==='close') return {missing:true}
    // A sleeping /app placeholder cannot identify a chat. Do not type,
    // navigate, close, or bind to it. The VM still applies its original lease.
    if (tabs.some(t=>sleepingHome(t,req.anchor))) return {suspended:true}
    fail('PAGE_MISMATCH','ownership')
  }
  if (!tab.label || tab.label===req.anchor) fail('PAGE_MISMATCH','ownership')
  const p=current(task,tabs,tab.label)
  const restored=tab.label!==req.page
  let state
  try {
    if (restored && sleeping(tab)) {
      try { await p.waitForSelector('user-query .query-text-line',{state:'attached',timeout:2500}) }
      catch (e) {
        // Ego 0.6.4.33 can return an untyped selector timeout after it
        // replaced a sleeping renderer. Only this read, with a fresh match
        // on the bound chat, may preserve an already confirmed native turn.
        if (e?.code || !/^page\.waitForSelector timed out after 2500ms: user-query \.query-text-line$/.test(e?.message)) throw e
        if (req.op==='inspect') return suspendedChat(task,await checkedTabs(task),req,e)
        fail('EGO_PAGE_UNRESPONSIVE','close',tab.label)
      }
    }
    state=await check(p,{...req,restored:restored && req.op==='inspect'},req.op)
  } catch (e) {
    if (req.op==='close' && req.archived===true && restored && tab.targetId &&
        /^p[1-9]\d*$/.test(req.page) && /^[0-9a-f]{64}$/.test(req.account) &&
        tab.title?.startsWith('💤') && /^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\/[a-zA-Z0-9_-]+\/?$/.test(tab.url) &&
        /^EGO_PAGE_(?:EVALUATION_TIMED_OUT|UNRESPONSIVE|DISCARDED)$/.test(e?.code)) return reviveConfirmedPage(task,tab,req)
    throw e
  }
  if (restored || req.op==='close') {
    const changed=await exclusive(task,p,req.chatId,req.op==='inspect'?req:undefined)
    if (changed) return changed
  }
  if (req.op==='inspect') return {approval:state.approval,...(state.settled && {settled:true}),
    ...(restored && {label:p.label,receipt:state.receipt})}
  await p.close()
  return {closed:true}
}

// Only bootstrap a named, dedicated space between host generations. A
// transport failure, a missing page or a changed owner is not permission
// to recreate anything. Only an explicit first-run setup may establish a pin.
async function home(req,list,bind) {
  const {name,account}=req
  const setup=req.op==='setup'
  if (!/^[^\x00-\x1f]{1,100}$/.test(name) || !name.trim() ||
      ((!setup || account!==undefined) && !/^[a-f0-9]{64}$/.test(account))) fail('PAGE_MISMATCH')
  async function find() {
    const spaces=await list()
    if (!Array.isArray(spaces)) fail('EGO_UNAVAILABLE')
    const found=spaces.filter(s=>s.name===name)
    if (found.length===1 && found[0].ownership==='agentDelegatedToUser') fail('EGO_SPACE_NOT_OWNED','handback')
    if (found.length>1 || found.some(s=>s.ownership!=='agent' || !Number.isSafeInteger(s.id))) fail('EGO_SPACE_NOT_OWNED')
    return found[0]
  }
  const entry=await find()
  const task=await bind(entry?.id ?? name)
  const checkOwner=async()=>{
    if (task.name!==name || task.ownership!=='agent' || !Number.isSafeInteger(task.spaceId) ||
        (entry && entry.id!==task.spaceId) || (await find())?.id!==task.spaceId) fail('EGO_SPACE_NOT_OWNED')
  }
  await checkOwner()
  try { return await inspectHome(task,req,checkOwner) }
  catch (e) {
    if (setup && ['PAGE_LOGIN','PAGE_CAPTCHA','PAGE_UNUSUAL_TRAFFIC'].includes(e.code) &&
        typeof task.handOff==='function') {
      await checkOwner()
      await task.handOff()
    }
    throw e
  }
}

async function inspectHome(task,req,checkOwner) {
  const {account}=req
  const isHome=t=>{
    if (!URL.canParse(t.url)) return false
    const url=new URL(t.url)
    return url.origin===origin && /^\/(?:u\/\d+\/)?app\/?$/.test(url.pathname)
  }
  const tabs=await checkedTabs(task)
  const trusted=t=>t.openedBy==='agent' && /^p[1-9]\d*$/.test(t.label)
  // Handback may leave the old home on Gemini settings. A pinned Host
  // can add a fresh page beside it, never navigate the old tab or a draft.
  const companion=t=>trusted(t) && (conversation(t.url) || ((account || (req.op==='setup' && req.paired===true)) && (
    /^chrome:\/\/newtab\/?$/.test(t.url) ||
    (URL.canParse(t.url) && new URL(t.url).origin===origin && !isHome(t)))))
  const homes=tabs.filter(isHome)
  let page
  if (!homes.length && tabs.length===1 && trusted(tabs[0]) && tabs[0].url==='about:blank') {
    page=current(task,tabs,tabs[0].label)
    if (await page.url()!==tabs[0].url) fail('PAGE_MISMATCH')
    await page.goto(origin+'/app')
  } else if (!homes.length && tabs.length===1 && trusted(tabs[0]) && /^chrome:\/\/newtab\/?$/.test(tabs[0].url)) {
    // Chrome's protected start tab rejects even page.url() in Ego Lite.
    // Leave it untouched and verify ownership of the new page before navigation.
    await checkOwner()
    page=await task.newPage()
    await exclusive(task,page)
    await page.goto(origin+'/app')
  } else if (homes.length===1 && trusted(homes[0])) {
    page=current(task,tabs,homes[0].label)
    if (homes[0].title?.startsWith('💤')) {
      // Page.url() itself can require a live renderer. Only the original
      // browser-owned, idle /app tab may be woken from metadata alone.
      const before=homes[0]
      await checkOwner()
      const again=(await checkedTabs(task)).filter(isHome)
      if (!before.targetId || again.length!==1 || !trusted(again[0]) || again[0].label!==before.label ||
          again[0].targetId!==before.targetId || again[0].url!==before.url || !again[0].title?.startsWith('💤')) fail('PAGE_MISMATCH')
      try { await page.goto(homes[0].url,{timeout:18000}) }
      catch (e) { if (!staleHandle(e)) throw e }
    }
  } else if (!homes.length && tabs.length<8 && tabs.every(companion)) {
    await checkOwner()
    page=await task.newPage()
    await checkOwner()
    const created=await checkedTabs(task)
    owned(task,page,created)
    if (tabs.some(t=>t.label===page.label) || created.some(t=>t.label!==page.label && !companion(t)) ||
        !/^(?:about:blank|chrome:\/\/newtab\/?)$/.test(created.find(t=>t.label===page.label).url)) fail('PAGE_MISMATCH')
    await page.goto(origin+'/app')
  } else fail('PAGE_MISMATCH')
  await checkOwner()
  const fresh=await checkedTabs(task)
  const anchors=fresh.filter(isHome)
  if (anchors.length!==1 || !trusted(anchors[0])) fail('PAGE_MISMATCH')
  page=current(task,fresh,anchors[0].label)
  try {
    await page.waitForSelector(editor,{state:'visible',timeout:16000})
    await page.waitForSelector(accountLink,{state:'attached',timeout:8000})
  } catch (e) { await check(page,req,'account'); throw e }
  const pin=account??(await check(page,req,'account')).account
  await check(page,{account:pin,appMention:'@gemux'},'home')
  await checkOwner()
  await exclusive(task,page)
  if (req.op==='setup') return {space:task.spaceId,anchor:page.label,account:pin}
  const inventory=fresh.filter(t=>trusted(t) && conversation(t.url))
    .map(t=>({chatId:conversation(t.url),page:t.label}))
  return {space:task.spaceId,anchor:page.label,inventory}
}

// Every operation after bootstrap stays on its original numeric space.
export async function driveInSpace(space,req,list,bind) {
  if (space===0 && (req.op==='home'||req.op==='setup')) return home(req,list,bind)
  const owned = async () => {
    const spaces = await list()
    if (!Array.isArray(spaces)) fail('EGO_UNAVAILABLE','ownership')
    const entry = spaces.find(item=>item.id===space)
    if (!entry) fail('EGO_SPACE_MISSING','ownership')
    if (req.spaceName && entry.name===req.spaceName && entry.ownership==='agentDelegatedToUser') fail('EGO_SPACE_NOT_OWNED','handback')
    if (entry.ownership!=='agent' || (req.spaceName && entry.name!==req.spaceName)) fail('EGO_SPACE_NOT_OWNED','ownership')
  }
  await owned()
  if (req.op==='space') return {owned:true}
  let task
  try { task=await bind(space) }
  catch (e) {
    // An application closed between list and bind. Never retry an operation.
    await owned()
    if (req.op!=='inspect' || !staleHandle(e)) throw e
    const fresh=await bind(space)
    if (fresh.spaceId!==space || fresh.ownership!=='agent') fail('EGO_SPACE_NOT_OWNED','ownership')
    return suspendedChat(fresh,await checkedTabs(fresh),req,e)
  }
  if (task.spaceId!==space || task.ownership!=='agent') fail('EGO_SPACE_NOT_OWNED','ownership')
  return drive(task,req)
}

export async function drive(task,req) {
  const {op} = req
  if (task.ownership !== 'agent') fail('PAGE_APPROVAL')
  if (op==='open') return stage('open',()=>open(task,req))
  if (op==='inspect') {
    try { return await confirmed(task,await checkedTabs(task),req) }
    catch (e) {
      if (!staleHandle(e)) throw e
      // Re-read metadata only. The stale page cannot prove its own URL.
      return suspendedChat(task,await checkedTabs(task),req,e)
    }
  }
  const tabs=await checkedTabs(task)
  if (op==='close') return confirmed(task,tabs,req)
  const p=current(task,tabs,req.page)
  if (req.chatId && tabs.some(t=>t.label!==p.label && conversation(t.url)===req.chatId)) fail('PAGE_MISMATCH','ownership')
  if (op==='account') return check(p,req,'account')
  if (req.mode!=='task' || !taskModelLabels(req.preferences,req.boundMode).includes(req.model)) fail('MODEL_UNAVAILABLE')
  if (!['prepare','upload','send'].includes(op) || !Number.isSafeInteger(req.deadline) || Date.now()>=req.deadline ||
      !/^Call claim_turn with turn_id="turn_[0-9a-f]{32}"\. Follow the task and use submit_turn to finish\.$/.test(req.text)) {
    fail('PAGE_NOT_READY')
  }
  const ready = () => p.waitForSelector('button[aria-label="发送"],button[aria-label="Send"],button[aria-label="Send message"]',
    {state:'visible',timeout:9000})
  if (op==='prepare') {
    await check(p,req,op)
    if (!req.names?.length) await ready()
    return {}
  }
  if (op==='upload') {
    const files = req.attachments
    if (!files?.length || files.length>8 || files.length!==req.names?.length ||
        new Set(req.names.map(n=>n.normalize('NFKC').toLowerCase())).size!==files.length ||
        files.reduce((n,f)=>n+Buffer.byteLength(f.base64,'base64'),0)>8*1024*1024 ||
        files.some((f,i)=>f.mimeType!=='text/plain' ||
        f.name!==req.names[i] || !/^[^/\\\x00-\x1f]{1,255}$/.test(f.name) || f.name.startsWith('.') ||
        Buffer.from(f.base64,'base64').toString('base64')!==f.base64)) fail('ATTACHMENT_FORBIDDEN')
    await check(p,req,op,files)
    await p.waitForFunction(count=>[...document.querySelectorAll('button[aria-label^="close "],button[aria-label^="移除文件 "],button[aria-label^="Remove file "]')]
      .filter(e=>e.offsetWidth).length===count&&!document.querySelector('input-area-v2 [role="progressbar"],input-area-v2 [aria-busy=true]'),
      files.length,{timeout:25000})
    await ready()
    return {}
  }
  await check(p,req,'send')
  await stage('receipt',()=>p.waitForFunction(count=>{
    const users = [...document.querySelectorAll('user-query')]
    return /^\/(?:u\/\d+\/)?app\/[a-zA-Z0-9_-]+\/?$/.test(location.pathname) && users.length>count &&
      [...users.at(-1).querySelectorAll('.query-text-line')].some(e=>e.innerText.includes('submit_turn'))
  },req.queries,{timeout:30_000}))
  const receipt = await check(p,req,'receipt')
  await exclusive(task,p,receipt.chatId)
  return {...receipt,mode:req.mode}
}
