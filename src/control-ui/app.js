import { t, locale, languagePicker } from './i18n.js'
import { el, div, span, button, round, note, icon, info, toggle } from './ui.js'
import { settings, configPreview, edit, getValue } from './settings.js'
import { overview, matchingTasks } from './overview.js'
import { connections, readClients, focusSetup } from './connections.js'

document.documentElement.lang = locale
document.querySelector('.skip').textContent = t('跳至主内容', 'Skip to content')
document.querySelector('#main p').textContent = t('正在读取服务状态…', 'Checking service status…')
const root = document.querySelector('#root')
const logo = root.querySelector('.brand img')
const sheet = document.querySelector('#sheet')
const toast = document.querySelector('#toast')
const pages = {
  overview: [t('概览', 'Overview'), 'home', overview],
  connect: [t('连接', 'Connections'), 'plug', connections],
  settings: [t('设置', 'Settings'), 'settings', settings],
}
const modes = matchMedia('(prefers-color-scheme: dark)')
const compact = matchMedia('(max-width: 1039px)')
const state = {
  page: 'overview', section: 'general', view: 'list', query: '', filter: 'all',
  session: {}, edits: new Map(), selected: null, detail: null, data: null, cfg: null,
  hostSnapshot: null, clientLookup: null,
  ready: false, offline: false, busy: false, lastUpdated: 0,
  dialog, close, render, request, load, notify, login, changePassword: () => accountForm(true), navigate,
  model(value) {
    if (value !== (u.cfg.config.egolite.web?.model ?? 'neon')) saveNow([{ path: ['egolite', 'web', 'model'], value }])
  },
  run, help, choose, toggleTheme, preview: () => configPreview(state),
}
const u = state
let epoch = 0
let sessionVersion = 0
let noticeTimer
let approvalTimer
let focusBeforeDialog
let dialogRefresh, dialogTimer
let dialogParent
let quickTheme
let previousAttention = new Set()
let reading = false

function route() {
  const query = new URLSearchParams(location.search)
  u.installing = query.get('setup') === '1'
  u.setupFocus = query.get('focus')
  u.setupTasks = null
  const theme = query.get('theme')
  quickTheme = ['dark', 'light'].includes(theme) ? theme : null
  const page = query.get('page')
  u.page = Object.hasOwn(pages, page) ? page : 'overview'
  u.section = ['audit','browser','advanced'].includes(query.get('section')) ? query.get('section') : 'general'
  u.view = query.get('view') === 'timeline' ? 'timeline' : 'list'
}
function refreshClients() {
  if (u.page !== 'connect' || !u.session.authenticated || !u.cfg) return
  const request = readClients(u)
  const lookup = u.clientLookup
  void request.catch(() => null).then(() => {
    if (lookup === u.clientLookup && u.page === 'connect' && !sheet.open) render()
  })
}

