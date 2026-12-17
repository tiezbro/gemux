import { statusText, pendingHttps, needsAttention } from './status.js'
import { t, locale } from './i18n.js'
import { connectorCopy } from './connector-copy.js'
import { el, div, span, button, round, note, pill, info, unit, drill, field, panel, group, titleBar,
  symbol, select, toggle, star, steps, icon, segment } from './ui.js'
import { promptGuide } from './prompts.js'
import { delegation, getValue, modelPicker, appMention } from './settings.js'

const clients = [
  ['Codex', 'terminal', 'neutral', t('用户级 MCP', 'User MCP'), 'codex'],
  ['Claude Code', 'asterisk', 'orange', t('用户级 MCP', 'User MCP'), 'claude'],
  ['Pi', 'pi', 'violet', t('全局扩展', 'Global extension'), 'pi'],
  ['Antigravity', 'triangle', 'blue', t('用户级 MCP', 'User MCP'), 'antigravity'],
  ['OMP', 'blocks', 'cyan', t('Oh My Pi 扩展', 'Oh My Pi extension'), 'omp'],
  ['Hermes', 'plug', 'violet', t('用户插件', 'User plugin'), 'hermes'],
]

function linkage(runtime) {
  if (runtime.primaryLinked === true) return t('已观察到原生领取成功', 'Native claim observed')
  if (runtime.catalogServedAt) return t('已响应工具发现 · 待首次领取', 'Tools discovered · Awaiting first claim')
  return runtime.primaryLinked === false ? t('尚未观察到原生领取', 'No native claim observed') : t('关联状态待核实', 'Link status unknown')
}

// The browser only sees a short-lived request and the paired device's ID.
// The destination host receives the protected address on its own channel.
function connectorReview(u, host) {
  const { connectorClaim: request } = host
  const approve = event => {
    if (!event.isTrusted) return
    u.run(async () => {
      tick()
      if (grant.disabled) return
      const result = await u.request('device/connector', { id: request.id, device: request.device, confirmed: true })
      if (!result?.approved) return u.help(t('未确认授权', 'Authorization unconfirmed'), t('请先检查浏览器电脑上的请求状态。', 'Check the request on the browser computer first.'))
      u.close()
      await u.load(true)
      u.notify(t('已授权一次。请在浏览器电脑核实领取结果，再到 Gemini 官方页面粘贴。', 'One retrieval authorized. Verify retrieval on the browser computer before pasting into the official Gemini page.'))
    })
  }
  const grant = button(t('允许领取一次', 'Allow one retrieval'), approve, 'shield', 'btn main')
  const expiry = info(t('有效期至', 'Expires'), timeLabel(request.until))
  const tick = () => {
    const current = u.data.connections?.host?.connectorClaim
    if (Date.now() >= request.until || current?.id !== request.id || current.device !== request.device || current.approved) {
      grant.disabled = true
      expiry.lastElementChild.textContent = t('请求已过期或已处理', 'Request expired or processed')
    }
  }
  u.dialog(t('向浏览器电脑提供关联地址', 'Share link with browser computer'), [
    info(t('浏览器设备', 'Browser device'), host.name),
    info(t('设备指纹', 'Fingerprint'), request.device),
    info(t('请求号', 'Request ID'), el('code', {}, request.id)),
    expiry,
    note(t('请与浏览器电脑上刚发起的请求核对。允许后，该电脑可以领取一次含密钥的完整地址，并覆盖其剪贴板。', 'Match this request with the one just made on the browser computer. Approval lets that computer retrieve the full URL with its secret once and overwrite its clipboard.')),
    note(t('请先关闭剪贴板同步和历史记录。仅粘贴到 Gemini 官方关联页面，用完后清除剪贴板。', 'Disable clipboard sync and history. Paste only on the official Gemini linking page, then clear the clipboard.')),
  ], [button(t('取消', 'Cancel'), u.close), grant], {tick})
}

function remoteConnector(u, host) {
  if (!host.paired || host.local) return
  const request = host.connectorClaim
  if (!request || request.device !== host.id) return
  return request.approved ? note(t('已允许领取一次，请在浏览器电脑上确认结果。', 'One retrieval allowed. Confirm the result on the browser computer.')) :
    button(t('核对关联请求', 'Review link request'), () => connectorReview(u,host), 'shield', 'btn tint')
}

function httpsLabel(data) {
  switch (data.tunnelStatus) {
    case 'timeout': return t('检测超时', 'Check timed out')
    case 'checking': return t('检测中', 'Checking')
    case 'unconfigured': return t('未配置', 'Not configured')
    case 'failed': return t('验证失败', 'Check failed')
    default: return data.tunnel ? t('已连通', 'Reachable') : t('待核实', 'Unverified')
  }
}

export function diagnose(u, only = false) {
  u.run(async () => {
    const [result] = await Promise.all([u.request('diagnostics'), readClients(u).catch(() => null)])
    if (!u.session.authenticated || !u.data) return
    if (result.connections) u.data.connections = result.connections
    if (result.topology) u.data.topology = result.topology
    const tunnel = result.checks.find(item => item.id === 'tunnel')
    u.data.tunnelStatus = result.tunnelStatus
    if (tunnel) u.data.tunnel = tunnel.status === 'ok'
    const checks = result.topology ? [...groups.flatMap(key => result.topology[key] || []),
      ...result.checks.filter(c => c.id === 'delivery')] : result.checks
    const issues = checks.filter(item => needsAttention(item, result))
    const blocked = issues.length
    u.diagnostics = { blocked, at:Date.now() }
    u.render()
    const list = div('')
    const badge = row => {
      if (row.status === 'ok') return pill(t('通过', 'Passed'),'green')
      if (row.id === 'delivery') return pill(t('待验证', 'Pending'))
      if (!needsAttention(row, result)) return pill(httpsLabel(result))
      return row.status === 'off' ? pill(t('未配置或离线', 'Offline or unconfigured')) : pill(t('待处理', 'Needs attention'),'orange')
    }
    const filter = () => {
      const rows = only ? issues : checks
      const empty = pendingHttps(result) ? t('暂无需要处理的异常。', 'No issues need attention.') : t('全部检查通过，暂无异常。', 'All checks passed.')
      list.replaceChildren(...(rows.length ? rows.map(row => unit(statusText(row.label), statusText(row.detail), badge(row))) : [note(empty)]))
    }
    filter()
    u.dialog(t('检查连接', 'Connection checks'), [
      div('between', note(t('共 ', 'Total: ') + checks.length + t(' 项 · ', ' · ') + blocked + t(' 项待处理', ' pending')),
        el('label', {class:'check-row'}, el('input', {type:'checkbox', checked:only,
          onchange:e => { only = e.target.checked; filter() }}), t('仅看异常', 'Issues only'))), list,
    ], [button(t('关闭', 'Close'),u.close), button(t('重新检查', 'Check again'), () => diagnose(u,only), 'refresh','btn main')])
  })
}

const networkLabels = { online: t('在线', 'Online'), login: t('需要登录', 'Sign-in required'), stopped: t('服务已停止', 'Service stopped'), absent: t('未发现', 'Not found'), unknown: t('待核实', 'Unverified') }
const timeLabel = value => value ? new Date(value).toLocaleString(locale, { hour12: false }) : t('尚无记录', 'No records yet')
const promptButton = (u, key, label = t('修复 Prompt', 'Repair prompt')) =>
  button(label, () => promptGuide(u, key), 'copy', 'link')

const groups = ['developer','network','browser','gemini']
const titles = [t('开发主机', 'Development host'),t('设备通信', 'Device link'),t('浏览器设备', 'Browser device'),t('云端工具', 'Cloud tools')]
const tones = { off: t('未配置或离线', 'Offline or unconfigured'), blocked: t('待处理', 'Needs attention'), ok: t('正常', 'Healthy') }
const handbackLabel = t('在线 · 用户接管', 'Online · User in control')
const handbackHint = t('网页任务已暂停，仍可复制 MCP 链接。在 Ego Lite 点击「交还给 Agent」后自动恢复。', 'Web tasks paused. You can still copy the MCP link. Click “Return to Agent” in Ego Lite to resume.')

function channelLabel(state, ready) {
  const issue = { unavailable:t('浏览器不可用', 'Browser unavailable'), login:t('待登录', 'Sign in'), captcha:t('待验证', 'Pending'),
    unusual_traffic:t('异常流量', 'Unusual traffic'), account_mismatch:t('账号不一致', 'Account mismatch') }[state]
  return issue ? t('Host 在线 · ', 'Host online · ') + issue : ready ? t('通道在线', 'Channel online') : t('Host 在线 · 待核实', 'Host online · Unverified')
}

function lamp(rows) {
  if (!rows.length || rows[0].status === 'off') return 'off'
  const pair = rows.find(row => row.id === 'pair')
  if ((!pair || pair.status === 'ok') && rows.some(r => r.id === 'beat' && r.status === 'off')) return 'off'
  return rows.every(r => r.status === 'ok') ? 'ok' : 'blocked'
}

function facts(u) {
  const { connections, tasks, web, executor, topology, tunnel, primaryLinked } = u.data
  const { mode = 'unknown', host = {}, network = {} } = connections || {}
  const remote = mode === 'remote'
  const online = !!(host.online || (web && executor))
  const waiting = remote && !online && ['login','stopped','absent'].includes(network.state)
  const handback = !!(host.online && host.waitingForHandback)
  const rows = groups.map(key => topology?.[key] || [])
  const lamps = rows.map(lamp)
  const httpsPendingOnly = pendingHttps(u.data) && !rows[3].some(row => needsAttention(row,u.data))
  if (httpsPendingOnly) lamps[3] = 'off'
  const names = ['gemux', remote ? 'Tailscale' : t('本机直连', 'Local link'), host.name || 'Ego Lite', 'Gemini Web']
  const networkLabel = remote && network.state === 'online' && lamps[1] !== 'ok' ? t('通信待核实', 'Link unverified') :
    networkLabels[network.state] || t('待核实', 'Unverified')
  const hostLabel = handback ? handbackLabel : waiting ? t('等待网络', 'Waiting for network') :
    online ? channelLabel(host.state, web && executor) :
    host.pending?.length ? host.pending.some(p => p.approved) ? t('等待新机激活', 'Awaiting activation') : t('待确认配对', 'Pairing pending') :
    host.paired ? t('已配对 · 离线', 'Paired · Offline') : remote ? t('等待连接', 'Waiting for connection') : t('待核实', 'Unverified')
  const geminiReady = lamps[3] === 'ok'
  const geminiLabel = rows[3].some(r => r.id === 'tools' && r.status === 'off') ? t('服务未启动', 'Service inactive') :
    rows[3].some(r => r.id === 'url' && r.status === 'off') ? t('未配置', 'Not configured') :
    httpsPendingOnly ? httpsLabel(u.data) :
    !tunnel && !pendingHttps(u.data) ? t('HTTPS 待核实', 'HTTPS unverified') :
    geminiReady ? t('已验证', 'Verified') : primaryLinked ? t('待核实', 'Unverified') : t('待首次领取', 'Awaiting first claim')
  const received = tasks.filter(task => task.delivery?.host_received)
  return { mode, host, network, online, waiting, remote, handback, rows, lamps, names,
    received, networkLabel, hostLabel, geminiLabel, geminiReady, httpsPendingOnly }
}

