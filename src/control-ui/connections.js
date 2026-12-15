import { el, div, span, button, round, note, pill, info, unit, drill, field, panel, group, titleBar,
  symbol, select, toggle, star, steps } from './ui.js'
import { getValue, modelPicker, appMention } from './settings.js'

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
  return runtime.primaryLinked === false ? '尚未观察到原生领取' : '关联状态待核实'
}

function connectorCopy(u, back) {
  const { bridge, tunnel } = u.cfg.running
  const site = bridge?.public_origin || tunnel.public_url
  if (!site?.startsWith('https://')) return note('请先在服务主机配置固定 HTTPS 入口。')
  if (bridge?.public_origin && tunnel.public_url && bridge.public_origin !== tunnel.public_url) {
    return note('两个 HTTPS 入口不一致，请先在主机核对配置。')
  }
  if (!u.session.localCopy) return note('关联地址仅可在服务主机的回环控制台登录后复制。')
  const prepare = event => {
    if (!event.isTrusted) return
    u.run(async () => {
      const { challenge } = await u.request('connector/prepare', {})
      const confirm = event => {
        if (!event.isTrusted) return
        u.run(async () => {
          const { copied } = await u.request('connector/copy', { challenge, confirmed: true })
          u.dialog(copied ? '已复制到服务主机剪贴板' : '未能写入本机剪贴板',
            note(copied ? '请直接粘贴到 Gemini 官方关联窗口，完成后清除剪贴板。' :
              '请在服务主机的本地图形会话中检查剪贴板权限和可用性。'),
            [button('返回', back, null, 'btn main')], { parent: back })
        })
      }
      u.dialog('复制到服务主机剪贴板？', [
        info('HTTPS 入口', domain(site)),
        note('完整地址包含密钥。确认后会覆盖服务主机的剪贴板，请先关闭剪贴板同步与历史记录。'),
        note('仅粘贴到 Gemini 官方关联窗口。请在一分钟内确认。'),
      ], [button('取消', back), button('确认复制', confirm, 'copy', 'btn main')], { parent: back })
    })
  }
  return button('复制关联地址', prepare, 'copy', 'btn tint')
}

export function diagnose(u) {
  u.run(async () => {
    const [{ checks }] = await Promise.all([u.request('diagnostics'), readClients(u).catch(() => null)])
    if (!u.session.authenticated) return
    const tunnel = checks.find(item => item.id === 'tunnel')
    if (tunnel && u.data) u.data.tunnel = tunnel.status === 'ok'
    u.diagnostics = { blocked: checks.filter(item => item.status === 'blocked').length, at: Date.now() }
    u.render()
    u.dialog('检查连接', [
      note('根据当前运行状态逐项核对。登录成功不代表工具调用已经通过验证。'),
      checks.map(item => unit(item.label, item.detail, item.status === 'ok' ? pill('通过', 'green')
        : item.status === 'off' ? pill('未启用') : pill('待处理', 'orange'))),
    ], [button('关闭', u.close), button('重新检查', () => diagnose(u), 'refresh', 'btn main')])
  })
}

export function connections(u) {
  const { server, tunnel, egolite, bridge } = u.cfg.running
  const hasEndpoint = bridge?.public_origin || tunnel.public_url || tunnel.mode !== 'off'
  const check = u.diagnostics
  const runtime = u.data
  return [
    titleBar('接入', button('检查连接', () => diagnose(u), 'plug', 'btn main'),
      round('初始化向导', () => setup(u), 'wand')),
    group(div('connect-grid', agents(u),
      group(panel(div('between', div('row', star(), el('h2', {}, 'Gemini')),
        runtime.web && runtime.executor && (egolite.launch !== 'start' || egolite.selectors_configured)
          ? pill('通道可调度', 'green') : pill('待核实', 'orange')),
      server.app_mention + ' · ' + linkage(runtime),
      drill('Ego Lite', '专属浏览器配置档', egolite.launch === 'start' ? '内置驱动' : '详情',
        () => browserInfo(u), symbol('window')),
      drill('自定义应用', '统一南向 MCP 入口', getValue(u, ['server', 'app_mention']), () => geminiInfo(u), symbol('blocks', 'violet'))),
      panel(div('between', el('h2', {}, 'HTTPS 入口'), runtime.tunnel ? pill('已连接', 'green')
        : pill(hasEndpoint ? '待核实' : '未启用', hasEndpoint ? 'orange' : 'neutral')), '',
      drill('固定隧道', '仅转发南向 MCP 请求', '详情', () => endpoint(u), symbol('globe', 'cyan'))))),
    div('card access-note', symbol('shield', check?.blocked ? 'orange' : 'blue'), div('grow',
      el('h3', {}, check ? '上次检查 · ' + check.blocked + ' 项待处理' : '真实项目执行需单独核实'),
      note((check ? new Date(check.at).toLocaleTimeString('zh-CN') + ' · ' : '') +
        '仅发送不含凭据的 HTTPS 连通性请求，不发起委派或传输项目内容。')), button('查看检查项', () => diagnose(u), 'right', 'link'))),
  ]
}

