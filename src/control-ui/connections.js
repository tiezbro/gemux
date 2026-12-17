import { connectorCopy } from './connector-copy.js'
import { el, div, span, button, round, note, pill, info, unit, drill, field, panel, group, titleBar,
  symbol, select, toggle, star, steps, icon, segment } from './ui.js'
import { promptGuide } from './prompts.js'
import { delegation, getValue, modelPicker, appMention } from './settings.js'

const clients = [
  ['Codex', 'terminal', 'neutral', '用户级 MCP', 'codex'],
  ['Claude Code', 'asterisk', 'orange', '用户级 MCP', 'claude'],
  ['Pi', 'pi', 'violet', '全局扩展', 'pi'],
  ['Antigravity', 'triangle', 'blue', '用户级 MCP', 'antigravity'],
  ['OMP', 'blocks', 'cyan', 'Oh My Pi 扩展', 'omp'],
  ['Hermes', 'plug', 'violet', '用户插件', 'hermes'],
]

function linkage(runtime) {
  if (runtime.primaryLinked === true) return '已观察到原生领取成功'
  if (runtime.catalogServedAt) return '已响应工具发现 · 待首次领取'
  return runtime.primaryLinked === false ? '尚未观察到原生领取' : '关联状态待核实'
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
      if (!result?.approved) return u.help('未确认授权', '请先检查浏览器电脑上的请求状态。')
      u.close()
      await u.load(true)
      u.notify('已授权一次。请在浏览器电脑核实领取结果，再到 Gemini 官方页面粘贴。')
    })
  }
  const grant = button('允许领取一次', approve, 'shield', 'btn main')
  const expiry = info('有效期至', timeLabel(request.until))
  const tick = () => {
    const current = u.data.connections?.host?.connectorClaim
    if (Date.now() >= request.until || current?.id !== request.id || current.device !== request.device || current.approved) {
      grant.disabled = true
      expiry.lastElementChild.textContent = '请求已过期或已处理'
    }
  }
  u.dialog('向浏览器电脑提供关联地址', [
    info('浏览器设备', host.name),
    info('设备指纹', request.device),
    info('请求号', el('code', {}, request.id)),
    expiry,
    note('请与浏览器电脑上刚发起的请求核对。允许后，该电脑可以领取一次含密钥的完整地址，并覆盖其剪贴板。'),
    note('请先关闭剪贴板同步和历史记录。仅粘贴到 Gemini 官方关联页面，用完后清除剪贴板。'),
  ], [button('取消', u.close), grant], {tick})
}

function remoteConnector(u, host) {
  if (!host.paired || host.local) return
  const request = host.connectorClaim
  if (!request || request.device !== host.id) return
  return request.approved ? note('已允许领取一次，请在浏览器电脑上确认结果。') :
    button('核对关联请求', () => connectorReview(u,host), 'shield', 'btn tint')
}

export function diagnose(u, only = false) {
  u.run(async () => {
    const [result] = await Promise.all([u.request('diagnostics'), readClients(u).catch(() => null)])
    if (!u.session.authenticated || !u.data) return
    if (result.connections) u.data.connections = result.connections
    if (result.topology) u.data.topology = result.topology
    const tunnel = result.checks.find(item => item.id === 'tunnel')
    if (tunnel) u.data.tunnel = tunnel.status === 'ok'
    const checks = result.topology ? [...groups.flatMap(key => result.topology[key] || []),
      ...result.checks.filter(c => c.id === 'delivery')] : result.checks
    const blocked = checks.filter(item => item.status !== 'ok').length
    u.diagnostics = { blocked, at:Date.now() }
    u.render()
    const list = div('')
    const filter = () => {
      const rows = checks.filter(row => !only || row.status !== 'ok')
      list.replaceChildren(...(rows.length ? rows.map(row => unit(row.label, row.detail,
        row.status === 'ok' ? pill('通过','green') : row.id === 'delivery' ? pill('待验证') :
          row.status === 'off' ? pill('未配置或离线') : pill('待处理','orange'))) : [note('全部检查通过，暂无异常。')]))
    }
    filter()
    u.dialog('检查连接', [
      div('between', note('共 ' + checks.length + ' 项 · ' + blocked + ' 项待处理'),
        el('label', {class:'check-row'}, el('input', {type:'checkbox', checked:only,
          onchange:e => { only = e.target.checked; filter() }}), '仅看异常')), list,
    ], [button('关闭',u.close), button('重新检查', () => diagnose(u,only), 'refresh','btn main')])
  })
}

const networkLabels = { online: '在线', login: '需要登录', stopped: '服务已停止', absent: '未发现', unknown: '待核实' }
const timeLabel = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '尚无记录'
const promptButton = (u, key, label = '修复 Prompt') =>
  button(label, () => promptGuide(u, key), 'copy', 'link')

const groups = ['developer','network','browser','gemini']
const titles = ['开发主机','设备通信','浏览器设备','云端工具']
const tones = { off: '未配置或离线', blocked: '待处理', ok: '正常' }
const handbackLabel = '在线 · 用户接管'
const handbackHint = '网页任务已暂停，仍可复制 MCP 链接。在 Ego Lite 点击「交还给 Agent」后自动恢复。'

function channelLabel(state, ready) {
  const issue = { unavailable:'浏览器不可用', login:'待登录', captcha:'待验证',
    unusual_traffic:'异常流量', account_mismatch:'账号不一致' }[state]
  return issue ? 'Host 在线 · ' + issue : ready ? '通道在线' : 'Host 在线 · 待核实'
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
  const names = ['gemux', remote ? 'Tailscale' : '本机直连', host.name || 'Ego Lite', 'Gemini Web']
  const networkLabel = remote && network.state === 'online' && lamps[1] !== 'ok' ? '通信待核实' :
    networkLabels[network.state] || '待核实'
  const hostLabel = handback ? handbackLabel : waiting ? '等待网络' :
    online ? channelLabel(host.state, web && executor) :
    host.pending?.length ? host.pending.some(p => p.approved) ? '等待新机激活' : '待确认配对' :
    host.paired ? '已配对 · 离线' : remote ? '等待连接' : '待核实'
  const geminiReady = lamps[3] === 'ok'
  const geminiLabel = rows[3].some(r => r.id === 'tools' && r.status === 'off') ? '服务未启动' :
    rows[3].some(r => r.id === 'url' && r.status === 'off') ? '未配置' :
    !tunnel ? 'HTTPS 待核实' : geminiReady ? '已验证' : primaryLinked ? '待核实' : '待首次领取'
  const received = tasks.filter(t => t.delivery?.host_received)
  return { mode, host, network, online, waiting, remote, handback, rows, lamps, names,
    received, networkLabel, hostLabel, geminiLabel, geminiReady }
}

