import { el, div, span, button, round, field, note, pill, symbol, info, unit, drill,
  panel, group, segment, toggle, select, titleBar } from './ui.js'
import { clientRows, setup } from './connections.js'

const sections = [
  ['general', '常用设置', 'preferences', 'blue'],
  ['projects', '项目范围', 'folder', 'cyan'],
  ['model', '模型与执行', 'spark', 'violet'],
  ['audit', '验收与审计', 'shield', 'green'],
  ['browser', '浏览器与资源', 'screen', 'blue'],
  ['advanced', '高级设置', 'settings', 'neutral'],
]
export const delegation = [['off', '关闭'], ['manual', '手动'], ['auto', '自动']]
const audits = [['off', '关闭'], ['advisory', '建议'], ['required', '强制']]
const looks = [['system', '跟随系统'], ['light', '浅色'], ['dark', '深色']]
const models = [['neon', 'Neon'], ['auto', 'Auto'], ['carbon', 'Carbon'], ['hydrogen', 'Hydrogen']]
const modelName = (items, key) => items.find(item => item[0] === key)?.[1] || '—'
const inherited = ['delegation', 'review', 'gatekeeper.max_self_heal_retries', 'web.model']
const pathKey = path => JSON.stringify(path)
const at = (obj, path) => path.reduce((row, key) => row && Object.hasOwn(row, key) ? row[key] : undefined, obj)
const original = (u, path) => at(u.cfg.config, path)
const isDiscovered = (u, id) => u.cfg.autodiscovered.includes(id)
const agentPrefix = '@agent:'
const sessionPrefix = '@session:'
const sessionProject = row => row.inherited ? '工作树 ' + row.workspace.slice(5, 13) : row.workspace
const layerLabel = { session_preferences: '会话', upstream_agents: 'Agent', workspaces: '项目', egolite: '全局' }

function explicit(u, path) {
  const [type, id, ...rest] = path
  const key = rest.join('.')
  if (type === 'workspaces') return !!u.cfg.overrides[id]?.includes(key)
  if (type === 'session_preferences') return !!u.cfg.sessionOverrides[id]?.includes(key)
  if (type === 'upstream_agents' && key.startsWith('web.')) {
    return !!u.cfg.agentOverrides[u.cfg.config.upstream_agents[id].id]?.includes(key)
  }
  return original(u, path) != null
}

export function getValue(u, path) {
  const item = u.edits.get(pathKey(path))
  if (item) return item.value
  return original(u, path)
}

// A path stays an array. Project identifiers may contain dots and agent indexes are numeric.
export function edit(u, pairs) {
  for (const [path, value] of pairs) {
    const key = pathKey(path)
    const present = explicit(u, path)
    if ((present && JSON.stringify(original(u, path)) === JSON.stringify(value)) || (!present && value == null)) {
      u.edits.delete(key)
    } else {
      u.edits.set(key, { path, value })
    }
  }
}

function overridden(u, path) {
  const entry = u.edits.get(pathKey(path))
  return entry ? entry.value != null : explicit(u, path)
}

function target(u, scope = u.scope) {
  const { upstream_agents: agents, workspaces } = u.cfg.config
  const session = u.cfg.sessions?.find(row => sessionPrefix + row.id === scope)
  const index = agents.findIndex(agent => session ? agent.id === session.agent : agentPrefix + agent.id === scope)
  const agent = agents[index]
  const projects = agent ? getValue(u, ['upstream_agents', index, 'workspaces']) : []
  const host = agent?.policy_source === 'host'
  const preview = projects.includes(u.contextProject) ? u.contextProject : host ? undefined : projects[0]
  const project = session?.workspace ?? (agent ? preview : Object.hasOwn(workspaces, scope) ? scope : undefined)
  const ws = project && workspaces[project]
  const inherited = host && (!session ? !ws : session.inherited === true)
  const base = session ? ['session_preferences', session.id] : agent ? ['upstream_agents', index]
    : ws ? ['workspaces', project] : ['egolite']
  const kind = layerLabel[base[0]]
  return { kind, base, index, agent, projects, project, ws, session, host, inherited,
    locked: session ? !agent || (!ws && !inherited) : !agent && !!ws && isDiscovered(u, project),
    local: !!(session || agent || ws), model: [...base, 'web'] }
}

function webLayers(u, base) {
  const [type, id] = base
  const paths = [base]
  if (type === 'session_preferences' || type === 'upstream_agents') {
    const scope = type === 'session_preferences' ? sessionPrefix + id :
      agentPrefix + u.cfg.config.upstream_agents[id].id
    const { index, project, ws } = target(u, scope)
    if (type === 'session_preferences' && index >= 0) paths.push(['upstream_agents', index, 'web'])
    if (ws) paths.push(['workspaces', project, 'web'])
  }
  if (type !== 'egolite') paths.push(['egolite', 'web'])
  return paths
}

function resolveModel(u, layers, running = false) {
  for (const prefix of layers) {
    const path = [...prefix, 'model']
    const value = running ? at(u.cfg.running ?? u.cfg.config, path) : getValue(u, path)
    if (value != null) return value
  }
  return 'neon'
}

export function webOptions(u, base = ['egolite', 'web'], running = false) {
  return { mode: 'task', model: resolveModel(u, webLayers(u, base), running) }
}

