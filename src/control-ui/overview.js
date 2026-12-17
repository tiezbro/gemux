import { t, locale } from './i18n.js'
import { el, div, span, button, round, note, pill, info, titleBar, icon,
  symbol, stat, star, segment, svg, drill, executorNotice } from './ui.js'
import { webOptions, modelLabel, getValue } from './settings.js'
import { setup, diagnose } from './connections.js'

export function taskStatus(task) {
  const code = task.next_action
  if (task.status === 'completed') return [task.delivery?.host_received ? t('已送达', 'Delivered') : t('已完成', 'Completed'), 'green']
  if (task.status === 'failed') return [t('失败', 'Failed'), 'red']
  if (task.status === 'cancelled') return [t('已取消', 'Cancelled'), 'neutral']
  if (task.status === 'queued') return [t('排队中', 'Queued'), 'neutral']
  if (code === 'needs_input') return [t('待补答', 'Input needed'), 'orange']
  if (code === 'needs_human') return [t('待确认', 'Confirm'), 'orange']
  if (code === 'reconcile' || task.status === 'recovering') return [t('待核实', 'Unverified'), 'orange']
  if (code === 'supply_body') return [t('待交付', 'To deliver'), 'cyan']
  if (code === 'review_required') return [t('待审计', 'To review'), 'violet']
  if (code === 'handoff_required') return [t('待接手', 'Handoff'), 'cyan']
  if (task.owner === 'repair') return [t('自修中', 'Repairing'), 'violet']
  if (task.owner === 'reviewer') return [t('审计中', 'In review'), 'violet']
  if (task.stage === 'verifying') return [t('验收中', 'Verifying'), 'violet']
  return task.status === 'active' ? [t('开发中', 'Running'), 'blue'] : [t('等待中', 'Waiting'), 'neutral']
}

const memory = bytes => bytes == null ? '—' : bytes >= 1073741824
  ? (bytes / 1073741824).toFixed(1) + ' GiB' : Math.round(bytes / 1048576) + ' MiB'