function inspect(u, f, index) {
  const { tabs, activeSlots, concurrency } = u.data
  const rows = Object.fromEntries(f.rows[index].map(({id,label,detail,status}) => [
    id, div('serviceRow', div('grow', el('strong', {}, label), span('hint' + (status === 'blocked' ? ' warn' : ''), detail)),
      el('i', { class:'inspection-dot ' + status, role:'img', 'aria-label':tones[status], title:tones[status] }))
  ]))
  const section = (label, ...items) => el('section', {class:'inspectGroup'}, el('h3', {}, label), items)
  const free = Number.isFinite(concurrency) && Number.isFinite(activeSlots) ? Math.max(0, concurrency - activeSlots) : null
  const content = [
    () => [section('服务与存储', rows.server, rows.cfg, rows.db), section('接入检查', rows.agent, rows.mcp)],
    () => [section(f.remote ? '开发机 · Tailscale' : '本机通信', rows.net, rows.auth, rows.local),
      section('通信与映射', rows.serve, rows.route, info('检测时间', timeLabel(u.data.connections?.checkedAt)),
        note('私网通信和公网可达性分别核实。公网检查结果见 Gemini Web。'))],
    () => [section('gemux Host', rows.host, rows.pair, rows.beat), section('浏览器与账号', rows.ego, rows.space, rows.google),
      section('资源使用', div('numbers', [['业务标签页',tabs],['执行槽位占用',activeSlots],['空闲槽位',free]].map(
        ([label,value]) => div('', span('sub',label), el('b', {}, value ?? '—')))))],
    () => [section('工具入口', rows.tools, rows.url, rows.https), section('Gemini 自定义应用', rows.link, rows.claim)],
  ]
  const key = ['agent', 'network', f.online ? 'browser' : 'host', 'gemini'][index]
  u.dialog(titles[index] + ' · ' + f.names[index], f.rows[index].length ? content[index]() : note('尚无检查结果，请重新检查连接。'),
    [f.lamps[index] !== 'ok' && promptButton(u,key), button('完成',u.close)], {refresh:() => inspect(u,facts(u),index)})
}

function verification(u) {
  const run = u.data.verificationLoop
  const steps = run?.steps || []
  const done = steps.filter(x => x.status === 'ok').length
  const displayed = steps[6]?.status === 'ok'
  const verified = !!run?.id && (run.received ?? (steps[5]?.status === 'ok')) &&
    !steps.some(step => step.status === 'failed')
  const status = verified ? 'ok' : run?.id ? 'blocked' : 'off'
  const label = verified ? (displayed ? '原生 MCP · 收件与展示已验证' : '原生 MCP · 收件已验证') : run?.id ? '委派验证 · ' + done + ' / 7' : '原生 MCP · 待验证收件'
  const open = () => u.dialog('原生 MCP · 本次委派验证', [
    note(run?.id ? '仅展示同一次委派的证据，未核实的步骤不会计为通过。' : '暂无验证记录。请在隔离工作树中发起一次只读委派。'),
    steps.map((row,i) => unit((i+1) + ' · ' + row.label, row.detail,
      row.status === 'ok' ? pill('已完成','green') : row.status === 'failed' ? pill('失败','red') : pill('未核实'))),
    u.data.connections?.host?.waitingForHandback && note(handbackHint),
  ], [button('关闭',u.close), button(verified ? '重新验证' : '测试委派', () => promptGuide(u,'verify'),'play','btn main')],
  {refresh: () => verification(u).open()})
  return { status, label, open, verified }
}

function topology(u, f, loop) {
  const nodes = f.names.flatMap((name,i) => [
    i ? div('path-wire',icon('right',15)) : null,
    button([span('path-icon ' + f.lamps[i], i === 3 ? star() : icon(['terminal','plug','screen'][i],24)),
      div('path-label', span('sub',titles[i]), el('b',{},name))],
    () => inspect(u,f,i), null, 'path-node', {'aria-label':titles[i] + ' · ' + name + ' · ' + tones[f.lamps[i]]}),
  ])
  return el('section', { class:'card topology', role:'group', 'aria-label':'网络架构' },
    div('between', span('sub', (f.remote ? '远程设备' : '本机') + ' · Web 委派路径'), span('sub','点击图标查看诊断')),
    div('path-track',nodes),
    div('path-return',button(span('', icon('left',15), el('i',{class:'inspection-dot ' + loop.status}), loop.label), loop.open, null,'loop')))
}

function nextStep(u, f, loop) {
  const hint = (message, label, open) => div('card access-note issue-note', symbol('help','orange'),
    el('strong',{class:'grow'},message), label && button(label,open,'right','btn main'))
  if (f.host.pending?.length) return hint(f.host.pending.some(p => p.approved) ? '已批准，等待新设备安全保存配对凭据' :
    '有新的浏览器设备等待确认', '核对设备', () => deviceInfo(u))
  if (f.online && f.host.accountPending) return hint(bindAccount,'关联指引',() => geminiInfo(u))
  const agent = () => document.querySelector('.agent-list button')?.focus()
  const missing = f.rows.flat().find(row => row.status !== 'ok' && row.id !== 'claim')
  if (missing) {
    const {id,detail} = missing
    if (id === 'agent') return hint(detail,'前往 Agent',agent)
    if (f.remote && !f.host.paired && ['route','host','pair'].includes(id)) return hint('等待浏览器电脑发起配对','连接设备',() => deviceInfo(u))
    if (id === 'pair') return hint(detail,'核对设备',() => deviceInfo(u))
    if (id === 'route' && f.host.paired && !f.online) return hint('已配对设备离线，请检查 Host 和私网连接。','查看原因',() => inspect(u,f,2))
    if (['net','auth','serve','route','local'].includes(id)) return hint(detail,'配置通信',() => networkInfo(u))
    if (['tools','url','https'].includes(id)) return hint(detail,'配置入口',() => endpoint(u))
    if (id === 'link') return hint('请在 Ego Lite 中关联 Gemini 自定义应用。已关联时，请发起一次只读委派核对原生调用。','关联指引',() => geminiInfo(u))
    if (f.handback && ['space','google'].includes(id)) return hint(handbackHint)
    if (['ego','space','google'].includes(id)) return hint(detail + '。请在 Ego Lite 中处理，完成后系统会自动复检。')
    return hint(detail,'查看原因',() => inspect(u,f,f.rows.findIndex(rows => rows.includes(missing))))
  }
  if (f.handback) return hint(handbackHint)
  if (u.data.catalogServedAt && !u.data.primaryLinked)
    return hint('已响应工具发现。请核对应用权限，再发起只读委派验证原生领取。','关联指引',() => geminiInfo(u))
  if (u.data.paused || u.data.pendingRestart) return hint(u.data.paused ? '当前已暂停新委派' : '配置等待服务重启')
  if (!u.cfg.running.upstream_agents.some(a => a.enabled && a.delegation !== 'off' && !a.pause_new))
    return hint('尚无启用委派的 Agent。','前往 Agent',agent)
  if (!loop.verified) return hint('从已接入的 Agent 发起一次只读委派，验证原会话能否收到结果。','委派验证',loop.open)
}

function northInfo(u) {
  const active = u.hostSnapshot?.hosts?.filter(h => h.status === 'managed')
  u.dialog('本机通信 · Agent MCP', [
    info('服务范围','仅开发机回环'), info('通信方式','本机 MCP'),
    info('已登记客户端',u.cfg.running.upstream_agents.length), info('已配置适配器',active?.length),
    info('当前接入客户端',active ? active.map(h => h.host.toUpperCase()).join('、') || '暂无' : '未核实'),
    note('适配器写入后，请重载对应客户端。可用性由实际委派验证。'),
  ], [promptButton(u,'mcp'),button('完成',u.close)])
}