function policy(u, scope, key) {
  const serverKey = key === 'gatekeeper.max_self_heal_retries' ? 'max_self_heal_retries' : key
  const global = ['server', serverKey]
  const project = ['workspaces', scope.project, ...key.split('.')]
  const agentDelegation = key === 'delegation' && scope.agent
  const path = agentDelegation ? ['upstream_agents', scope.index, key] : scope.ws ? project : global
  const editable = !scope.locked && !scope.session && (!scope.agent || agentDelegation)
  const local = scope.ws && isDiscovered(u, scope.project)
  const own = overridden(u, path)
  const read = getValue(u, path)
  const value = read ?? (key === 'delegation' ? 'manual' : getValue(u, global))
  if (!agentDelegation && scope.ws && !own && !local && key !== 'delegation') {
    return { path, value: getValue(u, global), label: '继承全局', editable }
  }
  const label = agentDelegation ? 'Agent 设置' : !scope.ws ? '全局默认' : local ? '发现模板' :
    own ? '当前项目' : '默认手动'
  return { path, value, label, editable }
}

function limits(u, scope, running = false) {
  const paths = [['server']]
  if (scope.ws) paths.push(['workspaces', scope.project])
  if (scope.agent) paths.push(['upstream_agents', scope.index])
  const read = path => running ? at(u.cfg.running ?? u.cfg.config, path) : getValue(u, path)
  const any = (key, value) => paths.some(path => read([...path, key]) === value)
  if (u.cfg.paused || any('pause_new', true)) return '已暂停新委派'
  if (any('enabled', false) || any('delegation', 'off')) return '已关闭'
  if (scope.session && !scope.inherited && (!scope.ws || !scope.agent || !scope.projects.includes(scope.project))) return '不在当前接入范围'
  if (scope.host) return read(['upstream_agents', scope.index, 'delegation']) === 'auto'
    ? '自动 · 普通新任务由 gemux 处理' : '手动'
  if (scope.agent && !scope.ws) return '尚未关联项目'
  if (paths.some(path => read([...path, 'delegation']) !== 'auto') || (scope.ws && !scope.ws.trusted)) return '手动'
  return '自动 · 仍需宿主提供有效触发'
}

export function modelLabel(options) {
  const model = modelName(models, options.model)
  // A saved task retains the mode and level it actually used.
  if (options.mode === 'chat') return 'Chat · ' + model + (options.thinking === 'high' ? ' High' : '')
  return options.mode === 'task' ? 'Task · ' + model : '未记录'
}
const formatValue = value => value == null ? '未设置' : Array.isArray(value)
  ? value.join('、') || '空列表' : typeof value === 'boolean' ? value ? '启用' : '关闭'
    : typeof value === 'object' ? JSON.stringify(value) : String(value)

export function configPreview(u, backup) {
  const { revision, config } = u.cfg
  const changes = Array.from(u.edits.values())
  if (backup && changes.length) {
    u.help('尚有未应用的修改', '请先预览并应用或放弃当前草稿，再恢复备份。')
    return
  }
  const discard = () => {
    u.edits.clear()
    u.applyToAll = false
    u.setup = null
    u.stale = false
    u.close()
    u.render()
    u.load(true)
  }
  const drop = button('放弃草稿', () => u.dialog('放弃本次修改？',
    note('所有尚未应用的修改将被丢弃，随后重新读取服务配置。'),
    [button('返回', () => configPreview(u)), button('放弃修改', discard, null, 'btn danger')]), null, 'link red-text')
  if (u.stale || !backup && !changes.length) {
    u.dialog('配置预览', [
      note(u.stale ? '配置已在其他位置变更，请重新读取后再编辑。' : '当前为已保存配置，凭据、账号和命令参数不会展示。'),
      u.stale ? el('pre', {}, JSON.stringify(changes, null, 2)) : runningValues(u),
      !u.stale && el('details', {}, el('summary', {}, '已保存的脱敏配置'), el('pre', {}, JSON.stringify(config, null, 2))),
    ], [changes.length > 0 && drop, button('关闭', u.close)], { wide: true })
    return
  }
  const body = backup ? { revision, id: backup.id } : { revision, changes }
  const request = preview => backup
    ? u.request('config/restore', { ...body, preview })
    : u.request('config/' + (preview ? 'preview' : 'apply'), body)
  const title = backup ? '恢复配置备份' : '预览配置'
  u.dialog(title, note('正在校验配置…'), [!backup && drop, button('返回', u.close)])
  u.run(async () => {
    const result = await request(true)
    const rows = result.changes.map(({ path, before, after, beforeExplicit, afterExplicit, restart }) =>
      div('diff', el('code', {}, fieldName(u, path)),
        div('old', '原值　' + formatValue(before) + (beforeExplicit === false ? '（默认或继承）' : '')),
        div('new', '新值　' + formatValue(after) + (afterExplicit === false ? '（默认或继承）' : '')),
        span('hint', effect(u, path, restart, after))))
    const apply = () => u.run(async () => {
      const fresh = await request(false)
      u.cfg = fresh
      u.setup = null
      u.diagnostics = null
      u.edits.clear()
      u.applyToAll = false
      u.stale = false
      u.close()
      u.render()
      u.notify(fresh.pendingRestart ? '已保存，部分设置需要重启服务。' : '配置已保存')
      await u.load(true)
    })
    u.dialog(title, [
      note(backup ? '确认后将恢复所选备份。' : '确认后写入 gemux.yaml。保存前会备份当前配置。'),
      result.pendingRestart && div('notice orange', '部分配置将在重启服务后生效。'),
      changes.some(({ path, value }) => ['enabled', 'delegation'].includes(path.at(-1)) && (value === false || value === 'off')) &&
        div('notice orange', '关闭接入或委派会收回相关权限，请核对在途任务。'),
      rows.length ? rows : note('没有需要应用的变更。'),
    ], [!backup && drop, button('返回', u.close), button(backup ? '确认恢复' : '应用配置',
      apply, 'check', 'btn main', { disabled: !rows.length })], { wide: true })
  })
}

