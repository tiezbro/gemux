import { el, div, span, button, round, note, pill, info, titleBar, icon,
  symbol, stat, star, segment, svg, drill } from './ui.js'
import { webOptions, modelLabel, getValue } from './settings.js'
import { setup, diagnose } from './connections.js'

export function taskStatus(task) {
  const code = task.next_action
  if (task.status === 'completed') return [task.delivery?.host_received ? '已送达' : '已完成', 'green']
  if (task.status === 'failed') return ['失败', 'red']
  if (task.status === 'cancelled') return ['已取消', 'neutral']
  if (task.status === 'queued') return ['排队中', 'neutral']
  if (code === 'needs_input') return ['待补答', 'orange']
  if (code === 'needs_human') return ['待确认', 'orange']
  if (code === 'reconcile' || task.status === 'recovering') return ['待核实', 'orange']
  if (code === 'supply_body') return ['待交付', 'cyan']
  if (code === 'review_required') return ['待审计', 'violet']
  if (code === 'handoff_required') return ['待接手', 'cyan']
  if (task.owner === 'repair') return ['自修中', 'violet']
  if (task.owner === 'reviewer') return ['审计中', 'violet']
  if (task.stage === 'verifying') return ['验收中', 'violet']
  return task.status === 'active' ? ['开发中', 'blue'] : ['等待中', 'neutral']
}

const memory = bytes => bytes == null ? '—' : bytes >= 1073741824
  ? (bytes / 1073741824).toFixed(1) + ' GiB' : Math.round(bytes / 1048576) + ' MiB'
function summary(u) {
  const p = u.session.publicStatus || {}
  const d = u.data
  const active = d?.active ?? p.active
  const connected = d?.executor ?? p.connected
  const handback = d ? d.connections?.host?.waitingForHandback : p.waitingForHandback
  const headline = handback ? 'Host 在线 · 用户接管，网页任务已暂停'
    : !connected && d?.connections?.host?.online ? 'Host 在线 · 网页执行器待就绪'
    : active > 0 ? [el('strong', {}, active), ' 项任务执行中']
    : connected == null ? '执行状态未知' : !connected ? '执行器未连接' : '暂无执行中的任务'
  return el('section', { class: 'card hero' },
    div('hero-content', div('row', star(), el('strong', {}, 'Gemini'),
      el('span', { class: 'sub', title: u.cfg && '当前全局偏好。实际网页模型需逐单核实。' },
        u.cfg ? modelLabel(webOptions(u, ['egolite', 'web'], true)) : '执行通道')),
      el('h2', {}, headline),
      div('meters', stat(el('span', { title: d?.todayZone && '按服务所在时区 ' + d.todayZone + ' 统计首次完成' }, '今日完成'), d?.today ?? p.today ?? '—'),
        d ? stat('业务标签页', d.tabs ?? '—') : stat('排队中', p.queued ?? '—'),
        stat('服务内存', memory(d?.memory ?? p.memoryBytes)))),
    waves())
}
export function overview(u) {
  if (!u.cfg || !u.data) return [
    titleBar('概览', button('刷新状态', () => u.load(true), 'refresh')), summary(u),
    div('card access-note', symbol('lock'), div('grow', el('h3', {}, '管理控制台'),
      note('登录后查看委派进度、接入状态和六组设置。')),
      button(u.session.canLogin ? '登录控制台' : '打开安全管理入口', u.login, 'right', 'btn main')),
  ]
  return dashboard(u)
}