function inspect(u, f, index) {
  const { tabs, activeSlots, concurrency } = u.data
  const tone = (id,status) => id === 'https' && pendingHttps(u.data) ? httpsLabel(u.data) : tones[status]
  const rows = Object.fromEntries(f.rows[index].map(({id,label,detail,status}) => [
    id, div('serviceRow', div('grow', el('strong', {}, statusText(label)), span('hint' + (status === 'blocked' ? ' warn' : ''), statusText(detail))),
      el('i', { class:'inspection-dot ' + status, role:'img', 'aria-label':tone(id,status), title:tone(id,status) }))
  ]))
  const section = (label, ...items) => el('section', {class:'inspectGroup'}, el('h3', {}, label), items)
  const free = Number.isFinite(concurrency) && Number.isFinite(activeSlots) ? Math.max(0, concurrency - activeSlots) : null
  const content = [
    () => [section(t('服务与存储', 'Service and storage'), rows.server, rows.cfg, rows.db), section(t('接入检查', 'Integration checks'), rows.agent, rows.mcp)],
    () => [section(f.remote ? t('开发机 · Tailscale', 'Dev machine · Tailscale') : t('本机通信', 'Local communication'), rows.net, rows.auth, rows.local),
      section(t('通信与映射', 'Connections and routing'), rows.serve, rows.route, info(t('检测时间', 'Checked'), timeLabel(u.data.connections?.checkedAt)),
        note(t('私网通信和公网可达性分别核实。公网检查结果见 Gemini Web。', 'Private connectivity and public access are verified separately. See Gemini Web for public checks.')))],
    () => [section('gemux Host', rows.host, rows.pair, rows.beat), section(t('浏览器与账号', 'Browser and account'), rows.ego, rows.space, rows.google),
      section(t('资源使用', 'Resource usage'), div('numbers', [[t('业务标签页', 'Task tabs'),tabs],[t('执行槽位占用', 'Slots in use'),activeSlots],[t('空闲槽位', 'Free slots'),free]].map(
        ([label,value]) => div('', span('sub',label), el('b', {}, value ?? '—')))))],
    () => [section(t('工具入口', 'Tool endpoint'), rows.tools, rows.url, rows.https), section(t('Gemini 自定义应用', 'Gemini custom app'), rows.link, rows.claim)],
  ]
  const key = ['agent', 'network', f.online ? 'browser' : 'host', 'gemini'][index]
  u.dialog(titles[index] + ' · ' + f.names[index], f.rows[index].length ? content[index]() : note(t('尚无检查结果，请重新检查连接。', 'No results yet. Run connection checks again.')),
    [f.lamps[index] !== 'ok' && !(index === 3 && f.httpsPendingOnly) && promptButton(u,key), button(t('完成', 'Done'),u.close)], {refresh:() => inspect(u,facts(u),index)})
}

function verification(u) {
  const run = u.data.verificationLoop
  const steps = run?.steps || []
  const done = steps.filter(x => x.status === 'ok').length
  const displayed = steps[6]?.status === 'ok'
  const verified = !!run?.id && (run.received ?? (steps[5]?.status === 'ok')) &&
    !steps.some(step => step.status === 'failed')
  const status = verified ? 'ok' : run?.id ? 'blocked' : 'off'
  const label = verified ? (displayed ? t('原生 MCP · 收件与展示已验证', 'Native MCP · Receipt and display verified') : t('原生 MCP · 收件已验证', 'Native MCP · Receipt verified')) : run?.id ? t('委派验证 · ', 'Delegation test · ') + done + ' / 7' : t('原生 MCP · 待验证收件', 'Native MCP · Receipt pending')
  const open = () => u.dialog(t('原生 MCP · 本次委派验证', 'Native MCP · Delegation test'), [
    note(run?.id ? t('仅展示同一次委派的证据，未核实的步骤不会计为通过。', 'Evidence is from a single delegation. Only verified steps count as passed.') : t('暂无验证记录。请在隔离工作树中发起一次只读委派。', 'No test yet. Start a read-only delegation in an isolated worktree.')),
    steps.map((row,i) => unit((i+1) + ' · ' + statusText(row.label), statusText(row.detail),
      row.status === 'ok' ? pill(t('已完成', 'Complete'),'green') : row.status === 'failed' ? pill(t('失败', 'Failed'),'red') : pill(t('未核实', 'Unverified')))),
    u.data.connections?.host?.waitingForHandback && note(handbackHint),
  ], [button(t('关闭', 'Close'),u.close), button(verified ? t('重新验证', 'Retest') : t('测试委派', 'Test delegation'), () => promptGuide(u,'verify'),'play','btn main')],
  {refresh: () => verification(u).open()})
  return { status, label, open, verified }
}

function topology(u, f, loop) {
  const nodes = f.names.flatMap((name,i) => [
    i ? div('path-wire',icon('right',15)) : null,
    button([span('path-icon ' + f.lamps[i], i === 3 ? star() : icon(['terminal','plug','screen'][i],24)),
      div('path-label', span('sub',titles[i]), el('b',{},name))],
    () => inspect(u,f,i), null, 'path-node', {'aria-label':titles[i] + ' · ' + name + ' · ' + (i === 3 && f.httpsPendingOnly ? f.geminiLabel : tones[f.lamps[i]])}),
  ])
  return el('section', { class:'card topology', role:'group', 'aria-label':t('网络架构', 'Network topology') },
    div('between', span('sub', (f.remote ? t('远程设备', 'Remote') : t('本机', 'Local')) + t(' · Web 委派路径', ' · Web delegation path')), span('sub',t('点击图标查看诊断', 'Select an icon for diagnostics'))),
    div('path-track',nodes),
    div('path-return',button(span('', icon('left',15), el('i',{class:'inspection-dot ' + loop.status}), loop.label), loop.open, null,'loop')))
}

function nextStep(u, f, loop) {
  const hint = (message, label, open) => div('card access-note issue-note', symbol('help','orange'),
    el('strong',{class:'grow'},message), label && button(label,open,'right','btn main'))
  if (f.host.pending?.length) return hint(f.host.pending.some(p => p.approved) ? t('已批准，等待新设备安全保存配对凭据', 'Approved. Waiting for the new device to securely save pairing credentials.') :
    t('有新的浏览器设备等待确认', 'New browser device awaiting approval'), t('核对设备', 'Review device'), () => deviceInfo(u))
  if (f.online && f.host.accountPending) return hint(bindAccount,t('关联指引', 'Linking guide'),() => geminiInfo(u))
  const agent = () => document.querySelector('.agent-list button')?.focus()
  const missing = f.rows.flat().find(row => needsAttention(row,u.data) && row.id !== 'claim')
  if (missing) {
    const {id} = missing
    const detail = statusText(missing.detail)
    if (id === 'agent') return hint(detail,t('前往 Agent', 'Go to Agent'),agent)
    if (f.remote && !f.host.paired && ['route','host','pair'].includes(id)) return hint(t('等待浏览器电脑发起配对', 'Waiting for the browser computer to request pairing'),t('连接设备', 'Connect device'),() => deviceInfo(u))
    if (id === 'pair') return hint(detail,t('核对设备', 'Review device'),() => deviceInfo(u))
    if (id === 'route' && f.host.paired && !f.online) return hint(t('已配对设备离线，请检查 Host 和私网连接。', 'Paired device offline. Check Host and private connectivity.'),t('查看原因', 'View details'),() => inspect(u,f,2))
    if (['net','auth','serve','route','local'].includes(id)) return hint(detail,t('配置通信', 'Configure link'),() => networkInfo(u))
    if (['tools','url','https'].includes(id)) return hint(detail,t('配置入口', 'Set endpoint'),() => endpoint(u))
    if (id === 'link') return hint(t('请在 Ego Lite 中关联 Gemini 自定义应用。已关联时，请发起一次只读委派核对原生调用。', 'Link the Gemini custom app in Ego Lite. If already linked, test native calls with a read-only delegation.'),t('关联指引', 'Linking guide'),() => geminiInfo(u))
    if (f.handback && ['space','google'].includes(id)) return hint(handbackHint)
    if (['ego','space','google'].includes(id)) return hint(detail + t('。请在 Ego Lite 中处理，完成后系统会自动复检。', '. Resolve this in Ego Lite. Checks will run again automatically.'))
    return hint(detail,t('查看原因', 'View details'),() => inspect(u,f,f.rows.findIndex(rows => rows.includes(missing))))
  }
  if (f.handback) return hint(handbackHint)
  if (u.data.catalogServedAt && !u.data.primaryLinked)
    return hint(t('已响应工具发现。请核对应用权限，再发起只读委派验证原生领取。', 'Tool discovery succeeded. Review app permissions, then test native claims with a read-only delegation.'),t('关联指引', 'Linking guide'),() => geminiInfo(u))
  if (u.data.paused || u.data.pendingRestart) return hint(u.data.paused ? t('当前已暂停新委派', 'New delegations paused') : t('配置等待服务重启', 'Configuration pending restart'))
  if (!u.cfg.running.upstream_agents.some(a => a.enabled && a.delegation !== 'off' && !a.pause_new))
    return hint(t('尚无启用委派的 Agent。', 'No agents have delegation enabled.'),t('前往 Agent', 'Go to Agent'),agent)
  if (!loop.verified) return hint(t('从已接入的 Agent 发起一次只读委派，验证原会话能否收到结果。', 'Start a read-only delegation from a connected agent to verify receipt in the original session.'),t('委派验证', 'Delegation test'),loop.open)
}

function northInfo(u) {
  const active = u.hostSnapshot?.hosts?.filter(h => h.status === 'managed')
  u.dialog(t('本机通信 · Agent MCP', 'Local communication · Agent MCP'), [
    info(t('服务范围', 'Scope'),t('仅开发机回环', 'Dev machine loopback only')), info(t('通信方式', 'Transport'),t('本机 MCP', 'Local MCP')),
    info(t('已登记客户端', 'Registered clients'),u.cfg.running.upstream_agents.length), info(t('已配置适配器', 'Configured adapters'),active?.length),
    info(t('当前接入客户端', 'Connected clients'),active ? active.map(h => h.host.toUpperCase()).join(t('、', ', ')) || t('暂无', 'None') : t('未核实', 'Unverified')),
    note(t('适配器写入后，请重载对应客户端。可用性由实际委派验证。', 'Reload the client after writing its adapter. Verify with a real delegation.')),
  ], [promptButton(u,'mcp'),button(t('完成', 'Done'),u.close)])
}