function fieldName(u, path) {
  if (path[0] === 'workspaces') return ['项目', ...path.slice(1)].join(' · ')
  if (path[0] === 'session_preferences') {
    const session = u.cfg.sessions.find(row => row.id === path[1])
    return ['会话', session?.agent, session && sessionProject(session), path[1].slice(0, 12), ...path.slice(2)].filter(Boolean).join(' · ')
  }
  if (path[0] === 'upstream_agents') {
    return ['Agent', u.cfg.config.upstream_agents[path[1]]?.id, ...path.slice(2)].join(' · ')
  }
  return path.join('.')
}

function effect(u, path, restart, after) {
  if (restart) return '重启服务后读取'
  if (path[0] === 'server' && path[1] === 'default_delegation') return '仅设定新接入 Agent 的默认值。已有 Agent 的变更会逐项列出。'
  if (path.includes('web')) return '新委派使用此模型，现有任务不受影响'
  if (path[0] === 'upstream_agents' && path[2] === 'delegation' &&
      u.cfg.config.upstream_agents[path[1]]?.policy_source === 'host') {
    if (after === 'auto') return '已加载新版适配器的 Agent 将自动委派普通文本任务。命令、补答和接管除外。'
    if (after === 'manual') return '后续任务用 /gemux 手动委派。'
  }
  if (['appearance', 'notify'].includes(path.at(-1))) return '控制台重新读取后生效'
  if (path.at(-1) === 'pause_new') return '限制新委派，保留在途任务'
  return '保存后重新载入，实际执行仍受当前宿主和项目条件限制'
}

function runningValues(u) {
  const { running = u.cfg.config, pendingPaths = [], configPath } = u.cfg
  const scope = target(u)
  const ws = scope.project && running.workspaces[scope.project]
  const model = webOptions(u, scope.model, true)
  const live = browserResources(u)
  return [
    el('h3', {}, '当前运行配置 · ' + scope.kind),
    info('配置文件', configPath || 'gemux.yaml'),
    scope.local ? info('委派方式', limits(u, scope, true)) : info('新接入默认', modelName(delegation, running.server.default_delegation)),
    info('开发模型偏好', modelLabel(model)),
    info('独立审计', modelName(audits, ws?.review ?? running.server.review)),
    info('最多自修', (ws?.gatekeeper.max_self_heal_retries ?? running.server.max_self_heal_retries) + ' 次'),
    info('业务页上限', running.egolite.max_tabs ?? '自动'), info('并发上限', running.egolite.max_concurrency ?? '自动'),
    live.tabs != null && info('当前宿主业务页上限', live.tabs),
    live.concurrency != null && info('当前调度并发上限', live.concurrency),
    info('等待重启', u.cfg.pendingRestart ? '是' : '无'),
    pendingPaths.map(path => div('diff', el('code', {}, fieldName(u, path)),
      div('old', '运行中　' + formatValue(at(running, path))),
      div('new', '已保存　' + formatValue(at(u.cfg.config, path))))),
    note('此处显示进程已加载的配置。网页模型、宿主状态与任务结果须分别核实。'),
  ]
}

export function modelPicker(u, base, { disabled = false, refresh } = {}) {
  const path = [...base, 'model']
  const global = base[0] === 'egolite'
  const current = getValue(u, path) ?? (global ? 'neon' : '')
  const inheritedModel = resolveModel(u, webLayers(u, base).slice(1))
  const inherit = refresh ? '继承项目或全局' : '继承 · ' + modelName(models, inheritedModel)
  const options = global ? models : [['', inherit], ...models]
  const hint = disabled ? '沿用已配置的模型' : '新委派生效。所选模型不可用时停止发送。'
  return unit(span('row', '开发模型', pill('Task', 'blue')), hint,
    select('开发模型', options, current, value => {
      u.edit([[path, value || null]])
      refresh?.()
    }, disabled))
}

