import { expect, it } from 'vitest'
import { resolveWebPreferences, selectWebPreferences, validBrowserSelectors, type WebOption } from '../src/browser/preferences.js'

const neon: WebOption = { mode: 'task', model: 'neon' }
const auto: WebOption = { mode: 'task', model: 'auto' }

it('defaults to Task Neon and inherits the first explicit model from any scope', () => {
  expect(resolveWebPreferences()).toEqual(neon)
  expect(resolveWebPreferences({}, { mode: 'task' }, undefined, { model: 'carbon' }, neon))
    .toEqual({ mode: 'task', model: 'carbon' })
  expect(resolveWebPreferences(auto, neon)).toEqual(auto)
})

it.each([
  { mode: 'chat' }, { thinking: 'default' }, { thinking: 'high' },
  { allow_chat_fallback: false }, { allow_chat_fallback: true }, { model: 'unknown' },
])('rejects an invalid layer even when overridden by a valid Task request: %j', obsolete => {
  expect(() => resolveWebPreferences(neon, obsolete as never)).toThrow('INVALID_WEB_PREFERENCES')
})

it('never changes models and treats Auto only as an explicit selection', () => {
  expect(selectWebPreferences(neon, [auto, neon], 'before_send')).toEqual(neon)
  expect(selectWebPreferences(auto, [auto], 'before_send')).toEqual(auto)
  expect(() => selectWebPreferences(neon, [auto], 'before_send')).toThrow('MODEL_UNAVAILABLE')
  for (const phase of ['sent', 'unknown'] as const) {
    expect(() => selectWebPreferences(neon, [neon], phase)).toThrow('SEND_UNCONFIRMED')
  }
})

it('does not treat a foreign or malformed option as a Task offer', () => {
  for (const option of [{ ...neon, mode:'chat' }, { ...neon, thinking:'high' }]) {
    expect(() => selectWebPreferences(option as never, [option as never], 'before_send')).toThrow('INVALID_WEB_PREFERENCES')
    expect(() => selectWebPreferences(neon, [option as never], 'before_send')).toThrow('MODEL_UNAVAILABLE')
  }
  expect(validBrowserSelectors({modeTask:'task',availableTaskAuto:'auto'})).toBe(true)
  expect(validBrowserSelectors({modeChat:'chat'})).toBe(false)
})