function receipts(u) {
  const { received } = facts(u)
  const tasks = u.data.tasks
  const view = id => { u.navigate('overview', undefined, 'list'); if (id) u.choose(id) }
  u.dialog(t('原会话收件', 'Original session receipt'), [
    info(t('最近委派记录', 'Recent delegations'),tasks.length), info(t('已确认收件', 'Receipts confirmed'),received.length),
    info(t('已确认终端展示', 'Terminal displays confirmed'),received.filter(task => task.delivery.displayed).length),
    el('h3',{},t('最近交付记录', 'Recent deliveries')), tasks.length ? tasks.slice(0,6).map(task =>
      drill((task.agent?.toUpperCase() || 'Agent') + ' · ' + (task.autoInput ? t('自动委派', 'Auto') : t('手动委派', 'Manual')), task.title,
        task.delivery?.displayed ? t('已展示', 'Displayed') : task.delivery?.host_received ? t('已收件', 'Received') : ['failed','cancelled'].includes(task.status) ? t('未交付', 'Undelivered') : t('等待收件', 'Awaiting receipt'), () => view(task.id),icon('verified'))) :
      note(t('暂无交付记录。完成委派后在此核对收件与终端展示。', 'No deliveries yet. Check receipt and terminal display here after a delegation.')),
    note(t('适配器安装、实际调用、原会话收件与终端展示分别核对。', 'Check adapter installation, invocation, original session receipt and terminal display separately.')),
  ], [button(t('查看全部任务', 'View all tasks'), () => view(),'list','link'), button(t('完成', 'Done'),u.close)], {refresh:() => receipts(u)})
}

function networkInfo(u) {
  const { network, remote, host, online, networkLabel } = facts(u)
  const mapping = (flag, conflict) => conflict ? t('已有其他映射，请核对', 'Check existing mapping') : flag ? t('已配置', 'Configured') : flag === false ? t('未配置', 'Not configured') : t('未核实', 'Unverified')
  u.dialog('Tailscale', [
    info(t('开发机', 'Dev machine'), networkLabel), info(t('本机版本', 'Local version'), network.version || t('未知', 'Unknown')),
    remote && info(t('私有后台 · Serve', 'Private console · Serve'), mapping(network.serve, network.serveConflict)),
    remote && info(t('浏览器电脑', 'Browser computer'), host.paired && online ? t('私网通信正常', 'Private link healthy') : t('未核实', 'Unverified')),
    info(t('工具入口 · Funnel', 'Tool endpoint · Funnel'), mapping(network.funnel, network.funnelConflict)),
    info(t('检测时间', 'Checked'), timeLabel(u.data.connections?.checkedAt)),
    note(t('优先复用已有配置。私网在线、入口映射与公网可达性分别核实。', 'Reuse existing settings where possible. Verify private connectivity, mappings and public access separately.')),
    remote && promptButton(u, 'client', t('浏览器端安装 Prompt', 'Browser setup prompt')),
  ], [promptButton(u, 'network'), button(t('检查连接', 'Connection checks'), () => diagnose(u), 'refresh', 'btn main')])
}

function restoreLocal(u) {
  const { host } = facts(u)
  u.dialog(t('切回本机 Host', 'Switch to local Host'), [
    note(t('空闲时为本机生成独立凭据，保留原 Google 账号绑定。先前的远程设备将失去领取资格。', 'Generate separate local credentials when idle. Keep the Google account binding. The remote device will lose claim access.')),
    note(t('在开发机使用新凭据启动本机 Host。旧的转发密钥不会重新启用。', 'Start the local Host on the dev machine with new credentials. Old forwarding keys will stay disabled.')),
  ], [promptButton(u,'local',t('本机安装 Prompt', 'Local setup prompt')), button(t('取消', 'Cancel'), u.close), button(t('确认切回本机', 'Switch to local'), () => u.run(async () => {
    if (host.legacy !== false || host.local) return u.help(t('尚未切换', 'Not switched'),t('请先按本机安装 Prompt 配置本机 Host 并核对直连。', 'Follow the local setup prompt to configure Host and verify the direct link first.'))
    await u.request('device', { action:'local', previous:host.id || null })
    u.data = await u.request('overview')
    u.render()
    deviceInfo(u)
  }), null, 'btn main')])
}

const pairingExpired = t('配对请求已过期，请让浏览器电脑上的安装 Agent 重新发起配对。', 'Pairing expired. Ask the setup agent on the browser computer to pair again.')
const bindAccount = t('Google 账号尚未绑定。请在 Ego Lite 接管一次专用空间，登录 Gemini、关联应用并核对工具权限，再点击「交还给 Agent」完成核验。', 'Google account not bound. Take over the dedicated space in Ego Lite, sign in to Gemini, link the app and review tool permissions. Click “Return to Agent” to verify.')

function pairingTime(candidate, output, action, valid = true) {
  const remaining = Math.ceil((candidate.until - Date.now()) / 1000)
  if (!valid || !(remaining > 0)) {
    output.textContent = pairingExpired
    if (action) action.disabled = true
    return
  }
  const mm = String(Math.floor(remaining / 60)).padStart(2,'0')
  const ss = String(remaining % 60).padStart(2,'0')
  output.textContent = t('剩余时间 ', 'Time left: ') + mm + ':' + ss
}

function deviceInfo(u, previous = []) {
  const { host, hostLabel, mode, remote, online, waiting } = facts(u)
  const prompt = host.pending?.length || online ? null :
    waiting ? promptButton(u, 'network', t('网络修复 Prompt', 'Network repair prompt')) :
    host.paired ? promptButton(u, 'host') :
    promptButton(u, remote ? 'client' : mode === 'local' ? 'local' : 'auto', t('安装 Prompt', 'Setup prompt'))
  const pending = u.data.connections?.privateGateway ? host.pending || [] : []
  const expired = !pending.length && previous.some(p => p.id !== host.id && p.until <= Date.now())
  const decide = candidate => {
    const approve = !!candidate
    const input = approve ? { action:'approve', id:candidate.id, previous:host.id || null } :
      { action:'revoke', id:host.id }
    const timer = span('hint')
    const valid = () => {
      const current = u.data.connections?.host
      return current?.id === host.id && (!approve || (Date.now() < candidate.until &&
        current?.pending?.some(p => p.id === candidate.id && p.until === candidate.until && !p.approved)))
    }
    const submit = button(approve ? t('确认连接', 'Confirm connection') : t('确认解除', 'Confirm unpairing'), () => u.run(async () => {
      if (!valid()) return tick()
      await u.request('device', input)
      await u.load(true)
      if (!u.session.authenticated || u.offline) return
      if (approve) deviceInfo(u,[candidate])
      else { u.close(); u.notify(t('已撤销设备资格。', 'Device access revoked.')) }
    }), null, approve ? 'btn main' : 'btn danger')
    const tick = () => {
      if (approve) pairingTime(candidate,timer,submit,valid())
      else if (!valid()) {
        timer.textContent = t('设备已变更，请返回核对。', 'Device changed. Go back and check again.')
        submit.disabled = true
      }
    }
    u.dialog(approve ? t('确认浏览器设备', 'Confirm browser device') : t('解除设备配对', 'Unpair device'), [
      info(t('设备', 'Device'), (candidate || host).name), info(t('设备指纹', 'Fingerprint'), (candidate || host).id), timer,
      note(approve ? t('与浏览器电脑上的配对请求核对指纹。新设备保存凭据并激活后，旧凭据失效。', 'Match the fingerprint with the pairing request on the browser computer. Old credentials expire after the new device saves its credentials and activates.') :
        t('该设备将失去领取资格。保留原会话和浏览器数据。', 'This device will lose claim access. Existing sessions and browser data will be retained.')),
      note(t('在途操作或待确认的写入需先核实。', 'Check in-flight operations and pending writes first.')),
    ], [button(t('取消', 'Cancel'), () => deviceInfo(u,pending)), submit], {tick})
  }
  const timers = []
  const devices = pending.map(device => {
    const timer = span('hint')
    const action = device.approved ? null : button(host.paired ? t('更换设备', 'Replace device') : t('配对', 'Pair'),
      () => decide(device),null,'btn small tint',{'data-focus-key':device.id})
    const control = action || pill(t('等待激活', 'Awaiting activation'),'orange')
    timers.push(() => {
      pairingTime(device,timer,action)
      if (device.approved && Date.now() >= device.until) control.textContent = t('已过期', 'Expired')
    })
    return unit(device.name, [t('核对指纹 · ', 'Check fingerprint · ') + device.id,timer], control, symbol('screen'))
  })
  u.dialog('gemux Host', [
    info(t('网页通道', 'Web channel'), hostLabel), info(t('连接方式', 'Connection type'), remote ? t('Tailscale 私网', 'Tailscale network') : t('本机或私有转发', 'Local or private relay')),
    host.accountPending ? note(bindAccount) : host.waitingForHandback && note(handbackHint),
    host.paired && info(t('已配对设备', 'Paired device'), host.name), host.paired && info(t('配对版本', 'Pairing version'), host.version),
    host.paired && info(t('设备指纹', 'Fingerprint'), host.id), info(t('最近心跳', 'Last heartbeat'), timeLabel(host.seen)),
    host.local && note(t('新凭据保存在开发机私有状态目录的 local-host-', 'New credentials saved in the private state directory on the dev machine as local-host-') + host.id + t('。用此文件作为本机 Host 的 --key 重新启动。', '. Restart the local Host with this file as --key.')),
    devices, expired && note(pairingExpired),
    remote && !pending.length && !expired && !online && note(waiting ? t('请先恢复开发机的 Tailscale 连接。', 'Restore Tailscale on the dev machine first.') :
      host.paired ? t('已保留配对。请检查浏览器电脑上的 Host 服务和私网连接。', 'Pairing retained. Check the Host service and private network on the browser computer.') :
        t('浏览器电脑发起配对后，请核对自动显示的设备指纹。仅接受受信的私网请求。', 'Once the browser computer requests pairing, check the fingerprint shown here. Accept only trusted private requests.')),
    host.paired && button(t('解除配对', 'Unpair'), () => decide(), null, 'btn small danger'),
  ], [prompt, button(t('刷新设备', 'Refresh devices'), () => u.run(async () => {
    u.data = await u.request('overview')
    u.render()
    deviceInfo(u,pending)
  }), 'refresh', 'btn main')], {
    refresh:() => deviceInfo(u,expired ? previous : pending),
    tick:timers.length ? () => timers.forEach(update => update()) : undefined,
  })
}