function scopePicker(u) {
  const { upstream_agents, workspaces } = u.cfg.config
  const options = [
    ['', '全局'],
    ...Object.keys(workspaces).map(id => [id, '项目 · ' + id]),
    ...upstream_agents.map(({ id }) => [agentPrefix + id, 'Agent · ' + id]),
    ...(u.cfg.sessions || []).map(row => [sessionPrefix + row.id,
      ['会话', row.agent, sessionProject(row), row.id.slice(0, 12), row.archived ? '已归档' : ''].filter(Boolean).join(' · ')]),
  ]
  const available = options.some(([key]) => key === u.scope)
  if (!available) options.unshift([u.scope, '原范围已不可用'])
  const scope = target(u)
  const restore = () => {
    const keys = scope.agent || scope.session ? ['web.model'] : inherited
    const changes = keys.map(key => [...scope.base, ...key.split('.')])
      .filter(path => overridden(u, path)).map(path => [path, null])
    if (!changes.length) return u.notify('当前没有可移除的偏好覆盖。')
    u.edit(changes)
  }
  return div('between scope',
    div('row', span('sub', '设置范围'), select('设置范围', options, u.scope,
      id => { u.scope = id; u.contextProject = null; u.render() }),
    scope.agent && !scope.session && scope.projects.length > 0 && [
      span('sub', '预览项目'), select('预览项目', [
        ...(scope.host ? [['', '未登记的工作树']] : []), ...scope.projects.map(id => [id, id]),
      ], scope.project ?? '',
        id => { u.contextProject = id; u.render() })]),
    !available ? pill('只读', 'orange') : scope.locked ? pill(scope.session ? '关联已失效 · 只读' : '自动发现 · 只读') :
      scope.local && button('恢复继承', restore, 'undo', 'link'))
}

// The checkbox scopes a subsequent choice, including a click on the current default.
export function delegationChanges(u, value, all = false) {
  const changes = [[['server', 'default_delegation'], value]]
  if (all) u.cfg.config.upstream_agents.forEach((_, index) =>
    changes.push([['upstream_agents', index, 'delegation'], value]))
  return changes
}

function globalDelegation(u) {
  const defaults = getValue(u, ['server', 'default_delegation'])
  const hint = () => u.applyToAll ? '选择模式后会同时更新默认值和全部已登记 Agent 的委派方式。' :
    '仅对新接入的 Agent 生效。已有 Agent 保持各自的委派方式。'
  const help = el('p', { class: 'note', 'aria-live': 'polite' }, hint())
  const checkbox = el('label', { class: 'delegation-all' },
    el('input', { type: 'checkbox', checked: !!u.applyToAll, onchange: event => {
      u.applyToAll = event.target.checked
      help.textContent = hint()
    } }), '应用到全部')
  return [
    unit('全局委派方式', '新接入 Agent 的默认值', div('delegation-options',
      segment('全局委派方式', delegation, defaults, value => u.edit(delegationChanges(u, value, u.applyToAll))), checkbox)),
    help,
    getValue(u, ['server', 'delegation']) === 'off' &&
      div('notice orange', '旧版配置已关闭全部委派。更改默认值或 Agent 选项不会解除此限制。请核对 server.delegation。'),
    unit('暂停所有新委派', '保留各 Agent 的委派方式，不中断已有任务。', toggle('暂停所有新委派',
      getValue(u, ['server', 'pause_new']), value => u.edit([[['server', 'pause_new'], value]]))),
  ]
}

function agentDelegationSummary(u) {
  const rows = clientRows(u.cfg.config.upstream_agents).filter(row => row.agent)
  return panel(div('between', el('h2', {}, 'Agent 委派方式'),
    button('前往连接管理', () => u.navigate('connect'), 'right', 'link')),
    '显示配置值，实际委派仍受启用状态、项目权限和客户端能力限制。',
    rows.length ? rows.map(({ name, index, entry, glyph, tone }) => {
      const read = key => getValue(u, ['upstream_agents', index, key])
      const mode = read('delegation')
      const server = key => getValue(u, ['server', key])
      const hint = !read('enabled') || !server('enabled') ? '未启用' :
        read('pause_new') || server('pause_new') ? '已暂停' :
        server('delegation') === 'off' ? '旧版配置已关闭全部委派' :
        mode === 'auto' && server('delegation') === 'manual' && read('policy_source') !== 'host' ?
          '旧版全局策略限制为手动' : entry
      return unit(name, hint,
        pill(modelName(delegation, mode), mode === 'auto' ? 'blue' : mode === 'manual' ? 'violet' : 'neutral'),
        symbol(glyph, tone))
    }) : note('暂无已登记的 Agent。'))
}