function summary(u) {
  const p = u.session.publicStatus || {}
  const d = u.data
  const active = d?.active ?? p.active
  const connected = d?.executor ?? p.connected
  const handback = d ? d.connections?.host?.waitingForHandback : p.waitingForHandback
  const headline = handback ? t('Host 在线 · 用户接管，网页任务已暂停', 'Host online · Web tasks paused for manual control')
    : !connected && d?.connections?.host?.online ? t('Host 在线 · 网页执行器待就绪', 'Host online · Waiting for the web executor')
    : active > 0 ? [el('strong', {}, active), t(' 项任务执行中', active === 1 ? ' task running' : ' tasks running')]
    : connected == null ? t('执行状态未知', 'Execution status unknown') : !connected ? t('执行器未连接', 'Executor offline') : t('暂无执行中的任务', 'No tasks running')
  return el('section', { class: 'card hero' },
    div('hero-content', div('row', star(), el('strong', {}, 'Gemini'),
      el('span', { class: 'sub', title: u.cfg && t('当前全局偏好。实际网页模型需逐单核实。', 'Global preference. Verify the actual web model for each task.') },
        u.cfg ? modelLabel(webOptions(u, ['egolite', 'web'], true)) : t('执行通道', 'Execution channel'))),
      el('h2', {}, headline),
      div('meters', stat(el('span', { title: d?.todayZone && t(`按服务所在时区 ${d.todayZone} 统计首次完成`, `First completions in the server time zone (${d.todayZone})`) }, t('今日完成', 'Completed today')), d?.today ?? p.today ?? '—'),
        d ? stat(t('业务标签页', 'Task tabs'), d.tabs ?? '—') : stat(t('排队中', 'Queued'), p.queued ?? '—'),
        stat(t('服务内存', 'Service memory'), memory(d?.memory ?? p.memoryBytes)))),
    waves())
}
export function overview(u) {
  if (!u.cfg || !u.data) return [
    titleBar(t('概览', 'Overview'), button(t('刷新状态', 'Refresh status'), () => u.load(true), 'refresh')), summary(u),
    div('card access-note', symbol('lock'), div('grow', el('h3', {}, t('管理控制台', 'Admin console')),
      note(t('登录后查看委派进度、接入状态和六组设置。', 'Sign in to see task progress, connections and settings.'))),
      button(u.session.canLogin ? t('登录控制台', 'Sign in') : t('打开安全管理入口', 'Open secure console'), u.login, 'right', 'btn main')),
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

const filters = [['all', t('全部', 'All')], ['active', t('执行中', 'Running')], ['wait', t('等待中', 'Waiting')], ['done', t('已结束', 'Finished')]]
const terminal = task => ['completed', 'failed', 'cancelled'].includes(task.status)
const actionNeeded = task => ['needs_input', 'needs_human'].includes(task.next_action) && !terminal(task)
const bucket = task => terminal(task) ? 'done' : task.status === 'active' && !actionNeeded(task) ? 'active' : 'wait'
const shortTime = new Intl.DateTimeFormat(locale, { hourCycle: 'h23', hour: '2-digit', minute: '2-digit' })
const when = date => Number.isFinite(date) ? new Date(date).toLocaleString(locale, { hour12: false }) : t('未记录', 'Not recorded')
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
      taskStatus(task)[0], t('查看任务详情', 'View task details')].filter(Boolean).join(t('，', ', ')),
  })
}
function list(u, rows) {
  return el('section', { class: 'card tasks', 'aria-label': t('委派记录', 'Delegations') },
    div('task-grid task-header sub', [t('任务', 'Task'), t('项目与分支', 'Project & branch'), t('委派方', 'Agent'), t('步骤', 'Steps'), t('状态', 'Status'), t('用时', 'Elapsed')].map(label => span('', label))),
    rows.map(task => {
      const time = duration(task, u.lastUpdated)
      const agent = agentName(task.agent)
      const glyph = ({ pi: 'pi', claude: 'asterisk', antigravity: 'triangle' })[task.agent] || 'terminal'
      const steps = task.steps > 0 ? div('row progress ' + taskStatus(task)[1],
        el('progress', { value: task.completed, max: task.steps, 'aria-label': t('已完成步骤', 'Completed steps') }),
        span('sub', task.completed + ' / ' + task.steps)) : span('sub progress', '—')
      return taskButton(u, task, 'task-grid task-row',
        div('row task-name', taskSymbol(task), div('grow', el('strong', { title: task.title }, task.title || task.id),
          span('sub compact-meta', [agent, task.workspace, task.branch].filter(Boolean).join(' · ')))),
        project(task), div('row task-agent', icon(glyph, 16), agent), steps, badge(task),
        el('span', { class: 'time', title: task.status === 'queued' ? t('排队时间', 'Time in queue') : t('已记录的执行时长', 'Recorded execution time') }, time), icon('right', 15))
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
      line.append(span('sub', !spanTime ? t('时段未记录', 'No timing data') : when(spanTime.start)))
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
  return el('section', { class: 'card timeline', 'aria-label': t('并发时间轴', 'Task timeline') },
    div('lane time-axis', span('sub', t('项目与分支', 'Project & branch')), div('between sub', Array.from({ length: 6 }, (_, i) =>
      span('', shortTime.format(start + width * i / 5))))),
    [...groups.values()].map(items => div('lane',
      div('row tree', taskSymbol(items[0]), project(items[0])),
      div('tracks', items.map(bar)))),
    div('between legend sub', div('row', [...legend].map(([label, tone]) => span('row', span('dot ' + tone), label))),
      span('', t('近 10 分钟 · 按工作树分组', 'Last 10 minutes · Grouped by worktree'))))
}

function problem(task, all) {
  const { next_action: next, status, owner } = task
  if (status === 'failed') return t('执行失败，请在原 Agent 会话核实现场。', 'Execution failed. Check the original agent session.')
  if (status === 'cancelled') return t('此委派已取消，保留操作记录。', 'This delegation was cancelled. Its history is still available.')
  if (status === 'completed') return task.delivery?.displayed ? t('已确认结果在原会话展示。', 'Result displayed in the original session.')
    : task.delivery?.host_received ? t('原宿主已收件，展示情况尚未确认。', 'The original host received the result. Display is unconfirmed.') : t('委派已完成，尚未确认原宿主收件。', 'Task complete. Receipt by the original host is unconfirmed.')
  if (next === 'reconcile' || status === 'recovering') return t('现场待核实。在途操作及文件版本确认前，请勿重复写入。', 'Check in-flight operations and file versions before retrying any writes.')
  if (actionNeeded(task)) return t('请回原 Agent 会话处理。账号登录和应用授权由本人在官方页面完成。', 'Return to the original agent session. Sign in and authorize apps yourself on the official site.')
  if (next === 'handoff_required') return t('等待原直接调用者核实停写、在途操作和文件版本后接手。', 'Waiting for the direct caller to confirm writes have stopped, check pending operations and file versions, then take over.')
  if (next === 'supply_body') return t('等待原调用者补充交付正文。', 'Waiting for the caller to supply the result text.')
  if (next === 'review_required') return t('等待原调用者处理独立审计。', 'Waiting for the caller to handle the independent review.')
  if (status === 'queued') {
    const writer = task.tree_id && all.find(item => item.id !== task.id && item.tree_id === task.tree_id && item.writer)
    return writer || task.tree_writer ? t('同一工作树有在途写入任务 · ', 'Another task is writing to this worktree · ') + (writer?.title || task.tree_writer)
      : t('正在排队，尚未确认具体等待原因。', 'Queued. The reason is still unknown.')
  }
  if (owner === 'repair') return t('正在原单内自修，修复后仍需通过固定验收。', 'Repair in progress. The same acceptance checks will run again.')
}
function record(u, task) {
  const { verification, delivery, handoff, upstream, events = [] } = task
  const receiptKind = { original: t('原文', 'Original'), redacted: t('已脱敏', 'Redacted'), facts: t('事实摘要', 'Summary') }
  const fold = el('details', { open: u.detailsOpen }, el('summary', {}, t('验收与交付记录', 'Verification and delivery')),
  info(t('正式验收', 'Verification'), !verification ? t('未记录', 'Not recorded') : t(`第 ${verification.attempt} 次`, `Attempt ${verification.attempt}`) + ' · ' + (verification.accepted ? t('通过', 'Passed') : t('未通过', 'Failed'))),
  verification && [
    info(t('剩余自修次数', 'Repairs left'), verification.remaining),
    info(t('清场确认', 'Cleanup'), verification.cleanup_confirmed ? t('已确认', 'Confirmed') : t('待核实', 'Unverified')),
    verification.checks.map(check => [info(check.preset === 'worktree-check' && /^host-[a-f0-9]{24}$/.test(task.workspace) ?
      t('变更完整性', 'Change integrity') : check.preset, check.status),
      check.errors.map(error => info(error.category, error.code))]),
  ],
  upstream?.passed.length > 0 && info(t('原 Agent 验收通过', 'Agent checks passed'), upstream.passed.join(t('、', ', '))),
  upstream?.pending > 0 && info(t('原 Agent 待验收', 'Agent checks pending'), upstream.pending + t(' 项', '')),
  info(t('独立审计', 'Independent review'), task.review || t('无结论', 'No verdict')),
  task.review_source && info(t('审计来源', 'Review source'), task.review_source),
  task.review_approved != null && info(t('审批结果', 'Approval'), task.review_approved ? t('通过', 'Passed') : t('尚未批准', 'Not yet approved')),
  info(t('交付内容', 'Content'), delivery ? (receiptKind[delivery.source] || t('未知', 'Unknown')) + ' · ' + delivery.bytes + ' B' : t('未记录', 'Not recorded')),
  info(t('宿主收件', 'Host receipt'), delivery?.host_received ? t('已确认', 'Confirmed') : t('尚未确认', 'Unconfirmed')),
  info(t('会话展示', 'Shown in session'), delivery?.displayed ? t('已确认', 'Confirmed') : t('尚未确认', 'Unconfirmed')),
  handoff && [info(t('交回原因', 'Handoff reason'), handoff.reason), info(t('已完成步骤', 'Completed steps'), handoff.completed?.join(t('、', ', ')) || t('未记录', 'Not recorded')),
    info(t('已应用变更', 'Applied changes'), handoff.applied?.join(t('、', ', ')) || t('未记录', 'Not recorded'))],
  el('h3', {}, t('活动记录', 'Activity')),
  events.length ? events.map(item => info(when(item.time), item.kind + ' · ' + item.phase)) : note(t('暂无活动记录。', 'No activity recorded.')))
  return fold
}
function facts(u, task, tasks) {
  const items = task.tree_id ? tasks.filter(t => t.tree_id === task.tree_id) : []
  return el('details', { class: 'tree-details', open: u.treeOpen }, el('summary', {}, t('工作树详情', 'Worktree details')),
    info(t('委派编号', 'Delegation ID'), task.id), info(t('工作树标识', 'Worktree ID'), task.tree_id || t('未记录', 'Not recorded')),
    info(t('最近记录中同树委派', 'Recent tasks in this worktree'), items.length || t('未知', 'Unknown')),
    info(t('当前写入占用', 'Write lock'), task.writer == null ? t('未记录', 'Not recorded') : task.writer ? t('已持有', 'Held') : t('未持有', 'Free')),
    info(t('任务权限模式', 'Permissions'), task.mode), info(t('网页偏好', 'Web preferences'), task.web ? modelLabel(task.web) : t('未记录', 'Not recorded')),
    info(t('阶段', 'Stage'), task.stage), info(t('下一步', 'Next action'), task.next_action),
    info(t('登记时间', 'Created'), when(task.created_at)), info(t('最后更新', 'Last updated'), when(task.updated_at)),
    info(t('执行开始', 'Started'), when(task.started_at)), info(t('执行结束', 'Finished'), when(task.finished_at)))
}

function detail(u, rows) {
  const task = u.detail
  const at = rows.findIndex(row => row.id === u.selected)
  const step = n => u.choose(rows[(at + n + rows.length) % rows.length].id)
  const close = () => u.choose(null)
  if (at < 0 && !u.narrow) {
    return el('aside', { class: 'card empty' }, symbol('search'), el('h3', {}, t('所选委派不在当前结果中', 'Selected task is outside these results')),
      button(t('返回概览', 'Back to overview'), close, 'left', 'btn tint'))
  }
  const top = div('between detail-head', el('h2', { id: 'task-title', tabindex: '-1' }, t('任务详情', 'Task details')),
    div('row', at >= 0 && rows.length > 1 && [span('sub', (at + 1) + ' / ' + rows.length),
      round(t('上一项', 'Previous task'), () => step(-1), 'up', { id: 'previous-task' }),
      round(t('下一项', 'Next task'), () => step(1), 'down', { id: 'next-task' })],
    round(t('关闭详情', 'Close details'), close, 'close')))
  const { plan = [], files = [], conflicts = [] } = task
  const reason = problem(task, u.data.tasks)
  const executor = { upstream: t('原调用者', 'Original caller'), reviewer: t('独立审计', 'Independent review'), repair: t('Gemini 自修', 'Gemini repair'), developer: 'Gemini' }[task.owner] || t('未知', 'Unknown')
  const paths = list => list.map(path => div('row file', icon('config', 17), el('code', {}, path)))
  const body = div('detail-body',
    div('row detail-title', el('h2', {}, task.title || task.id), badge(task)),
    span('row sub', icon('git', 15), [task.workspace, task.branch].filter(Boolean).join(' / ')),
    (reason || task.error || task.reason) && div('outcome ' + taskStatus(task)[1],
      reason, (task.error || task.reason) && el('code', {}, task.error || task.reason)),
    div('facts', stat(t('委派方', 'Agent'), agentName(task.agent)), stat(t('执行角色', 'Role'), executor),
      stat(task.status === 'queued' ? t('排队时间', 'Time in queue') : t('用时', 'Elapsed'), duration(task, u.lastUpdated))),
    div('between', el('h3', {}, t('执行步骤', 'Steps')), span('sub', task.completed + ' / ' + task.steps)),
    plan.length ? el('ol', { class: 'plan' }, plan.map(item =>
      el('li', { class: item.completed ? 'checked' : '' }, span('', item.completed && icon('check', 16)),
      span('sr-only', item.completed ? t('已完成', 'Completed') : t('尚未确认完成', 'Unconfirmed')), item.description))) : note(t('暂无已记录的步骤。', 'No steps recorded.')),
    div('between', el('h3', {}, t('文件变更', 'File changes')), span('sub', files.length + t(' 个文件', files.length === 1 ? ' file' : ' files'))),
    files.length ? paths(files) : note(t('暂无文件变更记录。', 'No file changes recorded.')),
    conflicts.length > 0 && [el('h3', { class: 'red-text' }, t('冲突与待核文件', 'Conflicts and files to check')), paths(conflicts)],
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
    value: u.query, placeholder: t('搜索任务、分支或 Agent', 'Search tasks, branches or agents'), 'aria-label': t('搜索任务、分支或 Agent', 'Search tasks, branches or agents') })
  const search = () => {
    const selection = [input.selectionStart, input.selectionEnd]
    u.query = input.value
    u.render()
    document.querySelector('#query')?.setSelectionRange(...selection)
  }
  input.addEventListener('input', event => { if (!event.isComposing) search() })
  input.addEventListener('compositionend', search)
  return div('between toolbar',
    div('row toolbar-label', el('h2', {}, t('最近委派', 'Recent tasks')), span('count', rows.length),
      segment(t('委派视图', 'Task view'), [['list', t('列表', 'List'), 'list'], ['timeline', t('时间轴', 'Timeline'), 'timeline']],
        u.view, view => u.navigate('overview', null, view))),
    u.search ? div('row search-box', icon('search'), input, round(t('关闭搜索', 'Close search'), close, 'close'))
      : div('row query-options', segment(t('任务状态', 'Task status'), filters, u.filter, value => { u.filter = value; u.render() }),
        round(t('搜索任务', 'Search tasks'), open, 'search', { id: 'search-open' })))
}

function pauseButton(u) {
  const path = ['server', 'pause_new']
  const paused = u.cfg.config.server.pause_new
  const pause = () => {
    if (!paused && !u.cfg.config.server.enabled) return u.notify(t('服务已停用，请先在高级设置中启用。', 'Service disabled. Enable it in Advanced settings first.'))
    if (paused === getValue(u, path)) u.edit([[path, !paused]])
    u.preview()
  }
  return button(paused ? t('恢复委派', 'Resume delegations') : t('暂停新委派', 'Pause new tasks'), pause, paused ? 'play' : 'pause')
}
function dashboard(u) {
  const tasks = matchingTasks(u)
  const split = !!u.selected && !u.narrow
  const attention = u.data.tasks.filter(actionNeeded)
  const more = () => u.dialog(t('更多操作', 'More actions'), [
    drill(t('外观', 'Appearance'), t('仅切换当前页面显示', 'Only affects this page'), u.dark ? t('深色', 'Dark') : t('浅色', 'Light'), () => { u.close(); u.toggleTheme() }, symbol(u.dark ? 'sun' : 'moon')),
    drill(t('手动配置', 'Manual setup'), t('核对四步接入流程', 'Review the four setup steps'), t('打开', 'Open'), () => setup(u), symbol('wand', 'violet')),
    drill(t('检查连接', 'Check connections'), t('查看本机与通道状态', 'Inspect this device and its channels'), t('检查', 'Check'), () => diagnose(u), symbol('plug', 'cyan')),
  ])
  const title = split ? div('row', round(t('返回概览', 'Back to overview'), () => u.choose(null), 'left'),
    el('h1', { tabindex: '-1' }, t('概览', 'Overview')), pill(u.data.active + t(' 项执行中', ' running'), 'blue')) : el('h1', { tabindex: '-1' }, t('概览', 'Overview'))
  const clear = () => { u.query = ''; u.filter = 'all'; u.search = false; u.render() }
  return [
    div('titlebar', title, div('row actions', pauseButton(u), round(t('更多操作', 'More actions'), more, 'more'))),
    u.cfg.config.server.pause_new && div('notice orange', t('已暂停新委派。正在执行的任务不会因此中止。', 'New delegations paused. Running tasks will continue.')),
    u.data.executorIssue && div('notice orange', executorNotice(u.data.executorIssue)),
    !split && div('hero-row' + (attention.length ? ' with-attention' : ''), summary(u),
      attention.length > 0 && div('card attention', pill(t('需人工处理 · ', 'Action needed · ') + attention.length, 'orange'),
        el('h3', {}, attention[0].title), note(t('请回到原 Agent 会话处理。', 'Return to the original agent session.')),
        button(t('查看详情', 'View details'), () => { clear(); u.choose(attention[0].id) }, 'right', 'link'))),
    div('history' + (split ? ' split' : ''), div('grow',
      controls(u, tasks),
      !tasks.length ? div('card empty', symbol('list'),
        el('h3', {}, u.data.tasks.length ? t('没有匹配的委派', 'No matching tasks') : t('尚无委派记录', 'No delegations yet')),
        u.data.tasks.length ? button(t('显示全部', 'Show all'), clear, null, 'btn tint') : note(t('从上游 Agent 发起委派后，可以在此查看进度。', 'Delegate a task from your agent to track its progress here.')))
        : u.view === 'timeline' ? timeline(u, tasks) : list(u, tasks)),
    u.selected && u.detail && detail(u, tasks)),
  ]
}