function report(u) {
  u.run(async () => {
    const data = await u.request('deployment')
    if (!u.session.authenticated) return
    if (u.installing && data.verified) {
      u.installing = false
      history.replaceState(null, '', '?page=connect')
      u.render()
    }
    const method = value => delegation.find(([key]) => key === value)?.[1] ?? t('未核实', 'Unverified')
    const rows = [
      [t('管理入口', 'Console URL'), data.managementUrl],
      [t('访问条件', 'Access requirements'), data.remote ? t('连接对应的 Tailscale 私网', 'Join the same Tailscale network') : t('在开发机本机打开', 'Open on the dev machine')],
      [t('管理员', 'Administrator'), t('admin · 使用本人设置的密码', 'admin · Use your password')],
      [t('gemux 版本', 'gemux version'), data.version],
      [t('运行状态', 'Status'), data.pendingRestart ? t('等待重启', 'Restart pending') : data.paused ? t('已暂停新委派', 'New delegations paused') : t('运行中', 'Running')],
      [t('开发机 Tailscale', 'Dev machine Tailscale'), networkLabels[data.network] || t('待核实', 'Unverified')],
      ['gemux Host', data.waitingForHandback ? handbackLabel : data.hostOnline ? channelLabel(data.hostState, data.hostState === 'ready') : t('未连接', 'Disconnected')],
      ...(data.hostVersion ? [[t('配对时 Host 版本', 'Host version at pairing'), data.hostVersion]] : []),
      [t('HTTPS 工具入口', 'HTTPS tool endpoint'), httpsLabel(data)],
      [t('最近工具发现', 'Last discovery'), timeLabel(data.catalogServedAt)],
      [t('历史原生调用', 'Past native calls'), linkage(data)],
      [t('Google 操作权限', 'Google permissions'), t('未核实 · 请本人在 Gemini 核对全部工具权限', 'Unverified · Review all tool permissions in Gemini yourself')],
      [t('新接入默认', 'New client default'), method(data.defaultDelegation)],
      ...data.agents.map(a => [a.id, [method(a.delegation), !a.enabled ? t('未启用', 'Disabled') : a.paused ? t('已暂停', 'Paused') : '',
        a.autoVerified ? t('有自动委派收件记录', 'Auto delegation receipt observed') : t('自动委派待验证', 'Auto delegation unverified')].filter(Boolean).join(' · ')]),
      [t('近期原生委派收件', 'Recent native receipts'), data.verified ? t('已观察到', 'Observed') : t('待验证', 'Pending')],
      [t('近期宿主收件 / 确认终端展示', 'Recent host receipts / confirmed terminal displays'), data.received + ' / ' + data.displayed],
      [t('终端展示回执', 'Terminal display receipt'), data.received > data.displayed ? t('部分或全部未核实，请在原终端核对', 'Some or all unverified. Check the original terminal.') : data.displayed ? t('已确认', 'Confirmed') : t('暂无记录', 'No records')],
      [t('上游 Token 用量', 'Upstream token usage'), t('未核实', 'Unverified')],
      [t('日常使用', 'Daily use'), t('自动委派可直接输入普通文本。手动委派按客户端指引操作。', 'For auto delegation, type plain text. For manual delegation, follow client instructions.')],
      [t('调整方式', 'Change mode'), t('连接 → Agent · 关闭 / 手动 / 自动', 'Connections → Agent · Off / Manual / Auto')],
      [t('下一步', 'Next step'), data.waitingForHandback ? handbackHint : !data.hostOnline ? t('检查 Host 和浏览器控制权', 'Check Host and browser control') :
        data.next?.includes('check_browser_and_account') ? t('检查浏览器和 Google 账号', 'Check browser and Google account') : !data.tunnel && !pendingHttps(data) ? t('检查 HTTPS 入口', 'Check HTTPS endpoint') :
        !data.primaryLinked ? t('核对 Gemini 关联并验证委派', 'Check Gemini link and test delegation') : t('在原会话核对测试文件和终端结果', 'Verify the test file and terminal output in the original session')],
    ]
    const text = [t('gemux 部署报告', 'gemux deployment report'), ...rows.map(([k,v]) => k + ' · ' + v)].join('\n')
    const status = el('p', {role:'status',class:'note'})
    const copy = async () => {
      try { await navigator.clipboard.writeText(text); status.textContent = t('已复制报告，请仅向受信人员分享。', 'Report copied. Share only with trusted people.') }
      catch {
        const area = el('textarea',{readonly:true,rows:6,'aria-label':t('部署报告文本', 'Deployment report text')},text)
        status.replaceChildren(t('请按 ⌘C 或 Ctrl+C 复制。', 'Press ⌘C or Ctrl+C to copy.'),area)
        area.focus()
        area.select()
      }
    }
    u.dialog(t('部署报告', 'Deployment report'), [
      el('a',{href:data.managementUrl,class:'btn main',target:'_blank',rel:'noopener noreferrer'},t('打开 gemux 管理后台', 'Open gemux console')),
      ...rows.map(([k,v]) => info(k,v)),status,
    ], [promptButton(u,'repair'),button(t('复制报告', 'Copy report'),copy,'copy'),button(t('完成', 'Done'),u.close,null,'btn main')])
  })
}

export function focusSetup(u) {
  const key = u.setupFocus
  if (!key || !u.session.authenticated || !u.data || !u.cfg || u.busy ||
      document.querySelector('dialog[open]')) return
  if (u.page === 'overview' && key === 'task') {
    u.setupTasks ??= new Set(u.data.tasks.map(task => task.id))
    const task = u.data.tasks.find(task => task.title.includes('probe.txt') &&
      (!u.setupTasks.has(task.id) || task.status === 'active'))
    if (!task || u.selected) return
    u.setupFocus = null
    u.choose(task.id)
    return
  }
  if (u.page !== 'connect') return
  u.setupFocus = null
  if (key === 'report') {
    u.installing = false
    history.replaceState(null,'','?page=connect')
    u.render()
    return report(u)
  }
  const open = {host:deviceInfo,network:networkInfo,browser:browserInfo,gemini:geminiInfo,mcp:northInfo}
  if (Object.hasOwn(open,key)) return open[key](u)
  const target = key === 'agent' ? '.agent-default' : key === 'verify' ? '.connect-grid + .access-note' : null
  if (target) document.querySelector(target)?.scrollIntoView({block:'center'})
}

export function connections(u) {
  const f = facts(u)
  const { data, cfg } = u
  const { bridge, egolite, server } = cfg.running
  const loop = verification(u)
  const next = nextStep(u,f,loop)
  const heading = (title, glyph, status, ok) => div('between', div('row', glyph, el('h2', {}, title)),
    pill(status, ok === null ? 'neutral' : ok ? 'green' : 'orange'))
  const source = segment(t('Ego Lite 运行位置', 'Ego Lite location'), [['local',t('本机', 'Local')], ['remote',t('远程设备', 'Remote')]], f.mode, mode => {
    if (mode === f.mode) return
    if (mode === 'local') {
      return restoreLocal(u)
    }
    u.dialog(t('远程部署引导', 'Remote setup guide'), [
      steps([t('确认开发机和浏览器电脑加入同一 Tailscale 私网。', 'Join both computers to the same Tailscale network.'),t('在浏览器电脑安装 Host，核对设备指纹并完成配对。', 'Install Host on the browser computer, check the fingerprint and pair.'),
        t('确认 Host 已上线，再核对运行位置。', 'Verify Host is online, then check its location.')]),
      note(t('设备激活后，原设备将失去任务领取资格。运行位置以开发机实际状态为准。', 'After activation the previous device loses claim access. The dev machine determines the actual location.')),
    ], [promptButton(u,'client',t('浏览器端安装 Prompt', 'Browser setup prompt')),button(t('取消', 'Cancel'),u.close),
      button(t('核对设备', 'Review device'), () => u.run(async () => {
        u.data = await u.request('overview')
        u.render()
        deviceInfo(u)
      }),null,'btn main')])
  })
  const network = panel(heading('Tailscale', icon('plug', 21), f.networkLabel, f.networkLabel === t('在线', 'Online')), '',
    drill(f.remote ? t('开发机', 'Dev machine') : t('本机', 'Local'), f.network.version, f.networkLabel, () => networkInfo(u), icon('terminal')),
    f.remote && drill(t('浏览器电脑', 'Browser computer'), f.host.name, f.host.paired && f.online ? t('已连接', 'Connected') : t('待核实', 'Unverified'), () => deviceInfo(u), icon('screen')))
  const gemini = panel(heading('Gemini MCP', star(), f.geminiLabel, f.httpsPendingOnly ? null : f.geminiReady), '',
    drill(t('HTTPS 入口', 'HTTPS endpoint'), f.network.funnel ? t('Funnel 已配置', 'Funnel configured') : null, httpsLabel(data), () => endpoint(u), icon('globe')),
    drill(t('自定义应用', 'Custom app'), server.app_mention, linkage(data), () => geminiInfo(u), icon('spark')),
    f.host.connectorClaim && remoteConnector(u, f.host))
  const browser = panel(heading('Ego Lite', icon('window', 21), f.hostLabel, f.lamps[2] === 'ok'), '',
    bridge && drill('gemux Host', f.host.name, f.host.pending?.length ? t('待确认 ', 'Pending: ') + f.host.pending.length + t(' 台', '') : f.hostLabel, () => deviceInfo(u), icon('shield')),
    drill(t('浏览器', 'Browser'), egolite.launch === 'start' ? t('内置驱动', 'Built-in driver') : t('专用空间', 'Dedicated space'), data.tabs == null ? t('详情', 'Details') : data.tabs + t(' 个标签', data.tabs === 1 ? ' tab' : ' tabs'), () => browserInfo(u), icon('window')),
    drill(t('Google 账号', 'Google account'), '', accountState(f.host), () => googleInfo(u), icon('lock')))
  return [
    div('titlebar', div('row connection-title', el('h1', { tabindex:'-1' }, t('连接', 'Connections')), span('sub',t('Ego Lite 位置', 'Ego Lite location')), source),
      div('row actions', button(t('安装 Prompt', 'Setup prompt'), () => promptGuide(u), 'wand'), button(t('检查连接', 'Connection checks'), () => diagnose(u), 'refresh', 'btn main'))),
    topology(u, f, loop), next,
    div('connect-grid', group(agents(u)), group(network, gemini, browser)),
    div('card access-note', symbol('shield', next ? 'orange' : 'green'), div('grow',
      el('h3',{},u.diagnostics ? t('上次检查 · ', 'Last check · ') + u.diagnostics.blocked + t(' 项待处理', ' pending') : t('委派验证', 'Delegation test')),
      note(t('使用隔离工作树，在原 Agent 会话完成只读验证。', 'Run a read-only test from the original agent session in an isolated worktree.'))),
      button(t('查看报告', 'View report'), () => report(u), 'config','link'),
      button(t('测试委派', 'Test delegation'), () => promptGuide(u,'verify'), 'play', 'btn tint')),
  ]
}

function domain(value) {
  if (!value) return t('未配置', 'Not configured')
  try {
    const site = new URL(value)
    if (site.protocol !== 'https:') return t('检查域名配置', 'Check domain settings')
    return site.origin
  } catch { return t('检查域名配置', 'Check domain settings') }
}
function endpoint(u) {
  const { tunnel, bridge, server } = u.cfg.running
  u.dialog(t('HTTPS 入口', 'HTTPS endpoint'), [
    info(t('公开域名', 'Public domain'), domain(bridge?.public_origin || tunnel.public_url)),
    info(t('当前运行状态', 'Runtime status'), u.data.tunnel ? t('已确认在线', 'Online') : httpsLabel(u.data)),
    info(t('南向端口', 'Southbound port'), server.public_port),
    connectorCopy(u, () => endpoint(u)),
    note(t('只转发南向工具路径。请本人在 Gemini 官方页面完成关联。', 'Forward only the southbound tool path. Link the app yourself on the official Gemini page.')),
    note(t('本机控制端口、管理页和浏览器调试端口均不得公开转发。', 'Never expose local control, console or browser debugging ports publicly.')),
  ], [button(t('关闭', 'Close'), u.close), button(t('服务设置', 'Service settings'), () => u.navigate('settings', 'advanced'), 'right', 'btn main')])
}
function accountState(host) {
  if (host.accountPending) return t('待绑定', 'Binding pending')
  if (!host.online) return t('未核实', 'Unverified')
  if (host.state === 'login' || host.issue === 'PAGE_LOGIN') return t('需要登录', 'Sign-in required')
  if (host.state === 'account_mismatch') return t('账号不一致', 'Account mismatch')
  if (host.state === 'captcha' || host.state === 'unusual_traffic') return t('待验证', 'Pending')
  if (!host.accountVerifiedAt || !host.accountBound) return t('未核实', 'Unverified')
  return host.waitingForHandback ? t('接管前已核实', 'Verified before takeover') : host.state === 'ready' ? t('已核实', 'Verified') : t('未核实', 'Unverified')
}