function preferences(u, section) {
  const picker = scopePicker(u)
  const scope = target(u)
  if (u.scope && !scope.local) {
    return group(picker, panel('请重新选择设置范围', '原项目、Agent 或会话已不在最新记录中。'))
  }
  const selection = policy(u, scope, 'delegation')
  const audit = policy(u, scope, 'review')
  const method = scope.session || scope.agent ?
    drill('委派方式', '到连接页单独调整 Agent', limits(u, scope), () => u.navigate('connect')) :
    scope.ws ? unit('项目委派限制', selection.label + ' · 仍受项目受信状态和 Agent 权限限制。',
      segment('项目委派限制', delegation, selection.value, value => u.edit([[selection.path, value]]), !selection.editable)) :
    section === 'general' ? globalDelegation(u) : null
  const modelUnit = modelPicker(u, scope.model, { disabled: scope.locked })
  const review = unit('独立审计', audit.label + ' · 与固定验收分开',
    segment('独立审计', audits, audit.value, value => u.edit([[audit.path, value]]), !audit.editable))
  const effective = limits(u, scope)
  const explanation = scope.local && div('notice ' + (/^(手动|自动)/.test(effective) ? 'blue' : 'orange'),
    '合并配置后 · ' + effective + (scope.inherited ? '。继承当前工作树权限，审计与自修次数沿用全局设置。' :
      scope.agent || scope.session ? '。审计和验收沿用项目设置。' : '。上游还可进一步限制委派。'))
  if (section === 'model') return group(picker, explanation, panel('模型与执行', '',
    method, modelUnit,
    drill('模型优先级', '未指定模型时默认使用 Neon。', '查看', () => u.help('模型优先级', '按下列顺序采用首个已设置的模型。Auto 由平台选取模型。',
      [['1　本次任务', '由上游指定'], ['2　会话', '当前会话'], ['3　Agent', '上游偏好'], ['4　项目', '工作树偏好'], ['5　全局', '默认偏好']]))))
  if (section === 'audit') {
    const retries = policy(u, scope, 'gatekeeper.max_self_heal_retries')
    const count = retries.value
    const step = delta => u.edit([[retries.path, count + delta]])
    return group(picker, explanation, panel('验收与审计', '正式写入前检查验收条件。必跑检查全部通过后才能交付本次变更。',
      review, unit('最多自修次数', retries.label + ' · 首次验收后允许额外修复的次数',
        div('stepper', round('减少一次', () => step(-1), 'minus', { disabled: !retries.editable || count <= 0 }),
          el('b', {}, count), round('增加一次', () => step(1), 'plus', { disabled: !retries.editable || count >= 3 }))),
      scope.inherited ? info('固定验收', '写入时检查变更完整性，业务测试另行核实。') :
        drill('固定验收', '按项目批准的检查和依赖顺序执行。', '查看预设', () => checkPresets(u)),
      drill('验收失败时', '仅对明确可修的代码问题进行自修。', '原任务内',
        () => u.help('原任务内自修', '交接不会重置修复次数。权限、依赖和现场故障交还原调用方处理。',
          [['首次验收', '1 次'], ['最多自修', count + ' 次'], ['总验收上限', (count + 1) + ' 次']]))))
  }
  const infoPanel = scope.session ? panel('会话偏好', '仅覆盖本会话的网页模型。恢复继承不会更改上游授权。',
    info('Agent', scope.session.agent), info('项目', sessionProject(scope.session)),
    info('最近活动', new Date(scope.session.updated_at).toLocaleString('zh-CN')),
    info('归档', scope.session.archived == null ? '未记录' : scope.session.archived ? '是' : '否'))
    : scope.agent ? panel('Agent 接入', scope.host ?
      '未登记的 Git 工作树直接继承上游会话权限。已登记项目沿用已有规则和关联范围。' :
      '在连接页调整委派方式。恢复继承仅清除模型覆盖。',
      access(u, scope.base), scope.host ? info('已关联的登记项目', scope.projects.join('、') || '无') :
        info('关联项目', scope.projects.join('、') || '尚未关联'))
    : scope.ws ? panel('项目范围', '委派仍须符合上游和全局限制。',
      access(u, scope.base, scope.locked), info('项目目录', scope.ws.root),
      scope.ws.extra_read_root_count > 0 && note('额外只读根目录只对模拟宿主有效。原生宿主限定在实际工作树内。'),
      info('已配置模式', scope.ws.modes.join(' · '))) : localPreferences(u)
  return group(picker, explanation, panel('委派偏好', '', method, modelUnit, review), !scope.local && agentDelegationSummary(u), infoPanel)
}

function access(u, base, locked = false) {
  return [
    unit('启用委派', '关闭后保留接入配置。', toggle('启用委派', getValue(u, [...base, 'enabled']),
      value => u.edit([[[...base, 'enabled'], value]]), locked)),
    unit('暂停新委派', '不会中断正在执行的任务。', toggle('暂停新委派', getValue(u, [...base, 'pause_new']),
      value => u.edit([[[...base, 'pause_new'], value]]), locked)),
  ]
}

function localPreferences(u) {
  const startup = u.data.autostart
  const toggleStartup = enabled => u.dialog('登录后自动启动',
    note('此操作会立即' + (enabled ? '启用' : '关闭') + '当前用户的服务自启动。正在运行的任务不受影响。'),
    [button('取消', u.close), button('确认', () => u.run(async () => {
      const result = await u.request('autostart', { enabled })
      u.data.autostart = result.enabled
      u.close()
      u.render()
      u.notify(result.enabled ? '已启用自动启动' : '已关闭自动启动')
    }), null, 'btn main')])
  return panel('本机偏好', '',
    unit('登录后自动启动', startup == null ? '当前宿主未提供用户服务管理。' : '仅启动本机 gemux 服务。',
      toggle('登录后自动启动', startup, toggleStartup, startup == null)),
    unit('重要通知', '仅在此页提醒需要人工处理或执行受阻的委派。',
      toggle('重要通知', getValue(u, ['server', 'notify']), value => u.edit([[['server', 'notify'], value]]))),
    unit('外观', '选择控制台的默认显示方式。',
      segment('外观', looks, getValue(u, ['server', 'appearance']), value => u.edit([[['server', 'appearance'], value]]))))
}