function navigate(page, section, view = u.view) {
  if (!Object.hasOwn(pages, page)) return
  toast.hidden = true
  if (u.page !== page) {
    u.selected = null
    u.detail = null
    u.filter = 'all'
    u.query = ''
    u.search = false
  }
  const keepDetail = u.page === 'overview' && page === 'overview' && u.selected
  u.page = page
  u.view = view
  if (section) u.section = section
  const url = new URL(location.origin + location.pathname)
  u.setupFocus = null
  if (u.installing) url.searchParams.set('setup','1')
  if (quickTheme) url.searchParams.set('theme', quickTheme)
  if (page !== 'overview') url.searchParams.set('page', page)
  if (page === 'settings' && u.section !== 'general') url.searchParams.set('section', u.section)
  if (page === 'overview' && u.view === 'timeline') url.searchParams.set('view', u.view)
  if (url.href !== location.href) history.pushState(null, '', url)
  close()
  render()
  refreshClients()
  if (!keepDetail) {
    document.querySelector('h1')?.focus({ preventScroll: true })
    window.scrollTo(0, 0)
  }
}
function choose(id) {
  const previous = u.selected
  const show = detail => {
    toast.hidden = true
    u.selected = id
    u.detail = detail
    render()
    if (id) document.getElementById('task-title')?.focus()
    else {
      const origin = [...root.querySelectorAll('[data-task]')].find(item => item.dataset.task === previous)
      const target = origin || root.querySelector('h1')
      target?.focus()
    }
  }
  if (!id) return show(null)
  run(async () => {
    const task = await request('tasks/' + encodeURIComponent(id))
    if (u.session.authenticated && u.page === 'overview' && u.selected === previous &&
        u.data.tasks.some(item => item.id === id) && task.id === id) show(task)
  })
}
function notify(text) {
  clearTimeout(noticeTimer)
  toast.textContent = text
  toast.hidden = false
  noticeTimer = setTimeout(() => { toast.hidden = true }, 3200)
}
function dialog(title, content, actions = [], options = {}) {
  toast.hidden = true
  if (!sheet.open) focusBeforeDialog = document.activeElement
  dialogParent = options.parent
  dialogRefresh = options.refresh
  clearInterval(dialogTimer)
  if (options.tick) {
    options.tick()
    dialogTimer = setInterval(options.tick, 1000)
  }
  sheet.className = options.wide ? 'wide' : ''
  const heading = el('h2', { id: 'sheet-title' }, title)
  sheet.replaceChildren(div('between modal-head', heading, round(t('关闭', 'Close'), dismiss, 'close')),
    div('modal-body', content, el('p', { role: 'alert', id: 'dialog-error', hidden: true })),
    actions.length ? div('modal-foot', actions) : '')
  if (!sheet.open) sheet.showModal()
  sheet.querySelector('.modal-body').scrollTop = 0
  const focus = sheet.querySelector('[autofocus]') || sheet.querySelector('button')
  focus?.focus()
}
// Only explicitly opted-in status views follow the regular overview poll.
// Leave confirmation buttons and input/clipboard interactions in place.
function refreshStatusDialog() {
  if (!dialogRefresh || u.busy || !sheet.open || !u.session.authenticated) return
  const selection = window.getSelection()
  if (selection && !selection.isCollapsed && sheet.contains(selection.anchorNode)) return
  const scroll = sheet.querySelector('.modal-body').scrollTop
  const key = el => el.dataset.focusKey || el.getAttribute('aria-label') || el.textContent
  const focused = key(document.activeElement)
  dialogRefresh()
  const target = [...sheet.querySelectorAll('button:enabled')].find(el => key(el) === focused)
  target?.focus({preventScroll:true})
  sheet.querySelector('.modal-body').scrollTop = scroll
}
function dismiss() {
  if (!u.busy) (dialogParent || close)()
}
function close() {
  if (sheet.open) {
    clearInterval(dialogTimer)
    dialogRefresh = null
    sheet.close()
    sheet.replaceChildren()
    dialogParent = null
    if (focusBeforeDialog?.isConnected) focusBeforeDialog.focus({ preventScroll: true })
  }
}
sheet.addEventListener('cancel', event => { event.preventDefault(); dismiss() })
sheet.addEventListener('click', event => {
  if (event.target !== sheet || u.busy) return
  const rect = sheet.getBoundingClientRect()
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dismiss()
})
function help(title, text, pairs = []) {
  dialog(title, [el('p', {}, text), div('inset', pairs.map(([k, value]) => info(k, value)))],
    [button(t('知道了', 'Got it'), close, null, 'btn main')])
}

