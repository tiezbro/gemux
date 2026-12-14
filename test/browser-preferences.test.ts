import { expect, it } from 'vitest'
import { resolveWebPreferences, selectWebPreferences, type WebOption } from '../src/browser/preferences.js'

it('defaults to Task Neon without switching modes on its own', () => {
  expect(resolveWebPreferences()).toEqual({ mode: 'task', model: 'neon', allow_chat_fallback: false })
})

it('inherits each setting separately across request, session, agent, project and global preferences', () => {
  expect(resolveWebPreferences(
    { thinking: 'default', allow_chat_fallback: false },
    { mode: 'chat' },
    undefined,
    { mode: 'task', model: 'carbon' },
    { model: 'neon', thinking: 'high', allow_chat_fallback: true },
  )).toEqual({ mode: 'chat', model: 'carbon', allow_chat_fallback: false })
})

it('routes High to Chat Neon and rejects incompatible inherited combinations before dispatch', () => {
  expect(resolveWebPreferences({ thinking: 'high' }, { mode: 'task' })).toEqual({
    mode: 'chat', model: 'neon', thinking: 'high', allow_chat_fallback: false,
  })
  expect(() => resolveWebPreferences({ model: 'hydrogen' }, { thinking: 'high' }))
    .toThrow('INVALID_WEB_PREFERENCES')
  expect(() => resolveWebPreferences(JSON.parse('{"model":"unknown"}'))).toThrow('INVALID_WEB_PREFERENCES')
})

const taskNeon: WebOption = { mode: 'task', model: 'neon' }
const taskAuto: WebOption = { mode: 'task', model: 'auto' }
const chatAuto: WebOption = { mode: 'chat', model: 'auto' }

it('only selects before sending, preferring an exact match over same-mode Auto', () => {
  const request = resolveWebPreferences({ allow_chat_fallback: true })
  const available = [chatAuto, taskAuto, taskNeon]
  expect(selectWebPreferences(request, available, 'before_send', true)).toEqual(request)
  expect(selectWebPreferences(request, [chatAuto, taskAuto], 'before_send', true))
    .toEqual({ ...taskAuto, allow_chat_fallback: true })
  for (const phase of ['sent', 'unknown'] as const) {
    expect(() => selectWebPreferences(request, available, phase, true)).toThrow('SEND_UNCONFIRMED')
  }
})

it('requires a confirmed Chat Neon High option and never silently downgrades High', () => {
  const request = resolveWebPreferences({ thinking: 'high', allow_chat_fallback: true })
  const available: WebOption[] = [
    { mode: 'chat', model: 'neon' }, chatAuto,
    { mode: 'chat', model: 'auto', thinking: 'high' },
  ]
  expect(() => selectWebPreferences(request, available, 'before_send', true)).toThrow('MODEL_UNAVAILABLE')
  expect(selectWebPreferences(request, [
    ...available, { mode: 'chat', model: 'neon', thinking: 'high' },
  ], 'before_send')).toEqual(request)
})

it('only crosses from Task to Chat Auto with permission and preserved context', () => {
  const available: WebOption[] = [{ mode: 'task', model: 'hydrogen' }, chatAuto]
  const request = resolveWebPreferences({ allow_chat_fallback: true })
  expect(() => selectWebPreferences(resolveWebPreferences(), available, 'before_send', true))
    .toThrow('MODEL_UNAVAILABLE')
  expect(() => selectWebPreferences(request, available, 'before_send')).toThrow('MODEL_UNAVAILABLE')
  expect(selectWebPreferences(request, available, 'before_send', true))
    .toEqual({ ...chatAuto, allow_chat_fallback: true })
})