function checkPresets(u) {
  const options = Object.keys(u.cfg.config.workspaces)
  let id = target(u).project || options[0]
  function show() {
    const ws = u.cfg.config.workspaces[id]
    if (!ws) return u.help('固定验收', '尚无已登记项目的验收预设。继承上游权限的工作树写入时会检查变更完整性。', [])
    const path = ['workspaces', id, 'gatekeeper', 'verify_presets']
    const selected = new Set(getValue(u, path))
    const editable = !isDiscovered(u, id) && ws.gatekeeper.enabled
    const choices = Object.entries(ws.presets).filter(([, p]) => p.usage.includes('verify'))
    // Preserve configured order. Enabling a required dependency adds it before its consumer.
    const checks = new Map()
    const append = (key, trail = new Set()) => {
      if (trail.has(key)) return
      trail.add(key)
      for (const dep of ws.presets[key]?.depends_on ?? []) append(dep, trail)
      selected.add(key)
      if (checks.has(key)) checks.get(key).checked = true
    }
    const items = choices.map(([key, preset]) => {
      const box = el('input', { type: 'checkbox', checked: selected.has(key), disabled: !editable,
        onchange: event => {
          if (event.target.checked) append(key)
          else selected.delete(key)
        } })
      checks.set(key, box)
      return el('label', { class: 'check-row' }, box, div('grow', el('strong', {}, key),
        span('hint', [preset.kind, preset.timeout_sec + ' 秒', preset.min_tests && '至少 ' + preset.min_tests + ' 项测试',
          preset.warnings_as_errors && '警告视为失败',
          preset.depends_on?.length && '依赖 ' + preset.depends_on.join('、')].filter(Boolean).join(' · '))))
    })
    u.dialog('固定验收预设', [
      select('验收项目', options.map(key => [key, key]), id, key => { id = key; show() }),
      note(editable ? '只能选择已批准的检查，依赖项先执行。勾选顺序即执行顺序。实际执行仍需匹配的宿主检查方。' : '此项目未启用固定验收或由发现模板管理。'),
      ws.gatekeeper.upstream_presets?.length > 0 && info('原 Agent 另需验收', ws.gatekeeper.upstream_presets.join('、')),
      items.length ? items : note('当前项目没有已批准的验收预设。'),
    ], [button('关闭', u.close), editable && items.length > 0 && button('加入草稿', () => {
      if ([...selected].some(key => ws.presets[key]?.depends_on?.some(dep => !selected.has(dep)))) {
        const message = document.querySelector('#dialog-error')
        message.hidden = false
        message.textContent = '请保留已选预设所需的依赖项。'
        return
      }
      const ordered = Array.from(selected)
      selected.clear()
      ordered.forEach(key => append(key))
      u.close()
      u.edit([[path, [...selected]]])
    }, null, 'btn main')])
  }
  show()
}

function editList(u, key, title, hint) {
  const path = ['discovery', key]
  const input = el('textarea', { rows: 6, spellcheck: 'false', autofocus: true }, getValue(u, path).join('\n'))
  u.dialog(title, [field('每行一项', input, hint)], [
    button('取消', u.close), button('加入草稿', () => {
      const values = Array.from(new Set(input.value.split('\n').map(v => v.trim()).filter(Boolean)))
      u.close()
      u.edit([[path, values]])
    }, null, 'btn main'),
  ])
}

function projects(u) {
  const { workspaces } = u.cfg.config
  const hasHost = u.cfg.config.upstream_agents.some(a => a.policy_source === 'host')
  const options = [
    ['trusted_roots', '项目父目录', '仅在已有受信根目录中调整。新的权限边界需由服务主机批准。', 'folder', 'blue'],
    ['monorepo_globs', '自动发现规则', '按相对目录模式发现新项目，留空则关闭发现。', 'search', 'cyan'],
    ['exclude', '排除目录', '排除规则优先于发现规则。', 'shield', 'neutral'],
  ]
  const names = Object.keys(workspaces)
  const list = names.map((name, i) => {
    const ws = workspaces[name]
    const pending = [...u.edits.values()].some(({ path }) => path[0] === 'workspaces' && path[1] === name)
    const status = isDiscovered(u, name) ? '自动发现' : pending ? '草稿' : !ws.enabled ? '已关闭' :
      inherited.some(key => u.cfg.overrides[name]?.includes(key)) ? '有例外' : '继承全局'
    return drill(name, ws.root, status, () => { u.scope = name; u.navigate('settings', 'general') },
      symbol('git', ['blue', 'violet', 'orange', 'green'][i % 4]))
  })
  const fresh = u.cfg.candidates.filter(row => !row.id && !names.some(name => workspaces[name].root === row.root))
  const drafts = [...u.edits.values()].filter(change => change.path.length === 2 && change.path[0] === 'workspaces')
  function register(row) {
    const fieldName = el('input', { type: 'text', autofocus: true, maxlength: 128, required: true,
      value: row.root.split('/').pop().replace(/[^A-Za-z0-9.-]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 128) })
    u.dialog('登记只读项目', [
      info('已发现的目录', row.root), field('项目名称', fieldName, '使用英文字母、数字、点、短横线和下划线。请用字母或数字开头。'),
      note('应用后，在接入页为对应的 Agent 选择这个项目。不会自动授权写入或执行项目脚本。'),
    ], [button('取消', u.close), button('加入草稿', () => {
      const key = fieldName.value
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(key) || key in workspaces ||
        drafts.some(change => change.path[1] === key)) {
        const line = document.querySelector('#dialog-error')
        line.hidden = false
        line.textContent = '名称无效或已登记，请更换项目名称。'
        return
      }
      u.close()
      u.edit([[['workspaces', key], row.root]])
    }, null, 'btn main')])
  }
  const rescan = () => {
    if (u.edits.size) return u.notify('请先处理当前草稿，再刷新已保存的发现范围。')
    u.run(async () => {
      u.cfg = await u.request('config/rescan', {})
      u.render()
      u.notify('已重新扫描当前项目范围。')
    })
  }
  return group(panel(div('between', el('h2', {}, '项目范围'), button('重新扫描', rescan, 'refresh', 'link')),
    hasHost ? '继承上游权限的 Agent 可使用当前 Git 工作树，无需逐个登记。这里管理已登记项目和发现规则。' :
      '仅在已确认的目录内按需发现项目。',
    options.map(([key, title, hint, glyph, color]) => drill(title, hint,
      getValue(u, ['discovery', key]).length + ' 项', () => editList(u, key, title, hint), symbol(glyph, color))),
    list.length ? list : note(hasHost ? '暂无单独登记的项目。' : '尚未登记项目。请在主机的 gemux.yaml 中明确允许的工作树。')),
    fresh.length > 0 && panel('发现的项目', '发现目录不会自动批准项目脚本。',
      fresh.map(row => {
        const draft = drafts.find(change => change.value === row.root)
        return unit(draft?.path[1] || row.toolchain || '待登记', row.root, row.ambiguous ? pill('模板冲突', 'orange')
          : draft ? button('移除草稿', () => u.edit([[draft.path, null]]), null, 'link')
            : button('只读登记', () => register(row), 'plus', 'btn tint'))
      })),
    note('上游适配器负责核实实际工作目录。长期会话按工作树和分叉分别绑定。'))
}