function waves() {
  const colors = [['#5ee7dc', '#30a5f6', '#b58ffc'], ['#7c80ff', '#697aff', '#2381ff', '#48dbd4'],
    ['#40cbff', '#36bdfc', '#4b72fa', '#b57af6']]
  const curves = [
    t => `M260 130Q395 ${130-27*t} 498 ${148+20*t}C567 ${172+23*t} 582 ${89+48*t} 720 ${87+54*t}Q788 ${82+43*t} 843 ${127-65*t}`,
    t => `M249 ${127-30*t}C375 ${125+38*t} 409 ${206+57*t} 503 ${110+21*t}C566 ${37+15*t} 587 ${14-11*t} 677 ${104+48*t}C737 ${159+56*t} 763 ${180-18*t} 853 ${65-93*t}`,
    t => `M205 ${155+23*t}C338 ${207-23*t} 370 ${99+52*t} 445 ${105+45*t}S587 ${211+9*t} 648 ${129-56*t}C706 ${48-55*t} 747 ${-11+70*t} 841 ${111+63*t}`,
  ]
  return svg('svg', { viewBox: '0 0 790 216', preserveAspectRatio: 'none', class: 'waves', 'aria-hidden': 'true' },
    svg('defs', {}, ...colors.map((list, i) => svg('linearGradient', { id: 'wave' + i, y2: '25%' },
      ...list.map((stop, j) => svg('stop', { offset: j/(list.length - 1), 'stop-color': stop }))))),
    ...curves.flatMap((curve, i) => Array.from({ length: [15, 25, 26][i] }, (_, j) => {
      const t = j / [14, 24, 25][i]
      return svg('path', { d: curve(t), fill: 'none', stroke: 'url(#wave' + i + ')',
        'stroke-width': [0.88, 1.09, 1.2][i], opacity: [0.34, 0.61, 0.65][i] * (.58 + Math.sin(Math.PI * t) * .42) })
    })))
}

const filters = [['all', '全部'], ['active', '执行中'], ['wait', '等待中'], ['done', '已结束']]
const terminal = task => ['completed', 'failed', 'cancelled'].includes(task.status)
const actionNeeded = task => ['needs_input', 'needs_human'].includes(task.next_action) && !terminal(task)
const bucket = task => terminal(task) ? 'done' : task.status === 'active' && !actionNeeded(task) ? 'active' : 'wait'
const shortTime = new Intl.DateTimeFormat('zh-CN', { hourCycle: 'h23', hour: '2-digit', minute: '2-digit' })
const when = date => Number.isFinite(date) ? new Date(date).toLocaleString('zh-CN', { hour12: false }) : '未记录'
const text = value => value || '—'
const agents = new Map([['pi', 'Pi'], ['codex', 'Codex'], ['claude', 'Claude Code'], ['antigravity', 'Antigravity']])
const agentName = id => agents.get(id) || text(id)

export function matchingTasks(u) {
  const search = u.query.trim().toLowerCase()
  return u.data.tasks.filter(task => (u.filter === 'all' || bucket(task) === u.filter) &&
    (!search || [task.title, task.workspace, task.branch, task.agent, agentName(task.agent), task.id]
      .some(value => value?.toLowerCase().includes(search))))
}

