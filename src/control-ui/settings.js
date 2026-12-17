import { t, languagePicker } from './i18n.js'
import { el, div, span, button, round, field, note, pill, symbol, info, unit, drill,
  panel, group, segment, toggle, select, titleBar } from './ui.js'
import { clientRows, setup } from './connections.js'

const sections = [
  ['general', t('常用设置', 'General'), 'preferences', 'blue'],
  ['projects', t('项目范围', 'Projects'), 'folder', 'cyan'],
  ['model', t('模型与执行', 'Model & execution'), 'spark', 'violet'],
  ['audit', t('验收与审计', 'Checks & review'), 'shield', 'green'],
  ['browser', t('浏览器与资源', 'Browser & resources'), 'screen', 'blue'],
  ['advanced', t('高级设置', 'Advanced'), 'settings', 'neutral'],
]
export const delegation = [['off', t('关闭', 'Off')], ['manual', t('手动', 'Manual')], ['auto', t('自动', 'Auto')]]
const audits = [['off', t('关闭', 'Off')], ['advisory', t('建议', 'Advisory')], ['required', t('强制', 'Required')]]
const looks = [['system', t('跟随系统', 'System')], ['light', t('浅色', 'Light')], ['dark', t('深色', 'Dark')]]
const models = [['neon', 'Neon'], ['auto', 'Auto'], ['carbon', 'Carbon'], ['hydrogen', 'Hydrogen']]
const modelName = (items, key) => items.find(item => item[0] === key)?.[1] || '—'
const inherited = ['delegation', 'review', 'gatekeeper.max_self_heal_retries', 'web.model']
const pathKey = path => JSON.stringify(path)
const at = (obj, path) => path.reduce((row, key) => row && Object.hasOwn(row, key) ? row[key] : undefined, obj)
const original = (u, path) => at(u.cfg.config, path)
const isDiscovered = (u, id) => u.cfg.autodiscovered.includes(id)
const agentPrefix = '@agent:'
const sessionPrefix = '@session:'
const sessionProject = row => row.inherited ? t('工作树 ', 'Worktree ') + row.workspace.slice(5, 13) : row.workspace
const layerLabel = { session_preferences: t('会话', 'Session'), upstream_agents: 'Agent', workspaces: t('项目', 'Project'), egolite: t('全局', 'Global') }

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
    return { path, value: getValue(u, global), label: t('继承全局', 'Global default'), editable }
  }
  const label = agentDelegation ? t('Agent 设置', 'Agent settings') : !scope.ws ? t('全局默认', 'Global default') : local ? t('发现模板', 'Discovery template') :
    own ? t('当前项目', 'Current project') : t('默认手动', 'Manual by default')
  return { path, value, label, editable }
}

function limits(u, scope, running = false) {
  const paths = [['server']]
  if (scope.ws) paths.push(['workspaces', scope.project])
  if (scope.agent) paths.push(['upstream_agents', scope.index])
  const read = path => running ? at(u.cfg.running ?? u.cfg.config, path) : getValue(u, path)
  const any = (key, value) => paths.some(path => read([...path, key]) === value)
  if (u.cfg.paused || any('pause_new', true)) return t('已暂停新委派', 'New delegations paused')
  if (any('enabled', false) || any('delegation', 'off')) return t('已关闭', 'Disabled')
  if (scope.session && !scope.inherited && (!scope.ws || !scope.agent || !scope.projects.includes(scope.project))) return t('不在当前接入范围', 'Outside the current scope')
  if (scope.host) return read(['upstream_agents', scope.index, 'delegation']) === 'auto'
    ? t('自动 · 普通新任务由 gemux 处理', 'Auto · gemux handles ordinary new tasks') : t('手动', 'Manual')
  if (scope.agent && !scope.ws) return t('尚未关联项目', 'No linked project')
  if (paths.some(path => read([...path, 'delegation']) !== 'auto') || (scope.ws && !scope.ws.trusted)) return t('手动', 'Manual')
  return t('自动 · 仍需宿主提供有效触发', 'Auto · requires a valid host trigger')
}

export function modelLabel(options) {
  const model = modelName(models, options.model)
  // A saved task retains the mode and level it actually used.
  if (options.mode === 'chat') return 'Chat · ' + model + (options.thinking === 'high' ? ' High' : '')
  return options.mode === 'task' ? 'Task · ' + model : t('未记录', 'Not recorded')
}
const formatValue = value => value == null ? t('未设置', 'Unset') : Array.isArray(value)
  ? value.join(t('、', ', ')) || t('空列表', 'Empty list') : typeof value === 'boolean' ? value ? t('启用', 'Enabled') : t('关闭', 'Off')
    : typeof value === 'object' ? JSON.stringify(value) : String(value)