function googleInfo(u) {
  const { host } = facts(u)
  const status = accountState(host)
  const match = status === t('已核实', 'Verified') ? t('一致', 'Match') : status === t('接管前已核实', 'Verified before takeover') ? t('接管前一致', 'Matched before takeover') :
    status === t('账号不一致', 'Account mismatch') ? t('不一致', 'Mismatch') : t('未核实', 'Unverified')
  const guide = () => u.dialog(t('Google 登录指引', 'Google sign-in guide'), steps([t('打开 Ego Lite 的 gemux 专用空间并接管浏览器。', 'Open the dedicated gemux space in Ego Lite and take control of the browser.'),
    t('在 Gemini 官方页面核实账号，亲自完成身份验证。', 'Check the account and complete verification yourself on the official Gemini page.'),t('在 Ego Lite 点击「交还给 Agent」，等待 Host 重新核对账号。', 'Click “Return to Agent” in Ego Lite and wait for Host to verify the account again.')]),
    [button(t('返回', 'Back'), () => googleInfo(u)), button(t('完成', 'Done'),u.close)])
  u.dialog(t('Google 账号', 'Google account'), [
    info(t('登录状态', 'Sign-in status'),status), info(t('账号绑定', 'Account binding'),host.accountPending ? t('待绑定', 'Binding pending') : host.accountBound ? t('已绑定', 'Bound') : t('未核实', 'Unverified')),
    info(t('账号一致性', 'Account match'),match), info(t('最近核实时间', 'Last verified'),timeLabel(host.accountVerifiedAt)),
    host.accountPending ? note(bindAccount) : note(t('请在 Ego Lite 专用空间内完成登录或身份验证。更换账号后请重新核实绑定。用户接管期间保留上一次核验结果。', 'Sign in or verify your identity in the dedicated Ego Lite space. Check binding again after switching accounts. Previous results remain visible during takeover.')),
  ], [button(t('登录指引', 'Sign-in guide'),guide,'help','link'),button(t('完成', 'Done'),u.close)], {refresh:() => googleInfo(u)})
}

function browserInfo(u) {
  const { egolite: e, bridge } = u.cfg.running
  if (e.launch !== 'start') {
    const { host, online, handback } = facts(u)
    const owned = online && host.state === 'ready'
    return u.dialog(t('浏览器 · Ego Lite', 'Browser · Ego Lite'), [
      promptButton(u,'browser'), info(t('网页通道', 'Web channel'),!online ? t('未连接', 'Disconnected') : handback ? t('用户接管 · 任务暂停', 'User in control · Tasks paused') :
        u.data.web && u.data.executor ? t('可调度', 'Ready') : t('待核实', 'Unverified')),
      info(t('独立宿主', 'Standalone host'),bridge ? t('已配置', 'Configured') : t('未配置', 'Not configured')), info(t('Ego Lite 版本', 'Ego Lite version'), online && host.browserVersion || t('未核实', 'Unverified')),
      info(t('专用空间', 'Dedicated space'), online && host.spaceName || t('未核实', 'Unverified')), info(t('当前控制权', 'Control'), handback ? t('用户', 'User') : owned ? 'Agent' : t('未核实', 'Unverified')),
      info(t('当前业务标签页', 'Active task tabs'),u.data.tabs ?? t('未观测', 'Not observed')), info(t('当前执行槽位占用', 'Slots in use'),u.data.activeSlots), info(t('调度并发上限', 'Concurrency limit'),u.data.concurrency),
      note(t('浏览器控制权由 Ego Lite 管理。交还后自动核验账号并恢复调度。', 'Ego Lite manages browser control. Returning control triggers account verification and resumes scheduling.')),
    ], [button(t('关闭', 'Close'),u.close),button(t('浏览器与资源', 'Browser resources'), () => u.navigate('settings','browser'),'right','btn main')], {refresh:() => browserInfo(u)})
  }
  u.dialog('Ego Lite', [
    promptButton(u, 'browser'),
    info(t('网页通道', 'Web channel'), facts(u).handback ? handbackLabel : u.data.web ? t('可调度', 'Ready') : t('尚未核实', 'Unverified')),
    info(t('独立宿主', 'Standalone host'), bridge ? t('已配置', 'Configured') : t('未配置', 'Not configured')),
    info(t('内置启动配置', 'Built-in launch settings'), e.launch === 'start' ? t('已启用', 'Enabled') : t('已关闭', 'Disabled')),
    info(t('内置实例状态', 'Built-in instance'), u.data.browserRunning == null ? t('未观测', 'Not observed') : u.data.browserRunning ? t('运行中', 'Running') : t('待启动', 'Awaiting launch')),
    info(t('内置浏览器配置档', 'Built-in browser profile'), e.profile || t('默认专用配置档', 'Default dedicated profile')),
    info(t('内置浏览器账号', 'Built-in browser account'), e.account_configured ? t('已配置', 'Configured') : t('未配置', 'Not configured')),
    info(t('默认发件选择器', 'Default send selector'), e.launch !== 'start' ? t('不使用内置驱动', 'Built-in driver unused') : e.selectors_configured ? t('已配置', 'Configured') : t('配置不完整', 'Incomplete configuration')),
    info(t('登录状态', 'Sign-in status'), t('需在官方页面核实', 'Check on official page')),
    info(t('内置实例驻留', 'Built-in instance lifetime'), { adaptive: t('自适应', 'Adaptive'), resident: t('常驻', 'Always on'), demand: t('按需', 'On demand') }[e.lifecycle]),
    info(t('当前业务标签页', 'Active task tabs'), u.data.tabs ?? t('未观测', 'Not observed')),
    info(t('当前执行槽位占用', 'Slots in use'), u.data.activeSlots),
    info(t('调度并发上限', 'Concurrency limit'), u.data.concurrency),
    note(t('专用浏览器可以位于另一台受信主机。内置驱动配置不会自动控制独立宿主。登录与授权只能由本人在相应浏览器的官方页面完成。', 'A dedicated browser can run on another trusted host. Built-in driver settings do not control standalone hosts. Sign in and authorize personally on official pages in the relevant browser.')),
  ], [button(t('关闭', 'Close'), u.close), button(t('浏览器与资源', 'Browser resources'), () => u.navigate('settings', 'browser'), 'right', 'btn main')], {refresh:() => browserInfo(u)})
}
function geminiInfo(u) {
  u.dialog(t('Gemini 自定义应用', 'Gemini custom app'), [
    promptButton(u, 'gemini'),
    info(t('当前提及名', 'Current mention'), u.cfg.running.server.app_mention),
    getValue(u, ['server', 'app_mention']) !== u.cfg.running.server.app_mention &&
      info(t('草稿提及名', 'Draft mention'), getValue(u, ['server', 'app_mention'])),
    steps([t('在 Ego Lite 专用空间接管浏览器，登录 Gemini 并打开关联应用。', 'Take control of the dedicated Ego Lite space, sign in to Gemini and open Connected Apps.'),
      div('mcp-step', span('', t('添加自定义应用，粘贴专用 HTTPS 工具地址。核实域名和操作后，由本人确认关联。', 'Add a custom app and paste the dedicated HTTPS tool URL. Verify the domain and actions before confirming the link yourself.')),
        connectorCopy(u, () => geminiInfo(u), true)),
      div('permission-step', el('strong',{},t('必做 · 核对全部操作权限', 'Required · Review all action permissions')),
        el('p',{},t('关联应用 → Gemux → 可执行的操作 → 写入/删除。确认应用可信后，如需无人值守，将整组设为「始终允许」（全部允许），展开核对全部 9 项（以实际列表为准）。', 'Connected Apps → Gemux → Available actions → Write/Delete. If you trust the app and need unattended operation, choose “Always allow” for the group. Expand it and check all 9 actions against the live list.')),
        span('hint',t('这会减少逐次授权提示，任务仍受 gemux 权限限制。也可保留逐次确认。若账号不提供该选项，请按官方提示逐项确认。', 'This reduces prompts while gemux permissions still apply. You can keep individual confirmations. If the option is missing, follow the official prompts for each action.'))),
      t('在新会话输入 @ 核对应用名称。在 Ego Lite 点击「交还给 Agent」，然后从上游发起一次只读委派，核实原始工具记录和回传结果。', 'Type @ in a new chat to check the app name. Click “Return to Agent” in Ego Lite, then start a read-only delegation upstream to check native tool records and the returned result.')]),
    info(t('关联状态', 'Link status'), linkage(u.data)),
    info(t('最近响应工具发现', 'Last discovery response'),timeLabel(u.data.catalogServedAt)),
    note(t('工具发现和只读调用均不能证明已允许全部操作。请在 Gemini 中单独核实。', 'Tool discovery and read-only calls cannot prove permission for all actions. Check separately in Gemini.')),

    note(t('一个连接器跨项目复用。通过 turn_id 路由当前任务，工具结果从原 MCP 调用返回。', 'One connector serves multiple projects. Tasks are routed by turn_id and results return through the original MCP call.')),
  ], [button(t('关闭', 'Close'), u.close), button(t('修改提及名', 'Edit mention'), () => appMention(u), null, 'btn main')])
}
function instructions(u, client, parent) {
  const pi = client === 'Pi' || client === 'OMP'
  const custom = client === t('其他客户端', 'Other clients')
  const host = u.cfg.config.upstream_agents.some(a => a.id === client.toLowerCase() && a.policy_source === 'host')
  const scope = host ? t('在当前 Git 工作树中继承上游权限，已登记项目沿用原有范围。', 'Inherit upstream permissions in this Git worktree. Registered projects retain their scope.') :
    t('在服务主机登记 ', 'On the service host, register a dedicated agent for ') + client + t(' 的独立 Agent 及允许访问的项目。', ' and its allowed projects.')
  const intro = pi
    ? [scope,
      t('通过客户端配置预览安装用户级扩展，然后在新的 ', 'Preview and install the user extension from client settings. Check the commands in a new ') + client + t(' 会话中检查命令。', ' session.'),
      t('会话持久化后用 /gemux 手动发起委派。用 /gemux-resume 继续原单，/gemux-answer 补答。', 'Once the session persists, use /gemux to delegate manually, /gemux-resume to resume and /gemux-answer to reply.')]
    : client === 'Hermes' ? [scope,
      t('预览并安装插件。在 Hermes 配置的 plugins.enabled 中启用 gemux，确认 plugins.disabled 未列出它。', 'Preview and install the plugin. Enable gemux in Hermes plugins.enabled and check it is absent from plugins.disabled.'),
      t('重载 Hermes，在原工作树中用 /gemux 委派，用 /gemux-resume 继续原单。', 'Reload Hermes. Use /gemux in the original worktree to delegate and /gemux-resume to resume.')]
    : custom ? [t('配置本机上游 Streamable HTTP 接入，使用宿主专用的凭据引用。', 'Configure local upstream Streamable HTTP with a host-specific credential reference.'),
      t('适配器还须提供实际调用者、原会话和工作目录。仅发现工具无法证明委派可用。', 'The adapter must also supply the actual caller, original session and working directory. Discovery alone cannot verify delegation.')] :
      [t('先在服务主机登记原生 stdio 适配器并关联项目。', 'Register the native stdio adapter on the service host and link projects first.'),
        t('预览并写入用户级 MCP 配置，重新加载客户端，检查 gemux 工具是否可见。', 'Preview and write user MCP settings. Reload the client and check for gemux tools.'),
        t('从上游原会话发起只读委派，核对实际工作树和原工具回传。', 'Start a read-only delegation from the original upstream session. Verify the worktree and original tool response.')]
  u.dialog(client + t(' 接入', ' setup'), [
    steps(intro), custom && info(t('北向入口', 'Northbound endpoint'), t('本机回环 · /upstream/mcp', 'Loopback · /upstream/mcp')),
    note(t('不要把凭据写入工作树或提示词。客户端设置与 gemux 服务端启用状态分别管理。', 'Keep credentials out of worktrees and prompts. Client settings and gemux server access are managed separately.')),
  ], [button(t('知道了', 'Got it'), parent || u.close, null, 'btn main')], { parent })
}