// An update time can be an acknowledgement long after work ended.
// Only use recorded execution boundaries, or an explicitly labelled queue.
export function interval(task, now) {
  const queued = task.status === 'queued'
  if (queued && task.started_at != null) return null // A later requeue has no independent start event.
  const start = queued ? task.created_at : task.started_at
  const end = task.finished_at ?? (queued || task.status === 'active' ? now : null)
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return null
  return { start, end, queued }
}
function duration(task, now) {
  const window = interval(task, now)
  if (!window) return '—'
  const seconds = Math.floor((window.end - window.start) / 1000)
  const parts = [Math.floor(seconds / 60) % 60, seconds % 60]
  if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600))
  return parts.map(n => String(n).padStart(2, '0')).join(':')
}
function badge(task) {
  const [label, tone] = taskStatus(task)
  const glyph = { green: 'verified', blue: 'working', orange: 'clock', neutral: 'clock',
    violet: 'shield', red: 'triangle', cyan: 'handoff' }[tone]
  return span('pill ' + tone, icon(glyph, 14), label)
}
function project(task) {
  return div('project-label', el('strong', {}, text(task.workspace)),
    span('row sub', icon('git', 14), text(task.branch)))
}
function taskSymbol(task) {
  const tone = taskStatus(task)[1]
  const glyph = task.owner === 'repair' ? 'refresh' : task.owner === 'reviewer' ? 'shield'
    : task.mode === 'patch' ? 'config' : task.mode === 'readonly' ? 'search' : 'terminal'
  return symbol(glyph, tone)
}
function taskButton(u, task, cls, ...content) {
  return button(content, () => u.choose(task.id), null, cls, {
    'data-task': task.id, 'aria-pressed': String(u.selected === task.id),
    'aria-label': [task.title, task.workspace, task.branch, agentName(task.agent),
      taskStatus(task)[0], '查看任务详情'].filter(Boolean).join('，'),
  })
}
function list(u, rows) {
  return el('section', { class: 'card tasks', 'aria-label': '委派记录' },
    div('task-grid task-header sub', ['任务', '项目与分支', '委派方', '步骤', '状态', '用时'].map(label => span('', label))),
    rows.map(task => {
      const time = duration(task, u.lastUpdated)
      const agent = agentName(task.agent)
      const glyph = ({ pi: 'pi', claude: 'asterisk', antigravity: 'triangle' })[task.agent] || 'terminal'
      const steps = task.steps > 0 ? div('row progress ' + taskStatus(task)[1],
        el('progress', { value: task.completed, max: task.steps, 'aria-label': '已完成步骤' }),
        span('sub', task.completed + ' / ' + task.steps)) : span('sub progress', '—')
      return taskButton(u, task, 'task-grid task-row',
        div('row task-name', taskSymbol(task), div('grow', el('strong', { title: task.title }, task.title || task.id),
          span('sub compact-meta', [agent, task.workspace, task.branch].filter(Boolean).join(' · ')))),
        project(task), div('row task-agent', icon(glyph, 16), agent), steps, badge(task),
        el('span', { class: 'time', title: task.status === 'queued' ? '排队时间' : '已记录的执行时长' }, time), icon('right', 15))
    }))
}

function timeline(u, rows) {
  const end = u.lastUpdated
  const width = 600_000
  const start = end - width
  const groups = new Map()
  const legend = new Map()
  for (const task of rows) {
    const key = task.tree_id ? 'tree:' + task.tree_id : 'task:' + task.id
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(task)
    const [name, tone] = taskStatus(task)
    legend.set(name, tone)
  }
  function bar(task) {
    const spanTime = interval(task, end)
    const [name, tone] = taskStatus(task)
    const line = div('bar ' + tone)
    const button = taskButton(u, task, 'time-button', line, span('bar-title', task.title || task.id),
      div('time-compact', project(task), div('time-state', badge(task), span('sub', duration(task, end)))), span('sr-only', name))
    if (!spanTime || spanTime.end < start || spanTime.start > end) {
      button.classList.add('outside')
      line.append(span('sub', !spanTime ? '时段未记录' : when(spanTime.start)))
      return button
    }
    const left = Math.max(0, (spanTime.start - start) / width * 100)
    const right = Math.max(0, (end - spanTime.end) / width * 100)
    const size = 100 - right - left
    const short = size < (u.selected ? 30 : 22)
    button.title = [task.title, name, when(spanTime.start) + ' — ' + when(spanTime.end)].join(' · ')
    button.style.setProperty('--from', Math.min(left, 99.5) + '%')
    button.style.setProperty('--to', right + '%')
    if (short) button.classList.add(left > right ? 'short-left' : 'short-right')
    if (spanTime.queued) button.classList.add('queue')
    if (size > 8) line.append(icon(spanTime.queued ? 'clock' : tone === 'green' ? 'verified' : 'working', 15))
    return button
  }
  return el('section', { class: 'card timeline', 'aria-label': '并发时间轴' },
    div('lane time-axis', span('sub', '项目与分支'), div('between sub', Array.from({ length: 6 }, (_, i) =>
      span('', shortTime.format(start + width * i / 5))))),
    [...groups.values()].map(items => div('lane',
      div('row tree', taskSymbol(items[0]), project(items[0])),
      div('tracks', items.map(bar)))),
    div('between legend sub', div('row', [...legend].map(([label, tone]) => span('row', span('dot ' + tone), label))),
      span('', '近 10 分钟 · 按工作树分组')))
}