// A saved ceiling can be higher than the currently paired host supports.
export function browserResources({ cfg, data }) {
  const running = cfg.running ?? cfg.config
  return {
    builtIn: !cfg.config.bridge && cfg.config.egolite.launch === 'start',
    tabs: data?.hostTabLimit == null ? undefined : Math.min(data.hostTabLimit, running.egolite.max_tabs ?? Infinity),
    concurrency: running.bridge && data?.web === false ? undefined : data?.concurrency,
  }
}

function browser(u) {
  const path = key => ['egolite', key]
  const read = key => getValue(u, path(key))
  const live = browserResources(u)
  const status = (key, text) => {
    const running = u.cfg.running?.egolite?.[key]
    if (u.edits.has(pathKey(path(key)))) return '草稿 · ' + text
    if ((u.cfg.pendingPaths || []).some(p => pathKey(p) === pathKey(path(key)))) {
      return '待重启，运行中为 ' + (running == null ? '自动' : formatValue(running)) + ' · ' + text
    }
    return text
  }
  const change = (key, value) => u.edit([[path(key), value]])
  function limit(key, label, options) {
    const current = read(key)
    const choices = Array.from(new Set([...options, ...(current ? [current] : [])])).sort((a, b) => a - b)
    return select(label, [['', '自动'], ...choices.map(n => [String(n), n])], current ?? '', input => {
      const next = input === '' ? null : Number(input)
      const tabs = key === 'max_tabs' ? next : read('max_tabs')
      const concurrent = key === 'max_concurrency' ? next : read('max_concurrency')
      if (tabs && concurrent && tabs < concurrent) {
        u.notify('并发任务上限不能大于业务标签上限。')
        u.render()
        return
      }
      change(key, next)
    })
  }
  const active = (limit, fallback) => limit == null ? fallback : '当前生效上限 ' + limit + ' · ' + fallback
  const hostHint = u.cfg.config.bridge ? '由独立宿主管理' : '未启用内置驱动'
  return group(panel('浏览器与资源', '一个受管实例，每条业务会话使用自己的页面。',
    unit('后台运行', live.builtIn ? status('quiet', '正常执行不切换到前台。') : hostHint,
      toggle('后台运行', read('quiet'), next => change('quiet', next), !live.builtIn)),
    unit('浏览器实例', live.builtIn ? status('lifecycle', '保留登录，按实际任务动态调节。') : hostHint, select('浏览器驻留',
      [['adaptive', '自适应'], ['resident', '常驻'], ['demand', '按需']], read('lifecycle'), value => change('lifecycle', value), !live.builtIn)),
    unit('业务标签上限', status('max_tabs', active(live.tabs, '资源紧张时只释放可恢复的空闲页面。')), limit('max_tabs', '标签上限', [1, 2, 4, 6, 8, 12])),
    unit('并发任务上限', status('max_concurrency', active(live.concurrency, '同一棵工作树同时只允许一个受管写入者。')), limit('max_concurrency', '并发上限', [1, 2, 4, 6, 8])),
    drill('上游归档后', '在途操作结束后关闭页面，保留对话绑定。', '按需恢复', () =>
      u.help('会话归档与恢复', '收到上游归档事件后，等待在途操作完成。取消归档后，直到再次委派才打开页面。',
        [['原对话存在', '核对账号和工作树后续用'], ['确认对话已删除', '从上游上下文重新绑定'], ['登录失效', '本人登录后恢复']]))),
    note(live.builtIn ? '内置驱动已启用，实例状态请在接入页核对。'
      : '后台运行和浏览器驻留只适用于内置驱动。独立宿主上报的容量也会限制调度。'))
}