function receipts(u) {
  const { received } = facts(u)
  const tasks = u.data.tasks
  const view = id => { u.navigate('overview', undefined, 'list'); if (id) u.choose(id) }
  u.dialog('原会话收件', [
    info('最近委派记录',tasks.length), info('已确认收件',received.length),
    info('已确认终端展示',received.filter(t => t.delivery.displayed).length),
    el('h3',{},'最近交付记录'), tasks.length ? tasks.slice(0,6).map(t =>
      drill((t.agent?.toUpperCase() || 'Agent') + ' · ' + (t.autoInput ? '自动委派' : '手动委派'), t.title,
        t.delivery?.displayed ? '已展示' : t.delivery?.host_received ? '已收件' : ['failed','cancelled'].includes(t.status) ? '未交付' : '等待收件', () => view(t.id),icon('verified'))) :
      note('暂无交付记录。完成委派后在此核对收件与终端展示。'),
    note('适配器安装、实际调用、原会话收件与终端展示分别核对。'),
  ], [button('查看全部任务', () => view(),'list','link'), button('完成',u.close)], {refresh:() => receipts(u)})
}

function networkInfo(u) {
  const { network, remote, host, online, networkLabel } = facts(u)
  const mapping = (flag, conflict) => conflict ? '已有其他映射，请核对' : flag ? '已配置' : flag === false ? '未配置' : '未核实'
  u.dialog('Tailscale', [
    info('开发机', networkLabel), info('本机版本', network.version || '未知'),
    remote && info('私有后台 · Serve', mapping(network.serve, network.serveConflict)),
    remote && info('浏览器电脑', host.paired && online ? '私网通信正常' : '未核实'),
    info('工具入口 · Funnel', mapping(network.funnel, network.funnelConflict)),
    info('检测时间', timeLabel(u.data.connections?.checkedAt)),
    note('优先复用已有配置。私网在线、入口映射与公网可达性分别核实。'),
    remote && promptButton(u, 'client', '浏览器端安装 Prompt'),
  ], [promptButton(u, 'network'), button('检查连接', () => diagnose(u), 'refresh', 'btn main')])
}

function restoreLocal(u) {
  const { host } = facts(u)
  u.dialog('切回本机 Host', [
    note('空闲时为本机生成独立凭据，保留原 Google 账号绑定。先前的远程设备将失去领取资格。'),
    note('在开发机使用新凭据启动本机 Host。旧的转发密钥不会重新启用。'),
  ], [promptButton(u,'local','本机安装 Prompt'), button('取消', u.close), button('确认切回本机', () => u.run(async () => {
    if (host.legacy !== false || host.local) return u.help('尚未切换','请先按本机安装 Prompt 配置本机 Host 并核对直连。')
    await u.request('device', { action:'local', previous:host.id || null })
    u.data = await u.request('overview')
    u.render()
    deviceInfo(u)
  }), null, 'btn main')])
}

const pairingExpired = '配对请求已过期，请让浏览器电脑上的安装 Agent 重新发起配对。'
const bindAccount = 'Google 账号尚未绑定。请在 Ego Lite 接管一次专用空间，登录 Gemini、关联应用并核对工具权限，再点击「交还给 Agent」完成核验。'

function pairingTime(candidate, output, action, valid = true) {
  const remaining = Math.ceil((candidate.until - Date.now()) / 1000)
  if (!valid || !(remaining > 0)) {
    output.textContent = pairingExpired
    if (action) action.disabled = true
    return
  }
  const mm = String(Math.floor(remaining / 60)).padStart(2,'0')
  const ss = String(remaining % 60).padStart(2,'0')
  output.textContent = '剩余时间 ' + mm + ':' + ss
}