function problem(task, all) {
  const { next_action: next, status, owner } = task
  if (status === 'failed') return '执行失败，请在原 Agent 会话核实现场。'
  if (status === 'cancelled') return '此委派已取消，保留操作记录。'
  if (status === 'completed') return task.delivery?.displayed ? '已确认结果在原会话展示。'
    : task.delivery?.host_received ? '原宿主已收件，展示情况尚未确认。' : '委派已完成，尚未确认原宿主收件。'
  if (next === 'reconcile' || status === 'recovering') return '现场待核实。在途操作及文件版本确认前，请勿重复写入。'
  if (actionNeeded(task)) return '请回原 Agent 会话处理。账号登录和应用授权由本人在官方页面完成。'
  if (next === 'handoff_required') return '等待原直接调用者核实停写、在途操作和文件版本后接手。'
  if (next === 'supply_body') return '等待原调用者补充交付正文。'
  if (next === 'review_required') return '等待原调用者处理独立审计。'
  if (status === 'queued') {
    const writer = task.tree_id && all.find(item => item.id !== task.id && item.tree_id === task.tree_id && item.writer)
    return writer || task.tree_writer ? '同一工作树有在途写入任务 · ' + (writer?.title || task.tree_writer)
      : '正在排队，尚未确认具体等待原因。'
  }
  if (owner === 'repair') return '正在原单内自修，修复后仍需通过固定验收。'
}
function record(u, task) {
  const { verification, delivery, handoff, upstream, events = [] } = task
  const receiptKind = { original: '原文', redacted: '已脱敏', facts: '事实摘要' }
  const fold = el('details', { open: u.detailsOpen }, el('summary', {}, '验收与交付记录'),
  info('正式验收', !verification ? '未记录' : '第 ' + verification.attempt + ' 次 · ' + (verification.accepted ? '通过' : '未通过')),
  verification && [
    info('剩余自修次数', verification.remaining),
    info('清场确认', verification.cleanup_confirmed ? '已确认' : '待核实'),
    verification.checks.map(check => [info(check.preset === 'worktree-check' && /^host-[a-f0-9]{24}$/.test(task.workspace) ?
      '变更完整性' : check.preset, check.status),
      check.errors.map(error => info(error.category, error.code))]),
  ],
  upstream?.passed.length > 0 && info('原 Agent 验收通过', upstream.passed.join('、')),
  upstream?.pending > 0 && info('原 Agent 待验收', upstream.pending + ' 项'),
  info('独立审计', task.review || '无结论'),
  task.review_source && info('审计来源', task.review_source),
  task.review_approved != null && info('审批结果', task.review_approved ? '通过' : '尚未批准'),
  info('交付内容', delivery ? (receiptKind[delivery.source] || '未知') + ' · ' + delivery.bytes + ' B' : '未记录'),
  info('宿主收件', delivery?.host_received ? '已确认' : '尚未确认'),
  info('会话展示', delivery?.displayed ? '已确认' : '尚未确认'),
  handoff && [info('交回原因', handoff.reason), info('已完成步骤', handoff.completed?.join('、') || '未记录'),
    info('已应用变更', handoff.applied?.join('、') || '未记录')],
  el('h3', {}, '活动记录'),
  events.length ? events.map(item => info(when(item.time), item.kind + ' · ' + item.phase)) : note('暂无活动记录。'))
  return fold
}
function facts(u, task, tasks) {
  const items = task.tree_id ? tasks.filter(t => t.tree_id === task.tree_id) : []
  return el('details', { class: 'tree-details', open: u.treeOpen }, el('summary', {}, '工作树详情'),
    info('委派编号', task.id), info('工作树标识', task.tree_id || '未记录'),
    info('最近记录中同树委派', items.length || '未知'),
    info('当前写入占用', task.writer == null ? '未记录' : task.writer ? '已持有' : '未持有'),
    info('任务权限模式', task.mode), info('网页偏好', task.web ? modelLabel(task.web) : '未记录'),
    info('阶段', task.stage), info('下一步', task.next_action),
    info('登记时间', when(task.created_at)), info('最后更新', when(task.updated_at)),
    info('执行开始', when(task.started_at)), info('执行结束', when(task.finished_at)))
}

