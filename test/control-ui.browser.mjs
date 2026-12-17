// node --import tsx test/control-ui.browser.mjs [screenshot-directory]
// Local integration test. A temporary config, SQLite database, credentials and browser profile
// exercise the real HTTP/session and config paths. No provider, user service or real task is contacted.
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, realpath, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { parse } from 'yaml'
import { ConfigManager } from '../src/config/manager.ts'
import { Store } from '../src/store/repositories.ts'
import { topology as projectTopology } from '../src/control/topology.ts'
import { startConsole } from '../src/control-web/index.ts'
import { Engine } from '../src/core/engine.ts'
import { HostBridge } from '../src/browser/bridge.ts'
import { BridgeClient } from '../src/browser/bridge-client.ts'
import { TunnelHealth } from '../src/control/tunnel-health.ts'
import { deploymentReport } from '../src/hosts/report.ts'
import { listenMcp } from '../src/mcp/server.ts'

const shots = process.argv[2]
const dir = await realpath(await mkdtemp(join(tmpdir(), 'gemux-ui-')))
const stateDir = join(dir, 'state')
const path = join(dir, 'gemux.yaml')
let browser, consoleWeb, server, config, store, tunnel, bridge, engine
function history() {
  // Store event timestamps, not the latest list refresh time, drive the chart.
  const clock = Date.now
  const now = clock()
  const samples = [
    ['completed', '补充边界测试', 'test/bounds', 540, 420],
    ['completed', '记录接口变更', 'docs/protocol', 470, 279],
    ['queued', '更新键盘操作说明', 'feature/navigation', 40],
    ['active', '检查依赖顺序', 'test/checks', 68],
    ['active', '修复配置回读', 'fix/config', 275],
    ['active', '检查导航焦点', 'feature/navigation', 158],
  ]
  try {
    samples.forEach(([status, prompt, branch, start, end], i) => {
      Date.now = () => now - (6 - i) * 1000
      const identity = String(i + 1).repeat(64)
      const tree_id = String(i === 2 ? 5 : i).repeat(64)
      const { binding_id } = store.bind({ identity, tree_id })
      const delegation_id = 'ui-' + i
      store.createDelegation({
        binding_id, delegation_id, signature: 'request', caller: 'local', status,
        data: {
          agent: i === 0 ? 'hermes' : i % 2 ? 'pi' : 'claude', mode: 'patch',
          workspace: i === 0 ? 'host-' + 'b'.repeat(24) : 'ui.test', branch,
          owner: i === 4 ? 'repair' : 'developer', next_action: 'none', identity, session: 'private-id',
          request: { prompt: prompt + '\nprivate detail' },
          web: i === 5 ? { mode: 'chat', model: 'neon', thinking: 'high' } : { mode: 'task', model: 'neon' },
          progress: {
            plan: { steps: ['读取现有状态', '更新实现', '运行检查'].map((description, id) => ({ id: String(id), description })) },
            completed: end ? ['0', '1', '2'] : status === 'queued' ? [] : ['0', '2'],
            patches: [{ paths: ['src/forms/input.ts', 'test/units.ts'] }],
          },
          delivery: end ? { source: 'original', host_received: true, displayed: false, bytes: 6, body: 'hidden' } : undefined,
        },
      })
      if (status === 'queued') return
      Date.now = () => now - start * 1000
      store.audit({ delegation_id, kind: 'stage_started' })
      if (end) {
        Date.now = () => now - end * 1000
        store.audit({ delegation_id, kind: 'delivery' })
      }
    })
  } finally { Date.now = clock }
}
try {
  const source = [
    'server:', '  mcp_secret: ${SOUTH}', '  admin_token: ${ADMIN}', 'upstream_agents:',
    '  - id: pi', '    type: native', '    adapter: pi', '    token: ${CLIENT}', '    workspaces: [ui.test]',
    '    templates: [managed]',
    '  - id: claude', '    type: native', '    adapter: stdio', '    token: ${STDIO}', '    workspaces: [ui.test]',
    '  - id: omp', '    type: native', '    adapter: pi', '    token: ${OMP}', '    workspaces: [ui.test]',
    '  - id: hermes', '    type: native', '    adapter: stdio', '    token: ${HERMES}',
    '    policy_source: host', '    workspaces: []',
    'workspaces:', '  ui.test:', '    root: ./workspace', '    trusted: true', '    presets:',
    '      lint: {cmd: node, args: [--version], usage: [verify], kind: check}',
    '      suite: {cmd: node, args: [--version], usage: [verify], kind: test, depends_on: [lint]}',
    'discovery:', '  trusted_roots: [./projects]', '  monorepo_globs: ["*"]', '  exclude: [excluded]',
    '  templates:', '    managed:', '      approved: true', '      match: [managed]',
    '      policy: {review: required, gatekeeper: {max_self_heal_retries: 0}}',
    'bridge: {port: 8792, public_origin: https://stable.example.test}', '',
  ].join('\n')
  const token = () => randomBytes(32).toString('hex')
  await mkdir(join(dir, 'workspace'))
  await mkdir(join(dir, 'projects'))
  await writeFile(path, source)
  config = await ConfigManager.open(path, { stateDir, env: {
    SOUTH: token(), ADMIN: token(), CLIENT: token(), STDIO: token(), OMP: token(), HERMES: token(),
  } })
  store = new Store(stateDir)
  const clipboard = []
  // Load actual adapter files into an isolated package layout. The UI only
  // manages configuration files. It must not run a user CLI or access $HOME.
  const pkg = join(dir, 'package')
  const cliPath = join(pkg, 'dist/cli.js')
  await mkdir(dirname(cliPath), { recursive: true })
  for (const file of [cliPath, join(pkg, 'dist/index.js')]) await writeFile(file, "throw Error('Not a CLI fixture')")
  for (const file of ['omp/gemux.js', 'hermes/__init__.py', 'hermes/north.mjs', 'hermes/plugin.yaml']) {
    const to = join(pkg, 'examples', file)
    await mkdir(dirname(to), { recursive: true })
    await copyFile(new URL('../examples/' + file, import.meta.url), to)
  }
  const pairing = token()
  bridge = new HostBridge({ token: pairing, pages: store.pages, maxTabs: 12, capacity: 8 })
  const host = new BridgeClient({ token: pairing, url: await bridge.listen({ port: 0 }) })
  engine = new Engine({ store, config, dispatcher: bridge })
  let returned = false
  tunnel = new TunnelHealth(config.current, async (url, signal) => {
    // Only the edge is replaced. Forward the generated credential-free path
    // through the real south listener so an arbitrary 404 cannot pass the check.
    if (url.origin !== 'https://stable.example.test' || url.pathname.includes(config.current.server.mcp_secret)) return false
    const response = await fetch(new URL(url.pathname, server.southUrl), { signal, redirect: 'error' })
    returned = response.status === 404 && (await response.text()) === ''
    return returned
  })
  consoleWeb = await startConsole({ stateDir, config, store, engine, tunnel, onboarding: { home: dir, cliPath },
    runtime: () => ({ northRunning:!!server,southRunning:!!server, primaryLinked: engine.primaryLinked, web: bridge.connected, executor: bridge.connected, hostTabLimit: bridge.hostTabLimit,
      concurrency: bridge.capacity, tabs: bridge.tabCount }), writeClipboard: async value => { clipboard.push(value) } })
  server = await listenMcp({ config: () => config.current, host: engine,
    testLoopback: true, console: consoleWeb, tunnel, nativeCall: engine.nativeSouth.bind(engine) })
  const origin = new URL(server.northUrl).origin
  const summary = () => deploymentReport(config.current, stateDir, Number(new URL(origin).port))
  assert.equal((await fetch(origin+'/console-api/report')).status,403)
  assert.equal((await fetch(origin+'/console-api/deployment')).status,401)
  const firstReport = await summary()
  assert.equal(firstReport.daemon,'online')
  assert.equal(firstReport.verified,false)
  assert(!JSON.stringify(firstReport).includes(config.current.server.mcp_secret))
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, colorScheme: 'light' })
  // Every navigation, including first login, gets a fresh, in-memory clipboard.
  await page.addInitScript(() => {
    window.writes = []
    Object.defineProperty(navigator,'clipboard',{value:{
      async write(items) {
        if (window.rejectWrite) throw new DOMException('Denied','NotAllowedError')
        const value=await (await items[0].getType('text/plain')).text()
        window.writes.push({method:'write',value})
      },
      async writeText(value){window.writes.push({method:'writeText',value})},
    }})
  })
  page.setDefaultTimeout(4500)
  const failures = []
  page.on('pageerror', error => failures.push(error.message))
  page.on('console', message => { if (/Content Security Policy/i.test(message.text())) failures.push('CSP') })
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin === origin) return route.continue()
    failures.push('External request')
    return route.abort()
  })
  const shot = async name => {
    if (!shots) return
    await mkdir(shots, { recursive: true })
    await page.mouse.move(1, 1)
    const modal = await page.locator('dialog[open]').count() > 0
    // The fixed skip link sits above the viewport until focused. Capture
    // full-page shots from the top so its off-screen box stays out of the image.
    const scroll = !modal && await page.evaluate(() => window.scrollY)
    if (scroll) await page.evaluate(() => window.scrollTo(0, 0))
    try {
      await page.screenshot({ path: join(shots, name + '.png'), fullPage: !modal, animations: 'disabled' })
    } finally {
      if (scroll) await page.evaluate(y => window.scrollTo(0, y), scroll)
    }
  }
  const click = (name, container = page) => container.getByRole('button', { name, exact: true }).click()
  const drill = (name, container = page) => container.getByRole('button', { name }).click()
  const stable = () => page.waitForFunction(() => !document.body.hasAttribute('aria-busy'))
  const fits = async (width, height = 850) => {
    await page.setViewportSize({ width, height })
    const problems = await page.evaluate(async () => {
      await new Promise(requestAnimationFrame)
      const containers = document.querySelectorAll('.card, .modal-body, .detail-body, .unit, .toolbar, .titlebar, .tasks, .lane, footer, .rail, .top, .top-tools, html')
      const issues = [...containers].filter(n => n.clientWidth && n.scrollWidth > n.clientWidth + 2)
        .map(n => [n.className || n.tagName, n.clientWidth, n.scrollWidth])
      if (innerWidth <= 750) for (const title of document.querySelectorAll('.bar-title')) {
        if (title.clientHeight < 14 || !title.clientWidth) issues.push('Collapsed timeline title')
      }
      return issues
    })
    assert.deepEqual(problems, [], 'overflow at ' + width + ': ' + JSON.stringify(problems))
  }
  const sheet = page.getByRole('dialog')
  const applyButton = page.getByRole('button', {name:'应用配置', exact:true})
  const master = page.getByRole('switch', {name:'委派', exact:true})
  const applyDraft = async () => {
    await click('应用配置')
    await click('应用配置', sheet)
    await stable()
    await sheet.waitFor({ state: 'hidden' })
  }
  const link = name => page.getByRole('navigation').getByRole('button', { name, exact: true }).click()
  const firstPassword = token()
  const password = ' ' + token() + ' '
  let passwordChanges = 0
  page.on('request', req => {
    if (req.url() === origin + '/console-api/login' && req.postDataJSON()?.action === 'change-password') passwordChanges++
  })
  const input = label => page.getByLabel(label, { exact: true })
  const signIn = async value => {
    await page.getByRole('heading', { name: '登录 gemux' }).waitFor()
    assert.equal(await input('账号').inputValue(), 'admin')
    assert.equal(await input('账号').getAttribute('autocomplete'), 'username')
    assert.equal(await input('密码').getAttribute('autocomplete'), 'current-password')
    assert.equal(await input('密码').getAttribute('type'), 'password')
    await input('密码').fill(value)
    await click('登录')
    await stable()
  }
  const login = async () => {
    await signIn(password)
    await page.getByRole('button', { name: '退出', exact: true }).waitFor()
  }
  await page.goto(origin)
  await page.getByRole('heading', { name: '登录 gemux' }).waitFor()
  assert.equal(await page.locator('nav').count(), 0)
  await fits(375, 700)
  await shot('login')
  await fits(1440, 960)
  assert(!await page.getByText('ui.test').count())
  await signIn('888888')
  await click('退出登录', sheet)
  await stable()
  await signIn('888888')
  await sheet.getByText('确认首次登录').waitFor()
  const setupId = await sheet.locator('#setup-id').innerText()
  assert.match(setupId, /^[a-f0-9]{24}$/i)
  await fits(320, 580)
  await shot('password-confirm-device')
  await page.reload()
  assert.equal(await sheet.locator('#setup-id').innerText(), setupId)
  const approval = await fetch(origin + '/console-api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', origin },
    body: JSON.stringify({ action: 'approve-setup', setupId, code: (await readFile(join(stateDir, 'console-login'), 'utf8')).trim() }),
  })
  assert.equal(approval.status, 200)
  await sheet.getByText('设置管理员密码').waitFor()
  assert([401, 403].includes(await page.evaluate(async () => (await fetch('/console-api/config')).status)))
  await page.reload()
  await sheet.getByText('设置管理员密码').waitFor()
  assert.equal(await input('当前密码').count(), 0)
  assert.equal(await input('新密码').getAttribute('autocomplete'), 'new-password')
  assert.equal(await input('确认新密码').getAttribute('autocomplete'), 'new-password')
  await fits(320, 580)
  await shot('password-first')
  await click('显示新密码', sheet)
  assert.equal(await input('新密码').getAttribute('type'), 'text')
  await click('隐藏新密码', sheet)
  assert.equal(await input('新密码').getAttribute('type'), 'password')
  await input('新密码').fill('888888')
  await input('确认新密码').fill('888888')
  await click('保存密码', sheet)
  await sheet.getByRole('alert').waitFor()
  assert.equal(await input('新密码').getAttribute('aria-invalid'), 'true')
  await input('新密码').fill(firstPassword)
  await input('确认新密码').fill(password)
  await click('保存密码', sheet)
  await sheet.getByText(/不一致/).waitFor()
  assert.equal(passwordChanges, 0)
  await input('确认新密码').fill(firstPassword)
  await input('确认新密码').press('Enter')
  await sheet.waitFor({ state: 'hidden' })
  await stable()
  assert.equal(passwordChanges, 1)
  await link('设置')
  const language = page.getByRole('combobox', { name: '界面语言' })
  await language.selectOption('en')
  await page.getByRole('button', { name: 'Sign out', exact: true }).waitFor()
  assert.equal(await page.locator('html').getAttribute('lang'), 'en')
  await page.reload()
  const english = page.getByRole('combobox', { name: 'Language' })
  await english.waitFor()
  assert.equal(await english.inputValue(), 'en')
  await fits(375, 700)
  await fits(1440, 960)
  await english.selectOption('zh-CN')
  await language.waitFor()
  assert.equal(await applyButton.count(), 0)
  assert.equal(await page.getByLabel('设置范围').count(), 0)
  assert.doesNotMatch(await page.locator('main').innerText(), /项目范围|模型与执行|暂停所有新委派|独立审计|Agent 委派方式|修改密码|预览配置/)
  assert.equal(await page.locator('.rail-item').count(), 4)
  assert.equal(await page.locator('.brand .version').count(), 0)
  assert.match(await page.locator('footer').innerText(), /v\d+\.\d+\.\d+/)
  const noticesAtSetup = page.getByRole('switch', { name: '重要通知' })
  await noticesAtSetup.click()
  assert(await language.isDisabled())
  const navBox = await page.locator('header nav').boundingBox()
  const applyBox = await applyButton.boundingBox()
  assert(applyBox.y >= navBox.y + navBox.height - 1)
  assert(Math.abs(applyBox.x + applyBox.width / 2 - navBox.x - navBox.width / 2) < 2)
  await shot('pending-config')
  for (const width of [320, 375, 750, 751, 989, 1040, 1440]) await fits(width)
  await click('退出')
  await sheet.getByText(/尚未应用/).waitFor()
  await click('取消', sheet)
  const pendingNotice = await noticesAtSetup.getAttribute('aria-checked')
  await link('高级设置')
  assert.equal(await applyButton.count(), 1)
  assert.doesNotMatch(await page.locator('main').innerText(), /服务控制/)
  await drill('修改密码')
  await fits(375, 620)
  await shot('password-change')
  assert.equal(await input('当前密码').getAttribute('autocomplete'), 'current-password')
  await input('当前密码').fill('888888')
  await input('新密码').fill(password)
  await input('确认新密码').fill(password)
  await click('保存密码', sheet)
  await sheet.getByText(/当前密码不正确/).waitFor()
  await input('当前密码').fill(firstPassword)
  const attempted = passwordChanges
  await input('确认新密码').evaluate(field => { field.form.requestSubmit(); field.form.requestSubmit() })
  await sheet.waitFor({ state: 'hidden' })
  await stable()
  assert.equal(passwordChanges, attempted + 1)
  await link('常用设置')
  assert.equal(await noticesAtSetup.getAttribute('aria-checked'), pendingNotice)
  assert.equal(await readFile(path, 'utf8'), source)
  await noticesAtSetup.click()
  assert.equal(await applyButton.count(), 0)
  await click('退出')
  await stable()
  await signIn(firstPassword)
  await page.getByText(/账号或密码不正确/).waitFor()
  assert.equal(await input('密码').inputValue(), '')
  await fits(1440, 960)
  await login()
  await link('概览')
  console.log('PASS mandatory first password, password change with draft, rejected old password, fresh login')
  await page.getByText('尚无委派记录').waitFor()
  await shot('empty')
  history()
  await click('刷新')
  await page.locator('[data-task="ui-5"]').waitFor()
  assert.equal(await page.locator('[data-task]').count(), 6)
  await shot('overview')
  await page.keyboard.press('/')
  await page.locator('#query').fill('NAVIGATION')
  assert.equal(await page.locator('[data-task]').count(), 2)
  await page.locator('#query').fill('absent')
  await page.getByText('没有匹配的委派').waitFor()
  await click('显示全部')
  await click('等待中')
  assert.equal(await page.locator('[data-task]').count(), 1)
  await click('全部')
  await page.locator('[data-task="ui-5"]').click()
  await page.locator('#task-title').waitFor()
  await page.getByText('工作树详情', { exact: true }).click()
  await page.getByText('Chat · Neon High', { exact: true }).waitFor()
  await page.getByText('工作树详情', { exact: true }).click()
  assert.deepEqual(await page.locator('.plan li.checked').allTextContents(), ['已完成读取现有状态', '已完成运行检查'])
  await shot('detail')
  await page.getByText('验收与交付记录').click()
  await page.keyboard.press('ArrowRight')
  await page.waitForSelector('.timeline')
  assert.equal(await page.locator('.detail-body details[open]').count(), 1)
  await click('下一项')
  await page.locator('.detail-title h2').getByText('修复配置回读').waitFor()
  assert.equal(await page.locator('.detail-body details[open]').count(), 0)
  await fits(1040)
  await page.keyboard.press('/')
  await page.locator('#query').fill('no-match')
  await page.getByText('所选委派不在当前结果中').waitFor()
  await page.keyboard.press('Escape')
  await fits(1039)
  await page.waitForSelector('#drawer[open]')
  assert.equal((await page.locator('#drawer').boundingBox()).width,750)
  await fits(375)
  await shot('drawer')
  await page.keyboard.press('Escape')
  await page.waitForSelector('#drawer', { state: 'detached' })
  await click('切换深色')
  for (const width of [320, 374, 375, 750, 751, 880, 989, 1040, 1440]) {
    await fits(width)
    if (width === 375 || width === 1440) await shot('timeline-' + width)
  }
  assert.equal(await page.locator('.tracks').count(), 5)
  await click('切换浅色')
  await click('列表')
  for (const width of [320, 374, 375, 750, 751, 880, 989, 1040, 1440]) {
    await fits(width)
    if (width === 375) await shot('list-375')
  }
  assert.equal(await page.getByRole('button',{name:'暂停新委派'}).count(),0)
  assert.equal(await master.getAttribute('aria-checked'), 'true')
  const agentModes = config.current.upstream_agents.map(a => a.delegation)
  const dragMaster = async on => {
    const { x, y, width, height } = await master.boundingBox()
    assert.deepEqual([width, height], [38, 22])
    await page.mouse.move(x + (on ? 10 : 28), y + 11)
    await page.mouse.down()
    await page.mouse.move(x + (on ? 28 : 10), y + 11, {steps: 6})
    await page.mouse.up()
    await stable()
    assert.equal(await master.getAttribute('aria-checked'), String(on))
    assert.equal(config.current.server.pause_new, !on)
    const color = await master.evaluate(el => getComputedStyle(el).backgroundColor)
    assert.equal(color, on ? 'rgb(22, 172, 104)' : 'rgb(230, 66, 70)')
    assert.equal(await applyButton.count(), 0)
  }
  await dragMaster(false)
  await dragMaster(true)
  await master.click()
  await stable()
  assert(config.current.server.pause_new)
  assert.equal(await master.getAttribute('aria-checked'), 'false')
  assert.equal(await sheet.count(), 0)
  assert.equal(await applyButton.count(), 0)
  await page.getByText(/已暂停新委派/).waitFor()
  await shot('paused')
  await link('设置')
  await link('验收与审计')
  await click('减少一次')
  assert.equal(await applyButton.count(), 1)
  await master.press('Space')
  await stable()
  assert(!config.current.server.pause_new)
  assert.deepEqual(config.current.upstream_agents.map(a => a.delegation), agentModes)
  assert.equal(config.current.server.max_self_heal_retries, 3)
  assert.equal(await applyButton.count(), 1)
  const beforeDraft = await readFile(path, 'utf8')
  const backupsBeforeDraft = (await config.backups()).length
  console.log('PASS task views, filters, detail, keyboard, responsive layouts, direct pause and resume with pending draft')
  await click('应用配置')
  await sheet.getByText('server.max_self_heal_retries').waitFor()
  assert.equal(await readFile(path, 'utf8'), beforeDraft)
  await click('应用配置', sheet)
  await stable()
  await sheet.waitFor({ state: 'hidden' })
  assert.equal(config.current.server.max_self_heal_retries, 2)
  assert.equal((await config.backups()).length, backupsBeforeDraft + 1)
  assert.equal(await host.poll(7), null)
  await host.archived([], 0)
  await click('刷新')
  await link('浏览器与资源')
  assert(await page.getByRole('switch', { name: '后台运行' }).isDisabled())
  assert(await page.getByLabel('浏览器驻留').isDisabled())
  assert.equal(await page.getByText('由独立宿主管理', { exact: true }).count(), 2)
  await page.getByText(/当前生效上限 7 · 资源紧张/).waitFor()
  await page.getByText(/当前生效上限 7 · 同一棵/).waitFor()
  await page.getByLabel('标签上限').selectOption('2')
  await page.getByLabel('并发上限').selectOption('4')
  assert.equal(await page.getByLabel('并发上限').inputValue(), '')
  await click('应用配置')
  await click('放弃草稿', sheet)
  await click('放弃修改', sheet)
  await sheet.waitFor({ state: 'hidden' })
  assert.equal(config.configured.egolite.max_tabs, undefined)
  await link('连接')
  const connectionPage = page.locator('main')
  await connectionPage.getByRole('heading', { name:'连接', exact:true }).waitFor()
  const topology = connectionPage.getByRole('group', {name:'网络架构'})
  await topology.waitFor()
  assert.equal(await topology.locator('.path-track').getByRole('button').count(),4)
  const blocks = connectionPage.locator('.connect-grid .card')
  assert.equal(await blocks.count(),4)
  assert(await connectionPage.evaluate(main => main.querySelector('.topology').getBoundingClientRect().bottom <=
    main.querySelector('.connect-grid').getBoundingClientRect().top))
  for (const label of ['Agent','Tailscale','Gemini MCP','Ego Lite']) {
    assert.equal(await connectionPage.getByRole('heading',{name:label,exact:true}).count(),1)
  }
  await click('嗅探')
  await stable()
  assert.equal(await page.getByRole('button',{name:'首次设置'}).count(),0)
  await click('本机通信')
  await sheet.getByText('本机通信 · Agent MCP',{exact:true}).waitFor()
  await click('完成',sheet)
  await click('原会话收件')
  await sheet.getByText('最近交付记录').waitFor()
  assert(await sheet.getByRole('button',{name:/自动委派|手动委派/}).count()>0)
  await click('完成',sheet)
  const locationMode=page.getByRole('group',{name:'Ego Lite 运行位置'})
  await click('远程设备',locationMode)
  await sheet.getByText('远程部署引导').waitFor()
  await click('取消',sheet)
  assert.equal(await locationMode.getByRole('button',{name:'远程设备'}).getAttribute('aria-pressed'),'false')
  await click('安装 Prompt')
  await sheet.getByText('安装 Prompt',{exact:true}).waitFor()
  assert.equal((await sheet.boundingBox()).width,750)
  await sheet.getByLabel('安装范围').selectOption('client')
  assert.match(await sheet.getByLabel('Agent Prompt').inputValue(), /gemux Host/)
  await page.keyboard.press('Escape')
  await click('测试委派')
  assert.match(await sheet.getByLabel('Agent Prompt').inputValue(),/原会话收件/)
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('.setup-indicators').count(),0)
  await page.goto(origin+'/?page=connect&setup=1&focus=host')
  await sheet.getByText('最近心跳').waitFor()
  for (const [w,h,expected] of [[1440,900,750],[800,500,750],[375,800,375],[1440,900,750]]) {
    await fits(w,h)
    assert.equal((await sheet.boundingBox()).width,expected)
  }
  assert.equal(await page.locator('.setup-node').count(),0)
  assert.equal(await page.locator('.setup-indicators button').count(),0)
  await page.keyboard.press('Escape')
  await fits(375)
  await fits(1440)
  await page.goto(origin+'/?page=connect&focus=report')
  await sheet.getByText('部署报告',{exact:true}).waitFor()
  assert.equal(await sheet.getByRole('link',{name:'打开 gemux 管理后台'}).getAttribute('href'),firstReport.managementUrl)
  assert.equal(await page.locator('.setup-indicators').count(),0)
  await page.keyboard.press('Escape')
  console.log('PASS installation deep links, no duplicate progress strip and shared deployment report')
  await click('查看报告')
  await sheet.getByText('部署报告', {exact:true}).waitFor()
  await page.keyboard.press('Escape')
  console.log('PASS connection topology, four panels, read-only detection and scoped setup prompts')
  const hostState = (name, pattern) => page.locator('.agent-list .unit')
    .filter({ has: page.getByRole('button', { name: name + ' 设置', exact: true }) })
    .filter({ hasText: pattern }).waitFor()
  await hostState('OMP', /服务端已登记.*适配器未安装/)
  await hostState('Hermes', /服务端已登记.*适配器未安装/)
  const agentMode = name => page.getByRole('group', { name: name + ' 委派方式', exact: true })
  await click('自动', agentMode('Hermes'))
  await click('Hermes 设置')
  assert.match(await sheet.innerText(), /继承当前工作树/)
  assert.doesNotMatch(await sheet.innerText(), /尚未关联|仍需项目和全局允许/)
  assert.equal(await sheet.getByLabel('宿主委派方式').count(), 0)
  const retiredWebControls = /Chat|High|思考等级|允许退回|同模式 Auto|自定义组合/
  assert.doesNotMatch(await sheet.innerText(), retiredWebControls)
  assert.match(await sheet.innerText(), /Task/)
  await sheet.getByLabel('开发模型', { exact: true }).selectOption('carbon')
  await fits(320, 640)
  await shot('agent-web')
  await click('预览配置', sheet)
  await sheet.getByText('Agent · hermes · delegation').waitFor()
  assert.match(await sheet.innerText(), /普通.*任务/)
  assert.equal(config.current.upstream_agents[3].delegation, 'manual')
  await click('应用配置', sheet)
  await stable()
  assert.equal(config.current.upstream_agents[3].delegation, 'auto')
  assert.deepEqual(config.current.upstream_agents[3].web, { model: 'carbon' })
  assert.deepEqual(config.current.upstream_agents[3].workspaces, [])
  assert.equal(config.current.server.delegation, 'manual')
  await link('设置')
  await link('常用设置')
  // Existing scoped configurations stay supported without a scope picker in Settings.
  const legacyConfig = async (action, changes) => page.evaluate(async ({action, changes}) => {
    const { csrf } = await (await fetch('/console-api/session')).json()
    const { revision } = await (await fetch('/console-api/config')).json()
    const res = await fetch('/console-api/config/' + action, {
      method:'POST', headers:{'Content-Type':'application/json', 'X-Gemux-CSRF':csrf},
      body:JSON.stringify(changes ? { revision, changes } : {}),
    })
    if (!res.ok) throw Error('Legacy config action failed: ' + action + ' ' + res.status)
    return res.json()
  }, {action, changes})
  await legacyConfig('apply', [{path:['session_preferences','1'.repeat(64),'web','model'], value:'auto'}])
  assert.equal(config.current.session_preferences['1'.repeat(64)].web.model, 'auto')
  await page.reload()
  await link('连接')
  await click('Hermes 设置')
  await sheet.getByLabel('开发模型', {exact:true}).selectOption('')
  await page.keyboard.press('Escape')
  await click('手动', agentMode('Hermes'))
  await applyDraft()
  assert.equal(config.current.upstream_agents[3].delegation, 'manual')
  assert.equal(config.current.upstream_agents[3].web?.model, undefined)
  // The checkbox only scopes the next mode clicks. Check both tabs before persisting a draft.
  const bulk = page.getByRole('checkbox', { name: '应用到全部', exact: true })
  const defaultMode = page.getByRole('group', { name: '全局委派方式', exact: true })
  for (const width of [320, 750, 751, 1040, 1041, 1440]) await fits(width)
  await click('去设置')
  assert(!await bulk.isChecked())
  for (const width of [320, 750, 751, 1040, 1041, 1440]) await fits(width)
  await click('自动', defaultMode)
  await applyDraft()
  assert.equal(config.current.server.default_delegation, 'auto')
  assert.deepEqual(config.current.upstream_agents.map(a => a.delegation), ['manual', 'manual', 'manual', 'manual'])
  await bulk.check()
  assert.equal(await page.getByRole('button', { name: '应用配置' }).count(), 0)
  await click('自动', defaultMode)
  await bulk.uncheck()
  await click('关闭', defaultMode)
  await link('连接')
  for (const name of ['Pi', 'Claude Code', 'OMP', 'Hermes']) {
    assert.equal(await agentMode(name).getByRole('button', {name:'自动'}).getAttribute('aria-pressed'), 'true')
  }
  await click('去设置')
  await bulk.check()
  await link('连接')
  await click('去设置')
  assert(!await bulk.isChecked())
  await bulk.check()
  await click('应用配置')
  await click('放弃草稿', sheet)
  await click('放弃修改', sheet)
  await stable()
  assert(!await bulk.isChecked())
  assert.equal(await defaultMode.getByRole('button', { name:'自动' }).getAttribute('aria-pressed'), 'true')
  await bulk.check()
  await click('自动', defaultMode)
  await applyDraft()
  assert(!await bulk.isChecked())
  assert(config.current.upstream_agents.every(a => a.delegation === 'auto'))
  await bulk.check()
  await click('手动', defaultMode)
  await applyDraft()
  assert(config.current.upstream_agents.every(a => a.delegation === 'manual'))
  await link('连接')
  console.log('PASS new agent default, explicit bulk selection, same-value click and scoped drafts')
  await click('OMP 设置')
  assert.match(await sheet.innerText(), /自动委派仍需项目和全局允许/)
  await page.keyboard.press('Escape')
  console.log('PASS host-mode delegation, empty project list, dynamic session preferences and static policy contrast')
  await click('检查连接')
  await sheet.getByText('SQLite').waitFor()
  await sheet.getByText(/已确认请求回到本机服务/).waitFor()
  // The visibility event enters the same loader as the eight-second poll.
  const pollOpenSheet = async () => {
    const response = page.waitForResponse(r => r.url() === origin + '/console-api/overview')
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await (await response).finished()
  }
  const onlyIssues=sheet.getByRole('checkbox',{name:'仅看异常'})
  await onlyIssues.check()
  const reportToggle = await onlyIssues.elementHandle()
  await pollOpenSheet()
  assert(await reportToggle.evaluate(el => el.isConnected && el.checked))
  assert.equal(await sheet.getByText('通过',{exact:true}).count(),0)
  assert(await sheet.getByText('待处理',{exact:true}).count()>0)
  await onlyIssues.uncheck()
  await sheet.getByText('SQLite',{exact:true}).waitFor()
  assert(returned && tunnel.online)
  await page.keyboard.press('Escape')
  await sheet.waitFor({ state: 'hidden' })
  assert.doesNotMatch(await topology.locator('.path-track').innerText(),/待首次领取|待处理|离线|已验证/)
  await topology.locator('.loop').click()
  await sheet.getByText('原生 MCP · 本次委派验证').waitFor()
  await page.keyboard.press('Escape')
  assert.equal(await topology.locator('.path-node:last-child .path-icon.ok').count(),0)
  await page.locator('.connect-grid').getByText('待首次领取', {exact:true}).waitFor()
  await drill('HTTPS 入口')
  await sheet.getByText('已确认在线').waitFor()
  await page.keyboard.press('Escape')
  console.log('PASS authenticated 7-slot bridge capacity, inactive built-in controls and credential-free loopback tunnel return')
  for(const [node,detail] of [['开发主机','Agent MCP'],['设备通信','通信与映射'],['浏览器设备','资源使用'],['云端工具','HTTPS 连通性']]){
    await topology.getByRole('button',{name:new RegExp(node)}).click()
    await sheet.getByText(detail,{exact:true}).waitFor()
    assert(await sheet.locator('.inspection-dot').count()>0)
    await fits(375)
    await click('完成',sheet)
  }
  await fits(1440)
  await drill('gemux Host')
  await sheet.getByText('最近心跳').waitFor()
  await page.keyboard.press('Escape')
  await page.locator('main h1').focus()
  await shot('connect')
  // Simulate the remote device only. A browser receives the private link only on explicit copy.
  const device = 'e'.repeat(16)
  const offer = {id:'f'.repeat(24),device,until:Date.now()+60000,approved:false}
  const approvals = []
  const viewPath = origin + '/console-api/{overview,hosts}'
  const authorizePath = origin + '/console-api/device/connector'
  let browserHost = {paired:false,online:false}
  let loopFixture
  const network = {state:'online',serve:true,funnel:true}
  await page.route(viewPath, async route => {
    const response = await route.fetch()
    const json = await response.json()
    json.web = json.executor = browserHost.online && browserHost.state==='ready'
    json.connections = {mode:'remote',privateGateway:true,network,host:browserHost}
    json.topology=projectTopology({
      config:{current:{...config.current,bridge:{...config.current.bridge,private_origin:'https://private.example.test:8443'}}},
      store, bridge:{...browserHost,devices:{current:browserHost.paired?browserHost:undefined},browserEvidence:browserHost},
      runtime:()=>({northRunning:true,southRunning:true,primaryLinked:!!loopFixture}),
    },network,[{host:'omp',agent:'omp',detected:true,status:'managed'}],{status:'ok',detail:'已确认请求回到本机服务'},['omp'])
    if(loopFixture) json.verificationLoop=loopFixture
    await route.fulfill({response,json})
  })
  const hostActions = async expected => {
    await click('刷新')
    await stable()
    await drill('gemux Host')
    await sheet.getByText('最近心跳').waitFor()
    assert.deepEqual(await sheet.getByRole('button', {name:/Prompt/}).allTextContents(), expected)
  }
  await hostActions(['安装 Prompt'])
  assert.doesNotMatch(await page.locator('.issue-note').innerText(), /修复/)
  await fits(375)
  await shot('host-install')
  await click('安装 Prompt',sheet)
  assert.match(await sheet.getByLabel('Agent Prompt').inputValue(), /--remote auto/)
  await page.keyboard.press('Escape')
  await drill('gemux Host')
  const refreshDevice = sheet.getByRole('button',{name:'刷新设备'})
  await refreshDevice.focus()
  browserHost.pending = [{name:'browser-demo',id:device,until:Date.now()+300000}]
  // First arrival must be visible with no user action or synthetic event.
  await sheet.getByText(/剩余时间.*\d\d:\d\d/).waitFor({timeout:12000})
  assert(await refreshDevice.evaluate(el => el === document.activeElement))
  await click('配对',sheet)
  const confirmPair = sheet.getByRole('button',{name:'确认连接'})
  const previousConfirm = await confirmPair.elementHandle()
  browserHost.pending = [{name:'replacement',id:'d'.repeat(16),until:Date.now()+300000}]
  await pollOpenSheet()
  await sheet.getByText(/配对请求已过期/).waitFor()
  assert(await previousConfirm.evaluate(el => el.isConnected && el.disabled))
  assert(!(await sheet.innerText()).includes('replacement'))
  await click('取消',sheet)
  browserHost.pending = [{name:'browser-demo',id:device,until:Date.now()+2000}]
  await pollOpenSheet()
  await sheet.getByText('browser-demo',{exact:true}).waitFor()
  await click('配对',sheet)
  await sheet.getByText(/配对请求已过期/).waitFor()
  assert(await confirmPair.isDisabled())
  await click('取消',sheet)
  await sheet.getByText(/配对请求已过期/).waitFor()
  assert(await sheet.getByRole('button',{name:'配对',exact:true}).isDisabled())
  browserHost.pending = [{name:'browser-demo',id:device,until:Date.now()+300000}]
  const devicePath = origin + '/console-api/device'
  const attempts = []
  await page.route(devicePath,route => {
    attempts.push(route.request().postDataJSON())
    browserHost.pending[0].approved = true
    return route.fulfill({json:{host:browserHost}})
  })
  await pollOpenSheet()
  await click('配对',sheet)
  await confirmPair.click()
  await sheet.getByText('等待激活',{exact:true}).waitFor()
  assert.deepEqual(attempts,[{action:'approve',id:device,previous:null}])
  await page.unroute(devicePath)
  browserHost = {id:device,paired:true,name:'browser-demo',online:true,accountPending:true}
  await pollOpenSheet()
  await sheet.getByText(/尚未绑定/).waitFor()
  await page.keyboard.press('Escape')
  assert.match(await page.locator('.issue-note').innerText(),/尚未绑定/)
  await drill('Google 账号')
  await sheet.getByText(/尚未绑定/).waitFor()
  browserHost = {id:device,paired:true,name:'browser-demo',online:false}
  await pollOpenSheet()
  await sheet.getByText('未核实',{exact:true}).first().waitFor()
  await page.keyboard.press('Escape')
  console.log('PASS open Host tracks pairing, approval expiry, activation and pending account')
  await hostActions(['修复 Prompt'])
  const deviceNode=topology.getByRole('button',{name:/浏览器设备/})
  assert.equal(await deviceNode.locator('.path-icon.off').count(),1)
  await click('修复 Prompt',sheet)
  assert.match(await sheet.getByLabel('Agent Prompt').inputValue(), /保留原配对/)
  await page.keyboard.press('Escape')
  network.state = 'login'
  await hostActions(['网络修复 Prompt'])
  await click('网络修复 Prompt',sheet)
  const repairPrompt=await sheet.getByLabel('Agent Prompt').inputValue()
  assert.match(repairPrompt, /Tailscale 需要登录/)
  assert.match(repairPrompt, /双端通信/)
  assert(!repairPrompt.includes(device))
  await page.keyboard.press('Escape')
  network.state = 'online'
  Object.assign(browserHost,{online:true,state:'ready',legacy:false,browserVersion:'0.6.5.30',spaceName:'gemux-demo',accountVerifiedAt:Date.now(),accountBound:true})
  await hostActions([])
  await page.keyboard.press('Escape')
  await drill('浏览器 专用空间')
  await sheet.getByText('gemux-demo',{exact:true}).waitFor()
  await click('修复 Prompt',sheet)
  assert.match(await sheet.getByLabel('Agent Prompt').inputValue(), /核查 Ego Lite/)
  await page.keyboard.press('Escape')
  await fits(1440)
  console.log('PASS Host actions match installation, approval, offline and online states')
  await click('远程设备',locationMode)
  assert(!await sheet.isVisible())
  await click('本机',locationMode)
  await sheet.getByText('切回本机 Host').waitFor()
  await click('取消',sheet)
  assert.equal(await locationMode.getByRole('button',{name:'远程设备'}).getAttribute('aria-pressed'),'true')
  const copyCalls=[]
  page.on('request',request=>{
    if(request.url().endsWith('/connector/link') || request.url().endsWith('/device/copy')) copyCalls.push(request.postDataJSON())
  })
  const assertCopied=async(method,count)=>{
    await sheet.getByText(/已复制 MCP 链接到当前设备/).waitFor()
    const result=await page.evaluate(()=>window.writes)
    assert.equal(result.length,count)
    assert.equal(result.at(-1).method,method)
    assert(result.at(-1).value==='https://stable.example.test/mcp/'+config.current.server.mcp_secret)
    assert(!(await page.locator('body').innerHTML()).includes(config.current.server.mcp_secret))
    assert.equal(clipboard.length,0)
    assert.deepEqual(copyCalls.at(-1),{origin:'https://stable.example.test'})
  }
  browserHost.online=false
  browserHost.state='offline'
  await click('刷新')
  await stable()
  await drill('HTTPS 入口')
  await sheet.getByText('https://stable.example.test',{exact:true}).waitFor()
  await click('复制 MCP 链接',sheet)
  await assertCopied('write',1)
  await page.keyboard.press('Escape')
  Object.assign(browserHost,{online:true,state:'handback',waitingForHandback:true})
  await click('刷新')
  await stable()
  await drill('gemux Host')
  assert.match(await sheet.innerText(),/在线 · 用户接管/)
  assert.equal(await deviceNode.locator('.path-icon.ok').count(),1)
  assert.match(await sheet.innerText(),/暂停.*交还.*自动恢复/)
  await page.keyboard.press('Escape')
  await drill('Google 账号')
  await sheet.getByText('接管前已核实',{exact:true}).waitFor()
  await click('登录指引',sheet)
  await sheet.getByText(/交还给 Agent/).waitFor()
  await click('完成',sheet)
  await drill('自定义应用')
  assert.doesNotMatch(await sheet.innerText(),/gemux-host-connector|复制命令/)
  const copyLink = sheet.locator('ol li:nth-child(2)').getByRole('button',{name:'复制 MCP 链接'})
  await copyLink.hover()
  assert.match(await sheet.getByRole('tooltip').innerText(),/stable\.example\.test\/mcp\//)
  assert(!((await sheet.innerHTML()).includes(config.current.server.mcp_secret)))
  await sheet.getByText(/始终允许/).first().waitFor()
  for (const width of [320,375,768,1440]) {
    await fits(width)
    const description = await sheet.locator('.mcp-step > span:first-child').boundingBox()
    const copyBox = await copyLink.boundingBox()
    const permissions = await sheet.locator('.permission-step').boundingBox()
    assert(description.y + description.height <= copyBox.y, 'Copy follows the full second step at ' + width)
    assert(copyBox.y + copyBox.height <= permissions.y, 'Copy precedes permissions at ' + width)
    if (width === 375) await shot('mcp-link-mobile')
  }
  await shot('mcp-link')
  assert.match(await sheet.locator('#mcp-tip').innerText(),/复制到当前设备/)
  await copyLink.click()
  await assertCopied('write',2)
  await page.evaluate(()=>{window.rejectWrite=true})
  await copyLink.click()
  await sheet.getByText(/未能确认复制/).waitFor()
  assert.equal(await page.evaluate(()=>window.writes.length),2)
  await page.keyboard.press('Escape')
  browserHost.waitingForHandback=false
  for (const [state,label] of [['login','需要登录'],['captcha','待验证'],['account_mismatch','账号不一致'],['ready','已核实']]) {
    browserHost.state=state
    await click('刷新')
    await stable()
    assert.equal(await deviceNode.locator(state==='ready'?'.path-icon.ok':'.path-icon.blocked').count(),1)
    await drill('Google 账号')
    await sheet.getByText(label,{exact:true}).waitFor()
    await click('完成',sheet)
  }
  assert.match(await page.locator('.connect-grid').innerText(), /通道在线/)
  console.log('PASS device status, trusted current-browser clipboard while offline or user-controlled, denial and handback')
  loopFixture={id:'one-run',steps:Array.from({length:7},(_,i)=>({
    label:'验证步骤 '+(i+1),status:i===6?'failed':'ok',detail:'本次步骤 '+(i+1),
  }))}
  await click('刷新')
  await stable()
  const loop=topology.locator('.loop')
  assert.match(await loop.innerText(),/6 \/ 7/)
  await loop.click()
  await sheet.getByText('失败',{exact:true}).waitFor()
  assert.equal(await sheet.getByText('已完成',{exact:true}).count(),6)
  await click('测试委派',sheet)
  assert.match(await sheet.getByLabel('Agent Prompt').inputValue(),/claim_turn/)
  await page.keyboard.press('Escape')
  await loop.click()
  loopFixture.steps[6].status='ok'
  await pollOpenSheet()
  await sheet.getByRole('button',{name:'重新验证'}).waitFor()
  await page.keyboard.press('Escape')
  await click('刷新')
  await stable()
  assert.match(await loop.innerText(),/收件与展示已验证/)
  await loop.click()
  assert.equal(await sheet.getByText('已完成',{exact:true}).count(),7)
  assert.equal(await sheet.getByRole('button',{name:'重新验证'}).count(),1)
  await page.keyboard.press('Escape')
  loopFixture=undefined
  console.log('PASS one-run verification loop distinguishes partial evidence, failure and seven completed steps')
  browserHost.connectorClaim = {...offer,until:Date.now()+1800}
  await click('刷新')
  await stable()
  await click('核对关联请求')
  await sheet.getByText(/请求已过期或已处理/).waitFor()
  assert(await sheet.getByRole('button',{name:'允许领取一次'}).isDisabled())
  await click('取消',sheet)
  offer.until=Date.now()+60000
  browserHost.connectorClaim = offer
  await page.route(authorizePath, route => {
    approvals.push(route.request().postDataJSON())
    offer.approved = true
    return route.fulfill({json:{approved:true}})
  })
  await click('刷新')
  await click('核对关联请求')
  await sheet.getByText(offer.id,{exact:true}).waitFor()
  await fits(375)
  await shot('host-approval')
  await click('取消',sheet)
  assert.equal(approvals.length,0)
  await click('核对关联请求')
  await click('允许领取一次',sheet)
  await stable()
  assert.deepEqual(approvals,[{id:offer.id,device,confirmed:true}])
  assert.equal(clipboard.length,0)
  assert(!(await page.locator('body').innerText()).includes(config.current.server.mcp_secret))
  await page.unroute(viewPath)
  await page.unroute(authorizePath)
  await click('刷新')
  await stable()
  console.log('PASS remote connector grant confirmation with a simulated browser Host')
  for (const width of [320, 375, 750, 751, 1040, 1440]) await fits(width)
  await click('手动配置')
  await click('下一步', sheet)
  await page.evaluate(()=>{delete navigator.clipboard.write})
  await sheet.getByText('https://stable.example.test',{exact:true}).waitFor()
  await click('复制 MCP 链接',sheet)
  await assertCopied('writeText',3)
  await fits(375)
  await shot('copy-manual')
  await fits(1440)
  await click('选择 Agent', sheet)
  const agentOptions = sheet.getByRole('checkbox')
  assert.equal(await agentOptions.count(), 4)
  for (const box of await agentOptions.all()) await box.uncheck()
  assert(await sheet.getByRole('button', { name: '下一步' }).isDisabled())
  await sheet.getByRole('checkbox').first().check()
  await click('下一步', sheet)
  await click('预览变更', sheet)
  await sheet.getByText('Agent · claude · enabled').waitFor()
  await click('放弃草稿', sheet)
  await click('放弃修改', sheet)
  await stable()
  assert(!engine.primaryLinked)
  await page.getByText(/尚未观察到原生领取/).waitFor()
  // Exercise native claim state via an in-process test executor, not a hardcoded connectivity flag.
  const dispatchSample = async (trigger, key = trigger) => {
    const sample = engine.north({ caller: 'local', agent: 'omp', trigger, session_id: 'ui-session-'+key,
      cwd: join(dir, 'workspace'), modes: ['readonly'] }, 'delegate_turn', {
      delegation_id: 'ui-claim-'+key, prompt: 'Check receipt', mode: 'readonly',
    })
    let jobForHost
    for (let i = 0; i < 100 && !jobForHost; i++) {
      jobForHost = await Promise.race([host.poll(7), sample.then(() => { throw Error('Unexpected early receipt') })])
      if (!jobForHost) await pause(10)
    }
    assert.equal(jobForHost?.delegation_id, 'ui-claim-'+key)
    assert.equal(jobForHost.maxTabs, 7)
    await host.arm(jobForHost, 'settings-page-'+key)
    await host.confirm(jobForHost, 'settings-page-'+key, 'settings-chat-'+key)
    const ticket = { turn_id: jobForHost.turn_id }
    await engine.nativeSouth('claim_turn', ticket, AbortSignal.timeout(3000))
    await engine.nativeSouth('submit_turn', { ...ticket, action: 'deliver', body: 'ok', operation_id: 'finish' }, AbortSignal.timeout(3000))
    const completed = await sample
    assert.equal(completed.status, 'completed')
    const previousAuto = (await summary()).agents.find(a=>a.id==='omp').autoVerified
    if (key === trigger) assert.equal(previousAuto, false)
    await engine.north({ caller:'local', agent:'omp', trigger, session_id:'ui-session-'+key,
      cwd:join(dir,'workspace'), modes:['readonly'] }, 'delegate_turn', {
        action:'acknowledge', delegation_id:'ui-claim-'+key, receipt_sha256:completed.delivery.sha256,
      })
    const acknowledged = await summary()
    assert.equal(acknowledged.verified,true)
    assert.equal(acknowledged.agents.find(a=>a.id==='omp').autoVerified,previousAuto || trigger==='auto')
    return jobForHost.preferences
  }
  await page.goto(origin+'/?page=connect&setup=1')
  await topology.waitFor()
  // Keep this status sheet open while an actual native request changes the facts.
  await page.setViewportSize({width:375,height:480})
  await topology.getByRole('button',{name:/云端工具/}).click()
  const claimRow = sheet.locator('.serviceRow').filter({hasText:'原生工具领取'})
  await claimRow.locator('.inspection-dot:not(.ok)').waitFor()
  const body = sheet.locator('.modal-body')
  const scroll = await body.evaluate(el => el.scrollTop = Math.min(40,el.scrollHeight-el.clientHeight))
  assert(scroll>0)
  await dispatchSample('manual')
  await pollOpenSheet()
  await claimRow.locator('.inspection-dot.ok').waitFor()
  assert.equal(await body.evaluate(el => el.scrollTop),scroll)
  await page.keyboard.press('Escape')
  await fits(1440)
  assert.equal(await topology.locator('.path-node:last-child .path-icon.ok').count(),1)
  console.log('PASS open Gemini Web status follows native claim and preserves scroll')
  await click('刷新')
  await page.waitForURL(url=>!url.searchParams.has('setup'))
  assert(!new URL(page.url()).searchParams.has('setup'))
  await page.goto(origin+'/?page=connect&setup=1&focus=gemini')
  await sheet.getByText('Gemini 自定义应用',{exact:true}).waitFor()
  assert.equal(await page.locator('.setup-indicators').count(),0)
  assert(!new URL(page.url()).searchParams.has('setup'))
  await page.keyboard.press('Escape')
  const allowSample = value => config.change(config.revision, [
    {path:['server','delegation'],value},
    {path:['upstream_agents',2,'delegation'],value},
    {path:['workspaces','ui.test','delegation'],value},
  ],false,()=>{})
  await allowSample('auto')
  await dispatchSample('auto')
  await allowSample('manual')
  console.log('PASS separate manual and auto native receipts in signed reports')
  await click('刷新')
  await page.getByText(/已观察到原生领取成功/).waitFor()
  // The real native fixture submitted and acknowledged, without reading a
  // file or confirming terminal display. A receipt alone is not 7/7 proof.
  assert.match(await loop.innerText(),/原生 MCP · 收件已验证/)
  await loop.click()
  assert.equal(await sheet.getByText('已完成',{exact:true}).count(),5)
  assert.equal(await sheet.getByText('未核实',{exact:true}).count(),2)
  assert.match(await sheet.locator('.unit').filter({hasText:'工具实际调用'}).innerText(),/未核实/)
  assert.match(await sheet.locator('.unit').filter({hasText:'原终端展示'}).innerText(),/宿主未提供展示回执/)
  await page.keyboard.press('Escape')
  await drill('自定义应用')
  await sheet.getByText('已观察到原生领取成功').waitFor()
  assert.equal(await topology.locator('.path-node:last-child .path-icon.ok').count(),1)
  await click('修改提及名', sheet)
  const mention = sheet.getByRole('textbox')
  assert.equal(await mention.inputValue(), '@gemux')
  for (const invalid of ['@ Example', '@Two  Spaces', '@Trailing ', 'Bare']) {
    await mention.fill(invalid)
    assert.equal(await mention.evaluate(input => input.checkValidity()), false)
  }
  const valid = process.env.GEMUX_UI_TEST_MENTION || '@My Tools'
  await mention.fill(valid)
  const field = await mention.elementHandle()
  await pollOpenSheet()
  assert(await field.evaluate(el => el.isConnected))
  assert.equal(await mention.inputValue(),valid)
  await click('加入草稿', sheet)
  await click('应用配置')
  await click('应用配置', sheet)
  await stable()
  assert.equal(config.current.server.app_mention, valid)
  const hostPath = join(dir, '.claude.json')
  const raw = '{"keep":"client-private-value"}\n'
  await writeFile(hostPath, raw)
  await click('Claude Code 设置')
  await drill('客户端配置', sheet)
  await click('预览安装', sheet)
  await sheet.getByText('配套 Hook 文件').waitFor()
  const diff = await sheet.locator('pre').innerText()
  assert.match(diff, /\.claude\.json/)
  assert.match(diff, /PreToolUse|--host-hook|--hook/)
  assert(!diff.includes('client-private-value'))
  assert.equal(await readFile(hostPath, 'utf8'), raw)
  await click('确认安装', sheet)
  await click('完成', sheet)
  assert.equal(JSON.parse(await readFile(hostPath, 'utf8')).mcpServers.gemux.env.GEMUX_HOST, 'claude')
  const hook = join(dir, '.claude', 'settings.json')
  assert.match(await readFile(hook, 'utf8'), /PreToolUse/)
  await click('Claude Code 设置')
  await drill('客户端配置', sheet)
  await sheet.getByText('恢复客户端备份').click()
  await drill('claude 预览', sheet)
  await click('确认恢复', sheet)
  await click('完成', sheet)
  assert.equal(await readFile(hostPath, 'utf8'), raw)
  await assert.rejects(readFile(hook), { code: 'ENOENT' })
  await click('批量接入')
  const install = async (claude, pi) => {
    await sheet.getByLabel('Claude Code 的 Agent').selectOption(claude)
    await sheet.getByLabel('Pi 的 Agent').selectOption(pi)
    await click('预览客户端变更', sheet)
    await sheet.getByText('2 项客户端变更').waitFor()
    await fits(375)
    await shot(claude === 'claude' ? 'batch-install' : 'batch-remove')
    await fits(1440)
  }
  await install('claude', 'pi')
  assert.equal(await readFile(hostPath, 'utf8'), raw)
  await click('确认应用', sheet)
  await click('完成', sheet)
  const extension = join(dir, '.pi/agent/extensions/gemux.js')
  assert.match(await readFile(extension, 'utf8'), /installPiHost/)
  assert.equal(JSON.parse(await readFile(hostPath, 'utf8')).mcpServers.gemux.env.GEMUX_HOST, 'claude')
  await click('批量接入')
  await install('@remove', '@remove')
  await click('确认应用', sheet)
  await click('完成', sheet)
  assert.equal(await readFile(hostPath, 'utf8'), raw)
  await assert.rejects(readFile(extension), { code: 'ENOENT' })
  await assert.rejects(readFile(hook), { code: 'ENOENT' })
  console.log('PASS manual configuration, fake browser clipboard, native claim status, batch install and exact restore')
  const omp = join(dir, '.omp/agent/extensions/gemux.ts')
  const hermes = join(dir, '.hermes/plugins/gemux/__init__.py')
  const manifest = join(dirname(hermes), 'plugin.yaml')
  const hermesConfig = join(dir, '.hermes/config.yaml')
  await mkdir(dirname(hermesConfig), { recursive: true })
  const initial = 'plugins:\n  enabled: [other]\n'
  await writeFile(hermesConfig, initial, { mode: 0o600 })
  for (const title of ['Pi', 'OMP', 'Hermes']) {
    await click(title + ' 设置')
    await sheet.getByText(title.toLowerCase(), { exact: true }).waitFor()
    await page.keyboard.press('Escape')
  }
  const managedHosts = async remove => {
    await click('批量接入')
    for (const title of ['OMP', 'Hermes', 'Pi', 'Claude Code']) {
      const input = sheet.getByLabel(title + ' 的 Agent', { exact: true })
      const key = title === 'Claude Code' ? 'claude' : title.toLowerCase()
      const change = key === 'omp' || key === 'hermes'
      const choice = change && remove ? '@remove' : key
      await input.waitFor({ state: 'visible' })
      assert.deepEqual(await input.locator('option').evaluateAll(items => items.map(item => item.value)), ['', choice])
      if (change) await input.selectOption(choice)
    }
    if (remove) await sheet.getByText('已安装，配置已启用', { exact: true }).waitFor()
    await click('预览客户端变更', sheet)
    await sheet.getByText('2 项客户端变更').waitFor()
    await sheet.getByText('omp · omp').waitFor()
    await sheet.getByText('hermes · hermes').waitFor()
    if (!remove) {
      for (const file of [omp, hermes, manifest]) await assert.rejects(readFile(file), { code: 'ENOENT' })
      await shot('hosts-omp-hermes-preview')
    }
    await click('确认应用', sheet)
    if (!remove) await sheet.getByText(/已安装，配置未启用/).waitFor()
    await click('完成', sheet)
    assert.equal(await readFile(hostPath, 'utf8'), raw)
    await assert.rejects(readFile(extension), { code: 'ENOENT' })
  }
  await managedHosts(false)
  await hostState('OMP', /适配器已配置/)
  await hostState('Hermes', /插件未启用/)
  await hostState('Pi', /适配器未安装/)
  assert((await readFile(omp, 'utf8')).includes(join(pkg, 'examples/omp/gemux.js')))
  assert((await readFile(hermes, 'utf8')).includes(join(pkg, 'examples/hermes/__init__.py')))
  assert.equal(await readFile(manifest, 'utf8'), await readFile(join(pkg, 'examples/hermes/plugin.yaml'), 'utf8'))
  assert.equal(await readFile(hermesConfig, 'utf8'), initial)
  const enabled = initial.replace('other', 'other, gemux')
  await writeFile(hermesConfig, enabled)
  await click('刷新')
  await hostState('Hermes', /插件已启用/)
  await shot('hosts-omp-hermes-active')
  await managedHosts(true)
  await hostState('OMP', /适配器未安装/)
  await hostState('Hermes', /适配器未安装/)
  assert.equal(await readFile(hermesConfig, 'utf8'), enabled)
  for (const file of [omp, hermes, manifest]) await assert.rejects(readFile(file), { code: 'ENOENT' })
  console.log('PASS OMP/Hermes only, temporary loader preview, apply, activation status and removal without changing Pi')
  await link('设置')
  for (const group of ['高级设置', '浏览器与资源', '验收与审计', '常用设置']) {
    await link(group)
    if (group === '验收与审计') await click('切换深色')
    for (const width of [320, 374, 375, 750, 751, 989, 990, 1040, 1440]) {
      await fits(width)
      if (width === 375) await shot('settings-375-' + group)
    }
    await shot('settings-' + group)
    if (group === '验收与审计') await click('切换浅色')
  }
  const picker = page.getByRole('group', { name:'开发模型', exact:true })
  const selectedModel = () => picker.locator('[aria-pressed=true]').innerText()
  assert.equal(await selectedModel(), 'Neon')
  assert.deepEqual(await picker.getByRole('button').allTextContents(), ['Neon', 'Auto', 'Carbon', 'Hydrogen'])
  assert.match(await page.locator('main').innerText(), /Task/)
  assert.doesNotMatch(await page.locator('main').innerText(), retiredWebControls)
  await noticesAtSetup.click()
  const pending = await noticesAtSetup.getAttribute('aria-checked')
  await click('Hydrogen', picker)
  await stable()
  assert.equal(await selectedModel(), 'Hydrogen')
  assert.equal(await noticesAtSetup.getAttribute('aria-checked'), pending)
  assert.notEqual(String(config.current.server.notify), pending)
  assert.equal(await applyButton.count(), 1)
  await noticesAtSetup.click()
  assert.equal(await applyButton.count(), 0)
  await fits(375)
  await shot('model')
  await fits(812, 375)
  await fits(1440)
  await page.reload()
  await stable()
  await picker.waitFor()
  assert.equal(await selectedModel(), 'Hydrogen')
  assert.equal(parse(await readFile(path, 'utf8')).egolite.web.model, 'hydrogen')
  assert.equal(config.current.workspaces['ui.test'].web?.model, undefined)
  assert.equal(await host.poll(7), null)
  assert.deepEqual(await dispatchSample('manual', 'global-model'), { mode: 'task', model: 'hydrogen' })
  await link('常用设置')
  const session = '6'.repeat(64)
  const changes = [
    {path:['workspaces','ui.test','web','model'],value:'auto'},
    {path:['upstream_agents',0,'web','model'],value:'carbon'},
    {path:['session_preferences',session,'web','model'],value:'neon'},
  ]
  const preview = await legacyConfig('preview',changes)
  assert.doesNotMatch(JSON.stringify(preview.changes), /thinking|allow_chat_fallback/)
  await legacyConfig('apply',changes)
  assert.deepEqual(config.current.egolite.web, { model: 'hydrogen' })
  assert.deepEqual(config.current.workspaces['ui.test'].web, { model: 'auto' })
  assert.deepEqual(await dispatchSample('manual', 'project-model'), { mode: 'task', model: 'auto' })
  console.log('PASS saved global Hydrogen reaches a new Host job and project Auto overrides it')
  assert.deepEqual(config.current.upstream_agents[0].web, { model: 'carbon' })
  assert.deepEqual(config.current.session_preferences[session].web, { model: 'neon' })
  await legacyConfig('apply', [{path:changes[2].path,value:null}])
  assert.equal(config.current.session_preferences[session]?.web?.model, undefined)
  await page.reload()
  await click('Neon', picker)
  await stable()
  assert.equal(await selectedModel(), 'Neon')
  assert.equal(await applyButton.count(), 0)
  console.log('PASS immediate model changes, independent drafts and legacy project, agent and session preferences')
  await link('浏览器与资源')
  await page.getByLabel('标签上限').selectOption('2')
  await click('应用配置')
  await click('应用配置', sheet)
  await stable()
  assert.equal(config.configured.egolite.max_tabs, 2)
  assert.equal(config.current.egolite.max_tabs, undefined)
  await link('高级设置')
  await drill('配置文件')
  await sheet.getByText('egolite.max_tabs').waitFor()
  await page.keyboard.press('Escape')
  await link('高级设置')
  await drill('恢复备份')
  await sheet.getByRole('button', { name: /配置备份/ }).first().click()
  await click('确认恢复', sheet)
  await stable()
  assert.equal(config.configured.egolite.max_tabs, undefined)
  assert.equal(config.pendingRestart, false)
  await link('验收与审计')
  await click('减少一次')
  await click('应用配置')
  await sheet.getByText('server.max_self_heal_retries').waitFor()
  const newer = await readFile(path, 'utf8') + '\n# newer revision\n'
  await writeFile(path, newer)
  assert.equal(await config.reload(), true)
  await click('应用配置', sheet)
  await sheet.getByText(/CONFIG_CONFLICT/).waitFor()
  assert.equal(await readFile(path, 'utf8'), newer)
  await page.keyboard.press('Escape')
  await click('应用配置')
  assert.equal(await sheet.getByRole('button', { name: '应用配置' }).count(), 0)
  await click('放弃草稿', sheet)
  await click('放弃修改', sheet)
  await stable()
  await drill('固定验收')
  const checks = sheet.getByRole('checkbox')
  await checks.last().check()
  assert(await checks.first().isChecked())
  await checks.first().uncheck()
  await click('加入草稿', sheet)
  await sheet.getByText(/请保留已选预设所需的依赖项/).waitFor()
  await checks.first().check()
  await click('加入草稿', sheet)
  await applyDraft()
  assert.deepEqual(config.current.workspaces['ui.test'].gatekeeper.verify_presets, ['lint', 'suite'])
  const prior = await readFile(path, 'utf8')
  for (const candidate of ['managed', 'excluded', 'new-entry']) await mkdir(join(dir, 'projects', candidate))
  const rescan = await legacyConfig('rescan')
  assert.equal(await readFile(path, 'utf8'), prior)
  assert(!rescan.candidates.some(item => item.root.endsWith('/excluded')))
  const template = rescan.autodiscovered.find(key => key.startsWith('auto-'))
  assert(template)
  assert.equal(rescan.config.workspaces[template].review, 'required')
  assert.equal(rescan.config.workspaces[template].gatekeeper.max_self_heal_retries, 0)
  const candidate = rescan.candidates.find(item => item.root.endsWith('/new-entry'))
  await legacyConfig('apply', [{path:['workspaces','new-entry'],value:candidate.root}])
  assert.deepEqual(config.current.workspaces['new-entry'].modes, ['readonly'])
  assert(!config.current.upstream_agents.some(agent => agent.workspaces.includes('new-entry')))
  console.log('PASS preset dependencies, rescan, template restrictions, read-only registration')
  await link('概览')
  await page.context().setOffline(true)
  await click('刷新')
  await page.getByText(/服务暂时不可达/).waitFor()
  assert(await page.locator('.brand img').evaluate(img => img.naturalWidth > 0))
  await shot('offline')
  await page.context().setOffline(false)
  // A periodic refresh can already have recovered before the manual retry.
  await page.getByRole('button', { name: '重试', exact: true }).evaluateAll(buttons => buttons[0]?.click())
  await page.getByText(/服务暂时不可达/).waitFor({ state: 'hidden' })
  const job = store.delegation('ui-5')
  const data = { ...job.data, owner: 'upstream', next_action: 'reconcile',
    request: { prompt: '检查 <img src="invalid"> ' + '导航'.repeat(64) },
    handoff: { reason: 'CHECK_CONFLICT', conflicts: ['path/' + 'a'.repeat(190)], applied: ['2'], completed: ['0'] },
    progress: { ...job.data.progress, verification: { accepted: false, round: 1, remaining: 3,
      cleanup_confirmed: false, checks: [{ preset: 'suite', status: 'failed', errors: [{ category: 'check', code: 'FAILED' }] }] } },
  }
  store.updateDelegation(job.delegation_id, job.version, { status: 'recovering', data })
  const waiting = store.delegation('ui-4')
  store.updateDelegation(waiting.delegation_id, waiting.version, {
    status: 'waiting', data: { ...waiting.data, next_action: 'needs_human', owner: 'upstream' },
  })
  await click('刷新')
  await page.getByText(/需人工处理/).waitFor()
  await fits(375)
  await shot('attention')
  await fits(1440)
  await page.locator('[data-task="ui-5"]').click()
  await page.locator('.detail-title').getByText('待核实').waitFor()
  await page.getByText('验收与交付记录').click()
  await page.getByText('冲突与待核文件').waitFor()
  await page.getByText('FAILED', { exact: true }).waitFor()
  assert(!await page.locator('img[src="invalid"]').count())
  assert(!/private detail|private-id|client-private-value/.test(await page.locator('body').innerText()))
  await fits(320)
  await fits(1040)
  await shot('conflict')
  await click('关闭详情')
  await link('设置')
  await link('验收与审计')
  await click('减少一次')
  await page.evaluate(async () => {
    const { csrf } = await (await fetch('/console-api/session')).json()
    const result = await fetch('/console-api/logout', { method: 'POST', headers: {
      'Content-Type': 'application/json', 'X-Gemux-CSRF': csrf,
    }, body: '{}' })
    if (!result.ok) throw Error('Session invalidation failed')
  })
  await click('刷新')
  await page.getByRole('heading', { name: '登录 gemux' }).waitFor()
  assert.equal(await page.getByText('应用配置').count(), 0)
  assert.equal(await page.getByText('ui.test').count(), 0)
  await login()
  console.log('PASS stale revision, offline recovery, long content, conflict evidence, expired session')
  await link('设置')
  await link('常用设置')
  await fits(1440, 1040)
  assert(await page.getByRole('switch', { name: '登录后自动启动' }).isDisabled())
  const dark = 'rgb(17, 18, 22)'
  const light = 'rgb(245, 246, 250)'
  const checkTheme = async (value, color) => {
    await page.waitForFunction(color => getComputedStyle(document.body).backgroundColor === color, color)
    assert.equal(await page.locator('html').getAttribute('data-theme'), color === dark ? 'dark' : 'light')
    assert.equal(await page.getByRole('button', { name: value, exact: true }).getAttribute('aria-pressed'), 'true')
  }
  const reloadPreferences = async () => {
    await page.reload()
    await page.getByRole('switch', { name: '重要通知' }).waitFor()
  }
  const savedTheme = async (label, mode, color) => {
    await click(label)
    await applyDraft()
    assert.equal(config.current.server.appearance, mode)
    await reloadPreferences()
    await checkTheme(label, color)
  }
  await click('深色')
  await checkTheme('深色', dark)
  assert.equal(config.current.server.appearance, 'system')
  await click('应用配置')
  await click('放弃草稿', sheet)
  await click('放弃修改', sheet)
  await stable()
  await checkTheme('跟随系统', light)
  await savedTheme('深色', 'dark', dark)
  await shot('appearance-dark')
  await click('切换浅色')
  await checkTheme('深色', light)
  assert.equal(new URL(page.url()).searchParams.get('theme'), 'light')
  assert.equal(config.current.server.appearance, 'dark')
  await savedTheme('浅色', 'light', light)
  assert.equal(new URL(page.url()).searchParams.has('theme'), false)
  await shot('appearance-light')
  await savedTheme('跟随系统', 'system', light)
  await page.emulateMedia({ colorScheme: 'dark' })
  await checkTheme('跟随系统', dark)
  await page.emulateMedia({ colorScheme: 'light' })
  await checkTheme('跟随系统', light)
  console.log('PASS real theme CSS, preview/discard, persistent dark/light, quick override and system changes')
  // Real Chrome observes the app's visible page notifications. Only the input
  // task events are seeded in the temporary ledger. No OS notification is sent.
  const notices = page.getByRole('switch', { name: '重要通知' })
  const setNotices = async enabled => {
    assert.equal(await notices.getAttribute('aria-checked'), String(!enabled))
    await notices.click()
    await applyDraft()
    assert.equal(config.current.server.notify, enabled)
    assert.equal(await notices.getAttribute('aria-checked'), String(enabled))
  }
  await setNotices(false)
  await reloadPreferences()
  assert.equal(await notices.getAttribute('aria-checked'), 'false')
  const message = '有委派需要核实，请回到原 Agent 会话处理。'
  await page.evaluate(text => {
    const toast = document.querySelector('#toast')
    window.reminders = 0
    new MutationObserver(() => {
      if (toast.textContent === text && toast.getClientRects().length) window.reminders++
    }).observe(toast, { childList: true })
  }, message)
  const refreshAlert = async (expectedCount, nextAction) => {
    const prior = store.delegation('ui-3')
    if (nextAction) store.updateDelegation('ui-3', prior.version, {
      status: 'waiting', data: { ...prior.data, next_action: nextAction },
    })
    const footer = await page.locator('footer').elementHandle()
    const response = page.waitForResponse(r => r.url() === origin + '/console-api/overview' && r.status() === 200)
    await click('刷新')
    const payload = await (await response).json()
    assert.equal(payload.tasks.find(t => t.id === 'ui-3').next_action, nextAction || prior.data.next_action)
    await page.waitForFunction(previous => !previous.isConnected, footer)
    await footer.dispose()
    assert.equal(await page.evaluate(() => window.reminders), expectedCount)
  }
  await refreshAlert(0, 'needs_human')
  assert.equal(await page.getByText(message, { exact: true }).isVisible(), false)
  await shot('notification-off')
  await setNotices(true)
  await refreshAlert(0)
  await refreshAlert(1, 'needs_input')
  await page.getByText(message, { exact: true }).waitFor()
  await shot('notification-on')
  await refreshAlert(1)
  await refreshAlert(2, 'reconcile')
  await link('概览')
  await refreshAlert(2, 'needs_human')
  await link('设置')
  await refreshAlert(2)
  await reloadPreferences()
  assert.equal(await notices.getAttribute('aria-checked'), 'true')
  console.log('PASS page notifications, disabled/enabled after save, new action, same-action dedup and overview suppression')
  // Existing sessions remain visible after removing all static links. Only
  // host-mode entries from the active adapters can inherit a dynamic scope.
  await writeFile(path, [
    'server:', '  mcp_secret: ${SOUTH}', '  admin_token: ${ADMIN}', 'upstream_agents:',
    '  - {id: omp, type: native, adapter: pi, token: "${OMP}", policy_source: host, workspaces: []}',
    '  - {id: hermes, type: native, adapter: stdio, token: "${HERMES}", policy_source: host, workspaces: []}',
    'workspaces: {}', 'bridge: {port: 8792, public_origin: https://stable.example.test}', '',
  ].join('\n'))
  assert(await config.reload())
  await reloadPreferences()
  assert.equal(await page.getByLabel('设置范围').count(), 0)
  assert.equal(await picker.count(), 1)
  await link('验收与审计')
  await page.getByRole('group', {name:'独立审计'}).waitFor()
  await link('连接')
  await click('手动配置')
  await click('下一步', sheet)
  await click('选择 Agent', sheet)
  await click('下一步', sheet)
  assert.equal(await sheet.getByText('继承当前工作树权限').count(), 2)
  assert(!await sheet.getByRole('textbox').count())
  await click('预览变更', sheet)
  await sheet.getByText('SQLite').waitFor()
  assert.deepEqual(config.current.discovery.trusted_roots, [])
  assert.deepEqual(config.current.workspaces, {})
  await page.keyboard.press('Escape')
  console.log('PASS host-only setup without project registration or discovery roots')
  await click('退出')
  await stable()
  await page.getByRole('heading', { name: '登录 gemux' }).waitFor()
  assert(!await page.getByText('ui.test').count())
  await language.selectOption('en')
  await page.getByRole('heading', { name: 'Sign in to gemux' }).waitFor()
  const passwordBox = page.getByLabel('Password', { exact: true })
  await passwordBox.fill('temporary')
  await fits(375, 700)
  assert.equal(await passwordBox.inputValue(), 'temporary')
  await passwordBox.fill(password)
  await passwordBox.press('Enter')
  await click('Sign out')
  await page.getByRole('heading', { name: 'Sign in to gemux' }).waitFor()
  assert.equal(await passwordBox.inputValue(), '')
  assert.equal(await page.locator('nav').count(), 0)
  console.log('PASS four settings groups, model inheritance, restart feedback, YAML rollback, logout')
  assert.deepEqual(failures, [])
  console.log('PASS console session, config preview, YAML, backup, limits, discard, diagnostics')
} finally {
  await browser?.close()
  tunnel?.close()
  await server?.close()
  await consoleWeb?.close()
  await engine?.close()
  await bridge?.close()
  store?.close()
  config?.close()
  await rm(dir, { recursive: true, force: true })
}