const hostLabels = { absent: t('未配置', 'Not configured'), managed: t('已写入配置', 'Configured'), conflict: t('存在同名配置', 'Name conflict'), invalid: t('无法读取', 'Unreadable') }
// The short-lived view only retains status. Paths and backups are read again
// before a host operation, never trusted as a preview of an upcoming edit.
export async function readClients(u) {
  const lookup = u.clientLookup = Symbol()
  try {
    const result = await u.request('hosts')
    if (u.clientLookup === lookup && u.session.authenticated) {
      if (u.data && result.connections) u.data.connections = result.connections
      if (u.data && result.topology) u.data.topology = result.topology
      if (u.data && result.tunnelStatus) {
        u.data.tunnelStatus = result.tunnelStatus
        u.data.tunnel = result.tunnel
      }
      const hosts = result.hosts.map(({ host, status, agent, pluginEnabled, needsMigration, detected }) =>
        ({ host, status, agent, pluginEnabled, needsMigration, detected }))
      u.hostSnapshot = { available: result.available, hosts, at: Date.now() }
    }
    return result
  } catch (error) {
    if (u.clientLookup === lookup) u.hostSnapshot = null
    throw error
  }
}

export function hostSummary({ agent, host, entry }, snapshot) {
  const labels = [entry, agent ? t('服务端已登记', 'Registered on server') : t('服务端未登记', 'Unregistered on server')]
  if (agent) {
    if (agent.type === 'mock') labels.push(t('模拟宿主', 'Simulated host'))
    else if (agent.type === 'mcp') labels.push(t('仅 MCP 发现', 'MCP discovery only'))
    else if (!agent.adapter) labels.push(t('缺少原生适配器', 'Native adapter missing'))
    else if (host && agent.adapter !== (host === 'pi' || host === 'omp' ? 'pi' : 'stdio')) labels.push(t('适配器不匹配', 'Adapter mismatch'))
    if (!agent.enabled) labels.push(t('未启用接入', 'Access disabled'))
    else if (agent.pause_new) labels.push(t('已暂停新委派', 'New delegations paused'))
  }
  const item = snapshot?.available && snapshot.hosts.find(x => x.host === host)
  if (item?.status === 'absent') labels.push(t('适配器未安装', 'Adapter missing'))
  else if (item?.status === 'managed') {
    labels.push(t('适配器已配置', 'Adapter configured'))
    if (item.agent !== agent?.id) labels.push(t('关联其他 Agent', 'Other agent linked'))
    if (item.needsMigration) labels.push(t('待迁移', 'Migration pending'))
    if (host === 'hermes') labels.push(item.pluginEnabled === true ? t('插件已启用', 'Plugin enabled') :
      item.pluginEnabled === false ? t('插件未启用', 'Plugin disabled') : t('插件启用状态待核实', 'Plugin status unknown'))
  } else {
    labels.push(t('适配器未核实', 'Adapter unverified'))
    if (item?.status === 'conflict') labels.push(t('同名配置冲突', 'Name conflict'))
    if (item?.status === 'invalid') labels.push(t('配置不可读', 'Unreadable settings'))
  }
  if (item?.detected != null) labels.push(item.detected ? t('已发现程序', 'Executable found') : t('未发现程序入口', 'Executable missing'))
  if (agent?.policy_source === 'host') labels.push(t('继承上游权限', 'Inherit upstream permissions'))
  return labels.join(' · ')
}

function hostLabel(item) {
  if (item.host === 'hermes' && item.status === 'managed') {
    return item.pluginEnabled === true ? t('已安装，配置已启用', 'Installed and enabled') :
      item.pluginEnabled === false ? t('已安装，配置未启用', 'Installed but disabled') : t('已安装，启用状态待核实', 'Installed · Status unknown')
  }
  return hostLabels[item.status]
}
const companionLabel = host => host === 'hermes' ? t('插件清单', 'Plugin manifest') : t('配套 Hook 文件', 'Hook file')
const hostNotes = {
  codex: t('使用每次调用的 threadId 和沙箱信息核实上下文。缺少写入依据时只读。', 'Verify context using threadId and sandbox data on every call. Stay read-only without evidence of write access.'),
  pi: t('可通过扩展命令手动委派。', 'Use extension commands to delegate manually.'),
  omp: t('在 Oh My Pi 中使用 /gemux。扩展及凭据与 Pi 分开。', 'Use /gemux in Oh My Pi. Its extension and credentials are separate from Pi.'),
  hermes: t('安装插件后，请在 Hermes 的 plugins.enabled 中启用 gemux 并重载客户端。', 'After installation, enable gemux in Hermes plugins.enabled and reload the client.'),
  claude: t('须重载 PreToolUse。按客户端当前权限模式继承能力。受限子 Agent 保持只读。', 'Reload PreToolUse. Inherit capabilities from the current client permission mode. Restricted subagents stay read-only.'),
  antigravity: t('须重载 PreToolUse。缺少明确可委派的模式或由子 Agent 调用时只读。', 'Reload PreToolUse. Stay read-only for subagents or without explicit delegation permission.'),
}
const adapterHint = (host, agent) => {
  if (agent?.policy_source === 'host') return note(host === 'hermes' ?
    t('在 Hermes 启用或升级插件后，请重载网关。自动委派适用于本地交互会话的普通文本任务。', 'Reload the gateway after enabling or upgrading the Hermes plugin. Auto delegation handles plain text in local interactive sessions.') :
    t('安装或升级扩展后，请重载 OMP。自动委派适用于扩展收到的普通文本任务。', 'Reload OMP after installing or upgrading the extension. Auto delegation handles plain text received by the extension.'))
  return note(hostNotes[host] + (host === 'hermes' ? '' : t('模型自动调用需要全局、宿主和项目均允许自动委派，项目须受信。', 'Model-initiated calls require a trusted project and automatic delegation enabled globally, on the host and in the project.')))
}
export const hostIds = (u, host) => u.cfg.running.upstream_agents.filter(agent => {
  if (agent.type !== 'native' || agent.adapter !== (host === 'pi' || host === 'omp' ? 'pi' : 'stdio')) return false
  if (host === 'omp' || host === 'hermes' || agent.id === 'omp' || agent.id === 'hermes') return host === agent.id
  return true
}).map(agent => agent.id)

function batchHosts(u, parent) {
  return u.run(async () => {
    const { available, hosts } = await readClients(u)
    if (!available) {
      if (!parent) return setup(u, 2)
      return u.dialog(t('客户端配置', 'Client settings'), note(t('服务主机未启用客户端管理。', 'Client management disabled on the service host.')),
        [button(t('返回', 'Back'), parent)], { parent })
    }
    const selected = new Map()
    const preview = () => u.run(async () => {
      const requests = [...selected.values()]
      const batch = await u.request('hosts/preview', { requests })
      const apply = () => u.run(async () => {
        let result
        try {
          result = await u.request('hosts/apply', { requests, revision: batch.revision })
        } catch (error) {
          if (error.code !== 'HOST_PARTIAL_WRITE') throw error
          return u.help(t('部分文件需要核对', 'Review some files'), t('有客户端文件发生并发修改。请检查各客户端的实际状态与备份，保留用户修改。', 'Client files changed concurrently. Check each client and its backups. Preserve user edits.'))
        }
        const fresh = await readClients(u)
        const checked = result.changes.every(item => fresh.hosts.some(current =>
          item.host === current.host && item.agent === current.agent && item.status === current.status &&
          item.needsMigration === current.needsMigration))
        if (!checked) return u.help(t('客户端配置待核实', 'Check client settings'), t('文件回读与写入回执不符，请重新检查。', 'File contents differ from the write receipt. Check again.'))
        u.render()
        u.dialog(t('客户端配置已更新', 'Client settings updated'), [
          result.changes.map(item => info(item.host, hostLabel(fresh.hosts.find(row => row.host === item.host)) +
            (item.backup ? t(' · 已备份', ' · Backed up') : ''))),
          note(t('请在客户端重载并按平台要求确认信任。实际派单需从原会话验证。', 'Reload the client and confirm trust as required. Verify delegation from the original session.')),
        ], [button(t('完成', 'Done'), parent || u.close, null, 'btn main')], { parent })
      })
      u.dialog(t('批量接入 · 预览', 'Batch setup · Preview'), [
        el('h3', {}, t('', 'Client changes: ') + batch.changes.filter(item => item.changed).length + t(' 项客户端变更', '')),
        batch.changes.map((item, index) => [
          info(item.host + ' · ' + requests[index].agent,
            item.action === 'remove' ? t('移除', 'Remove') : item.needsMigration ? t('迁移', 'Migrate') : t('安装', 'Install')),
          item.changed ? el('pre', {}, item.diff.join('\n')) : note(t('无需更改配置。', 'No changes needed.')),
        ]),
        note(t('确认后逐项备份并核验写入。若中途发生冲突，仅撤回仍能安全恢复的变更。', 'After confirmation, each write is backed up and verified. If conflicts occur, only safe changes are rolled back.')),
      ], [button(t('返回', 'Back'), show), button(t('确认应用', 'Apply changes'), apply, 'check', 'btn main', { disabled: !batch.changed })],
      { parent: show, wide: true })
    })
    function show() {
      const submit = button(t('预览客户端变更', 'Preview client changes'), preview, null, 'btn main')
      const hint = el('p', { class: 'note', 'aria-live': 'polite' })
      function update() {
        const unique = new Set([...selected.values()].map(row => row.agent)).size === selected.size
        submit.disabled = !selected.size || !unique
        hint.textContent = unique ? t('已选择 ', 'Selected: ') + selected.size + t(' 个客户端', '') : t('每个客户端需要独立的 Agent 身份。', 'Each client needs a separate agent identity.')
      }
      u.dialog(t('批量接入', 'Batch setup'), [
        note(t('为每个客户端选择已登记的 Agent。这里只修改用户级文件，服务端权限和草稿保持不变。', 'Select a registered agent for each client. Only user files change. Server permissions and drafts stay intact.')),
        clients.map(([name, glyph, tone, , host]) => {
          const item = hosts.find(row => row.host === host)
          if (!item) return null
          const choices = [['', t('不更改', 'No change')]]
          if (item.status === 'absent') choices.push(...hostIds(u, host).map(id => [id, t('安装 · ', 'Install · ') + id]))
          if (item.status === 'managed' && item.agent) {
            if (item.needsMigration) choices.push([item.agent, t('迁移 · ', 'Migrate · ') + item.agent])
            choices.push(['@remove', t('移除 · ', 'Remove · ') + item.agent])
          }
          const active = selected.get(host)
          const value = active?.action === 'remove' ? '@remove' : active?.agent || ''
          const status = item.status === 'absent' && choices.length === 1 ? t('缺少匹配的 Agent', 'No matching agent') : hostLabel(item)
          return unit(name, status, select(name + t(' 的 Agent', ' agent'), choices, value, id => {
            if (!id) selected.delete(host)
            else selected.set(host, { host, action: id === '@remove' ? 'remove' : 'install',
              agent: id === '@remove' ? item.agent : id })
            update()
          }, choices.length === 1), symbol(glyph, tone))
        }),
        hint, !parent && button(t('调整服务端接入', 'Edit server access'), () => setup(u, 2), null, 'link'),
      ], [button(t('取消', 'Cancel'), parent || u.close), submit], { parent })
      update()
    }
    show()
  })
}

