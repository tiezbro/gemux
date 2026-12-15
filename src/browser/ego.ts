import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { BrowserContext, Page } from 'playwright-core'
import { appMention as mentionSchema, problem } from '../config/schema.js'
import type { PageDriver, PageInspection } from './pages.js'
import { isTaskOption, sendSelectors, type WebOption } from './preferences.js'

export interface EgoOptions {
  profile: string
  executablePath: string
  account: string
  /**
   * CSS selectors for the account, editor, appOption, appChip, send button,
   * sent user messages, blocked, active, attachment chips and uploading state.
   * Selected states use modeTask and modelNeon etc. A chooseTask
   * action may be preceded by modeMenu. Only a complete visible tuple like
   * availableTaskNeon can advertise an unselected combination. Optional
   * login and approval markers identify explicit prompts, not generic errors.
   * When configured, sentAppChip must match exactly one chip inside the
   * latest outgoing message, independently of the editor's selected chip.
   */
  selectors: Record<string, string>
  headless?: boolean
  timeoutMs?: number
}

export interface EgoSend extends WebOption {
  turn_id: string
  appMention: string
  attachments?: readonly { name: string; mimeType: string; buffer: Buffer }[]
  beforeSend(): Promise<void>
  /** Recheck the live scope after browser waits, independently of marking the pending send. */
  checkAuthorization?(): Promise<void>
  signal?: AbortSignal
}

async function privateProfile({ profile, account }: EgoOptions) {
  if (!isAbsolute(profile)) throw problem('UNSAFE_PROFILE')
  await mkdir(profile, { recursive: true, mode: 0o700 })
  const dir = await lstat(profile)
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077)) throw problem('UNSAFE_PROFILE')
  const marker = join(profile, '.gemux-profile-v1')
  const stamp = createHash('sha256').update(account).digest('hex')
  if (!(await readdir(profile)).length) {
    await writeFile(marker, stamp, { flag: 'wx', mode: 0o600 })
  } else {
    const file = await lstat(marker)
    if (!file.isFile() || file.nlink !== 1 || file.uid !== dir.uid || file.size !== stamp.length ||
        await readFile(marker, 'utf8') !== stamp) throw problem('UNSAFE_PROFILE')
  }
  return realpath(profile)
}

interface SentWake {
  ticket: string
  text: string
  mention: string
}

interface Tab {
  page: Page
  chatId?: string
  busy?: boolean
  pending?: boolean
  last?: SentWake
  cancelled?: boolean
}

interface Check {
  selectors: Record<string, string>
  account: string
  chatId?: string
  last?: SentWake
  action: 'inspect' | 'options' | 'probe' | 'stop' | 'compose' | 'prepared' | 'submit' | 'receipt'
  intent?: { mention: string; text: string; selected: string[]; files: string[] }
}