export function configPreview(u, backup) {
  const { revision, config } = u.cfg
  const changes = Array.from(u.edits.values())
  if (backup && changes.length) {
    u.help(t('尚有未应用的修改', 'Unapplied changes'), t('请先预览并应用或放弃当前草稿，再恢复备份。', 'Preview and apply or discard your draft before restoring a backup.'))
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
  const drop = button(t('放弃草稿', 'Discard draft'), () => u.dialog(t('放弃本次修改？', 'Discard your changes?'),
    note(t('所有尚未应用的修改将被丢弃，随后重新读取服务配置。', 'All unapplied changes will be lost and the service configuration will reload.')),
    [button(t('返回', 'Back'), () => configPreview(u)), button(t('放弃修改', 'Discard changes'), discard, null, 'btn danger')]), null, 'link red-text')
  if (u.stale || !backup && !changes.length) {
    u.dialog(t('配置预览', 'Configuration preview'), [
      note(u.stale ? t('配置已在其他位置变更，请重新读取后再编辑。', 'The configuration changed elsewhere. Reload it before editing.') : t('当前为已保存配置，凭据、账号和命令参数不会展示。', 'Saved configuration with credentials, accounts and command arguments hidden.')),
      u.stale ? el('pre', {}, JSON.stringify(changes, null, 2)) : runningValues(u),
      !u.stale && el('details', {}, el('summary', {}, t('已保存的脱敏配置', 'Redacted configuration')), el('pre', {}, JSON.stringify(config, null, 2))),
    ], [changes.length > 0 && drop, button(t('关闭', 'Close'), u.close)], { wide: true })
    return
  }
  const body = backup ? { revision, id: backup.id } : { revision, changes }
  const request = preview => backup
    ? u.request('config/restore', { ...body, preview })
    : u.request('config/' + (preview ? 'preview' : 'apply'), body)
  const title = backup ? t('恢复配置备份', 'Restore configuration backup') : t('预览配置', 'Preview configuration')
  u.dialog(title, note(t('正在校验配置…', 'Validating configuration…')), [!backup && drop, button(t('返回', 'Back'), u.close)])
  u.run(async () => {
    const result = await request(true)
    const rows = result.changes.map(({ path, before, after, beforeExplicit, afterExplicit, restart }) =>
      div('diff', el('code', {}, fieldName(u, path)),
        div('old', t('原值　', 'Before  ') + formatValue(before) + (beforeExplicit === false ? t('（默认或继承）', ' (default or inherited)') : '')),
        div('new', t('新值　', 'After  ') + formatValue(after) + (afterExplicit === false ? t('（默认或继承）', ' (default or inherited)') : '')),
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
      u.notify(fresh.pendingRestart ? t('已保存，部分设置需要重启服务。', 'Saved. Some settings require a service restart.') : t('配置已保存', 'Configuration saved'))
      await u.load(true)
    })
    u.dialog(title, [
      note(backup ? t('确认后将恢复所选备份。', 'Confirm to restore the selected backup.') : t('确认后写入 gemux.yaml。保存前会备份当前配置。', 'Confirm to update gemux.yaml. A backup will be created first.')),
      result.pendingRestart && div('notice orange', t('部分配置将在重启服务后生效。', 'Some changes take effect after a service restart.')),
      changes.some(({ path, value }) => ['enabled', 'delegation'].includes(path.at(-1)) && (value === false || value === 'off')) &&
        div('notice orange', t('关闭接入或委派会收回相关权限，请核对在途任务。', 'Disabling access or delegation revokes permissions. Check tasks in progress.')),
      rows.length ? rows : note(t('没有需要应用的变更。', 'No changes to apply.')),
    ], [!backup && drop, button(t('返回', 'Back'), u.close), button(backup ? t('确认恢复', 'Restore') : t('应用配置', 'Apply changes'),
      apply, 'check', 'btn main', { disabled: !rows.length })], { wide: true })
  })
}

function fieldName(u, path) {
  if (path[0] === 'workspaces') return [t('项目', 'Project'), ...path.slice(1)].join(' · ')
  if (path[0] === 'session_preferences') {
    const session = u.cfg.sessions.find(row => row.id === path[1])
    return [t('会话', 'Session'), session?.agent, session && sessionProject(session), path[1].slice(0, 12), ...path.slice(2)].filter(Boolean).join(' · ')
  }
  if (path[0] === 'upstream_agents') {
    return ['Agent', u.cfg.config.upstream_agents[path[1]]?.id, ...path.slice(2)].join(' · ')
  }
  return path.join('.')
}

function effect(u, path, restart, after) {
  if (restart) return t('重启服务后读取', 'Takes effect after a service restart')
  if (path[0] === 'server' && path[1] === 'default_delegation') return t('仅设定新接入 Agent 的默认值。已有 Agent 的变更会逐项列出。', 'Sets the default for new agents only. Changes to existing agents are listed individually.')
  if (path.includes('web')) return t('新委派使用此模型，现有任务不受影响', 'New delegations use this model. Current tasks are unaffected.')
  if (path[0] === 'upstream_agents' && path[2] === 'delegation' &&
      u.cfg.config.upstream_agents[path[1]]?.policy_source === 'host') {
    if (after === 'auto') return t('已加载新版适配器的 Agent 将自动委派普通文本任务。命令、补答和接管除外。', 'Agents with the updated adapter automatically delegate ordinary text tasks, excluding commands, follow-ups and takeovers.')
    if (after === 'manual') return t('后续任务用 /gemux 手动委派。', 'Use /gemux to delegate future tasks manually.')
  }
  if (['appearance', 'notify'].includes(path.at(-1))) return t('控制台重新读取后生效', 'Takes effect when the console reloads')
  if (path.at(-1) === 'pause_new') return t('限制新委派，保留在途任务', 'Limits new delegations without interrupting ongoing tasks')
  return t('保存后重新载入，实际执行仍受当前宿主和项目条件限制', 'Reloads after saving. Host and project restrictions still apply.')
}

function runningValues(u) {
  const { running = u.cfg.config, pendingPaths = [], configPath } = u.cfg
  const scope = target(u)
  const ws = scope.project && running.workspaces[scope.project]
  const model = webOptions(u, scope.model, true)
  const live = browserResources(u)
  return [
    el('h3', {}, t('当前运行配置 · ', 'Active configuration · ') + scope.kind),
    info(t('配置文件', 'Configuration file'), configPath || 'gemux.yaml'),
    scope.local ? info(t('委派方式', 'Delegation mode'), limits(u, scope, true)) : info(t('新接入默认', 'New agent default'), modelName(delegation, running.server.default_delegation)),
    info(t('开发模型偏好', 'Preferred model'), modelLabel(model)),
    info(t('独立审计', 'Independent review'), modelName(audits, ws?.review ?? running.server.review)),
    info(t('最多自修', 'Max repair attempts'), (ws?.gatekeeper.max_self_heal_retries ?? running.server.max_self_heal_retries) + t(' 次', '')),
    info(t('业务页上限', 'Task tab limit'), running.egolite.max_tabs ?? t('自动', 'Auto')), info(t('并发上限', 'Concurrency limit'), running.egolite.max_concurrency ?? t('自动', 'Auto')),
    live.tabs != null && info(t('当前宿主业务页上限', 'Current host tab limit'), live.tabs),
    live.concurrency != null && info(t('当前调度并发上限', 'Current scheduler limit'), live.concurrency),
    info(t('等待重启', 'Restart pending'), u.cfg.pendingRestart ? t('是', 'Yes') : t('无', 'None')),
    pendingPaths.map(path => div('diff', el('code', {}, fieldName(u, path)),
      div('old', t('运行中　', 'Active  ') + formatValue(at(running, path))),
      div('new', t('已保存　', 'Saved  ') + formatValue(at(u.cfg.config, path))))),
    note(t('此处显示进程已加载的配置。网页模型、宿主状态与任务结果须分别核实。', 'These settings are loaded by the running process. Verify the web model, host status and task results separately.')),
  ]
}

export function modelPicker(u, base, { disabled = false, refresh } = {}) {
  const path = [...base, 'model']
  const global = base[0] === 'egolite'
  const current = getValue(u, path) ?? (global ? 'neon' : '')
  const inheritedModel = resolveModel(u, webLayers(u, base).slice(1))
  const inherit = refresh ? t('继承项目或全局', 'Inherit project or global model') : t('继承 · ', 'Inherit · ') + modelName(models, inheritedModel)
  const options = global ? models : [['', inherit], ...models]
  const hint = disabled ? t('沿用已配置的模型', 'Use the configured model') : t('新委派生效。所选模型不可用时停止发送。', 'Applies to new delegations. Tasks stop if this model is unavailable.')
  return unit(span('row', t('开发模型', 'Development model'), pill('Task', 'blue')), hint,
    select(t('开发模型', 'Development model'), options, current, value => {
      u.edit([[path, value || null]])
      refresh?.()
    }, disabled))
}

function scopePicker(u) {
  const { upstream_agents, workspaces } = u.cfg.config
  const options = [
    ['', t('全局', 'Global')],
    ...Object.keys(workspaces).map(id => [id, t('项目 · ', 'Project · ') + id]),
    ...upstream_agents.map(({ id }) => [agentPrefix + id, 'Agent · ' + id]),
    ...(u.cfg.sessions || []).map(row => [sessionPrefix + row.id,
      [t('会话', 'Session'), row.agent, sessionProject(row), row.id.slice(0, 12), row.archived ? t('已归档', 'Archived') : ''].filter(Boolean).join(' · ')]),
  ]
  const available = options.some(([key]) => key === u.scope)
  if (!available) options.unshift([u.scope, t('原范围已不可用', 'Previous scope unavailable')])
  const scope = target(u)
  const restore = () => {
    const keys = scope.agent || scope.session ? ['web.model'] : inherited
    const changes = keys.map(key => [...scope.base, ...key.split('.')])
      .filter(path => overridden(u, path)).map(path => [path, null])
    if (!changes.length) return u.notify(t('当前没有可移除的偏好覆盖。', 'No overrides to remove.'))
    u.edit(changes)
  }
  return div('between scope',
    div('row', span('sub', t('设置范围', 'Settings scope')), select(t('设置范围', 'Settings scope'), options, u.scope,
      id => { u.scope = id; u.contextProject = null; u.render() }),
    scope.agent && !scope.session && scope.projects.length > 0 && [
      span('sub', t('预览项目', 'Preview project')), select(t('预览项目', 'Preview project'), [
        ...(scope.host ? [['', t('未登记的工作树', 'Unregistered worktree')]] : []), ...scope.projects.map(id => [id, id]),
      ], scope.project ?? '',
        id => { u.contextProject = id; u.render() })]),
    !available ? pill(t('只读', 'Read only'), 'orange') : scope.locked ? pill(scope.session ? t('关联已失效 · 只读', 'Link expired · Read only') : t('自动发现 · 只读', 'Discovered · Read only')) :
      scope.local && button(t('恢复继承', 'Remove overrides'), restore, 'undo', 'link'))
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
  const hint = () => u.applyToAll ? t('选择模式后会同时更新默认值和全部已登记 Agent 的委派方式。', 'Selecting a mode changes the default and updates every registered agent.') :
    t('仅对新接入的 Agent 生效。已有 Agent 保持各自的委派方式。', 'Applies only to new agents. Existing agents keep their current modes.')
  const help = el('p', { class: 'note', 'aria-live': 'polite' }, hint())
  const checkbox = el('label', { class: 'delegation-all' },
    el('input', { type: 'checkbox', checked: !!u.applyToAll, onchange: event => {
      u.applyToAll = event.target.checked
      help.textContent = hint()
    } }), t('应用到全部', 'Apply to all'))
  return [
    unit(t('全局委派方式', 'Default delegation mode'), t('新接入 Agent 的默认值', 'For newly connected agents'), div('delegation-options',
      segment(t('全局委派方式', 'Default delegation mode'), delegation, defaults, value => u.edit(delegationChanges(u, value, u.applyToAll))), checkbox)),
    help,
    getValue(u, ['server', 'delegation']) === 'off' &&
      div('notice orange', t('旧版配置已关闭全部委派。更改默认值或 Agent 选项不会解除此限制。请核对 server.delegation。', 'Legacy settings disable all delegation. Changing the default or agent options cannot lift this restriction. Check server.delegation.')),
    unit(t('暂停所有新委派', 'Pause all new delegations'), t('保留各 Agent 的委派方式，不中断已有任务。', 'Keep agent preferences and let ongoing tasks finish.'), toggle(t('暂停所有新委派', 'Pause all new delegations'),
      getValue(u, ['server', 'pause_new']), value => u.edit([[['server', 'pause_new'], value]]))),
  ]
}

function agentDelegationSummary(u) {
  const rows = clientRows(u.cfg.config.upstream_agents).filter(row => row.agent)
  return panel(div('between', el('h2', {}, t('Agent 委派方式', 'Agent delegation modes')),
    button(t('前往连接管理', 'Manage connections'), () => u.navigate('connect'), 'right', 'link')),
    t('显示配置值，实际委派仍受启用状态、项目权限和客户端能力限制。', 'These are configured values. Access, project permissions and client capabilities still apply.'),
    rows.length ? rows.map(({ name, index, entry, glyph, tone }) => {
      const read = key => getValue(u, ['upstream_agents', index, key])
      const mode = read('delegation')
      const server = key => getValue(u, ['server', key])
      const hint = !read('enabled') || !server('enabled') ? t('未启用', 'Disabled') :
        read('pause_new') || server('pause_new') ? t('已暂停', 'Paused') :
        server('delegation') === 'off' ? t('旧版配置已关闭全部委派', 'Legacy settings disable all delegation') :
        mode === 'auto' && server('delegation') === 'manual' && read('policy_source') !== 'host' ?
          t('旧版全局策略限制为手动', 'Legacy policy allows manual delegation only') : entry
      return unit(name, hint,
        pill(modelName(delegation, mode), mode === 'auto' ? 'blue' : mode === 'manual' ? 'violet' : 'neutral'),
        symbol(glyph, tone))
    }) : note(t('暂无已登记的 Agent。', 'No registered agents.')))
}

function preferences(u, section) {
  const picker = scopePicker(u)
  const scope = target(u)
  if (u.scope && !scope.local) {
    return group(picker, panel(t('请重新选择设置范围', 'Select a settings scope'), t('原项目、Agent 或会话已不在最新记录中。', 'The previous project, agent or session is no longer available.')))
  }
  const selection = policy(u, scope, 'delegation')
  const audit = policy(u, scope, 'review')
  const method = scope.session || scope.agent ?
    drill(t('委派方式', 'Delegation mode'), t('到连接页单独调整 Agent', 'Manage individual agents in Connections'), limits(u, scope), () => u.navigate('connect')) :
    scope.ws ? unit(t('项目委派限制', 'Project delegation'), selection.label + t(' · 仍受项目受信状态和 Agent 权限限制。', ' · Subject to project trust and agent permissions.'),
      segment(t('项目委派限制', 'Project delegation'), delegation, selection.value, value => u.edit([[selection.path, value]]), !selection.editable)) :
    section === 'general' ? globalDelegation(u) : null
  const modelUnit = modelPicker(u, scope.model, { disabled: scope.locked })
  const review = unit(t('独立审计', 'Independent review'), audit.label + t(' · 与固定验收分开', ' · Separate from required checks'),
    segment(t('独立审计', 'Independent review'), audits, audit.value, value => u.edit([[audit.path, value]]), !audit.editable))
  const effective = limits(u, scope)
  const explanation = scope.local && div('notice ' + ([t('手动', 'Manual'), t('自动', 'Auto')].some(mode => effective.startsWith(mode)) ? 'blue' : 'orange'),
    t('合并配置后 · ', 'Effective mode · ') + effective + (scope.inherited ? t('。继承当前工作树权限，审计与自修次数沿用全局设置。', '. Inherits worktree permissions and global review and repair settings.') :
      scope.agent || scope.session ? t('。审计和验收沿用项目设置。', '. Review and checks follow project settings.') : t('。上游还可进一步限制委派。', '. The upstream agent can further restrict delegation.')))
  if (section === 'model') return group(picker, explanation, panel(t('模型与执行', 'Model & execution'), '',
    method, modelUnit,
    drill(t('模型优先级', 'Model priority'), t('未指定模型时默认使用 Neon。', 'Defaults to Neon if no model is set.'), t('查看', 'View'), () => u.help(t('模型优先级', 'Model priority'), t('按下列顺序采用首个已设置的模型。Auto 由平台选取模型。', 'The first configured model in this list wins. Auto lets the platform choose.'),
      [[t('1　本次任务', '1  Task'), t('由上游指定', 'Specified upstream')], [t('2　会话', '2  Session'), t('当前会话', 'Current session')], ['3  Agent', t('上游偏好', 'Upstream preference')], [t('4　项目', '4  Project'), t('工作树偏好', 'Worktree preference')], [t('5　全局', '5  Global'), t('默认偏好', 'Default preference')]]))))
  if (section === 'audit') {
    const retries = policy(u, scope, 'gatekeeper.max_self_heal_retries')
    const count = retries.value
    const step = delta => u.edit([[retries.path, count + delta]])
    return group(picker, explanation, panel(t('验收与审计', 'Checks & review'), t('正式写入前检查验收条件。必跑检查全部通过后才能交付本次变更。', 'Checks run before writing. All required checks must pass before delivery.'),
      review, unit(t('最多自修次数', 'Max repair attempts'), retries.label + t(' · 首次验收后允许额外修复的次数', ' · Additional attempts after the first check'),
        div('stepper', round(t('减少一次', 'Decrease by one'), () => step(-1), 'minus', { disabled: !retries.editable || count <= 0 }),
          el('b', {}, count), round(t('增加一次', 'Increase by one'), () => step(1), 'plus', { disabled: !retries.editable || count >= 3 }))),
      scope.inherited ? info(t('固定验收', 'Required checks'), t('写入时检查变更完整性，业务测试另行核实。', 'Writes include an integrity check. Verify application behavior separately.')) :
        drill(t('固定验收', 'Required checks'), t('按项目批准的检查和依赖顺序执行。', 'Run approved checks in dependency order.'), t('查看预设', 'View presets'), () => checkPresets(u)),
      drill(t('验收失败时', 'On failure'), t('仅对明确可修的代码问题进行自修。', 'Only repair code issues with a clear fix.'), t('原任务内', 'Same task'),
        () => u.help(t('原任务内自修', 'Repairs within the original task'), t('交接不会重置修复次数。权限、依赖和现场故障交还原调用方处理。', 'Handoffs preserve the retry count. Permission, dependency and environment issues go back to the caller.'),
          [[t('首次验收', 'Initial check'), t('1 次', '1')], [t('最多自修', 'Max repair attempts'), count + t(' 次', '')], [t('总验收上限', 'Max checks'), (count + 1) + t(' 次', '')]]))))
  }
  const infoPanel = scope.session ? panel(t('会话偏好', 'Session preferences'), t('仅覆盖本会话的网页模型。恢复继承不会更改上游授权。', 'Override only this session’s web model. Removing overrides preserves upstream permissions.'),
    info('Agent', scope.session.agent), info(t('项目', 'Project'), sessionProject(scope.session)),
    info(t('最近活动', 'Last active'), new Date(scope.session.updated_at).toLocaleString(t('zh-CN', 'en-US'))),
    info(t('归档', 'Archived'), scope.session.archived == null ? t('未记录', 'Not recorded') : scope.session.archived ? t('是', 'Yes') : t('否', 'No')))
    : scope.agent ? panel(t('Agent 接入', 'Agent access'), scope.host ?
      t('未登记的 Git 工作树直接继承上游会话权限。已登记项目沿用已有规则和关联范围。', 'Unregistered Git worktrees inherit upstream session permissions. Registered projects keep their rules and scope.') :
      t('在连接页调整委派方式。恢复继承仅清除模型覆盖。', 'Adjust delegation in Connections. Removing overrides only clears the model choice.'),
      access(u, scope.base), scope.host ? info(t('已关联的登记项目', 'Linked registered projects'), scope.projects.join(t('、', ', ')) || t('无', 'None')) :
        info(t('关联项目', 'Linked projects'), scope.projects.join(t('、', ', ')) || t('尚未关联', 'None linked')))
    : scope.ws ? panel(t('项目范围', 'Projects'), t('委派仍须符合上游和全局限制。', 'Upstream and global restrictions still apply.'),
      access(u, scope.base, scope.locked), info(t('项目目录', 'Project directory'), scope.ws.root),
      scope.ws.extra_read_root_count > 0 && note(t('额外只读根目录只对模拟宿主有效。原生宿主限定在实际工作树内。', 'Extra read-only roots apply only to simulated hosts. Native hosts are limited to the active worktree.')),
      info(t('已配置模式', 'Configured modes'), scope.ws.modes.join(' · '))) : localPreferences(u)
  return group(picker, explanation, panel(t('委派偏好', 'Delegation preferences'), '', method, modelUnit, review), !scope.local && agentDelegationSummary(u), infoPanel)
}

function access(u, base, locked = false) {
  return [
    unit(t('启用委派', 'Enable delegation'), t('关闭后保留接入配置。', 'Disabling keeps connection settings.'), toggle(t('启用委派', 'Enable delegation'), getValue(u, [...base, 'enabled']),
      value => u.edit([[[...base, 'enabled'], value]]), locked)),
    unit(t('暂停新委派', 'Pause new delegations'), t('不会中断正在执行的任务。', 'Tasks in progress will continue.'), toggle(t('暂停新委派', 'Pause new delegations'), getValue(u, [...base, 'pause_new']),
      value => u.edit([[[...base, 'pause_new'], value]]), locked)),
  ]
}

function localPreferences(u) {
  const startup = u.data.autostart
  const toggleStartup = enabled => u.dialog(t('登录后自动启动', 'Start at login'),
    note(t('此操作会立即', 'This will immediately ') + (enabled ? t('启用', 'enable') : t('关闭', 'disable')) + t('当前用户的服务自启动。正在运行的任务不受影响。', ' service startup for the current user. Running tasks are unaffected.')),
    [button(t('取消', 'Cancel'), u.close), button(t('确认', 'Confirm'), () => u.run(async () => {
      const result = await u.request('autostart', { enabled })
      u.data.autostart = result.enabled
      u.close()
      u.render()
      u.notify(result.enabled ? t('已启用自动启动', 'Start at login enabled') : t('已关闭自动启动', 'Start at login disabled'))
    }), null, 'btn main')])
  return panel(t('本机偏好', 'Local preferences'), '',
    languagePicker(u.edits.size > 0),
    unit(t('登录后自动启动', 'Start at login'), startup == null ? t('当前宿主未提供用户服务管理。', 'This host does not support user service management.') : t('仅启动本机 gemux 服务。', 'Start only the local gemux service.'),
      toggle(t('登录后自动启动', 'Start at login'), startup, toggleStartup, startup == null)),
    unit(t('重要通知', 'Important notifications'), t('仅在此页提醒需要人工处理或执行受阻的委派。', 'Show in-page alerts only for blocked tasks or delegations needing your input.'),
      toggle(t('重要通知', 'Important notifications'), getValue(u, ['server', 'notify']), value => u.edit([[['server', 'notify'], value]]))),
    unit(t('外观', 'Appearance'), t('选择控制台的默认显示方式。', 'Choose the default console theme.'),
      segment(t('外观', 'Appearance'), looks, getValue(u, ['server', 'appearance']), value => u.edit([[['server', 'appearance'], value]]))))
}

function checkPresets(u) {
  const options = Object.keys(u.cfg.config.workspaces)
  let id = target(u).project || options[0]
  function show() {
    const ws = u.cfg.config.workspaces[id]
    if (!ws) return u.help(t('固定验收', 'Required checks'), t('尚无已登记项目的验收预设。继承上游权限的工作树写入时会检查变更完整性。', 'No registered projects have check presets. Worktrees that inherit upstream permissions get an integrity check on write.'), [])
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
        span('hint', [preset.kind, preset.timeout_sec + t(' 秒', ' s'), preset.min_tests && t('至少 ', 'At least ') + preset.min_tests + t(' 项测试', ' tests'),
          preset.warnings_as_errors && t('警告视为失败', 'Warnings fail the check'),
          preset.depends_on?.length && t('依赖 ', 'Depends on ') + preset.depends_on.join(t('、', ', '))].filter(Boolean).join(' · '))))
    })
    u.dialog(t('固定验收预设', 'Required check presets'), [
      select(t('验收项目', 'Project to check'), options.map(key => [key, key]), id, key => { id = key; show() }),
      note(editable ? t('只能选择已批准的检查，依赖项先执行。勾选顺序即执行顺序。实际执行仍需匹配的宿主检查方。', 'Select approved checks in execution order. Dependencies run first. The host must support the selected checks.') : t('此项目未启用固定验收或由发现模板管理。', 'Checks are disabled for this project or managed by a discovery template.')),
      ws.gatekeeper.upstream_presets?.length > 0 && info(t('原 Agent 另需验收', 'Additional checks by the original agent'), ws.gatekeeper.upstream_presets.join(t('、', ', '))),
      items.length ? items : note(t('当前项目没有已批准的验收预设。', 'This project has no approved check presets.')),
    ], [button(t('关闭', 'Close'), u.close), editable && items.length > 0 && button(t('加入草稿', 'Add to draft'), () => {
      if ([...selected].some(key => ws.presets[key]?.depends_on?.some(dep => !selected.has(dep)))) {
        const message = document.querySelector('#dialog-error')
        message.hidden = false
        message.textContent = t('请保留已选预设所需的依赖项。', 'Keep all dependencies required by selected presets.')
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
  u.dialog(title, [field(t('每行一项', 'One item per line'), input, hint)], [
    button(t('取消', 'Cancel'), u.close), button(t('加入草稿', 'Add to draft'), () => {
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
    ['trusted_roots', t('项目父目录', 'Parent directories'), t('仅在已有受信根目录中调整。新的权限边界需由服务主机批准。', 'Edit within existing trusted roots. The service host must approve new permission boundaries.'), 'folder', 'blue'],
    ['monorepo_globs', t('自动发现规则', 'Discovery rules'), t('按相对目录模式发现新项目，留空则关闭发现。', 'Discover projects using relative directory patterns. Leave empty to disable discovery.'), 'search', 'cyan'],
    ['exclude', t('排除目录', 'Excluded directories'), t('排除规则优先于发现规则。', 'Exclusions take priority over discovery rules.'), 'shield', 'neutral'],
  ]
  const names = Object.keys(workspaces)
  const list = names.map((name, i) => {
    const ws = workspaces[name]
    const pending = [...u.edits.values()].some(({ path }) => path[0] === 'workspaces' && path[1] === name)
    const status = isDiscovered(u, name) ? t('自动发现', 'Discovered') : pending ? t('草稿', 'Draft') : !ws.enabled ? t('已关闭', 'Disabled') :
      inherited.some(key => u.cfg.overrides[name]?.includes(key)) ? t('有例外', 'Overrides') : t('继承全局', 'Global default')
    return drill(name, ws.root, status, () => { u.scope = name; u.navigate('settings', 'general') },
      symbol('git', ['blue', 'violet', 'orange', 'green'][i % 4]))
  })
  const fresh = u.cfg.candidates.filter(row => !row.id && !names.some(name => workspaces[name].root === row.root))
  const drafts = [...u.edits.values()].filter(change => change.path.length === 2 && change.path[0] === 'workspaces')
  function register(row) {
    const fieldName = el('input', { type: 'text', autofocus: true, maxlength: 128, required: true,
      value: row.root.split('/').pop().replace(/[^A-Za-z0-9.-]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 128) })
    u.dialog(t('登记只读项目', 'Register read-only project'), [
      info(t('已发现的目录', 'Discovered directory'), row.root), field(t('项目名称', 'Project name'), fieldName, t('使用英文字母、数字、点、短横线和下划线。请用字母或数字开头。', 'Use letters A–Z, digits, dots, hyphens and underscores. Start with a letter or digit.')),
      note(t('应用后，在接入页为对应的 Agent 选择这个项目。不会自动授权写入或执行项目脚本。', 'After applying, select this project for the agent in Connections. Writing and running scripts require separate approval.')),
    ], [button(t('取消', 'Cancel'), u.close), button(t('加入草稿', 'Add to draft'), () => {
      const key = fieldName.value
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(key) || key in workspaces ||
        drafts.some(change => change.path[1] === key)) {
        const line = document.querySelector('#dialog-error')
        line.hidden = false
        line.textContent = t('名称无效或已登记，请更换项目名称。', 'Invalid or duplicate name. Choose another project name.')
        return
      }
      u.close()
      u.edit([[['workspaces', key], row.root]])
    }, null, 'btn main')])
  }
  const rescan = () => {
    if (u.edits.size) return u.notify(t('请先处理当前草稿，再刷新已保存的发现范围。', 'Apply or discard your draft before rescanning the saved scope.'))
    u.run(async () => {
      u.cfg = await u.request('config/rescan', {})
      u.render()
      u.notify(t('已重新扫描当前项目范围。', 'Rescanned the current project scope.'))
    })
  }
  return group(panel(div('between', el('h2', {}, t('项目范围', 'Projects')), button(t('重新扫描', 'Rescan'), rescan, 'refresh', 'link')),
    hasHost ? t('继承上游权限的 Agent 可使用当前 Git 工作树，无需逐个登记。这里管理已登记项目和发现规则。', 'Agents with upstream permissions can use the current Git worktree without registration. Manage registered projects and discovery rules here.') :
      t('仅在已确认的目录内按需发现项目。', 'Discover projects only in approved directories.'),
    options.map(([key, title, hint, glyph, color]) => drill(title, hint,
      getValue(u, ['discovery', key]).length + t(' 项', ''), () => editList(u, key, title, hint), symbol(glyph, color))),
    list.length ? list : note(hasHost ? t('暂无单独登记的项目。', 'No individually registered projects.') : t('尚未登记项目。请在主机的 gemux.yaml 中明确允许的工作树。', 'No registered projects. Specify allowed worktrees in gemux.yaml on the host.'))),
    fresh.length > 0 && panel(t('发现的项目', 'Discovered projects'), t('发现目录不会自动批准项目脚本。', 'Discovery does not approve project scripts.'),
      fresh.map(row => {
        const draft = drafts.find(change => change.value === row.root)
        return unit(draft?.path[1] || row.toolchain || t('待登记', 'Pending registration'), row.root, row.ambiguous ? pill(t('模板冲突', 'Conflicting templates'), 'orange')
          : draft ? button(t('移除草稿', 'Remove draft'), () => u.edit([[draft.path, null]]), null, 'link')
            : button(t('只读登记', 'Register read-only'), () => register(row), 'plus', 'btn tint'))
      })),
    note(t('上游适配器负责核实实际工作目录。长期会话按工作树和分叉分别绑定。', 'The upstream adapter verifies the working directory. Long-lived sessions are bound separately by worktree and fork.')))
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
    if (u.edits.has(pathKey(path(key)))) return t('草稿 · ', 'Draft · ') + text
    if ((u.cfg.pendingPaths || []).some(p => pathKey(p) === pathKey(path(key)))) {
      return t('待重启，运行中为 ', 'Restart pending. Active value: ') + (running == null ? t('自动', 'Auto') : formatValue(running)) + ' · ' + text
    }
    return text
  }
  const change = (key, value) => u.edit([[path(key), value]])
  function limit(key, label, options) {
    const current = read(key)
    const choices = Array.from(new Set([...options, ...(current ? [current] : [])])).sort((a, b) => a - b)
    return select(label, [['', t('自动', 'Auto')], ...choices.map(n => [String(n), n])], current ?? '', input => {
      const next = input === '' ? null : Number(input)
      const tabs = key === 'max_tabs' ? next : read('max_tabs')
      const concurrent = key === 'max_concurrency' ? next : read('max_concurrency')
      if (tabs && concurrent && tabs < concurrent) {
        u.notify(t('并发任务上限不能大于业务标签上限。', 'Concurrency cannot exceed the task tab limit.'))
        u.render()
        return
      }
      change(key, next)
    })
  }
  const active = (limit, fallback) => limit == null ? fallback : t('当前生效上限 ', 'Active limit: ') + limit + ' · ' + fallback
  const hostHint = u.cfg.config.bridge ? t('由独立宿主管理', 'Managed by a separate host') : t('未启用内置驱动', 'Built-in driver disabled')
  return group(panel(t('浏览器与资源', 'Browser & resources'), t('一个受管实例，每条业务会话使用自己的页面。', 'One managed instance with a separate tab for each task session.'),
    unit(t('后台运行', 'Run in background'), live.builtIn ? status('quiet', t('正常执行不切换到前台。', 'Keep the browser in the background during normal execution.')) : hostHint,
      toggle(t('后台运行', 'Run in background'), read('quiet'), next => change('quiet', next), !live.builtIn)),
    unit(t('浏览器实例', 'Browser instance'), live.builtIn ? status('lifecycle', t('保留登录，按实际任务动态调节。', 'Stay signed in and adapt to task demand.')) : hostHint, select(t('浏览器驻留', 'Browser lifecycle'),
      [['adaptive', t('自适应', 'Adaptive')], ['resident', t('常驻', 'Always on')], ['demand', t('按需', 'On demand')]], read('lifecycle'), value => change('lifecycle', value), !live.builtIn)),
    unit(t('业务标签上限', 'Task tab limit'), status('max_tabs', active(live.tabs, t('资源紧张时只释放可恢复的空闲页面。', 'Under resource pressure, release only idle tabs that can be restored.'))), limit('max_tabs', t('标签上限', 'Tab limit'), [1, 2, 4, 6, 8, 12])),
    unit(t('并发任务上限', 'Concurrent tasks'), status('max_concurrency', active(live.concurrency, t('同一棵工作树同时只允许一个受管写入者。', 'Only one managed writer per worktree at a time.'))), limit('max_concurrency', t('并发上限', 'Concurrency limit'), [1, 2, 4, 6, 8])),
    drill(t('上游归档后', 'On upstream archive'), t('在途操作结束后关闭页面，保留对话绑定。', 'Close the tab after ongoing operations finish. Keep the conversation link.'), t('按需恢复', 'Restore on demand'), () =>
      u.help(t('会话归档与恢复', 'Archiving and restoring sessions'), t('收到上游归档事件后，等待在途操作完成。取消归档后，直到再次委派才打开页面。', 'Archiving waits for ongoing operations. After unarchiving, the tab reopens on the next delegation.'),
        [[t('原对话存在', 'Conversation available'), t('核对账号和工作树后续用', 'Verify account and worktree before reuse')], [t('确认对话已删除', 'Conversation deleted'), t('从上游上下文重新绑定', 'Reconnect using upstream context')], [t('登录失效', 'Session expired'), t('本人登录后恢复', 'Sign in to resume')]]))),
    note(live.builtIn ? t('内置驱动已启用，实例状态请在接入页核对。', 'Built-in driver enabled. Check instance status in Connections.')
      : t('后台运行和浏览器驻留只适用于内置驱动。独立宿主上报的容量也会限制调度。', 'Background and lifecycle settings apply only to the built-in driver. External host capacity also limits scheduling.')))
}

function valueEditor(u, title, hint, path, options) {
  const input = el('input', { autofocus: true, required: true, ...options, value: getValue(u, path) })
  const save = () => {
    if (!input.reportValidity()) return
    u.close()
    u.edit([[path, options.type === 'number' ? input.valueAsNumber : input.value.trim()]])
  }
  u.dialog(title, field(title, input, hint), [button(t('取消', 'Cancel'), u.close), button(t('加入草稿', 'Add to draft'), save, null, 'btn main')])
}
export function appMention(u) {
  valueEditor(u, t('自定义应用名称', 'Custom app name'), t('以 @ 开头，随后可用 1–64 个英文字母、数字、点、下划线或短横线。名称中间可用单个空格。请与 Gemini 中的名称一致。', 'Match Gemini. Start with @ followed by 1–64 letters A–Z, digits, dots, underscores or hyphens. Single spaces are allowed between words.'),
    ['server', 'app_mention'], { type: 'text', maxlength: 65, pattern: '@[a-zA-Z0-9_.\\-]+(?: [a-zA-Z0-9_.\\-]+)*' })
}
function budgets(u) {
  const ids = Object.keys(u.cfg.config.workspaces)
  if (!ids.length) return u.help(t('运行预算', 'Runtime limits'), t('暂无单独登记的项目可调整预算。', 'Register a project to adjust runtime limits.'))
  const scope = target(u)
  let id = scope.ws ? scope.project : ids[0]
  const show = () => {
    const fields = [['turn_timeout_sec', t('执行期限（秒）', 'Execution timeout (seconds)')], ['snapshot_retention', t('保留的已完成轮次', 'Completed turns to retain')]]
    const locked = isDiscovered(u, id)
    const inputs = fields.map(([key]) => el('input', { type: 'number', min: 1, step: 1, required: true,
      disabled: locked, value: getValue(u, ['workspaces', id, key]) }))
    u.dialog(t('运行预算', 'Runtime limits'), [
      select(t('预算项目', 'Project'), ids.map(name => [name, name]), id, key => { id = key; show() }),
      fields.map(([, name], i) => field(name, inputs[i])),
      note(t('排队没有独立倒计时。读取响应默认上限 96 KiB。命令输出保留头 4 KiB 和尾 12 KiB。', 'Queue time has no separate timeout. Read responses default to 96 KiB. Command output keeps the first 4 KiB and last 12 KiB.')),
    ], [button(t('关闭', 'Close'), u.close), !locked && button(t('加入草稿', 'Add to draft'), () => {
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
  const backups = () => u.dialog(t('恢复备份', 'Restore backup'),
    u.cfg.backups.length ? [note(t('选择备份后先预览差异。恢复不会覆盖本机专有的凭据和可执行文件配置。', 'Choose a backup to preview changes. Local credentials and executable settings are preserved.')),
      u.cfg.backups.map(item => drill(new Date(item.time).toLocaleString(t('zh-CN', 'en-US')), t('配置备份', 'Configuration backup'), t('预览', 'Preview'),
        () => configPreview(u, item), symbol('undo')))] : note(t('还没有可用备份。应用修改后会自动保留一份。', 'No backups yet. Applying changes creates one automatically.')),
    [button(t('关闭', 'Close'), u.close)])
  const port = getValue(u, ['server', 'public_port'])
  return group(panel(t('高级设置', 'Advanced'), t('运行与协议参数集中管理。', 'Manage runtime and protocol settings.'),
    drill(t('配置文件', 'Configuration file'), t('唯一静态配置源', 'Single source of static configuration'), 'gemux.yaml', u.preview, symbol('config')),
    drill(t('服务与端口', 'Services & ports'), t('北向仅限本机，地址改动需要重启。', 'Upstream access is local only. Address changes require a restart.'), t('查看', 'View'), () => {
      u.dialog(t('服务与端口', 'Services & ports'), [info(t('上游 MCP', 'Upstream MCP'), s.control_host + ':' + s.control_port),
        drill(t('南向 MCP 端口', 'Downstream MCP port'), s.public_host, String(port), () =>
          valueEditor(u, t('南向 MCP 端口', 'Downstream MCP port'), t('变更后请同步调整 HTTPS 入口。不能与管理端口冲突。', 'Update the HTTPS endpoint as well. Use a different port from the management port.'),
            ['server', 'public_port'], { type: 'number', min: 1, max: 65535, step: 1 })),
        lan && [info(t('内网只读', 'Read-only LAN'), lan.bind + ':' + lan.port), info(t('内网 HTTPS 管理', 'LAN HTTPS management'), (lan.host || lan.bind) + ':' + lan.tls_port)],
        info(t('浏览器调试端口', 'Browser debug port'), t('不监听，旧版 cdp_port 为兼容保留', 'No listener. cdp_port is retained for compatibility.')), note(t('工具入口仅接受南向工具路径，管理与调试接口保持独立。', 'The tool endpoint only accepts downstream tool paths. Management and debugging are separate.'))],
      [button(t('关闭', 'Close'), u.close)])
    }, symbol('screen', 'cyan')),
    drill(t('运行预算', 'Runtime limits'), t('执行时限、输出限制、快照保留', 'Timeouts, output limits and snapshot retention'), t('查看', 'View'), () => budgets(u), symbol('clock', 'violet')),
    drill(t('手动配置', 'Manual setup'), t('逐项核对主机、Gemini、Agent 和项目范围。', 'Check the host, Gemini, agents and project scope.'), t('打开', 'Open'), () => setup(u), symbol('wand', 'orange')),
    drill(t('恢复备份', 'Restore backup'), t('按时间选择已保存的配置版本。', 'Select a saved configuration by time.'), u.cfg.backups.length + t(' 份', ''), backups, symbol('undo', 'neutral'))),
    panel(t('服务控制', 'Service controls'), t('权限收回立即生效，放宽权限仅适用于新任务。', 'Revocations apply immediately. Expanded permissions apply to new tasks only.'), access(u, ['server'])))
}

export function settings(u) {
  const content = { projects, browser, advanced }
  const [key] = sections.find(item => item[0] === u.section) || sections[0]
  const body = Object.hasOwn(content, key) ? content[key](u) : preferences(u, key)
  return [titleBar(t('设置', 'Settings'), button(t('修改密码', 'Change password'), u.changePassword, 'lock'),
    button(t('预览配置', 'Preview configuration'), u.preview, 'config', u.edits.size ? 'btn main' : 'btn')),
    div('settings-grid', el('nav', { class: 'card rail', 'aria-label': t('设置分组', 'Settings groups') },
      sections.map(([id, name, glyph, tone]) =>
        button([symbol(glyph, tone), name], () => u.navigate('settings', id), '', 'rail-item',
          { 'aria-current': id === key ? 'page' : null }))), body)]
}