// A host file is separate from the YAML draft. Preview against the current
// file and require its revision for install, exact removal and restoration.
function hostSettings(u, row) {
  const parent = row.agent ? () => manage(u, row) : undefined
  return u.run(async () => {
    const result = await readClients(u)
    const current = result.hosts.find(item => item.host === row.host)
    if (!result.available || !current) return instructions(u, row.name, parent)
    const ids = hostIds(u, row.host)
    let id = current.agent || (ids.includes(row.agent?.id) ? row.agent.id : '')
    const blocked = ['invalid', 'conflict'].includes(current.status)
    const change = (action, backup, agent = id) => u.run(async () => {
      const body = { host: row.host, action, agent, backup }
      const preview = await u.request('hosts/preview', body)
      const label = { install: t('安装', 'Install'), remove: t('移除', 'Remove'), restore: t('恢复', 'Restore') }[action]
      const apply = () => u.run(async () => {
        const saved = await u.request('hosts/apply', { ...body, revision: preview.revision })
        const fresh = await readClients(u)
        const after = fresh.hosts.find(item => item.host === row.host)
        if (!after || saved.status !== after.status || saved.agent !== after.agent) {
          return u.help(t('客户端配置待核实', 'Check client settings'), t('写入后读取的结果与回执不符，请重新检查。', 'Readback differs from the write receipt. Check again.'))
        }
        u.render()
        u.dialog(t('客户端配置已更新', 'Client settings updated'), [
          info(t('客户端', 'Client'), row.name), info(t('文件状态', 'File status'), hostLabel(after)),
          row.host === 'hermes' && after.status === 'managed' && !after.pluginEnabled && note(hostNotes.hermes),
          info(t('备份', 'Backup'), saved.backup ? t('已保存', 'Saved') : t('无新增', 'None added')),
          note(t('请按平台要求确认信任、重载客户端并核对工具。客户端是否读取和实际派单结果需另行验证。', 'Confirm trust as required, reload the client and check the tools. Check client loading and actual delegation separately.')),
        ], [button(t('完成', 'Done'), u.close, null, 'btn main')])
      })
      u.dialog(t('预览', 'Preview') + label + ' · ' + row.name, [
        info(t('客户端文件', 'Client file'), preview.path),
        preview.hookPath && info(companionLabel(row.host), preview.hookPath), info('Agent', agent),
        preview.changed ? el('pre', {}, preview.diff.join('\n')) : note(t('无需更改配置。', 'No changes needed.')),
        note(t('仅修改当前主机的 gemux 接入项。确认后备份并校验文件，不会改变项目内容。', 'Only gemux settings on this host change. Files will be backed up and verified after confirmation. Project content stays intact.')),
      ], [button(t('返回', 'Back'), show), button(t('确认', 'Confirm') + label, apply, 'check', action === 'remove' ? 'btn danger' : 'btn main',
        { disabled: !preview.changed })], { parent: show })
    })
    const show = () => u.dialog(row.name + t(' · 客户端配置', ' · Client settings'), [
      info(t('用户级文件', 'User file'), current.path), current.hookPath && info(companionLabel(row.host), current.hookPath),
      info(t('配置状态', 'Configuration'), hostLabel(current)), adapterHint(row.host, row.agent),
      blocked ? note(t('文件不可用或存在其他同名项，当前不能自动修改。', 'Cannot edit automatically. File unavailable or name conflict.')) :
        current.agent ? info(t('已关联 Agent', 'Linked agent'), current.agent) : ids.length ?
          unit(t('选择 Agent', 'Select agent'), t('使用服务主机已登记的适配器。', 'Use an adapter registered on the service host.'),
            select(t('客户端 Agent', 'Client agent'), [['', t('请选择', 'Select')], ...ids.map(value => [value, value])], id,
              value => { id = value; show() })) :
          note(t('请先在服务主机登记此客户端对应的原生适配器。', 'Register the native adapter for this client on the service host first.')),
      u.edits.size > 0 && note(t('客户端操作独立于草稿，只使用已生效配置。', 'Client operations use active settings independently of drafts.')),
      !blocked && current.backups.length > 0 && el('details', {}, el('summary', {}, t('恢复客户端备份', 'Restore client backup')),
        current.backups.map(item => drill(new Date(item.time).toLocaleString(locale), item.agent, t('预览', 'Preview'),
          () => change('restore', item.id, item.agent), symbol('undo')))),
    ], [button(t('接入指引', 'Setup guide'), () => instructions(u, row.name, show), 'help', 'link'),
      button(t('取消', 'Cancel'), parent || u.close),
      !blocked && current.needsMigration && current.agent && button(t('预览迁移', 'Preview migration'), () => change('install'), null, 'btn main'),
      !blocked && ids.length > 0 && (current.agent ? button(t('预览移除', 'Preview removal'), () => change('remove'), null, 'btn danger')
        : button(t('预览安装', 'Preview installation'), () => change('install'), null, 'btn main', { disabled: !id }))], { parent })
    show()
  })
}

function associate(u, agent, index, parent) {
  const path = ['upstream_agents', index, 'workspaces']
  const current = getValue(u, path)
  const choices = Object.keys(u.cfg.config.workspaces).filter(id => !u.cfg.autodiscovered.includes(id))
  const selected = new Set(current.filter(key => choices.includes(key)))
  u.dialog(t('关联项目 · ', 'Link projects · ') + agent.id, [
    note(agent.policy_source === 'host' ?
      t('这里仅调整已登记的项目。取消勾选会停止该项目的访问，其他未登记工作树仍继承上游权限。', 'Only registered projects are affected. Unchecking a project blocks its access. Other unregistered worktrees still inherit upstream permissions.') :
      t('只允许访问勾选的已登记项目。自动发现的项目仍由已批准的模板管理。', 'Access is limited to selected registered projects. Approved templates still govern discovered projects.')),
    choices.length ? choices.map(id => el('label', { class: 'check-row' },
      el('input', { type: 'checkbox', checked: selected.has(id), onchange: event => {
        if (event.target.checked) selected.add(id)
        else selected.delete(id)
      } }), div('grow', el('strong', {}, id), span('hint', u.cfg.config.workspaces[id].root))))
      : note(t('请先在项目范围中登记项目。', 'Register a project in Project scope first.')),
  ], [button(t('项目范围', 'Project scope'), () => u.navigate('settings', 'projects'), 'folder', 'link'), button(t('取消', 'Cancel'), parent),
    choices.length > 0 && button(t('加入草稿', 'Add to draft'), () => { u.edit([[path, [...selected]]]); parent() }, null, 'btn main')], { parent })
}
function manage(u, row) {
  const { agent, index, name } = row
  if (!agent) return hostSettings(u, row)
  const path = ['upstream_agents', index]
  const read = key => getValue(u, [...path, key])
  const set = (key, value) => { u.edit([[[...path, key], value]]); manage(u, row) }
  const base = [...path, 'web']
  const inherited = agent.policy_source === 'host'
  u.dialog(name + t(' · 接入管理', ' · Access'), [
    info(t('宿主标识', 'Host ID'), agent.id),
    info(t('委派方式', 'Delegation mode'), delegation.find(([key]) => key === read('delegation'))?.[1]),
    note(inherited ? t('在连接页切换委派方式。自动委派处理普通文本，命令、补答和接管沿用原流程。', 'Change mode on Connections. Auto delegation handles plain text. Commands, follow-ups and takeover keep their existing flows.') :
      t('在连接页切换委派方式。自动委派仍需项目和全局允许。', 'Change mode on Connections. Auto delegation still requires project and global permission.')),
    inherited && info(t('权限来源', 'Permission source'), t('继承当前工作树权限', 'Inherit worktree permissions')),
    row.host && adapterHint(row.host, agent),
    row.host && drill(t('客户端配置', 'Client settings'), t('用户级安装、精确移除与恢复。', 'Install, remove or restore user settings.'), t('查看', 'View'), () => hostSettings(u, row), symbol('plug')),
    unit(t('启用接入', 'Enable access'), t('仅修改服务端授权，保留本机客户端设置。', 'Only server permissions change. Local client settings stay intact.'), toggle(t('启用接入', 'Enable access'), read('enabled'), value => set('enabled', value))),
    unit(t('暂停新委派', 'Pause new delegations'), t('保留已接收的任务。', 'Keep accepted tasks.'), toggle(t('暂停新委派', 'Pause new delegations'), read('pause_new'), value => set('pause_new', value))),
    (!inherited || Object.keys(u.cfg.config.workspaces).length > 0) &&
      drill(inherited ? t('已登记项目', 'Registered projects') : t('关联项目', 'Link projects'), inherited ?
        t('新 Git 工作树无需逐个登记。已有项目仍受关联范围和原有规则约束。', 'New Git worktrees require no individual registration. Existing projects retain their links and rules.') :
        t('仅在上游已授权的工作树内执行。', 'Run only in worktrees authorized upstream.'), read('workspaces').length + t(' 个', ''), () => associate(u, agent, index, () => manage(u, row))),
    modelPicker(u, base, { refresh: () => manage(u, row) }),
    info(t('已配置模式', 'Configured mode'), agent.modes.join(' · ')),
  ], [button(t('接入指引', 'Setup guide'), () => instructions(u, name, () => manage(u, row)), 'help', 'link'), button(t('关闭', 'Close'), u.close),
    u.edits.size > 0 && button(t('预览配置', 'Preview settings'), u.preview, 'config', 'btn main')])
}
export function clientRows(configured) {
  const normalize = value => value.toLowerCase().replace(/[-_ ]/g, '')
  const rows = clients.map(([name, glyph, tone, entry, host]) => {
    let index = configured.findIndex(a => normalize(a.id) === normalize(name) || normalize(a.id) === host)
    if (host === 'pi' && index < 0) index = configured.findIndex(a => a.adapter === 'pi' && normalize(a.id) !== 'omp')
    return { name, glyph, tone, entry, index, host, agent: configured[index] }
  })
  configured.forEach((agent, index) => {
    if (!rows.some(row => row.index === index)) rows.push({ name: agent.id, glyph: 'plug', tone: 'cyan', entry: agent.type, index, agent })
  })
  return rows
}
function agents(u) {
  const configured = u.cfg.config.upstream_agents
  const rows = clientRows(configured)
  const snapshot = u.hostSnapshot
  const checked = snapshot?.at ? t(' · 文件核对时间 ', ' · Files checked ') + new Date(snapshot.at).toLocaleTimeString(locale) : ''
  const sniff = () => u.run(async () => {
    const result = await readClients(u)
    u.render()
    u.notify(result.available ? t('已发现 ', 'Executables found: ') + result.hosts.filter(h => h.detected).length + t(' 个程序入口，未更改配置。', '. No changes made.') :
      t('此服务未启用客户端管理。', 'Client management disabled on this service.'))
  })
  const ordered = rows.sort((a,b) => Number(!!b.agent) - Number(!!a.agent))
  const visible = ordered.filter(r => r.agent || snapshot?.hosts.find(h => h.host === r.host)?.detected)
  const listing = visible.length ? visible : ordered
  const present = row => {
    if (!row.agent) return unit(row.name, hostSummary(row, snapshot),
      button(t('连接', 'Connect'), () => manage(u, row), null, 'btn small tint', { 'aria-label': row.name + t(' 连接', ' connection') }),
      symbol(row.glyph, row.tone))
    const path = ['upstream_agents', row.index, 'delegation']
    const value = getValue(u, path)
    const agent = { ...row.agent, enabled: getValue(u, ['upstream_agents', row.index, 'enabled']),
      pause_new: getValue(u, ['upstream_agents', row.index, 'pause_new']) }
    const legacy = getValue(u, ['server', 'delegation'])
    const restriction = legacy === 'off' ? t(' · 全局已关闭委派', ' · Delegation disabled globally') :
      value === 'auto' && agent.policy_source !== 'host' && legacy === 'manual' ? t(' · 旧版全局策略限制为手动', ' · Legacy global policy restricts to manual') : ''
    const label = row.name + t(' 设置', ' settings')
    return div('unit agent-mode', symbol(row.glyph, row.tone),
      div('grow', span('label', row.name), span('hint', hostSummary({ ...row, agent }, snapshot), restriction,
        value === 'auto' && (u.data.tasks.some(task => task.agent === agent.id && task.autoInput && task.nativeReceived) ? t(' · 有自动委派收件记录', ' · Auto receipt observed') : t(' · 自动委派待验证', ' · Auto unverified')))),
      segment(row.name + t(' 委派方式', ' delegation mode'), delegation, value, mode => u.edit([[path, mode]])),
      button('', () => manage(u, row), 'gear', 'agent-gear', { title: label, 'aria-label': label }))
  }
  const defaults = getValue(u, ['server', 'default_delegation'])
  return panel(div('between', el('h2', {}, 'Agent'), div('row agentLinks',
    button(t('本机通信', 'Local communication'), () => northInfo(u),'plug','btn small tint'),
    button(t('原会话收件', 'Original session receipt'), () => receipts(u),'verified','btn small tint'), button(t('嗅探', 'Detect'), sniff, 'search', 'link'))), '',
    div('between agent-default', span('sub', t('新接入默认 · ', 'New clients · '), el('b', {}, delegation.find(([key]) => key === defaults)?.[1])),
      button(t('去设置', 'Settings'), () => { u.scope = ''; u.navigate('settings', 'general') }, 'right', 'link')),
    div('agent-list', listing.map(present)),
    div('between connection-foot', span('sub', configured.length + t(' 个登记', ' registered') + checked),
      button(t('批量接入', 'Batch setup'), () => batchHosts(u), 'plus', 'link'),
      button(t('手动配置', 'Manual setup'), () => setup(u), 'settings', 'link'),
      promptButton(u,'agent','Agent Prompt'),
      button(t('其他客户端', 'Other clients'), () => u.dialog(t('其他客户端', 'Other clients'), [
        ...ordered.filter(r => !listing.includes(r)).map(present),
        note(t('未发现程序入口时，可以核实自定义安装路径。', 'Check custom installation paths if no executable is found.')),
      ], [button(t('接入指引', 'Setup guide'), () => instructions(u,t('其他客户端', 'Other clients')), 'help','link'), button(t('完成', 'Done'),u.close)]), 'arrow', 'link')))
}