/** Runs inside the owned page. No account, draft or message text is returned. */
function observe({ selectors, account, chatId, last, action, intent }: Check) {
  const pick = (key: string) => selectors[key] ? Array.from(document.querySelectorAll<HTMLElement>(selectors[key]))
    .filter(el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible') : []
  const one = (key: string) => {
    const matches = pick(key)
    return matches.length === 1 ? matches[0] : undefined
  }
  const text = (el?: HTMLElement) => (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement
    ? el.value : el?.textContent ?? '').trim()
  const available: WebOption[] = []
  const result = (
    status: PageInspection['status'], activity: 'active' | 'stopped' | 'unknown' = 'unknown',
    reason?: 'login' | 'approval' | 'draft',
  ) => ({ status, activity, chatId, available, reason })
  const route = /^\/(?:u\/\d+\/)?app(?:\/([a-zA-Z0-9_-]{1,128}))?\/?$/.exec(location.pathname)
  if (location.origin !== 'https://gemini.google.com' || !route || route[1] !== chatId) return result('unknown')
  const owner = one('account')
  const logins = pick('login').length
  const approvals = pick('approval').length
  if (logins) return result('blocked', 'unknown',
    logins === 1 && !approvals && !pick('account').length ? 'login' : undefined)
  if (!owner || ![text(owner), owner.getAttribute('aria-label'), owner.title].includes(account)) return result('blocked')
  if (approvals) return result('blocked', 'unknown', approvals === 1 ? 'approval' : undefined)
  if (pick('blocked').length) return result('blocked')
  const editor = one('editor')
  const active = pick('active').length > 0
  if (chatId && one('deleted')) {
    if (text(editor) || active || pick('attachment').length || pick('uploading').length || pick('appChip').length) {
      return result('blocked')
    }
    return result('deleted')
  }
  const messages = pick('sent')
  function received(wake: SentWake) {
    const latest = messages.at(-1)
    if (!latest || messages.filter(m => text(m).includes(wake.ticket)).length !== 1) return false
    const sent = text(latest).replace(/\u00a0/g, ' ')
    const expected = wake.mention + ' ' + wake.text
    // Gemini renders the application's display name with or without the
    // leading @. In both forms the entire name and wake must be present.
    if (!selectors.sentAppChip) return sent === expected || '@' + sent === expected
    const chips = pick('sentAppChip').filter(chip => latest.contains(chip))
    if (chips.length !== 1) return false
    const name = text(chips[0])
    return (name === wake.mention || '@' + name === wake.mention) && sent === name + ' ' + wake.text
  }
  const ours = last && received(last)
  if (action === 'compose' || action === 'prepared' || action === 'submit') {
    const ticket = intent?.text.match(/turn_[0-9a-f]{32}/)?.[0]
    if (!intent || !editor || active || pick('uploading').length ||
        intent.selected.some(key => !one(key)) ||
        (ticket && messages.some(m => text(m).includes(ticket)))) return result('blocked')
    const labels = pick('attachment').map(el => text(el))
    const chip = text(one('appChip'))
    if ((chip !== intent.mention && '@' + chip !== intent.mention) || labels.length !== intent.files.length ||
        labels.some((name, i) => name !== intent.files[i])) return result('blocked')
    const payload = text(editor).replace(/\u00a0/g, ' ').trim()
    if (action === 'compose') {
      return result(editor.contains(document.activeElement) && ['', chip, intent.mention].includes(payload)
        ? 'ready' : 'blocked')
    }
    if (![intent.text, chip + ' ' + intent.text, intent.mention + ' ' + intent.text].includes(payload)) return result('blocked')
    if (action === 'submit') {
      const submit = one('send')
      if (!submit || submit.matches(':disabled,[aria-disabled=true]')) return result('blocked')
      submit.click()
    }
    return result('ready')
  }
  if (editor && text(editor) && action === 'inspect') return result('blocked', 'unknown', 'draft')
  if (!editor || text(editor) || pick('attachment').length || pick('uploading').length ||
      pick('appChip').length || (action === 'receipt' && !ours)) return result('blocked')
  if (active && !ours) return result('blocked')
  if (action === 'options' && !active) {
    const title = (s: string) => s[0].toUpperCase() + s.slice(1)
    const models = ['neon', 'auto', 'hydrogen', 'carbon'] as const
    const task = one('modeTask')
    const selectedModels = models.filter(m => one('model' + title(m)))
    // A visible control must identify the entire tuple. Mere presence of separate
    // mode/model choices says nothing about which combinations are available.
    for (const model of models) {
      const selected = task && selectedModels.length === 1 && selectedModels[0] === model
      const option = one('availableTask' + title(model))
      if (selected || option?.matches(':disabled,[aria-disabled=true]') === false) available.push({ mode: 'task', model })
    }
  }
  if (action === 'stop' && active && ours) one('stop')?.click()
  return result(active ? 'blocked' : 'ready', !ours ? 'unknown' : active ? 'active' : one('stopped') ? 'stopped' : 'unknown')
}

export class EgoDriver implements PageDriver {
  private readonly tabs = new Map<string, Tab>()
  private closing?: Promise<void>
  private readonly startupPage?: Page

  private constructor(private context: BrowserContext, private config: EgoOptions) {
    const pages = context.pages()
    if (pages.length === 1 && pages[0].url() === 'about:blank') this.startupPage = pages[0]
  }

  /** Only the managed empty Chromium startup window is dispensable. */
  get idle() {
    if (this.closing || this.tabs.size) return false
    const pages = this.context.pages()
    return pages.length === 0 || pages.length === 1 && pages[0] === this.startupPage && pages[0].url() === 'about:blank'
  }

  static async launch(config: EgoOptions): Promise<EgoDriver> {
    if (!isAbsolute(config.executablePath) || !config.account.trim() || config.account !== config.account.trim() ||
        (config.timeoutMs !== undefined && (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1))) {
      throw problem('BROWSER_CONFIG')
    }
    const profile = await privateProfile(config).catch(() => { throw problem('UNSAFE_PROFILE') })
    const { chromium } = await import('playwright-core')
    const env: Record<string, string> = {}
    for (const key of ['HOME', 'PATH', 'TMPDIR', 'LANG', 'DISPLAY', 'XDG_RUNTIME_DIR']) {
      if (process.env[key]) env[key] = process.env[key]
    }
    const context = await chromium.launchPersistentContext(profile, {
      executablePath: config.executablePath, headless: config.headless ?? true,
      chromiumSandbox: true, acceptDownloads: false, env,
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      serviceWorkers: 'block', timeout: config.timeoutMs ?? 30_000,
    }).catch(() => { throw problem('BROWSER_START_FAILED') })
    context.setDefaultTimeout(config.timeoutMs ?? 15_000)
    return new EgoDriver(context, structuredClone(config))
  }

  async open(chatId?: string) {
    if (this.closing) throw problem('PAGE_CLOSED')
    if (chatId !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(chatId)) throw problem('INVALID_CHAT')
    const page = await this.context.newPage().catch(() => { throw problem('PAGE_OPEN_FAILED') })
    try {
      await page.goto('https://gemini.google.com/app' + (chatId ? '/' + chatId : ''), { waitUntil: 'domcontentloaded' })
      const s = this.config.selectors
      const markers = [s.editor, s.deleted, s.blocked, s.login, s.approval].filter(Boolean)
      await page.waitForSelector(markers.map(css => ':is(' + css + '):visible').join(','), { state: 'visible' })
      if (this.closing || page.isClosed()) throw problem('PAGE_CLOSED')
      // Use this owned target as the local routing label. The label alone
      // never proves which page originated a request at the shared endpoint.
      const session = await this.context.newCDPSession(page)
      const { targetInfo } = await session.send('Target.getTargetInfo').finally(() => session.detach())
      const id = targetInfo.targetId
      if (!id || targetInfo.type !== 'page' || this.tabs.has(id)) throw problem('PAGE_CONFLICT')
      this.tabs.set(id, { page, chatId })
      return id
    } catch {
      await page.close().catch(() => {})
      throw problem('PAGE_OPEN_FAILED')
    }
  }

  private observe(tab: Tab, action: Check['action'], intent?: Check['intent']) {
    const { account, selectors } = this.config
    return tab.page.evaluate(observe, { account, selectors, action, intent, chatId: tab.chatId, last: tab.last })
  }

  async inspect(pageId: string): Promise<PageInspection> {
    const tab = this.tabs.get(pageId)
    if (!tab || tab.page.isClosed()) {
      this.tabs.delete(pageId)
      return { status: 'missing' }
    }
    if (tab.pending || tab.busy) return { status: 'unknown' }
    const info = await this.observe(tab, 'inspect').catch(() => undefined)
    if (!info) return { status: 'unknown' }
    if (info.activity === 'active' && tab.chatId) return { status: 'blocked', chatId: tab.chatId }
    const { reason } = info
    if (info.status === 'blocked' && (reason === 'login' || reason === 'approval' || reason === 'draft')) {
      return { status: 'blocked', reason }
    }
    return info.status === 'ready' ? { status: 'ready', chatId: tab.chatId } : { status: info.status }
  }

  async available(pageId: string): Promise<WebOption[]> {
    const tab = this.tabs.get(pageId)
    if (!tab || tab.busy || tab.pending || tab.page.isClosed()) return []
    const info = await this.observe(tab, 'options').catch(() => undefined)
    return info?.status === 'ready' ? info.available : []
  }

  async send(pageId: string, request: EgoSend): Promise<string> {
    const tab = this.tabs.get(pageId)
    const { turn_id, appMention, mode, model, signal, beforeSend } = request
    if (!isTaskOption({ mode, model }) ||
        'thinking' in request || 'allow_chat_fallback' in request) throw problem('BROWSER_CONFIG')
    const { selectors: s } = this.config
    const files = request.attachments ?? []
    const selected = [
      { kind: 'mode', name: 'Task' }, { kind: 'model', name: model[0].toUpperCase() + model.slice(1) },
    ]
    const keys = sendSelectors(selected.map(({ kind, name }) => kind + name), files.length > 0)
    if (!/^turn_[0-9a-f]{32}$/.test(turn_id) || !mentionSchema.safeParse(appMention).success ||
        keys.some(key => !s[key]?.trim()) || files.some(file => !Buffer.isBuffer(file.buffer) ||
          !/^[^/\\\x00-\x1f]{1,255}$/.test(file.name) || file.name.startsWith('.')) ||
        new Set(files.map(file => file.name)).size !== files.length) throw problem('BROWSER_CONFIG')
    if (!tab || tab.page.isClosed() || this.closing) throw problem('PAGE_CLOSED')
    if (tab.pending || tab.busy || turn_id === tab.last?.ticket) throw problem('PAGE_PENDING')
    tab.busy = true
    tab.cancelled = false
    const guard = () => {
      if (signal?.aborted || tab.cancelled || this.closing) throw problem('CANCELLED')
    }
    const authorize = async () => {
      guard()
      await request.checkAuthorization?.()
      guard()
    }
    const intent = {
      mention: appMention, text: 'Call claim_turn with turn_id="' + turn_id + '". Follow the task and use submit_turn to finish.',
      selected: selected.map(({ kind, name }) => kind + name), files: files.map(file => file.name),
    }
    const { page } = tab
    try {
      guard()
      if ((await this.observe(tab, 'inspect')).status !== 'ready') throw problem('PAGE_NOT_READY')
      for (const { kind, name } of selected) {
        guard()
        const current = page.locator(s[kind + name])
        if (await current.isVisible()) continue
        if (!s['choose' + name]) throw problem('PAGE_NOT_READY')
        if (s[kind + 'Menu']) await page.locator(s[kind + 'Menu']).click()
        await page.locator(s['choose' + name]).click()
        await current.waitFor({ state: 'visible' })
      }
      if ((await this.observe(tab, 'inspect')).status !== 'ready') throw problem('PAGE_NOT_READY')
      guard()
      const editor = page.locator(s.editor)
      await editor.fill(appMention)
      // The validated name contains no other regexp metacharacters. A strict
      // locator refuses duplicate matching menu choices before ticket entry.
      const display = appMention.slice(1).replaceAll('.', '\\.')
      await page.locator(s.appOption, { hasText: new RegExp('^\\s*@?' + display + '\\s*$', 'i') }).click()
      await page.locator(s.appChip).waitFor({ state: 'visible' })
      await editor.press('End')
      const blank = { ...intent, text: '', files: [] }
      if ((await this.observe(tab, 'compose', blank)).status !== 'ready') throw problem('PAGE_NOT_READY')
      guard()
      // Drafts can synchronize. Record intent before exposing even the ticket.
      await beforeSend()
      tab.pending = true
      guard()
      if ((await this.observe(tab, 'compose', blank)).status !== 'ready') throw problem('PAGE_NOT_READY')
      guard()
      await page.keyboard.insertText(' ' + intent.text)
      if (files.length) {
        // Resolve the file element before checking the lease. Never auto-retarget
        // a different input while waiting for a page rerender after authorization.
        const input = await page.locator(s.fileInput).elementHandle()
        try {
          await authorize()
          if ((await this.observe(tab, 'prepared', { ...intent, files: [] })).status !== 'ready') throw problem('PAGE_NOT_READY')
          guard()
          await input.setInputFiles([...files])
        } finally {
          await input.dispose()
        }
        await page.locator(s.attachment).nth(files.length - 1).waitFor({ state: 'visible' })
        await page.locator(s.uploading).first().waitFor({ state: 'hidden' })
      }
      await authorize()
      // Verify identity, chat, model, chip, exact draft and attachments in the same DOM task as the single click.
      if ((await this.observe(tab, 'submit', intent)).status !== 'ready') throw problem('PAGE_NOT_READY')
      // Wait for rendering only. Never bind based on a ticket substring or on
      // a URL change. The complete outgoing message is checked below.
      const ready = await page.waitForFunction(({ sent, turn }) => {
        const route = /^\/(?:u\/\d+\/)?app\/([a-zA-Z0-9_-]{1,128})\/?$/.exec(location.pathname)
        if (location.origin !== 'https://gemini.google.com' || !route) return false
        const rendered = Array.from(document.querySelectorAll<HTMLElement>(sent)).some(el =>
          el.getClientRects().length && getComputedStyle(el).visibility === 'visible' && el.textContent?.includes(turn))
        return rendered && route[1]
      }, { sent: s.sent, turn: turn_id })
      const chatId = await ready.jsonValue().finally(() => ready.dispose())
      if (!chatId || (tab.chatId && tab.chatId !== chatId)) throw problem('PAGE_MISMATCH')
      const last = { ticket: turn_id, text: intent.text, mention: appMention }
      const confirmed = await this.observe({ ...tab, chatId, last }, 'receipt')
      if (confirmed.activity === 'unknown' && confirmed.status !== 'ready') throw problem('PAGE_MISMATCH')
      guard()
      tab.chatId = chatId
      tab.last = last
      tab.pending = false
      return chatId
    } catch {
      if (tab.pending) throw problem('PAGE_PENDING')
      guard()
      throw problem('PAGE_NOT_READY')
    } finally {
      tab.busy = false
    }
  }

  async stop(pageId: string) {
    const tab = this.tabs.get(pageId)
    if (!tab) return
    tab.cancelled = true
    if (tab.pending || tab.busy) return
    await this.observe(tab, 'stop').catch(() => { throw problem('STOP_UNCONFIRMED') })
  }

  /** Only a signal from the web UI. This does not prove that any writer has drained. */
  async probe(pageId: string): Promise<'active' | 'stopped' | 'unknown'> {
    const tab = this.tabs.get(pageId)
    if (!tab || tab.pending || tab.busy || tab.page.isClosed()) return 'unknown'
    return this.observe(tab, 'probe').then(info => info.activity, () => 'unknown' as const)
  }

  async close(pageId: string) {
    const tab = this.tabs.get(pageId)
    if (!tab) return
    if (tab.pending || tab.busy) throw problem('PAGE_PENDING')
    tab.busy = true
    try {
      if (!tab.page.isClosed()) {
        const current = await this.observe(tab, 'inspect').catch(() => undefined)
        if (current?.status !== 'ready' && current?.status !== 'deleted') throw problem('PAGE_NOT_READY')
        await tab.page.close().catch(() => { throw problem('BROWSER_CLOSE_FAILED') })
      }
      this.tabs.delete(pageId)
    } finally {
      tab.busy = false
    }
  }

  shutdown() {
    return this.closing ??= this.context.close().catch(() => { throw problem('BROWSER_CLOSE_FAILED') })
  }

  /** User-initiated setup only. No access to login form data or cookies. */
  async showLogin() {
    if (this.config.headless !== false || this.closing) throw problem('BROWSER_CONFIG')
    const page = await this.context.newPage()
    await page.goto('https://gemini.google.com/app', { waitUntil: 'domcontentloaded' })
      .catch(() => { throw problem('PAGE_OPEN_FAILED') })
  }
}