const messages = {
  UNAUTHORIZED: t('登录已过期，请重新登录。', 'Your session expired. Sign in again.'),
  INVALID_LOGIN: t('账号或密码不正确，请重试。', 'Incorrect username or password. Try again.'),
  WRONG_PASSWORD: t('当前密码不正确，请重试。', 'Incorrect current password. Try again.'),
  INVALID_PASSWORD: t('请输入 8 至 128 个字符的新密码，不能只含空格或使用初始密码。', 'Use 8–128 characters. Choose a password other than the initial one and include a non-space character.'),
  PASSWORD_UNCHANGED: t('新密码不能与当前密码相同。', 'Choose a different password.'),
  SETUP_PENDING: t('请先在服务主机上确认当前浏览器。', 'Approve this browser on the service host first.'),
  FORBIDDEN: t('当前连接没有操作权限，请检查来源和登录状态。', 'Access denied. Check the origin and your session.'),
  NOT_FOUND: t('记录已失效，请重新读取。', 'This record expired. Refresh to continue.'),
  INVALID_CONFIG: t('配置未通过校验，请检查数值、目录和依赖关系。', 'Invalid configuration. Check values, directories and dependencies.'),
  INVALID_WEB_PREFERENCES: t('请选择受支持的 Task 模型。', 'Select a supported Task model.'),
  STAGE_BUSY: t('仍有在途或待核实的工作。请先查看任务状态，再更换设备。', 'Work is still active or awaiting verification. Check tasks before changing devices.'),
  PAIRING_CHANGED: t('配对请求已过期或目标发生变化。请刷新设备。', 'The pairing request expired or the target changed. Refresh devices.'),
  NO_REMOTE_HOST: t('服务主机尚未启用私有设备通道。', 'The private device channel is disabled on the service host.'),
  CONFIG_CONFLICT: t('配置与预览不符。请重新读取，并核对是否已有更新或同名配置。', 'Configuration differs from the preview. Refresh and check for updates or duplicate names.'),
  STALE_CONFIG: t('配置版本已变化。请重新读取后再编辑。', 'Configuration changed. Refresh before editing.'),
  UNSUPPORTED_EDIT: t('不允许此项修改，请核对主机已批准的目录或预设。', 'Change denied. Check the approved directories or presets.'),
  INVALID_ROOT: t('请使用真实存在且已授权的绝对路径。', 'Enter an existing, authorized absolute path.'),
  INVALID_CHANGE: t('所选配置不允许在这里修改。', 'You cannot change this setting here.'),
  RATE_LIMITED: t('操作过于频繁，请稍后再试。', 'Too many requests. Try again later.'),
  UNCONFIRMED: t('未收到写入结果。请先重新读取并核对状态，再决定是否重试。', 'Write status unknown. Refresh and verify before retrying.'),
  ONBOARDING_UNAVAILABLE: t('此服务未启用客户端配置管理。', 'Client configuration management is disabled.'),
  INVALID_AGENT: t('此 Agent 没有匹配的原生适配器，请核对主机登记。', 'No native adapter for this agent. Check the host registration.'),
  UNSAFE_HOST_PATH: t('客户端配置目录不可用，请核对受信主机上的实际路径。', 'Client configuration directory unavailable. Verify the path on the trusted host.'),
  AUTOSTART_UNCONFIRMED: t('宿主尚未确认自动启动设置，请重新检查。', 'The host has yet to confirm the startup setting. Check again.'),
  CONNECTOR_COPY_FAILED: t('写入失败，请检查浏览器电脑的剪贴板权限，或使用一次性领取命令。', 'Copy failed. Check clipboard permissions on the browser device or use the one-time command.'),
  CONNECTOR_UNCONFIRMED: t('未收到复制回执。请在浏览器电脑核实结果，避免重复复制。', 'Copy unconfirmed. Check the browser device before copying again.'),
  CONNECTOR_UNAVAILABLE: t('设备或请求已变化，请刷新后重新核对。', 'The device or request changed. Refresh and check again.'),
  NETWORK: t('无法连接控制台。请检查服务状态。', 'Cannot reach the console. Check the service.'),
}
function failure(error) {
  const code = error instanceof ApiError ? error.code : 'NETWORK'
  const text = messages[code] || t('未能完成操作，请核对当前设置。', 'Operation failed. Check your settings.')
  const detail = code !== 'NETWORK' ? text + ' (' + code + ')' : text
  const line = sheet.querySelector('#dialog-error') || root.querySelector('#login-error')
  if (line) {
    line.textContent = detail
    line.hidden = false
    line.scrollIntoView({ block: 'nearest' })
  }
  else notify(detail)
}

class ApiError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

async function request(path, body) {
  const version = sessionVersion
  const signingIn = path === 'login' && body?.action !== 'change-password'
  const headers = { Accept: 'application/json' }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    if (!signingIn) {
      if (!u.session.csrf) throw new ApiError('UNAUTHORIZED')
      headers['X-Gemux-CSRF'] = u.session.csrf
    }
  }
  const response = await fetch('/console-api/' + path, {
    method: body === undefined ? 'GET' : 'POST', headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    signal: AbortSignal.timeout(15000),
  }).catch(() => {
    const writes = body !== undefined && !signingIn && !['config/preview', 'hosts/preview'].includes(path) && !body.preview
    throw new ApiError(writes ? 'UNCONFIRMED' : 'NETWORK')
  })
  const payload = await response.json().catch(() => null)
  if (version !== sessionVersion) throw new ApiError('UNAUTHORIZED')
  if (response.status === 401 && !signingIn) {
    clearSession()
    render()
    throw new ApiError('UNAUTHORIZED')
  }
  if (!response.ok || payload === null) {
    if (response.status === 403) throw new ApiError('FORBIDDEN')
    if (response.status === 429) throw new ApiError('RATE_LIMITED')
    if (signingIn && response.status === 401) throw new ApiError('INVALID_LOGIN')
    const code = payload?.error ?? payload?.code
    if (code === 'CONFIG_CONFLICT' && path.startsWith('config/')) u.stale = true
    throw new ApiError(typeof code === 'string' && /^[A-Z_]{2,60}$/.test(code) ? code : 'HTTP_' + response.status)
  }
  return payload
}
function clearSession() {
  epoch++
  sessionVersion++
  reading = false
  close()
  u.setupTasks = null
  u.data = null
  u.cfg = null
  u.session = { ...u.session, authenticated: false, csrf: undefined, mustChangePassword: false, setupId: undefined }
  u.edits.clear()
  u.query = ''
  u.search = false
  u.setup = null
  u.diagnostics = null
  u.hostSnapshot = null
  u.clientLookup = null
  u.filter = 'all'
  u.selected = null
  u.detail = null
  u.stale = false
  clearTimeout(approvalTimer)
  toast.hidden = true
  previousAttention.clear()
}
async function run(operation) {
  if (u.busy) return
  u.busy = true
  document.body.setAttribute('aria-busy', 'true')
  try { await operation() }
  catch (error) { failure(error) }
  finally {
    u.busy = false
    if (u.setupFocus) queueMicrotask(() => focusSetup(u))
    document.body.removeAttribute('aria-busy')
  }
}