function deviceInfo(u, previous = []) {
  const { host, hostLabel, mode, remote, online, waiting } = facts(u)
  const prompt = host.pending?.length || online ? null :
    waiting ? promptButton(u, 'network', '网络修复 Prompt') :
    host.paired ? promptButton(u, 'host') :
    promptButton(u, remote ? 'client' : mode === 'local' ? 'local' : 'auto', '安装 Prompt')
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
    const submit = button(approve ? '确认连接' : '确认解除', () => u.run(async () => {
      if (!valid()) return tick()
      await u.request('device', input)
      await u.load(true)
      if (!u.session.authenticated || u.offline) return
      if (approve) deviceInfo(u,[candidate])
      else { u.close(); u.notify('已撤销设备资格。') }
    }), null, approve ? 'btn main' : 'btn danger')
    const tick = () => {
      if (approve) pairingTime(candidate,timer,submit,valid())
      else if (!valid()) {
        timer.textContent = '设备已变更，请返回核对。'
        submit.disabled = true
      }
    }
    u.dialog(approve ? '确认浏览器设备' : '解除设备配对', [
      info('设备', (candidate || host).name), info('设备指纹', (candidate || host).id), timer,
      note(approve ? '与浏览器电脑上的配对请求核对指纹。新设备保存凭据并激活后，旧凭据失效。' :
        '该设备将失去领取资格。保留原会话和浏览器数据。'),
      note('在途操作或待确认的写入需先核实。'),
    ], [button('取消', () => deviceInfo(u,pending)), submit], {tick})
  }
  const timers = []
  const devices = pending.map(device => {
    const timer = span('hint')
    const action = device.approved ? null : button(host.paired ? '更换设备' : '配对',
      () => decide(device),null,'btn small tint',{'data-focus-key':device.id})
    const control = action || pill('等待激活','orange')
    timers.push(() => {
      pairingTime(device,timer,action)
      if (device.approved && Date.now() >= device.until) control.textContent = '已过期'
    })
    return unit(device.name, ['核对指纹 · ' + device.id,timer], control, symbol('screen'))
  })
  u.dialog('gemux Host', [
    info('网页通道', hostLabel), info('连接方式', remote ? 'Tailscale 私网' : '本机或私有转发'),
    host.accountPending ? note(bindAccount) : host.waitingForHandback && note(handbackHint),
    host.paired && info('已配对设备', host.name), host.paired && info('配对版本', host.version),
    host.paired && info('设备指纹', host.id), info('最近心跳', timeLabel(host.seen)),
    host.local && note('新凭据保存在开发机私有状态目录的 local-host-' + host.id + '。用此文件作为本机 Host 的 --key 重新启动。'),
    devices, expired && note(pairingExpired),
    remote && !pending.length && !expired && !online && note(waiting ? '请先恢复开发机的 Tailscale 连接。' :
      host.paired ? '已保留配对。请检查浏览器电脑上的 Host 服务和私网连接。' :
        '浏览器电脑发起配对后，请核对自动显示的设备指纹。仅接受受信的私网请求。'),
    host.paired && button('解除配对', () => decide(), null, 'btn small danger'),
  ], [prompt, button('刷新设备', () => u.run(async () => {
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
    const method = value => delegation.find(([key]) => key === value)?.[1] ?? '未核实'
    const rows = [
      ['管理入口', data.managementUrl],
      ['访问条件', data.remote ? '连接对应的 Tailscale 私网' : '在开发机本机打开'],
      ['管理员', 'admin · 使用本人设置的密码'],
      ['gemux 版本', data.version],
      ['运行状态', data.pendingRestart ? '等待重启' : data.paused ? '已暂停新委派' : '运行中'],
      ['开发机 Tailscale', networkLabels[data.network] || '待核实'],
      ['gemux Host', data.waitingForHandback ? handbackLabel : data.hostOnline ? channelLabel(data.hostState, data.hostState === 'ready') : '未连接'],
      ...(data.hostVersion ? [['配对时 Host 版本', data.hostVersion]] : []),
      ['HTTPS 工具入口', data.tunnel ? '已连通' : '待核实'],
      ['最近工具发现', timeLabel(data.catalogServedAt)],
      ['历史原生调用', linkage(data)],
      ['Google 操作权限', '未核实 · 请本人在 Gemini 核对全部工具权限'],
      ['新接入默认', method(data.defaultDelegation)],
      ...data.agents.map(a => [a.id, [method(a.delegation), !a.enabled ? '未启用' : a.paused ? '已暂停' : '',
        a.autoVerified ? '有自动委派收件记录' : '自动委派待验证'].filter(Boolean).join(' · ')]),
      ['近期原生委派收件', data.verified ? '已观察到' : '待验证'],
      ['近期宿主收件 / 确认终端展示', data.received + ' / ' + data.displayed],
      ['终端展示回执', data.received > data.displayed ? '部分或全部未核实，请在原终端核对' : data.displayed ? '已确认' : '暂无记录'],
      ['上游 Token 用量', '未核实'],
      ['日常使用', '自动委派可直接输入普通文本。手动委派按客户端指引操作。'],
      ['调整方式', '连接 → Agent · 关闭 / 手动 / 自动'],
      ['下一步', data.waitingForHandback ? handbackHint : !data.hostOnline ? '检查 Host 和浏览器控制权' :
        data.next?.includes('check_browser_and_account') ? '检查浏览器和 Google 账号' : !data.tunnel ? '检查 HTTPS 入口' :
        !data.primaryLinked ? '核对 Gemini 关联并验证委派' : '在原会话核对测试文件和终端结果'],
    ]
    const text = ['gemux 部署报告', ...rows.map(([k,v]) => k + ' · ' + v)].join('\n')
    const status = el('p', {role:'status',class:'note'})
    const copy = async () => {
      try { await navigator.clipboard.writeText(text); status.textContent = '已复制报告，请仅向受信人员分享。' }
      catch {
        const area = el('textarea',{readonly:true,rows:6,'aria-label':'部署报告文本'},text)
        status.replaceChildren('请按 ⌘C 或 Ctrl+C 复制。',area)
        area.focus()
        area.select()
      }
    }
    u.dialog('部署报告', [
      el('a',{href:data.managementUrl,class:'btn main',target:'_blank',rel:'noopener noreferrer'},'打开 gemux 管理后台'),
      ...rows.map(([k,v]) => info(k,v)),status,
    ], [promptButton(u,'repair'),button('复制报告',copy,'copy'),button('完成',u.close,null,'btn main')])
  })
}

export function focusSetup(u) {
  const key = u.setupFocus
  if (!key || !u.session.authenticated || !u.data || !u.cfg || u.busy ||
      document.querySelector('dialog[open]')) return
  if (u.page === 'overview' && key === 'task') {
    u.setupTasks ??= new Set(u.data.tasks.map(t => t.id))
    const task = u.data.tasks.find(t => t.title.includes('probe.txt') &&
      (!u.setupTasks.has(t.id) || t.status === 'active'))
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
    pill(status, ok ? 'green' : 'orange'))
  const source = segment('Ego Lite 运行位置', [['local','本机'], ['remote','远程设备']], f.mode, mode => {
    if (mode === f.mode) return
    if (mode === 'local') {
      return restoreLocal(u)
    }
    u.dialog('远程部署引导', [
      steps(['确认开发机和浏览器电脑加入同一 Tailscale 私网。','在浏览器电脑安装 Host，核对设备指纹并完成配对。',
        '确认 Host 已上线，再核对运行位置。']),
      note('设备激活后，原设备将失去任务领取资格。运行位置以开发机实际状态为准。'),
    ], [promptButton(u,'client','浏览器端安装 Prompt'),button('取消',u.close),
      button('核对设备', () => u.run(async () => {
        u.data = await u.request('overview')
        u.render()
        deviceInfo(u)
      }),null,'btn main')])
  })
  const network = panel(heading('Tailscale', icon('plug', 21), f.networkLabel, f.networkLabel === '在线'), '',
    drill(f.remote ? '开发机' : '本机', f.network.version, f.networkLabel, () => networkInfo(u), icon('terminal')),
    f.remote && drill('浏览器电脑', f.host.name, f.host.paired && f.online ? '已连接' : '待核实', () => deviceInfo(u), icon('screen')))
  const gemini = panel(heading('Gemini MCP', star(), f.geminiLabel, f.geminiReady), '',
    drill('HTTPS 入口', f.network.funnel ? 'Funnel 已配置' : null, data.tunnel ? '已连通' : '待核实', () => endpoint(u), icon('globe')),
    drill('自定义应用', server.app_mention, linkage(data), () => geminiInfo(u), icon('spark')),
    f.host.connectorClaim && remoteConnector(u, f.host))
  const browser = panel(heading('Ego Lite', icon('window', 21), f.hostLabel, f.lamps[2] === 'ok'), '',
    bridge && drill('gemux Host', f.host.name, f.host.pending?.length ? '待确认 ' + f.host.pending.length + ' 台' : f.hostLabel, () => deviceInfo(u), icon('shield')),
    drill('浏览器', egolite.launch === 'start' ? '内置驱动' : '专用空间', data.tabs == null ? '详情' : data.tabs + ' 个标签', () => browserInfo(u), icon('window')),
    drill('Google 账号', '', accountState(f.host), () => googleInfo(u), icon('lock')))
  return [
    div('titlebar', div('row connection-title', el('h1', { tabindex:'-1' }, '连接'), span('sub','Ego Lite 位置'), source),
      div('row actions', button('安装 Prompt', () => promptGuide(u), 'wand'), button('检查连接', () => diagnose(u), 'refresh', 'btn main'))),
    topology(u, f, loop), next,
    div('connect-grid', group(agents(u)), group(network, gemini, browser)),
    div('card access-note', symbol('shield', next ? 'orange' : 'green'), div('grow',
      el('h3',{},u.diagnostics ? '上次检查 · ' + u.diagnostics.blocked + ' 项待处理' : '委派验证'),
      note('使用隔离工作树，在原 Agent 会话完成只读验证。')),
      button('查看报告', () => report(u), 'config','link'),
      button('测试委派', () => promptGuide(u,'verify'), 'play', 'btn tint')),
  ]
}

function domain(value) {
  if (!value) return '未配置'
  try {
    const site = new URL(value)
    if (site.protocol !== 'https:') return '检查域名配置'
    return site.origin
  } catch { return '检查域名配置' }
}
function endpoint(u) {
  const { tunnel, bridge, server } = u.cfg.running
  u.dialog('HTTPS 入口', [
    info('公开域名', domain(bridge?.public_origin || tunnel.public_url)),
    info('当前运行状态', u.data.tunnel ? '已确认在线' : '尚未核实'),
    info('南向端口', server.public_port),
    connectorCopy(u, () => endpoint(u)),
    note('只转发南向工具路径。请本人在 Gemini 官方页面完成关联。'),
    note('本机控制端口、管理页和浏览器调试端口均不得公开转发。'),
  ], [button('关闭', u.close), button('服务设置', () => u.navigate('settings', 'advanced'), 'right', 'btn main')])
}
function accountState(host) {
  if (host.accountPending) return '待绑定'
  if (!host.online) return '未核实'
  if (host.state === 'login' || host.issue === 'PAGE_LOGIN') return '需要登录'
  if (host.state === 'account_mismatch') return '账号不一致'
  if (host.state === 'captcha' || host.state === 'unusual_traffic') return '待验证'
  if (!host.accountVerifiedAt || !host.accountBound) return '未核实'
  return host.waitingForHandback ? '接管前已核实' : host.state === 'ready' ? '已核实' : '未核实'
}

function googleInfo(u) {
  const { host } = facts(u)
  const status = accountState(host)
  const match = status === '已核实' ? '一致' : status === '接管前已核实' ? '接管前一致' :
    status === '账号不一致' ? '不一致' : '未核实'
  const guide = () => u.dialog('Google 登录指引', steps(['打开 Ego Lite 的 gemux 专用空间并接管浏览器。',
    '在 Gemini 官方页面核实账号，亲自完成身份验证。','在 Ego Lite 点击「交还给 Agent」，等待 Host 重新核对账号。']),
    [button('返回', () => googleInfo(u)), button('完成',u.close)])
  u.dialog('Google 账号', [
    info('登录状态',status), info('账号绑定',host.accountPending ? '待绑定' : host.accountBound ? '已绑定' : '未核实'),
    info('账号一致性',match), info('最近核实时间',timeLabel(host.accountVerifiedAt)),
    host.accountPending ? note(bindAccount) : note('请在 Ego Lite 专用空间内完成登录或身份验证。更换账号后请重新核实绑定。用户接管期间保留上一次核验结果。'),
  ], [button('登录指引',guide,'help','link'),button('完成',u.close)], {refresh:() => googleInfo(u)})
}

function browserInfo(u) {
  const { egolite: e, bridge } = u.cfg.running
  if (e.launch !== 'start') {
    const { host, online, handback } = facts(u)
    const owned = online && host.state === 'ready'
    return u.dialog('浏览器 · Ego Lite', [
      promptButton(u,'browser'), info('网页通道',!online ? '未连接' : handback ? '用户接管 · 任务暂停' :
        u.data.web && u.data.executor ? '可调度' : '待核实'),
      info('独立宿主',bridge ? '已配置' : '未配置'), info('Ego Lite 版本', online && host.browserVersion || '未核实'),
      info('专用空间', online && host.spaceName || '未核实'), info('当前控制权', handback ? '用户' : owned ? 'Agent' : '未核实'),
      info('当前业务标签页',u.data.tabs ?? '未观测'), info('当前执行槽位占用',u.data.activeSlots), info('调度并发上限',u.data.concurrency),
      note('浏览器控制权由 Ego Lite 管理。交还后自动核验账号并恢复调度。'),
    ], [button('关闭',u.close),button('浏览器与资源', () => u.navigate('settings','browser'),'right','btn main')], {refresh:() => browserInfo(u)})
  }
  u.dialog('Ego Lite', [
    promptButton(u, 'browser'),
    info('网页通道', facts(u).handback ? handbackLabel : u.data.web ? '可调度' : '尚未核实'),
    info('独立宿主', bridge ? '已配置' : '未配置'),
    info('内置启动配置', e.launch === 'start' ? '已启用' : '已关闭'),
    info('内置实例状态', u.data.browserRunning == null ? '未观测' : u.data.browserRunning ? '运行中' : '待启动'),
    info('内置浏览器配置档', e.profile || '默认专用配置档'),
    info('内置浏览器账号', e.account_configured ? '已配置' : '未配置'),
    info('默认发件选择器', e.launch !== 'start' ? '不使用内置驱动' : e.selectors_configured ? '已配置' : '配置不完整'),
    info('登录状态', '需在官方页面核实'),
    info('内置实例驻留', { adaptive: '自适应', resident: '常驻', demand: '按需' }[e.lifecycle]),
    info('当前业务标签页', u.data.tabs ?? '未观测'),
    info('当前执行槽位占用', u.data.activeSlots),
    info('调度并发上限', u.data.concurrency),
    note('专用浏览器可以位于另一台受信主机。内置驱动配置不会自动控制独立宿主。登录与授权只能由本人在相应浏览器的官方页面完成。'),
  ], [button('关闭', u.close), button('浏览器与资源', () => u.navigate('settings', 'browser'), 'right', 'btn main')], {refresh:() => browserInfo(u)})
}
function geminiInfo(u) {
  u.dialog('Gemini 自定义应用', [
    promptButton(u, 'gemini'),
    info('当前提及名', u.cfg.running.server.app_mention),
    getValue(u, ['server', 'app_mention']) !== u.cfg.running.server.app_mention &&
      info('草稿提及名', getValue(u, ['server', 'app_mention'])),
    steps(['在 Ego Lite 专用空间接管浏览器，登录 Gemini 并打开关联应用。',
      div('mcp-step', span('', '添加自定义应用，粘贴专用 HTTPS 工具地址。核实域名和操作后，由本人确认关联。'),
        connectorCopy(u, () => geminiInfo(u), true)),
      div('permission-step', el('strong',{},'必做 · 核对全部操作权限'),
        el('p',{},'关联应用 → Gemux → 可执行的操作 → 写入/删除。确认应用可信后，如需无人值守，将整组设为「始终允许」（全部允许），展开核对全部 9 项（以实际列表为准）。'),
        span('hint','这会减少逐次授权提示，任务仍受 gemux 权限限制。也可保留逐次确认。若账号不提供该选项，请按官方提示逐项确认。')),
      '在新会话输入 @ 核对应用名称。在 Ego Lite 点击「交还给 Agent」，然后从上游发起一次只读委派，核实原始工具记录和回传结果。']),
    info('关联状态', linkage(u.data)),
    info('最近响应工具发现',timeLabel(u.data.catalogServedAt)),
    note('工具发现和只读调用均不能证明已允许全部操作。请在 Gemini 中单独核实。'),

    note('一个连接器跨项目复用。通过 turn_id 路由当前任务，工具结果从原 MCP 调用返回。'),
  ], [button('关闭', u.close), button('修改提及名', () => appMention(u), null, 'btn main')])
}
function instructions(u, client, parent) {
  const pi = client === 'Pi' || client === 'OMP'
  const custom = client === '其他客户端'
  const host = u.cfg.config.upstream_agents.some(a => a.id === client.toLowerCase() && a.policy_source === 'host')
  const scope = host ? '在当前 Git 工作树中继承上游权限，已登记项目沿用原有范围。' :
    '在服务主机登记 ' + client + ' 的独立 Agent 及允许访问的项目。'
  const intro = pi
    ? [scope,
      '通过客户端配置预览安装用户级扩展，然后在新的 ' + client + ' 会话中检查命令。',
      '会话持久化后用 /gemux 手动发起委派。用 /gemux-resume 继续原单，/gemux-answer 补答。']
    : client === 'Hermes' ? [scope,
      '预览并安装插件。在 Hermes 配置的 plugins.enabled 中启用 gemux，确认 plugins.disabled 未列出它。',
      '重载 Hermes，在原工作树中用 /gemux 委派，用 /gemux-resume 继续原单。']
    : custom ? ['配置本机上游 Streamable HTTP 接入，使用宿主专用的凭据引用。',
      '适配器还须提供实际调用者、原会话和工作目录。仅发现工具无法证明委派可用。'] :
      ['先在服务主机登记原生 stdio 适配器并关联项目。',
        '预览并写入用户级 MCP 配置，重新加载客户端，检查 gemux 工具是否可见。',
        '从上游原会话发起只读委派，核对实际工作树和原工具回传。']
  u.dialog(client + ' 接入', [
    steps(intro), custom && info('北向入口', '本机回环 · /upstream/mcp'),
    note('不要把凭据写入工作树或提示词。客户端设置与 gemux 服务端启用状态分别管理。'),
  ], [button('知道了', parent || u.close, null, 'btn main')], { parent })
}

const hostLabels = { absent: '未配置', managed: '已写入配置', conflict: '存在同名配置', invalid: '无法读取' }
// The short-lived view only retains status. Paths and backups are read again
// before a host operation, never trusted as a preview of an upcoming edit.
export async function readClients(u) {
  const lookup = u.clientLookup = Symbol()
  try {
    const result = await u.request('hosts')
    if (u.clientLookup === lookup && u.session.authenticated) {
      if (u.data && result.connections) u.data.connections = result.connections
      if (u.data && result.topology) u.data.topology = result.topology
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
  const labels = [entry, agent ? '服务端已登记' : '服务端未登记']
  if (agent) {
    if (agent.type === 'mock') labels.push('模拟宿主')
    else if (agent.type === 'mcp') labels.push('仅 MCP 发现')
    else if (!agent.adapter) labels.push('缺少原生适配器')
    else if (host && agent.adapter !== (host === 'pi' || host === 'omp' ? 'pi' : 'stdio')) labels.push('适配器不匹配')
    if (!agent.enabled) labels.push('未启用接入')
    else if (agent.pause_new) labels.push('已暂停新委派')
  }
  const item = snapshot?.available && snapshot.hosts.find(x => x.host === host)
  if (item?.status === 'absent') labels.push('适配器未安装')
  else if (item?.status === 'managed') {
    labels.push('适配器已配置')
    if (item.agent !== agent?.id) labels.push('关联其他 Agent')
    if (item.needsMigration) labels.push('待迁移')
    if (host === 'hermes') labels.push(item.pluginEnabled === true ? '插件已启用' :
      item.pluginEnabled === false ? '插件未启用' : '插件启用状态待核实')
  } else {
    labels.push('适配器未核实')
    if (item?.status === 'conflict') labels.push('同名配置冲突')
    if (item?.status === 'invalid') labels.push('配置不可读')
  }
  if (item?.detected != null) labels.push(item.detected ? '已发现程序' : '未发现程序入口')
  if (agent?.policy_source === 'host') labels.push('继承上游权限')
  return labels.join(' · ')
}

function hostLabel(item) {
  if (item.host === 'hermes' && item.status === 'managed') {
    return item.pluginEnabled === true ? '已安装，配置已启用' :
      item.pluginEnabled === false ? '已安装，配置未启用' : '已安装，启用状态待核实'
  }
  return hostLabels[item.status]
}
const companionLabel = host => host === 'hermes' ? '插件清单' : '配套 Hook 文件'
const hostNotes = {
  codex: '使用每次调用的 threadId 和沙箱信息核实上下文。缺少写入依据时只读。',
  pi: '可通过扩展命令手动委派。',
  omp: '在 Oh My Pi 中使用 /gemux。扩展及凭据与 Pi 分开。',
  hermes: '安装插件后，请在 Hermes 的 plugins.enabled 中启用 gemux 并重载客户端。',
  claude: '须重载 PreToolUse。按客户端当前权限模式继承能力。受限子 Agent 保持只读。',
  antigravity: '须重载 PreToolUse。缺少明确可委派的模式或由子 Agent 调用时只读。',
}
const adapterHint = (host, agent) => {
  if (agent?.policy_source === 'host') return note(host === 'hermes' ?
    '在 Hermes 启用或升级插件后，请重载网关。自动委派适用于本地交互会话的普通文本任务。' :
    '安装或升级扩展后，请重载 OMP。自动委派适用于扩展收到的普通文本任务。')
  return note(hostNotes[host] + (host === 'hermes' ? '' : '模型自动调用需要全局、宿主和项目均允许自动委派，项目须受信。'))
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
      return u.dialog('客户端配置', note('服务主机未启用客户端管理。'),
        [button('返回', parent)], { parent })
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
          return u.help('部分文件需要核对', '有客户端文件发生并发修改。请检查各客户端的实际状态与备份，保留用户修改。')
        }
        const fresh = await readClients(u)
        const checked = result.changes.every(item => fresh.hosts.some(current =>
          item.host === current.host && item.agent === current.agent && item.status === current.status &&
          item.needsMigration === current.needsMigration))
        if (!checked) return u.help('客户端配置待核实', '文件回读与写入回执不符，请重新检查。')
        u.render()
        u.dialog('客户端配置已更新', [
          result.changes.map(item => info(item.host, hostLabel(fresh.hosts.find(row => row.host === item.host)) +
            (item.backup ? ' · 已备份' : ''))),
          note('请在客户端重载并按平台要求确认信任。实际派单需从原会话验证。'),
        ], [button('完成', parent || u.close, null, 'btn main')], { parent })
      })
      u.dialog('批量接入 · 预览', [
        el('h3', {}, batch.changes.filter(item => item.changed).length + ' 项客户端变更'),
        batch.changes.map((item, index) => [
          info(item.host + ' · ' + requests[index].agent,
            item.action === 'remove' ? '移除' : item.needsMigration ? '迁移' : '安装'),
          item.changed ? el('pre', {}, item.diff.join('\n')) : note('无需更改配置。'),
        ]),
        note('确认后逐项备份并核验写入。若中途发生冲突，仅撤回仍能安全恢复的变更。'),
      ], [button('返回', show), button('确认应用', apply, 'check', 'btn main', { disabled: !batch.changed })],
      { parent: show, wide: true })
    })
    function show() {
      const submit = button('预览客户端变更', preview, null, 'btn main')
      const hint = el('p', { class: 'note', 'aria-live': 'polite' })
      function update() {
        const unique = new Set([...selected.values()].map(row => row.agent)).size === selected.size
        submit.disabled = !selected.size || !unique
        hint.textContent = unique ? '已选择 ' + selected.size + ' 个客户端' : '每个客户端需要独立的 Agent 身份。'
      }
      u.dialog('批量接入', [
        note('为每个客户端选择已登记的 Agent。这里只修改用户级文件，服务端权限和草稿保持不变。'),
        clients.map(([name, glyph, tone, , host]) => {
          const item = hosts.find(row => row.host === host)
          if (!item) return null
          const choices = [['', '不更改']]
          if (item.status === 'absent') choices.push(...hostIds(u, host).map(id => [id, '安装 · ' + id]))
          if (item.status === 'managed' && item.agent) {
            if (item.needsMigration) choices.push([item.agent, '迁移 · ' + item.agent])
            choices.push(['@remove', '移除 · ' + item.agent])
          }
          const active = selected.get(host)
          const value = active?.action === 'remove' ? '@remove' : active?.agent || ''
          const status = item.status === 'absent' && choices.length === 1 ? '缺少匹配的 Agent' : hostLabel(item)
          return unit(name, status, select(name + ' 的 Agent', choices, value, id => {
            if (!id) selected.delete(host)
            else selected.set(host, { host, action: id === '@remove' ? 'remove' : 'install',
              agent: id === '@remove' ? item.agent : id })
            update()
          }, choices.length === 1), symbol(glyph, tone))
        }),
        hint, !parent && button('调整服务端接入', () => setup(u, 2), null, 'link'),
      ], [button('取消', parent || u.close), submit], { parent })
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
      const label = { install: '安装', remove: '移除', restore: '恢复' }[action]
      const apply = () => u.run(async () => {
        const saved = await u.request('hosts/apply', { ...body, revision: preview.revision })
        const fresh = await readClients(u)
        const after = fresh.hosts.find(item => item.host === row.host)
        if (!after || saved.status !== after.status || saved.agent !== after.agent) {
          return u.help('客户端配置待核实', '写入后读取的结果与回执不符，请重新检查。')
        }
        u.render()
        u.dialog('客户端配置已更新', [
          info('客户端', row.name), info('文件状态', hostLabel(after)),
          row.host === 'hermes' && after.status === 'managed' && !after.pluginEnabled && note(hostNotes.hermes),
          info('备份', saved.backup ? '已保存' : '无新增'),
          note('请按平台要求确认信任、重载客户端并核对工具。客户端是否读取和实际派单结果需另行验证。'),
        ], [button('完成', u.close, null, 'btn main')])
      })
      u.dialog('预览' + label + ' · ' + row.name, [
        info('客户端文件', preview.path),
        preview.hookPath && info(companionLabel(row.host), preview.hookPath), info('Agent', agent),
        preview.changed ? el('pre', {}, preview.diff.join('\n')) : note('无需更改配置。'),
        note('仅修改当前主机的 gemux 接入项。确认后备份并校验文件，不会改变项目内容。'),
      ], [button('返回', show), button('确认' + label, apply, 'check', action === 'remove' ? 'btn danger' : 'btn main',
        { disabled: !preview.changed })], { parent: show })
    })
    const show = () => u.dialog(row.name + ' · 客户端配置', [
      info('用户级文件', current.path), current.hookPath && info(companionLabel(row.host), current.hookPath),
      info('配置状态', hostLabel(current)), adapterHint(row.host, row.agent),
      blocked ? note('文件不可用或存在其他同名项，当前不能自动修改。') :
        current.agent ? info('已关联 Agent', current.agent) : ids.length ?
          unit('选择 Agent', '使用服务主机已登记的适配器。',
            select('客户端 Agent', [['', '请选择'], ...ids.map(value => [value, value])], id,
              value => { id = value; show() })) :
          note('请先在服务主机登记此客户端对应的原生适配器。'),
      u.edits.size > 0 && note('客户端操作独立于草稿，只使用已生效配置。'),
      !blocked && current.backups.length > 0 && el('details', {}, el('summary', {}, '恢复客户端备份'),
        current.backups.map(item => drill(new Date(item.time).toLocaleString('zh-CN'), item.agent, '预览',
          () => change('restore', item.id, item.agent), symbol('undo')))),
    ], [button('接入指引', () => instructions(u, row.name, show), 'help', 'link'),
      button('取消', parent || u.close),
      !blocked && current.needsMigration && current.agent && button('预览迁移', () => change('install'), null, 'btn main'),
      !blocked && ids.length > 0 && (current.agent ? button('预览移除', () => change('remove'), null, 'btn danger')
        : button('预览安装', () => change('install'), null, 'btn main', { disabled: !id }))], { parent })
    show()
  })
}