function detail(u, rows) {
  const task = u.detail
  const at = rows.findIndex(row => row.id === u.selected)
  const step = n => u.choose(rows[(at + n + rows.length) % rows.length].id)
  const close = () => u.choose(null)
  if (at < 0 && !u.narrow) {
    return el('aside', { class: 'card empty' }, symbol('search'), el('h3', {}, '所选委派不在当前结果中'),
      button('返回概览', close, 'left', 'btn tint'))
  }
  const top = div('between detail-head', el('h2', { id: 'task-title', tabindex: '-1' }, '任务详情'),
    div('row', at >= 0 && rows.length > 1 && [span('sub', (at + 1) + ' / ' + rows.length),
      round('上一项', () => step(-1), 'up', { id: 'previous-task' }),
      round('下一项', () => step(1), 'down', { id: 'next-task' })],
    round('关闭详情', close, 'close')))
  const { plan = [], files = [], conflicts = [] } = task
  const reason = problem(task, u.data.tasks)
  const executor = { upstream: '原调用者', reviewer: '独立审计', repair: 'Gemini 自修', developer: 'Gemini' }[task.owner] || '未知'
  const paths = list => list.map(path => div('row file', icon('config', 17), el('code', {}, path)))
  const body = div('detail-body',
    div('row detail-title', el('h2', {}, task.title || task.id), badge(task)),
    span('row sub', icon('git', 15), [task.workspace, task.branch].filter(Boolean).join(' / ')),
    (reason || task.error || task.reason) && div('outcome ' + taskStatus(task)[1],
      reason, (task.error || task.reason) && el('code', {}, task.error || task.reason)),
    div('facts', stat('委派方', agentName(task.agent)), stat('执行角色', executor),
      stat(task.status === 'queued' ? '排队时间' : '用时', duration(task, u.lastUpdated))),
    div('between', el('h3', {}, '执行步骤'), span('sub', task.completed + ' / ' + task.steps)),
    plan.length ? el('ol', { class: 'plan' }, plan.map(item =>
      el('li', { class: item.completed ? 'checked' : '' }, span('', item.completed && icon('check', 16)),
      span('sr-only', item.completed ? '已完成' : '尚未确认完成'), item.description))) : note('暂无已记录的步骤。'),
    div('between', el('h3', {}, '文件变更'), span('sub', files.length + ' 个文件')),
    files.length ? paths(files) : note('暂无文件变更记录。'),
    conflicts.length > 0 && [el('h3', { class: 'red-text' }, '冲突与待核文件'), paths(conflicts)],
    record(u, task), facts(u, task, u.data.tasks))
  return u.narrow ? el('dialog', { id: 'drawer', 'aria-labelledby': 'task-title',
    oncancel: event => { event.preventDefault(); close() }, onclick: event => {
    if (event.target !== event.currentTarget) return
    const { left, right, top, bottom } = event.target.getBoundingClientRect()
    if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) close()
    } }, top, body) : el('aside', { class: 'card detail', 'aria-labelledby': 'task-title' }, top, body)
}