function login() {
  if (u.session.mustChangePassword) return passwordSetup()
  if (!u.session.canLogin) {
    let target
    try {
      const url = new URL(u.session.loginUrl)
      if (url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) {
        if (u.page !== 'overview') url.searchParams.set('page', u.page)
        if (u.page === 'settings' && /^[a-z]{1,20}$/.test(u.section)) url.searchParams.set('section', u.section)
        target = url.href
      }
    } catch { /* No TLS listener configured. */ }
    const link = target && el('a', { class: 'btn main', href: target, rel: 'noreferrer' }, t('打开安全管理页', 'Open secure console'), icon('arrow'))
    dialog(t('安全管理入口', 'Secure access'), [
      el('p', {}, t('当前内网页面仅展示脱敏状态。修改参数或查看任务详情，请通过 HTTPS 或服务主机的本机地址登录。', 'This LAN page only shows redacted status. Sign in via HTTPS or locally on the service host to edit settings or view tasks.')),
      note(t('请先核实服务地址和证书。请勿在普通 HTTP 内网页面输入密码。', 'Verify the address and certificate. Never enter a password over plain HTTP on the LAN.')),
      target && info(t('安全管理', 'Secure console'), new URL(target).origin),
      info(t('本机管理', 'Local console'), 'http://127.0.0.1:8788/'),
    ], [button(t('关闭', 'Close'), close), link])
    return
  }
  render()
}

function passwordField(name, label, autofocus = false) {
  const id = 'account-' + name
  const input = el('input', { id, name, type: 'password', required: true, autofocus,
    autocomplete: name === 'currentPassword' ? 'current-password' : 'new-password',
    spellcheck: 'false', autocapitalize: 'none' })
  const toggle = button(t('显示', 'Show'), () => {
    const hidden = input.type === 'password'
    input.type = hidden ? 'text' : 'password'
    toggle.textContent = hidden ? t('隐藏', 'Hide') : t('显示', 'Show')
    toggle.setAttribute('aria-label', toggle.textContent + t('', ' ') + label)
  }, null, 'link', { 'aria-label': t('显示', 'Show') + t('', ' ') + label, 'aria-controls': id })
  return div('field', el('label', { class: 'label', for: id }, label), div('password-entry', input, toggle))
}

function accountForm(change) {
  const initial = !!u.session.mustChangePassword
  const title = initial ? t('设置管理员密码', 'Set administrator password') : t('修改密码', 'Change password')
  const cancel = initial ? signOut : close
  const submit = el('button', { form: 'account', class: 'btn main', type: 'submit' }, change ? t('保存密码', 'Save password') : t('登录', 'Sign in'))
  const form = el('form', { id: 'account', method: 'post' },
    el('label', { class: change ? 'sr-only' : 'field' }, span('label', t('账号', 'Username')),
      el('input', { name: 'username', value: 'admin', autocomplete: 'username', readonly: true, tabindex: '-1' })),
    change && note(initial ? t('首次登录必须为 admin 设置新密码，保存后才能管理服务。', 'Set a new password for admin before managing this service.')
      : t('保存后，其他浏览器需要重新登录。', 'Other browsers will need to sign in again.')),
    !initial && passwordField('currentPassword', change ? t('当前密码', 'Current password') : t('密码', 'Password'), true),
    change && passwordField('newPassword', t('新密码', 'New password'), initial),
    change && passwordField('confirmation', t('确认新密码', 'Confirm new password')),
    change ? note(t('请输入 8 至 128 个字符。', 'Enter 8–128 characters.'))
      : note(t('首次设置可用 888888 申请确认。核实当前浏览器后，必须设置新密码才能管理服务。', 'First time here? Use 888888 to request approval. After verifying this browser, set a new password.')))
  const accountError = () => change ? sheet.querySelector('#dialog-error') : root.querySelector('#login-error')
  const errorAt = (input, message) => {
    const alert = accountError()
    alert.textContent = message
    alert.hidden = false
    input.setAttribute('aria-invalid', 'true')
    input.setAttribute('aria-describedby', alert.id)
    input.focus()
    alert.scrollIntoView({ block: 'nearest' })
  }
  form.addEventListener('submit', event => {
    event.preventDefault()
    if (u.busy) return
    accountError().hidden = true
    for (const input of form.querySelectorAll('[aria-invalid]')) {
      input.removeAttribute('aria-invalid')
      input.removeAttribute('aria-describedby')
    }
    const { username, currentPassword, newPassword, confirmation } = form.elements
    const body = change ? { action: 'change-password', newPassword: newPassword.value }
      : { username: username.value, password: currentPassword.value }
    if (change) {
      const length = [...newPassword.value].length
      if (length < 8 || length > 128 || !newPassword.value.trim()) return errorAt(newPassword, messages.INVALID_PASSWORD)
      if (newPassword.value !== confirmation.value) return errorAt(confirmation, t('两次输入的新密码不一致。', 'Passwords do not match.'))
      if (!initial) body.currentPassword = currentPassword.value
    }
    run(async () => {
      submit.disabled = true
      submit.textContent = change ? t('正在保存…', 'Saving…') : t('正在登录…', 'Signing in…')
      try {
        const session = await request('login', body)
        if (!session.csrf || (!session.authenticated && !session.mustChangePassword)) throw new ApiError('UNAUTHORIZED')
        epoch++
        sessionVersion++
        u.session = session
        close()
        await load(true)
        if (change && u.session.authenticated) notify(initial ? t('管理员密码已设置。', 'Administrator password set.') : t('密码已修改。', 'Password changed.'))
      } catch (error) {
        if (!form.isConnected) throw error
        if (error.code === 'INVALID_LOGIN' || error.code === 'WRONG_PASSWORD') {
          currentPassword.value = ''
          return errorAt(currentPassword, messages[error.code])
        }
        if (error.code === 'INVALID_PASSWORD' || error.code === 'PASSWORD_UNCHANGED') {
          return errorAt(newPassword, messages[error.code])
        }
        throw error
      } finally {
        submit.disabled = false
        submit.textContent = change ? t('保存密码', 'Save password') : t('登录', 'Sign in')
      }
    })
  })
  if (!change) {
    form.append(el('p', { role: 'alert', id: 'login-error', class: 'red-text', hidden: true }), submit)
    return form
  }
  dialog(title, form, [button(initial ? t('退出登录', 'Sign out') : t('取消', 'Cancel'), cancel), submit], { parent: cancel })
}