function associate(u, agent, index, parent) {
  const path = ['upstream_agents', index, 'workspaces']
  const current = getValue(u, path)
  const choices = Object.keys(u.cfg.config.workspaces).filter(id => !u.cfg.autodiscovered.includes(id))
  const selected = new Set(current.filter(key => choices.includes(key)))
  u.dialog('关联项目 · ' + agent.id, [
    note(agent.policy_source === 'host' ?
      '这里仅调整已登记的项目。取消勾选会停止该项目的访问，其他未登记工作树仍继承上游权限。' :
      '只允许访问勾选的已登记项目。自动发现的项目仍由已批准的模板管理。'),
    choices.length ? choices.map(id => el('label', { class: 'check-row' },
      el('input', { type: 'checkbox', checked: selected.has(id), onchange: event => {
        if (event.target.checked) selected.add(id)
        else selected.delete(id)
      } }), div('grow', el('strong', {}, id), span('hint', u.cfg.config.workspaces[id].root))))
      : note('请先在项目范围中登记项目。'),
  ], [button('项目范围', () => u.navigate('settings', 'projects'), 'folder', 'link'), button('取消', parent),
    choices.length > 0 && button('加入草稿', () => { u.edit([[path, [...selected]]]); parent() }, null, 'btn main')], { parent })
}
function manage(u, row) {
  const { agent, index, name } = row
  if (!agent) return hostSettings(u, row)
  const path = ['upstream_agents', index]
  const read = key => getValue(u, [...path, key])
  const set = (key, value) => { u.edit([[[...path, key], value]]); manage(u, row) }
  const base = [...path, 'web']
  const inherited = agent.policy_source === 'host'
  u.dialog(name + ' · 接入管理', [
    info('宿主标识', agent.id),
    info('委派方式', delegation.find(([key]) => key === read('delegation'))?.[1]),
    note(inherited ? '在连接页切换委派方式。自动委派处理普通文本，命令、补答和接管沿用原流程。' :
      '在连接页切换委派方式。自动委派仍需项目和全局允许。'),
    inherited && info('权限来源', '继承当前工作树权限'),
    row.host && adapterHint(row.host, agent),
    row.host && drill('客户端配置', '用户级安装、精确移除与恢复。', '查看', () => hostSettings(u, row), symbol('plug')),
    unit('启用接入', '仅修改服务端授权，保留本机客户端设置。', toggle('启用接入', read('enabled'), value => set('enabled', value))),
    unit('暂停新委派', '保留已接收的任务。', toggle('暂停新委派', read('pause_new'), value => set('pause_new', value))),
    (!inherited || Object.keys(u.cfg.config.workspaces).length > 0) &&
      drill(inherited ? '已登记项目' : '关联项目', inherited ?
        '新 Git 工作树无需逐个登记。已有项目仍受关联范围和原有规则约束。' :
        '仅在上游已授权的工作树内执行。', read('workspaces').length + ' 个', () => associate(u, agent, index, () => manage(u, row))),
    modelPicker(u, base, { refresh: () => manage(u, row) }),
    info('已配置模式', agent.modes.join(' · ')),
  ], [button('接入指引', () => instructions(u, name, () => manage(u, row)), 'help', 'link'), button('关闭', u.close),
    u.edits.size > 0 && button('预览配置', u.preview, 'config', 'btn main')])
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
  const checked = snapshot?.at ? ' · 文件核对时间 ' + new Date(snapshot.at).toLocaleTimeString('zh-CN') : ''
  const sniff = () => u.run(async () => {
    const result = await readClients(u)
    u.render()
    u.notify(result.available ? '已发现 ' + result.hosts.filter(h => h.detected).length + ' 个程序入口，未更改配置。' :
      '此服务未启用客户端管理。')
  })
  const ordered = rows.sort((a,b) => Number(!!b.agent) - Number(!!a.agent))
  const visible = ordered.filter(r => r.agent || snapshot?.hosts.find(h => h.host === r.host)?.detected)
  const listing = visible.length ? visible : ordered
  const present = row => {
    if (!row.agent) return unit(row.name, hostSummary(row, snapshot),
      button('连接', () => manage(u, row), null, 'btn small tint', { 'aria-label': row.name + ' 连接' }),
      symbol(row.glyph, row.tone))
    const path = ['upstream_agents', row.index, 'delegation']
    const value = getValue(u, path)
    const agent = { ...row.agent, enabled: getValue(u, ['upstream_agents', row.index, 'enabled']),
      pause_new: getValue(u, ['upstream_agents', row.index, 'pause_new']) }
    const legacy = getValue(u, ['server', 'delegation'])
    const restriction = legacy === 'off' ? ' · 全局已关闭委派' :
      value === 'auto' && agent.policy_source !== 'host' && legacy === 'manual' ? ' · 旧版全局策略限制为手动' : ''
    const label = row.name + ' 设置'
    return div('unit agent-mode', symbol(row.glyph, row.tone),
      div('grow', span('label', row.name), span('hint', hostSummary({ ...row, agent }, snapshot), restriction,
        value === 'auto' && (u.data.tasks.some(t => t.agent === agent.id && t.autoInput && t.nativeReceived) ? ' · 有自动委派收件记录' : ' · 自动委派待验证'))),
      segment(row.name + ' 委派方式', delegation, value, mode => u.edit([[path, mode]])),
      button('', () => manage(u, row), 'gear', 'agent-gear', { title: label, 'aria-label': label }))
  }
  const defaults = getValue(u, ['server', 'default_delegation'])
  return panel(div('between', el('h2', {}, 'Agent'), div('row agentLinks',
    button('本机通信', () => northInfo(u),'plug','btn small tint'),
    button('原会话收件', () => receipts(u),'verified','btn small tint'), button('嗅探', sniff, 'search', 'link'))), '',
    div('between agent-default', span('sub', '新接入默认 · ', el('b', {}, delegation.find(([key]) => key === defaults)?.[1])),
      button('去设置', () => { u.scope = ''; u.navigate('settings', 'general') }, 'right', 'link')),
    div('agent-list', listing.map(present)),
    div('between connection-foot', span('sub', configured.length + ' 个登记' + checked),
      button('批量接入', () => batchHosts(u), 'plus', 'link'),
      button('手动配置', () => setup(u), 'settings', 'link'),
      promptButton(u,'agent','Agent Prompt'),
      button('其他客户端', () => u.dialog('其他客户端', [
        ...ordered.filter(r => !listing.includes(r)).map(present),
        note('未发现程序入口时，可以核实自定义安装路径。'),
      ], [button('接入指引', () => instructions(u,'其他客户端'), 'help','link'), button('完成',u.close)]), 'arrow', 'link')))
}

