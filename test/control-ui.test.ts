import { expect, it } from 'vitest'
import { resolveWebPreferences } from '../src/browser/preferences.js'

// Exercise the browser modules themselves without a DOM, provider or daemon.
const { webOptions, edit, getValue, modelLabel, delegationChanges } = await import('../src/control-ui/settings.js' as string)
const { matchingTasks, interval, taskStatus } = await import('../src/control-ui/overview.js' as string)

function control() {
  const config = {
    egolite: { web: {} },
    workspaces: { 'app.test': { web: { model: 'carbon' } }, other: { web: { model: 'auto' } } },
    upstream_agents: [{ id: 'local', web: { model: 'hydrogen' }, workspaces: ['other', 'app.test'] }],
    session_preferences: { session: { web: { model: 'neon' } } },
  }
  return { edits: new Map(), contextProject: 'other', cfg: {
    config, running: structuredClone(config), autodiscovered: [], overrides: { 'app.test': ['web.model'] },
    agentOverrides: { local: ['web.model'] }, sessionOverrides: { session: ['web.model'] },
    sessions: [{ id: 'session', agent: 'local', workspace: 'app.test' }],
  } }
}

it('always uses Task and inherits only the model from the original session worktree', () => {
  const u = control()
  const path = ['session_preferences', 'session', 'web']
  expect(webOptions(u, path)).toEqual({ mode: 'task', model: 'neon' })
  expect(webOptions(u, path)).toEqual(resolveWebPreferences(
    { model: 'neon' }, { model: 'hydrogen' }, { model: 'carbon' }, u.cfg.config.egolite.web))
  edit(u, [[[...path, 'model'], null]])
  expect(modelLabel(webOptions(u, path))).toBe('Task · Hydrogen')
  expect(modelLabel(webOptions(u, path, true))).toBe('Task · Neon')
  edit(u, [[['upstream_agents', 0, 'web', 'model'], null]])
  expect(modelLabel(webOptions(u, path))).toBe('Task · Carbon')
  edit(u, [[[...path, 'model'], 'neon'], [['upstream_agents', 0, 'web', 'model'], 'hydrogen']])
  expect(u.edits.size).toBe(0)
})

it('labels saved pre-Task-only chat receipts accurately without changing the active model', () => {
  expect(modelLabel({ mode: 'chat', model: 'neon', thinking: 'high' })).toBe('Chat · Neon High')
  expect(modelLabel({ mode: 'chat', model: 'auto' })).toBe('Chat · Auto')
  expect(modelLabel(webOptions(control()))).toBe('Task · Neon')
})

it('keeps dotted project ids, numeric agent positions and saved global settings separate from drafts', () => {
  const u = control()
  const project = ['workspaces', 'app.test', 'web', 'model']
  const agent = ['upstream_agents', 0, 'web', 'model']
  const global = ['egolite', 'web', 'model']
  edit(u, [[project, 'auto'], [agent, null], [global, 'carbon']])
  expect(getValue(u, project)).toBe('auto')
  expect(getValue(u, agent)).toBeNull()
  expect(modelLabel(webOptions(u, undefined, true))).toBe('Task · Neon')
  expect(modelLabel(webOptions(u))).toBe('Task · Carbon')
  expect(modelLabel(webOptions(u, ['workspaces', 'app.test', 'web']))).toBe('Task · Auto')
  expect([...u.edits.values()].map(item => item.path)).toEqual([project, agent, global])
  edit(u, [[project, 'carbon'], [agent, 'hydrogen'], [global, null]])
  expect(u.edits.size).toBe(0)
})

it('shows concrete waiting reasons ahead of ownership, preserving terminal and delivery distinctions', () => {
  const row = { owner: 'upstream', status: 'waiting' }
  for (const [next_action, expected] of [
    ['needs_input', '待补答'], ['needs_human', '待确认'], ['reconcile', '待核实'], ['review_required', '待审计'],
    ['handoff_required', '待接手'], ['supply_body', '待交付'],
  ]) {
    expect(taskStatus({ ...row, next_action })[0]).toBe(expected)
    expect(taskStatus({ ...row, next_action, status: 'cancelled' })[0]).toBe('已取消')
  }
  expect(taskStatus({ status: 'completed', delivery: { host_received: false } })[0]).toBe('已完成')
  expect(taskStatus({ status: 'completed', delivery: { host_received: true } })[0]).toBe('已送达')
})

it('never turns a late acknowledgement into a longer execution interval', () => {
  const row = { status: 'completed', created_at: 10, updated_at: 500 }
  expect(interval(row, 600)).toBeNull()
  expect(interval({ ...row, started_at: 20 }, 600)).toBeNull()
  expect(interval({ ...row, started_at: 20, finished_at: 10 }, 600)).toBeNull()
  expect(interval({ ...row, started_at: 20, finished_at: 30 }, 600)).toEqual({ start: 20, end: 30, queued: false })
  expect(interval({ ...row, status: 'queued' }, 600)).toEqual({ start: 10, end: 600, queued: true })
  expect(interval({ ...row, status: 'queued', started_at: 20 }, 600)).toBeNull()
})

it('shares case-insensitive search and waiting/ended filters without calling a handoff complete', () => {
  const data = { tasks: [
    { id: 'a', status: 'active', agent: 'Alpha' },
    { id: 'b', status: 'waiting', branch: 'feat/Alpha', next_action: 'handoff_required' },
    { id: 'c', status: 'recovering', title: 'Verify receipt' },
    { id: 'd', status: 'completed', workspace: 'ALPHA' },
  ] }
  const ids = (filter: string, query = '') =>
    matchingTasks({ data, filter, query }).map((row: { id: string }) => row.id)
  expect(ids('all', '  alpha ')).toEqual(['a', 'b', 'd'])
  expect(ids('active')).toEqual(['a'])
  expect(ids('wait')).toEqual(['b', 'c'])
  expect(ids('done')).toEqual(['d'])
})

it('only applies the selected default to existing agents on explicit bulk selection, even for the same default', () => {
  const u = { edits: new Map(), cfg: { config: {
    server: { default_delegation: 'auto' },
    upstream_agents: [{ delegation: 'auto' }, { delegation: 'off', enabled: false }],
  } } }
  const path = ['server', 'default_delegation']
  edit(u, delegationChanges(u, 'manual'))
  expect([...u.edits.values()]).toEqual([{ path, value: 'manual' }])
  edit(u, delegationChanges(u, 'manual', true))
  expect([...u.edits.values()]).toEqual([
    { path, value: 'manual' },
    { path: ['upstream_agents', 0, 'delegation'], value: 'manual' },
    { path: ['upstream_agents', 1, 'delegation'], value: 'manual' },
  ])
  edit(u, delegationChanges(u, 'auto', false))
  expect(getValue(u, path)).toBe('auto')
  expect(getValue(u, ['upstream_agents', 0, 'delegation'])).toBe('manual')
})