function domain(value) {
  if (!value) return '未配置'
  try {
    const site = new URL(value)
    if (site.protocol !== 'https:') return '检查域名配置'
    const parts = site.hostname.split('.')
    return 'https://…' + (parts.length > 1 ? '.' + parts.slice(-2).join('.') : '')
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
function browserInfo(u) {
  const { egolite: e, bridge } = u.cfg.running
  u.dialog('Ego Lite', [
    info('网页通道', u.data.web ? '可调度' : '尚未核实'),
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
  ], [button('关闭', u.close), button('浏览器与资源', () => u.navigate('settings', 'browser'), 'right', 'btn main')])
}
function geminiInfo(u) {
  u.dialog('Gemini 自定义应用', [
    info('当前提及名', u.cfg.running.server.app_mention),
    getValue(u, ['server', 'app_mention']) !== u.cfg.running.server.app_mention &&
      info('草稿提及名', getValue(u, ['server', 'app_mention'])),
    steps(['在专用 Ego Lite 配置档中登录 Gemini，打开关联应用。', '添加自定义应用，粘贴专用 HTTPS 工具地址。确认域名、权限与操作清单后，由本人确认关联。',
      '在新会话输入 @ 核对应用名称。最后从上游发起一次只读委派，核实原始工具记录和回传结果。']),
    info('关联状态', linkage(u.data)),
    connectorCopy(u, () => geminiInfo(u)),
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
      const hosts = result.hosts.map(({ host, status, agent, pluginEnabled, needsMigration }) =>
        ({ host, status, agent, pluginEnabled, needsMigration }))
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
    if (!agent.enabled || agent.delegation === 'off') labels.push('服务端已关闭')
    else if (agent.pause_new) labels.push('已暂停新委派')
  }
  const item = snapshot?.available && snapshot.hosts.find(x => x.host === host)
  if (item?.status === 'absent') labels.push('客户端未安装')
  else if (item?.status === 'managed') {
    labels.push('客户端已安装')
    if (item.agent !== agent?.id) labels.push('关联其他 Agent')
    if (item.needsMigration) labels.push('待迁移')
    if (host === 'hermes') labels.push(item.pluginEnabled === true ? '插件已启用' :
      item.pluginEnabled === false ? '插件未启用' : '插件启用状态待核实')
  } else {
    labels.push('客户端未能确认')
    if (item?.status === 'conflict') labels.push('同名配置冲突')
    if (item?.status === 'invalid') labels.push('配置不可读')
  }
  if (agent?.policy_source === 'host') labels.push('继承上游权限', '委派设置为' +
    ({ manual: '手动', off: '关闭', auto: '自动' })[agent.delegation])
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
    unit(inherited ? 'Gemini Web 委派' : '委派方式', inherited ?
      '选择自动后，普通新任务都由 gemux 处理。命令、补答和接管沿用原流程。' : '自动委派仍需项目和全局允许。', select('宿主委派方式',
      [['off', '关闭'], ['manual', '手动'], ['auto', '自动']], read('delegation'), value => set('delegation', value))),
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
  return panel(div('between', el('h2', {}, '上游 Agent'), button('批量接入', () => batchHosts(u), 'plus', 'link')),
    '客户端安装状态按服务主机上的 gemux 文件核对。实际调用请在宿主会话中验证。',
    div('agent-list', rows.map(row => unit(row.name, hostSummary(row, snapshot),
      button(row.agent ? '管理' : '接入', () => manage(u, row), null, 'btn small' + (row.agent ? '' : ' tint'),
        { 'aria-label': row.name + (row.agent ? ' 管理' : ' 接入') }),
      symbol(row.glyph, row.tone)))),
    div('between connection-foot', span('sub', '服务端登记 ' + configured.length + ' 个 Agent' + checked),
      button('其他客户端', () => instructions(u, '其他客户端'), 'arrow', 'link')))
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
        info('Ego Lite', u.data.web ? '通道已连接' : egolite.launch === 'start' || bridge ? '已配置，待核实' : '未核实'),
        note('服务主机管理各宿主独立凭据。客户端安装与服务端设置分别预览和确认。')],
      () => [info('应用名称', server.app_mention), info('HTTPS 入口', domain(bridge?.public_origin || tunnel.public_url)),
        info('网页执行器', u.data.web && u.data.executor ? '通道可调度' : '尚未确认'),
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
    u.dialog('首次设置 · ' + labels[index], [
      div('wizard-progress', labels.map((_, i) => span(i <= index ? 'filled' : ''))),
      span('sub', start ? '批量调整服务端接入' : '第 ' + (index + 1) + ' 步，共 4 步'), content],
      [button(index === start ? '取消' : '上一步', index === start ? cancel : () => step(index - 1)), next])
  }
  step(pending?.index ?? start)
}