function controls(u, rows) {
  const close = () => { u.search = false; u.query = ''; u.render(); document.querySelector('#search-open')?.focus() }
  const open = () => { u.filter = 'all'; u.search = true; u.render(); document.querySelector('#query')?.focus() }
  const input = el('input', { id: 'query', type: 'search', autocomplete: 'off', spellcheck: 'false',
    value: u.query, placeholder: '搜索任务、分支或 Agent', 'aria-label': '搜索任务、分支或 Agent' })
  const search = () => {
    const selection = [input.selectionStart, input.selectionEnd]
    u.query = input.value
    u.render()
    document.querySelector('#query')?.setSelectionRange(...selection)
  }
  input.addEventListener('input', event => { if (!event.isComposing) search() })
  input.addEventListener('compositionend', search)
  return div('between toolbar',
    div('row toolbar-label', el('h2', {}, '最近委派'), span('count', rows.length),
      segment('委派视图', [['list', '列表', 'list'], ['timeline', '时间轴', 'timeline']],
        u.view, view => u.navigate('overview', null, view))),
    u.search ? div('row search-box', icon('search'), input, round('关闭搜索', close, 'close'))
      : div('row query-options', segment('任务状态', filters, u.filter, value => { u.filter = value; u.render() }),
        round('搜索任务', open, 'search', { id: 'search-open' })))
}

function pauseButton(u) {
  const path = ['server', 'pause_new']
  const paused = u.cfg.config.server.pause_new
  const pause = () => {
    if (!paused && !u.cfg.config.server.enabled) return u.notify('服务已停用，请先在高级设置中启用。')
    if (paused === getValue(u, path)) u.edit([[path, !paused]])
    u.preview()
  }
  return button(paused ? '恢复委派' : '暂停新委派', pause, paused ? 'play' : 'pause')
}
function dashboard(u) {
  const tasks = matchingTasks(u)
  const split = !!u.selected && !u.narrow
  const attention = u.data.tasks.filter(actionNeeded)
  const more = () => u.dialog('更多操作', [
    drill('外观', '仅切换当前页面显示', u.dark ? '深色' : '浅色', () => { u.close(); u.toggleTheme() }, symbol(u.dark ? 'sun' : 'moon')),
    drill('手动配置', '核对四步接入流程', '打开', () => setup(u), symbol('wand', 'violet')),
    drill('检查连接', '查看本机与通道状态', '检查', () => diagnose(u), symbol('plug', 'cyan')),
  ])
  const title = split ? div('row', round('返回概览', () => u.choose(null), 'left'),
    el('h1', { tabindex: '-1' }, '概览'), pill(u.data.active + ' 项执行中', 'blue')) : el('h1', { tabindex: '-1' }, '概览')
  const clear = () => { u.query = ''; u.filter = 'all'; u.search = false; u.render() }
  return [
    div('titlebar', title, div('row actions', pauseButton(u), round('更多操作', more, 'more'))),
    u.cfg.config.server.pause_new && div('notice orange', '已暂停新委派。正在执行的任务不会因此中止。'),
    u.data.executorIssue && div('notice orange', u.data.executorIssue),
    !split && div('hero-row' + (attention.length ? ' with-attention' : ''), summary(u),
      attention.length > 0 && div('card attention', pill('需人工处理 · ' + attention.length, 'orange'),
        el('h3', {}, attention[0].title), note('请回到原 Agent 会话处理。'),
        button('查看详情', () => { clear(); u.choose(attention[0].id) }, 'right', 'link'))),
    div('history' + (split ? ' split' : ''), div('grow',
      controls(u, tasks),
      !tasks.length ? div('card empty', symbol('list'),
        el('h3', {}, u.data.tasks.length ? '没有匹配的委派' : '尚无委派记录'),
        u.data.tasks.length ? button('显示全部', clear, null, 'btn tint') : note('从上游 Agent 发起委派后，可以在此查看进度。'))
        : u.view === 'timeline' ? timeline(u, tasks) : list(u, tasks)),
    u.selected && u.detail && detail(u, tasks)),
  ]
}