export function setup(u, start = 0) {
  const { upstream_agents: agents, workspaces } = u.cfg.config
  const { server, bridge, tunnel, egolite } = u.cfg.running
  const pending = u.setup?.revision === u.cfg.revision && u.setup.start === start ? u.setup : null
  const chosen = pending?.chosen || new Set(agents.flatMap((a, i) => getValue(u, ['upstream_agents', i, 'enabled']) ? [i] : []))
  const labels = [t('主机状态', 'Host status'), t('Gemini 网页版', 'Gemini Web'), t('上游 Agent', 'Upstream agent'), t('项目范围', 'Project scope')]
  const roots = ['discovery', 'trusted_roots']
  const draft = u.setup = { chosen, revision: u.cfg.revision, start,
    roots: pending?.roots ?? getValue(u, roots).join('\n') }
  const needsProjects = () => [...chosen].some(i => agents[i].policy_source !== 'host')
  const cancel = () => { u.setup = null; u.close() }
  function finish() {
    const changes = agents.map((_, i) => [['upstream_agents', i, 'enabled'], chosen.has(i)])
    if (!start && needsProjects()) {
      const values = [...new Set(draft.roots.split('\n').map(line => line.trim()).filter(Boolean))]
      if (!values.length && getValue(u, roots).length) {
        const line = document.querySelector('#dialog-error')
        line.hidden = false
        line.textContent = t('请保留有效父目录。如需清空，请在项目范围单独预览变更。', 'Keep a valid parent directory. To clear it, preview changes separately under Project scope.')
        return
      }
      changes.push([roots, values])
    }
    u.close()
    u.edit(changes)
    if (u.edits.size) u.preview()
    else { u.setup = null; diagnose(u) }
  }
  function step(index) {
    draft.index = index
    const last = start === 2 || index === 3
    const next = button(last ? t('预览变更', 'Preview changes') : index === 1 ? t('选择 Agent', 'Select agent') : t('下一步', 'Next step'),
      last ? finish : () => step(index + 1), null, 'btn main', { disabled: index === 2 && !chosen.size })
    const count = span('sub', t('已选择 ', 'Selected: ') + chosen.size + t(' 个 Agent', ''))
    const content = [
      () => [div('welcome', el('img', { src: '/gemux.png', alt: '', width: 62, height: 62 })),
        el('h3', {}, t('欢迎使用 gemux', 'Welcome to gemux')), info(t('服务版本', 'Service version'), u.data.version),
        info(t('委派开关', 'Delegation'), server.enabled ? t('已启用', 'Enabled') : t('已关闭', 'Disabled')),
        info(t('Git 与实际工作树', 'Git and worktree'), t('派单时核实', 'Checked on dispatch')),
        info('Ego Lite', facts(u).handback ? handbackLabel : u.data.web ? t('通道已连接', 'Channel connected') : egolite.launch === 'start' || bridge ? t('已配置，待核实', 'Configured · Unverified') : t('未核实', 'Unverified')),
        note(t('服务主机管理各宿主独立凭据。客户端安装与服务端设置分别预览和确认。', 'The service host manages credentials separately for each host. Preview and confirm client installation and server settings separately.'))],
      () => [info(t('应用名称', 'App name'), server.app_mention), info(t('HTTPS 入口', 'HTTPS endpoint'), domain(bridge?.public_origin || tunnel.public_url)),
        info(t('网页执行器', 'Web executor'), facts(u).handback ? t('用户接管 · 已暂停', 'User in control · Paused') : u.data.web && u.data.executor ? t('通道可调度', 'Channel ready') : t('尚未确认', 'Unconfirmed')),
        info(t('应用关联', 'App link'), linkage(u.data)),
        connectorCopy(u, () => step(index)),
        note(t('请本人在专用浏览器中登录并关联。未核实时可准备其他配置，暂不能确认真实网页委派可用。', 'Sign in and link the app yourself in the dedicated browser. Other settings can be prepared, but web delegation remains unverified.'))],
      () => [note(t('勾选要启用的 Agent。取消勾选会关闭对应的服务端接入，保留客户端配置。', 'Select agents to enable. Deselecting disables server access and keeps client settings.')), count,
        agents.length ? div('host-choices', agents.map((agent, i) => el('label', { class: 'check-row' },
          el('input', { type: 'checkbox', checked: chosen.has(i), onchange: event => {
            if (event.target.checked) chosen.add(i)
            else chosen.delete(i)
            count.textContent = t('已选择 ', 'Selected: ') + chosen.size + t(' 个 Agent', '')
            next.disabled = !chosen.size
          } }), div('grow', el('strong', {}, agent.id), span('hint', agent.adapter || agent.type)))))
          : note(t('尚无登记的宿主。请先在主机登记适配器，再返回此处。', 'No registered hosts. Register an adapter on the host, then return here.')),
        !start && button(t('批量配置客户端', 'Configure clients'), () => batchHosts(u, () => step(index)), 'plug', 'link')],
      () => [note([...chosen].some(i => agents[i].policy_source === 'host') ?
        t('继承上游权限的 Agent 可直接使用当前 Git 工作树。已登记项目仍按关联范围和项目规则执行。', 'Agents inheriting upstream permissions can use this Git worktree directly. Registered projects retain their links and rules.') :
        t('核对每个上游的项目范围。发现目录不会自动授予写入和脚本执行权限。', 'Check project scope for each upstream. Directory discovery alone grants no write or script execution rights.')),
        [...chosen].map(i => info(agents[i].id, agents[i].policy_source === 'host' ? t('继承当前工作树权限', 'Inherit worktree permissions') :
          getValue(u, ['upstream_agents', i, 'workspaces']).join(t('、', ', ')) || t('尚未关联', 'Unlinked'))),
        info(t('已登记项目', 'Registered projects'), Object.keys(workspaces).length + t(' 个', '')),
        needsProjects() && field(t('项目父目录', 'Project parent directories'), el('textarea', { rows: 3, spellcheck: 'false',
          oninput: event => { draft.roots = event.target.value } }, draft.roots),
        t('每行一个已获准的绝对路径。仅使用显式登记项目时可以留空。', 'One authorized absolute path per line. Leave empty to use only explicitly registered projects.')),
        button(t('管理项目范围', 'Manage project scope'), () => u.navigate('settings', 'projects'), 'folder', 'link')],
    ][index]()
    u.dialog(t('手动配置 · ', 'Manual setup · ') + labels[index], [
      div('wizard-progress', labels.map((_, i) => span(i <= index ? 'filled' : ''))),
      span('sub', start ? t('批量调整服务端接入', 'Edit server access in bulk') : t('第 ', 'Step ') + (index + 1) + t(' 步，共 4 步', ' of 4')), content],
      [button(index === start ? t('取消', 'Cancel') : t('上一步', 'Previous'), index === start ? cancel : () => step(index - 1)), next])
  }
  step(pending?.index ?? start)
}