function passwordSetup() {
  const id = u.session.setupId
  clearTimeout(approvalTimer)
  if (!id) {
    if (!sheet.querySelector('#account [name=newPassword]')) accountForm(true)
    return
  }
  approvalTimer = setTimeout(() => { if (u.session.setupId === id) load() }, 1600)
  if (sheet.querySelector('#setup-id')?.textContent === id) return
  const code = el('code', { id: 'setup-id' }, id)
  const copy = button(t('复制设备码', 'Copy device code'), async () => {
    try {
      await navigator.clipboard.writeText(id)
      copy.textContent = t('已复制', 'Copied')
    } catch {
      window.getSelection().selectAllChildren(code)
      copy.textContent = t('请手动复制', 'Copy manually')
    }
  }, null, 'btn main')
  dialog(t('确认首次登录', 'Approve first sign-in'), [
    el('p', {}, t('仅首次设置需要在服务主机上确认当前浏览器。确认后会自动进入密码设置。', 'Approve this browser on the service host once. Password setup will open automatically.')),
    div('inset setup-code', span('sub', t('设备码', 'Device code')), code),
    note(t('核对设备码后，请在开发机运行下方命令。使用自定义状态目录时请替换路径。', 'Check the code, then run this command on the development machine. Adjust the path for a custom state directory.')),
    el('pre', {}, 'gemux --approve-setup ' + id + ' --state-dir "$HOME/.gemux-local/state"'),
  ], [button(t('退出登录', 'Sign out'), signOut), copy], { parent: signOut })
}

function signOut() {
  run(async () => {
    await request('logout', {})
    clearSession()
    render()
    await load(true)
  })
}