function valueEditor(u, title, hint, path, options) {
  const input = el('input', { autofocus: true, required: true, ...options, value: getValue(u, path) })
  const save = () => {
    if (!input.reportValidity()) return
    u.close()
    u.edit([[path, options.type === 'number' ? input.valueAsNumber : input.value.trim()]])
  }
  u.dialog(title, field(title, input, hint), [button('取消', u.close), button('加入草稿', save, null, 'btn main')])
}
export function appMention(u) {
  valueEditor(u, '自定义应用名称', '以 @ 开头，随后可用 1–64 个英文字母、数字、点、下划线或短横线。名称中间可用单个空格。请与 Gemini 中的名称一致。',
    ['server', 'app_mention'], { type: 'text', maxlength: 65, pattern: '@[a-zA-Z0-9_.\\-]+(?: [a-zA-Z0-9_.\\-]+)*' })
}
function budgets(u) {
  const ids = Object.keys(u.cfg.config.workspaces)
  if (!ids.length) return u.help('运行预算', '暂无单独登记的项目可调整预算。')
  const scope = target(u)
  let id = scope.ws ? scope.project : ids[0]
  const show = () => {
    const fields = [['turn_timeout_sec', '执行期限（秒）'], ['snapshot_retention', '保留的已完成轮次']]
    const locked = isDiscovered(u, id)
    const inputs = fields.map(([key]) => el('input', { type: 'number', min: 1, step: 1, required: true,
      disabled: locked, value: getValue(u, ['workspaces', id, key]) }))
    u.dialog('运行预算', [
      select('预算项目', ids.map(name => [name, name]), id, key => { id = key; show() }),
      fields.map(([, name], i) => field(name, inputs[i])),
      note('排队没有独立倒计时。读取响应默认上限 96 KiB。命令输出保留头 4 KiB 和尾 12 KiB。'),
    ], [button('关闭', u.close), !locked && button('加入草稿', () => {
      if (!inputs.every(input => input.reportValidity())) return
      u.close()
      u.edit(fields.map(([key], i) => [['workspaces', id, key], inputs[i].valueAsNumber]))
    }, null, 'btn main')])
  }
  show()
}
function advanced(u) {
  const s = u.cfg.config.server
  const lan = u.cfg.config.console
  const backups = () => u.dialog('恢复备份',
    u.cfg.backups.length ? [note('选择备份后先预览差异。恢复不会覆盖本机专有的凭据和可执行文件配置。'),
      u.cfg.backups.map(item => drill(new Date(item.time).toLocaleString('zh-CN'), '配置备份', '预览',
        () => configPreview(u, item), symbol('undo')))] : note('还没有可用备份。应用修改后会自动保留一份。'),
    [button('关闭', u.close)])
  const port = getValue(u, ['server', 'public_port'])
  return group(panel('高级设置', '运行与协议参数集中管理。',
    drill('配置文件', '唯一静态配置源', 'gemux.yaml', u.preview, symbol('config')),
    drill('服务与端口', '北向仅限本机，地址改动需要重启。', '查看', () => {
      u.dialog('服务与端口', [info('上游 MCP', s.control_host + ':' + s.control_port),
        drill('南向 MCP 端口', s.public_host, String(port), () =>
          valueEditor(u, '南向 MCP 端口', '变更后请同步调整 HTTPS 入口。不能与管理端口冲突。',
            ['server', 'public_port'], { type: 'number', min: 1, max: 65535, step: 1 })),
        lan && [info('内网只读', lan.bind + ':' + lan.port), info('内网 HTTPS 管理', (lan.host || lan.bind) + ':' + lan.tls_port)],
        info('浏览器调试端口', '不监听，旧版 cdp_port 为兼容保留'), note('工具入口仅接受南向工具路径，管理与调试接口保持独立。')],
      [button('关闭', u.close)])
    }, symbol('screen', 'cyan')),
    drill('运行预算', '执行时限、输出限制、快照保留', '查看', () => budgets(u), symbol('clock', 'violet')),
    drill('初始化向导', '逐项核对主机、Gemini、Agent 和项目范围。', '打开', () => setup(u), symbol('wand', 'orange')),
    drill('恢复备份', '按时间选择已保存的配置版本。', u.cfg.backups.length + ' 份', backups, symbol('undo', 'neutral'))),
    panel('服务控制', '权限收回立即生效，放宽权限仅适用于新任务。', access(u, ['server'])))
}

export function settings(u) {
  const content = { projects, browser, advanced }
  const [key] = sections.find(item => item[0] === u.section) || sections[0]
  const body = Object.hasOwn(content, key) ? content[key](u) : preferences(u, key)
  return [titleBar('设置', button('修改密码', u.changePassword, 'lock'),
    button('预览配置', u.preview, 'config', u.edits.size ? 'btn main' : 'btn')),
    div('settings-grid', el('nav', { class: 'card rail', 'aria-label': '设置分组' },
      sections.map(([id, name, glyph, tone]) =>
        button([symbol(glyph, tone), name], () => u.navigate('settings', id), '', 'rail-item',
          { 'aria-current': id === key ? 'page' : null }))), body)]
}