export function setup(u, start = 0) {
  const { upstream_agents: agents, workspaces } = u.cfg.config
  const { server, bridge, tunnel, egolite } = u.cfg.running
  const pending = u.setup?.revision === u.cfg.revision && u.setup.start === start ? u.setup : null
  const chosen = pending?.chosen || new Set(agents.flatMap((a, i) => getValue(u, ['upstream_agents', i, 'enabled']) ? [i] : []))
  const labels = ['主机状态', 'Gemini 网页版', '上游 Agent', '项目范围']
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
        line.textContent = '请保留有效父目录。如需清空，请在项目范围单独预览变更。'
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
    const next = button(last ? '预览变更' : index === 1 ? '选择 Agent' : '下一步',
      last ? finish : () => step(index + 1), null, 'btn main', { disabled: index === 2 && !chosen.size })
    const count = span('sub', '已选择 ' + chosen.size + ' 个 Agent')
    const content = [
      () => [div('welcome', el('img', { src: '/gemux.png', alt: '', width: 62, height: 62 })),
        el('h3', {}, '欢迎使用 gemux'), info('服务版本', u.data.version),
        info('委派开关', server.enabled ? '已启用' : '已关闭'),
        info('Git 与实际工作树', '派单时核实'),
        info('Ego Lite', facts(u).handback ? handbackLabel : u.data.web ? '通道已连接' : egolite.launch === 'start' || bridge ? '已配置，待核实' : '未核实'),
        note('服务主机管理各宿主独立凭据。客户端安装与服务端设置分别预览和确认。')],
      () => [info('应用名称', server.app_mention), info('HTTPS 入口', domain(bridge?.public_origin || tunnel.public_url)),
        info('网页执行器', facts(u).handback ? '用户接管 · 已暂停' : u.data.web && u.data.executor ? '通道可调度' : '尚未确认'),
        info('应用关联', linkage(u.data)),
        connectorCopy(u, () => step(index)),
        note('请本人在专用浏览器中登录并关联。未核实时可准备其他配置，暂不能确认真实网页委派可用。')],
      () => [note('勾选要启用的 Agent。取消勾选会关闭对应的服务端接入，保留客户端配置。'), count,
        agents.length ? div('host-choices', agents.map((agent, i) => el('label', { class: 'check-row' },
          el('input', { type: 'checkbox', checked: chosen.has(i), onchange: event => {
            if (event.target.checked) chosen.add(i)
            else chosen.delete(i)
            count.textContent = '已选择 ' + chosen.size + ' 个 Agent'
            next.disabled = !chosen.size
          } }), div('grow', el('strong', {}, agent.id), span('hint', agent.adapter || agent.type)))))
          : note('尚无登记的宿主。请先在主机登记适配器，再返回此处。'),
        !start && button('批量配置客户端', () => batchHosts(u, () => step(index)), 'plug', 'link')],
      () => [note([...chosen].some(i => agents[i].policy_source === 'host') ?
        '继承上游权限的 Agent 可直接使用当前 Git 工作树。已登记项目仍按关联范围和项目规则执行。' :
        '核对每个上游的项目范围。发现目录不会自动授予写入和脚本执行权限。'),
        [...chosen].map(i => info(agents[i].id, agents[i].policy_source === 'host' ? '继承当前工作树权限' :
          getValue(u, ['upstream_agents', i, 'workspaces']).join('、') || '尚未关联')),
        info('已登记项目', Object.keys(workspaces).length + ' 个'),
        needsProjects() && field('项目父目录', el('textarea', { rows: 3, spellcheck: 'false',
          oninput: event => { draft.roots = event.target.value } }, draft.roots),
        '每行一个已获准的绝对路径。仅使用显式登记项目时可以留空。'),
        button('管理项目范围', () => u.navigate('settings', 'projects'), 'folder', 'link')],
    ][index]()
    u.dialog('手动配置 · ' + labels[index], [
      div('wizard-progress', labels.map((_, i) => span(i <= index ? 'filled' : ''))),
      span('sub', start ? '批量调整服务端接入' : '第 ' + (index + 1) + ' 步，共 4 步'), content],
      [button(index === start ? '取消' : '上一步', index === start ? cancel : () => step(index - 1)), next])
  }
  step(pending?.index ?? start)
}