function logout() {
  if (!u.edits.size) return signOut()
  dialog(t('退出管理', 'Sign out?'), el('p', {}, t('尚未应用的配置修改将被丢弃。', 'Your unapplied changes will be lost.')),
    [button(t('取消', 'Cancel'), close), button(t('退出', 'Sign out'), signOut, null, 'btn main')])
}
function appearance() {
  const theme = quickTheme || (u.cfg && getValue(u, ['server', 'appearance'])) || 'system'
  return theme === 'system' ? modes.matches ? 'dark' : 'light' : theme
}
function toggleTheme() {
  quickTheme = appearance() === 'dark' ? 'light' : 'dark'
  const url = new URL(location.href)
  url.searchParams.set('theme', quickTheme)
  history.replaceState(null, '', url)
  render()
}
function alertAttention(tasks) {
  const next = new Set(tasks.filter(t => ['failed', 'recovering'].includes(t.status) ||
    ['needs_input', 'needs_human', 'reconcile'].includes(t.next_action))
    .map(t => t.id + ':' + t.status + ':' + t.next_action))
  if (u.cfg?.config.server.notify && u.page !== 'overview' && [...next].some(id => !previousAttention.has(id))) {
    notify(t('有委派需要核实，请回到原 Agent 会话处理。', 'A delegation needs verification. Return to the original agent session.'))
  }
  previousAttention = next
}
// Immediate controls share the revision guard and backup path with the editor.
// Keep any pending draft separate and invalidate polls started before this write.
function saveNow(changes) {
  return run(async () => {
    if (u.stale) throw new ApiError('STALE_CONFIG')
    const revision = u.cfg.revision
    const fresh = await request('config/apply', { revision, changes })
    epoch++
    reading = false
    u.cfg = fresh
    u.data.paused = fresh.paused || fresh.running.server.pause_new
    u.stale = false
    render()
    if (changes[0].path[1] === 'pause_new' && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const offset = changes[0].value ? 16 : -16
      root.querySelector('.master .knob')?.animate([{ translate: offset + 'px' }, { translate: '0px' }], { duration: 160 })
    }
  })
}

function delegationSwitch(server) {
  const enabled = server.enabled && !server.pause_new && server.delegation !== 'off'
  const change = on => {
    if (enabled === on) return
    const changes = [{ path: ['server','pause_new'], value: !on }]
    if (on && !server.enabled) changes.push({ path: ['server','enabled'], value: true })
    saveNow(changes)
  }
  const label = t('委派', 'Delegation')
  const sw = toggle(label, enabled, change, u.offline || u.cfg.paused || server.delegation === 'off')
  // A drag also produces a click. Let keyboard and ordinary clicks toggle as usual.
  let start
  sw.onpointerdown = e => {
    if (!e.isPrimary || e.button !== 0) return
    start = e.clientX
    sw.setPointerCapture(e.pointerId)
  }
  sw.onpointerup = e => {
    if (!e.isPrimary || start == null) return
    const delta = e.clientX - start
    start = null
    if (Math.abs(delta) < 6) return
    const suppress = event => event.stopImmediatePropagation()
    sw.addEventListener('click', suppress, { capture: true, once: true })
    setTimeout(() => sw.removeEventListener('click', suppress, true), 0)
    change(delta > 0)
  }
  sw.onpointercancel = () => { start = null }
  return el('label', { class: 'master' }, span('', label), sw)
}

function header() {
  const dark = appearance() === 'dark'
  const logged = u.session.authenticated
  const server = u.cfg?.running.server
  const paused = u.cfg?.paused ?? u.session.publicStatus?.paused
  const symbol = u.offline ? t('服务失联', 'Offline') : paused ? t('服务暂停中', 'Paused') : t('服务运行中', 'Running')
  return el('header', { class: 'top' },
    div('brand', logo, 'gemux', span('signal' + (u.offline ? ' error' : paused ? ' pending' : ''), symbol)),
    el('nav', { 'aria-label': t('主导航', 'Main navigation') }, Object.entries(pages).map(([id, [title, glyph]]) =>
      button(title, () => navigate(id), glyph, 'nav-item', { 'aria-current': u.page === id ? 'page' : null }))),
    div('row top-tools',
      logged && server && u.data && delegationSwitch(server),
      round(dark ? t('切换浅色', 'Use light theme') : t('切换深色', 'Use dark theme'), toggleTheme, dark ? 'sun' : 'moon'),
      button(logged ? t('退出', 'Sign out') : u.session.canLogin ? t('登录', 'Sign in') : t('管理', 'Manage'), logged ? logout : login, logged ? null : 'lock', 'btn small')),
    logged && u.edits.size > 0 && button(t('应用配置','Apply changes'), u.preview, 'config', 'btn small main apply-config'))
}
function renderLogin() {
  const setup = !!u.session.mustChangePassword
  const title = setup ? t('设置管理员密码', 'Set administrator password') : t('登录 gemux', 'Sign in to gemux')
  document.title = title
  // Polling, resize and theme changes must preserve the password field and focus.
  const card = root.querySelector('.login-card')
  if (!card || card.dataset.mode !== (setup ? 'setup' : 'login')) {
    root.replaceChildren(el('main', { id: 'main', class: 'login-page' },
      el('section', { class: 'card padded login-card', 'data-mode': setup ? 'setup' : 'login' },
        div('between', div('brand', logo, 'gemux'), languagePicker()),
        el('h1', {}, title),
        div('notice red', t('服务暂时不可达。', 'Service unavailable.'), button(t('重试', 'Retry'), () => load(true), 'refresh', 'link')),
        !setup && accountForm(false))))
  }
  root.querySelector('.notice').hidden = !u.offline
  if (setup) passwordSetup()
}

function render() {
  if (u.page !== 'settings' || u.section !== 'general' || !u.session.authenticated) u.applyToAll = false
  const [title, , body] = pages[u.page]
  const oldBody = root.querySelector('.detail-body')
  const sameTask = !!oldBody && oldBody.dataset.task === u.selected
  const scroll = sameTask ? oldBody.scrollTop : 0
  u.detailsOpen = sameTask && oldBody.querySelector('details')?.open
  u.treeOpen = sameTask && oldBody.querySelector('.tree-details')?.open
  const active = document.activeElement
  const focus = active?.getAttribute('aria-label')
  const oldButton = active?.closest('button')
  const oldLabel = oldButton?.textContent
  document.documentElement.dataset.theme = appearance()
  u.dark = appearance() === 'dark'
  u.narrow = compact.matches
  root.classList.toggle('expanded', !!u.selected && !u.narrow)
  if (!u.session.authenticated && u.session.canLogin) return renderLogin()
  document.title = 'gemux · ' + title
  const dataReady = u.session.authenticated && u.cfg && u.data
  const stale = u.cfg?.pendingRestart || u.data?.pendingRestart
  const version = u.session.publicStatus?.version || u.data?.version
  root.replaceChildren(header(),
    el('main', { id: 'main' },
      u.offline && div('notice red', u.lastUpdated ? t('服务暂时不可达。当前显示上次读取的结果。', 'Service unavailable. Showing the last known status.') : t('服务暂时不可达。', 'Service unavailable.'),
        button(t('重试', 'Retry'), () => load(true), 'refresh', 'link')),
      dataReady && stale && div('notice orange', t('部分配置已保存，重启服务后生效。', 'Restart the service to apply saved settings.')),
      dataReady && u.stale && div('notice orange', u.edits.size ? t('服务端配置已变化，请在预览中放弃本地草稿后重新读取。', 'Server settings changed. Discard the draft in Preview and refresh.')
        : t('服务端配置已变化，请刷新后重新读取。', 'Server settings changed. Refresh to continue.')),
      dataReady && u.cfg.paused && div('notice orange', t('配置校验未通过，服务已暂停新委派。', 'Configuration validation failed. New delegations are paused.')),
      !u.ready ? div('empty', t('正在连接服务…', 'Connecting…')) :
        dataReady || u.page === 'overview' ? body(u) :
          div('card empty', icon('lock', 30), el('h1', { tabindex: '-1' }, title),
            note(u.offline ? t('连接恢复后可继续。', 'Continue when the connection recovers.') : u.session.authenticated ? t('正在读取配置。', 'Loading configuration.') : t('登录后可查看详细状态和配置。', 'Sign in to see details and settings.')),
            button(u.session.authenticated ? t('重新读取', 'Reload') : u.session.canLogin ? t('登录控制台', 'Sign in to console') : t('打开安全管理入口', 'Open secure console'),
              u.session.authenticated ? () => load(true) : login, null, 'btn main'))),
    el('footer', {}, span('row', icon('screen', 15), dataReady ? t('已登录', 'Signed in') : t('只读状态', 'Read only'),
      u.lastUpdated ? ' · ' + new Date(u.lastUpdated).toLocaleTimeString(locale, { hour12: false }) : ''),
      version && span('version', 'v' + String(version).replace(/^v/, '')),
      div('row',
        button(t('刷新', 'Refresh'), () => run(() => load(true)), 'refresh', 'link'), button(t('帮助', 'Help'), () => help(t('使用帮助', 'Console help'),
          t('在上游 Agent 发起任务和处理交接。控制台仅用于观察委派、配置接入和排查问题。', 'Start tasks and handle handoffs in the original agent. Use this console to monitor delegations, configure connections and troubleshoot.'),
          [[t('概览', 'Overview'), t('按 / 搜索，方向键切换视图或任务', 'Press / to search. Use arrow keys to switch views or tasks.')], [t('连接', 'Connections'), t('核实宿主、执行通道和 HTTPS 入口', 'Check the host, execution channel and HTTPS access.')], [t('设置', 'Settings'), t('预览修改、保存或恢复备份', 'Preview changes, save or restore a backup.')]]), 'help', 'link'))))
  if (u.setupFocus && dataReady) queueMicrotask(() => focusSetup(u))
  const bodyNode = root.querySelector('.detail-body')
  if (bodyNode) bodyNode.dataset.task = u.selected
  const drawer = root.querySelector('#drawer')
  if (drawer) drawer.showModal()
  if (bodyNode) bodyNode.scrollTop = scroll
  if (!sheet.open && (focus || oldLabel)) {
    const target = focus ? [...root.querySelectorAll('[aria-label]')].find(node => node.getAttribute('aria-label') === focus)
      : [...root.querySelectorAll('button')].find(node => node.textContent === oldLabel)
    target?.focus({ preventScroll: true })
  }
}
async function load(force = false) {
  if (!force && (reading || u.busy || document.hidden)) return
  const key = ++epoch
  reading = true
  try {
    const session = await request('session')
    if (key !== epoch) return
    if ((u.session.authenticated || u.session.mustChangePassword) &&
        (session.csrf !== u.session.csrf || (!session.authenticated && !session.mustChangePassword))) {
      clearSession()
      reading = false
      render()
      if (session.authenticated) return load(true)
    }
    u.session = session
    u.ready = true
    if (session.authenticated) {
      const [data, cfg] = await Promise.all([request('overview'), request('config')])
      if (key !== epoch) return
      // Refresh before the server's 90-second discovery evidence expires.
      const discoveryDue = !u.hostSnapshot || Date.now() - u.hostSnapshot.at >= 60_000
      if (u.page === 'connect' && (force || discoveryDue || (u.cfg?.revision !== cfg.revision && !u.edits.size && !sheet.open))) {
        const result = await readClients(u).catch(() => null)
        if (result?.connections) data.connections = result.connections
        if (result?.topology) data.topology = result.topology
        if (result?.tunnelStatus) {
          data.tunnel = result.tunnel
          data.tunnelStatus = result.tunnelStatus
        }
        if (key !== epoch) return
      }
      u.data = data
      if (data.setupComplete && u.installing) {
        u.installing = false
        const url = new URL(location.href)
        url.searchParams.delete('setup')
        history.replaceState(null, '', url)
      }
      if ((u.edits.size || sheet.open) && u.cfg) u.stale = cfg.revision !== u.cfg.revision
      else { u.cfg = cfg; u.stale = false }
      if (u.selected) {
        const task = data.tasks.find(t => t.id === u.selected)
        if (!task) { u.selected = null; u.detail = null }
        else if (task.updated_at !== u.detail?.updated_at) {
          const detail = await request('tasks/' + encodeURIComponent(task.id))
          if (key !== epoch) return
          if (u.selected === task.id) u.detail = detail
        }
      }
      alertAttention(data.tasks)
    }
    u.offline = false
    u.lastUpdated = Date.now()
    if (force || session.mustChangePassword || (session.authenticated && root.querySelector('.login-card')) || !sheet.open && !document.activeElement?.matches('input,select,textarea')) render()
    else if (sheet.open && dialogRefresh) {
      // Keep the connection card underneath the status sheet on the same snapshot.
      if (u.page === 'connect') render()
      refreshStatusDialog()
    }
  } catch (error) {
    if (key !== epoch) return
    u.offline = true
    u.ready = true
    if (force && error.code !== 'NETWORK') failure(error)
    render()
  } finally { if (key === epoch || !u.session.authenticated) reading = false }
}
u.edit = entries => {
  if (entries.some(([path]) => path[0] === 'server' && path[1] === 'appearance')) {
    quickTheme = null
    const url = new URL(location.href)
    url.searchParams.delete('theme')
    history.replaceState(null, '', url)
  }
  edit(u, entries)
  render()
}
modes.addEventListener('change', render)
compact.addEventListener('change', render)
window.addEventListener('popstate', () => { close(); route(); u.selected = null; u.detail = null; render(); refreshClients() })
window.addEventListener('beforeunload', event => {
  if (u.edits.size) { event.preventDefault(); event.returnValue = '' }
})
window.addEventListener('keydown', event => {
  if (sheet.open || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
  if (event.key === 'Escape' && u.search && !(u.selected && u.narrow)) {
    event.preventDefault()
    u.search = false; u.query = ''; render()
    root.querySelector('#search-open')?.focus()
    return
  }
  if (event.target.closest('input,textarea,select,[contenteditable]') || u.page !== 'overview' || !u.data) return
  if (event.key === '/' && !(u.narrow && u.selected)) {
    event.preventDefault()
    u.filter = 'all'; u.search = true; render(); root.querySelector('#query')?.focus()
  }
  if (event.key === 'Escape' && u.selected) { event.preventDefault(); choose(null) }
  if (!(u.narrow && u.selected) && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    event.preventDefault()
    navigate('overview', null, u.view === 'list' ? 'timeline' : 'list')
  }
  if (['ArrowUp', 'ArrowDown'].includes(event.key)) {
    event.preventDefault()
    if (u.selected) root.querySelector(event.key === 'ArrowUp' ? '#previous-task' : '#next-task')?.click()
    else {
      const rows = matchingTasks(u)
      if (rows.length) choose(rows.at(event.key === 'ArrowUp' ? -1 : 0).id)
    }
  }
})
route()
load(true)
setInterval(() => load(), 8000)
document.addEventListener('visibilitychange', () => { if (!document.hidden) load() })
