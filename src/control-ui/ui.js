import { t } from './i18n.js'

// Only translate known executor notices. Leave task contents and unknown messages intact.
const notices = new Map([
  ['请在专用浏览器中核实 Google 登录，完成后恢复执行器。', 'Check your Google sign-in in the dedicated browser, then resume the executor.'],
  ['Google 要求本人完成验证，网页委派已暂停。', 'Web tasks paused. Complete the Google verification yourself.'],
  ['Google 提示网络异常流量，网页委派已暂停。请等待限制解除，避免重复刷新。', 'Google detected unusual traffic. Web tasks paused. Wait for the restriction to lift and avoid repeated refreshes.'],
  ['未找到 Ego Lite 专用空间，请检查浏览器及空间归属。', 'Dedicated Ego Lite space missing. Check the browser and space ownership.'],
  ['Ego Lite 专用空间当前由用户控制，网页委派已暂停。', 'Web tasks paused while you control the dedicated Ego Lite space.'],
  ['Host 在线，用户正在控制 Ego Lite。网页任务已暂停，交还给 Agent 后自动恢复。', 'Host online. Web tasks will resume when you return control of Ego Lite to the agent.'],
  ['Host 在线，Ego Lite 专用空间不可用，请检查浏览器和空间归属。', 'Host online. Dedicated Ego Lite space unavailable. Check the browser and space ownership.'],
  ['Host 在线，请在专用浏览器中登录 Google。', 'Host online. Sign in to Google in the dedicated browser.'],
  ['Host 在线，请本人完成 Google 验证。', 'Host online. Complete the Google verification yourself.'],
  ['Host 在线，Google 提示异常流量，请等待限制解除。', 'Host online. Google detected unusual traffic. Wait for the restriction to lift.'],
  ['Host 在线，当前 Google 账号与绑定账号不一致，请切回原账号。', 'Host online. Switch back to the linked Google account.'],
])

export const executorNotice = message => t(message, notices.get(message) ?? message)

// Dynamic values are always text nodes. Never parse task content or configuration as HTML.
export function el(tag, props, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue
    if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value)
    else if (key === 'class') node.className = value
    else node.setAttribute(key, value === true ? '' : String(value))
  }
  node.append(...children.flat(Infinity).filter(child => child != null && child !== false))
  return node
}

export const div = (cls, ...children) => el('div', { class: cls }, ...children)
export const span = (cls, ...children) => el('span', { class: cls }, ...children)
export const note = text => el('p', { class: 'note' }, text)
export const pill = (text, tone = 'neutral') => span('pill ' + tone, text)
export const group = (...children) => div('stack', ...children)
export const stat = (title, value) => div('stat', el('strong', {}, value), span('sub', title))
export const info = (label, value) => div('info', span('sub', label), el('b', {}, value ?? '—'))
export const panel = (title, lead, ...children) => el('section', { class: 'card padded' },
  typeof title === 'string' ? el('h2', {}, title) : title, lead && el('p', { class: 'lead' }, lead), ...children)

const shapes = {
  verified: 'M2 12a10 10 0 1 0 20 0a10 10 0 1 0-20 0M8 12l3 3 5-6',
  working: 'M21 12a9 9 0 1 1-9-9',
  home: 'M4 3h5q1 0 1 1v5q0 1-1 1H4q-1 0-1-1V4q0-1 1-1ZM15 3h5q1 0 1 1v5q0 1-1 1h-5q-1 0-1-1V4q0-1 1-1ZM4 14h5q1 0 1 1v5q0 1-1 1H4q-1 0-1-1v-5q0-1 1-1ZM15 14h5q1 0 1 1v5q0 1-1 1h-5q-1 0-1-1v-5q0-1 1-1Z',
  plug: 'M4 2v4m5-4v4M2 6h9v1a4.5 4.5 0 0 1-9 0ZM15 22v-4m5 4v-4m-7 0h9v-1a4.5 4.5 0 0 0-9 0ZM6.5 12v6a3 3 0 0 0 6 0v-4m5-2V6a3 3 0 0 0-6 0',
  gear: 'M9.4 3 10 1.9h4L14.8 4l2.1 1.2 2.3-.4 2 3.5L19.7 10v3.7l1.5 1.9-2 3.5-2.3-.4-2.1 1.2L14 22h-4l-.8-2.1-2.1-1.2-2.3.4-2-3.5 1.5-1.9V10L2.8 8.3l2-3.5 2.3.4L9.2 4Z M15.6 12a3.6 3.6 0 1 1-7.2 0 3.6 3.6 0 1 1 7.2 0',
  settings: 'M3 6h3m6 0h9M3 18h9m6 0h3M6 6a3 3 0 1 0 6 0a3 3 0 1 0-6 0M12 18a3 3 0 1 0 6 0a3 3 0 1 0-6 0',
  preferences: 'M3 5h9m5 0h4M3 12h4m5 0h9M3 19h9m5 0h4M14 2v6M9 9v6m5 1v6',
  folder: 'M4 4h6l3 3h7q2 0 2 2v9q0 2-2 2H4q-2 0-2-2V6q0-2 2-2Z',
  spark: 'M10 3C8 11 9 10 2 12c7 2 6 1 8 10 2-9 1-8 9-10-8-2-7-1-9-9ZM19 2v6m-3-3h6m-2 11v4m-2-2h4',
  shield: 'M12 2 3 6v6q0 6 9 10 9-4 9-10V6ZM8 12l3 3 5-6',
  screen: 'M4 3h16q2 0 2 2v11q0 2-2 2H4q-2 0-2-2V5q0-2 2-2ZM9 22h6m-3-4v4',
  window: 'M4 3h16q2 0 2 2v14q0 2-2 2H4q-2 0-2-2V5q0-2 2-2ZM2 9h20M9 9v12',
  moon: 'M21 14a9 9 0 1 1-11-11 8 8 0 0 0 11 11Z',
  sun: 'M7 12a5 5 0 1 0 10 0a5 5 0 1 0-10 0M12 1v2m0 18v2M1 12h2m18 0h2M4 4l2 2m12 12 2 2M4 20l2-2M18 6l2-2',
  refresh: 'M20 4v6h-6m6 0a8.5 8.5 0 1 0-1 7',
  undo: 'M4 4v6h6m-6 0a8.5 8.5 0 1 1 1 7',
  close: 'M5 5 19 19M5 19 19 5',
  check: 'm4 13 5 5L20 6',
  copy: 'M9 9h12v12H9ZM5 15H3V3h12v2',
  down: 'm6 9 6 6 6-6', up: 'm6 15 6-6 6 6', right: 'm9 5 7 7-7 7', left: 'm15 5-7 7 7 7',
  plus: 'M4 12h16M12 4v16', minus: 'M4 12h16',
  pause: 'M6 4h4v16H6ZM14 4h4v16h-4Z', play: 'M6 4v16l13-8Z',
  config: 'M5 14V4q0-2 2-2h8l5 5v13q0 2-2 2h-4m1-20v6h5M5 16l-3 3 3 3m4-6 3 3-3 3',
  terminal: 'M4 3h16q2 0 2 2v14q0 2-2 2H4q-2 0-2-2V5q0-2 2-2ZM7 8l3 3-3 3m6 0h4',
  asterisk: 'M12 4v16M5 8l14 8M5 16l14-8',
  triangle: 'M10 4a2 2 0 0 1 4 0l8 14a2 2 0 0 1-2 3H4a2 2 0 0 1-2-3Z',
  pi: 'M3 8q0-3 3-3h15M8 5v16M16 5v13q0 3 3 3',
  git: 'M6 3v12m0 0a3 3 0 1 0 .1 0M18 3a3 3 0 1 0 .1 0M18 9q0 6-6 6h-2',
  list: 'M3 5h1m4 0h13M3 12h1m4 0h13M3 19h1m4 0h13',
  timeline: 'M3 3v18M7 6h9M10 12h11M7 18h6',
  search: 'M17 17l5 5M3 11a8 8 0 1 0 16 0a8 8 0 1 0-16 0',
  globe: 'M2 12h20M2 12a10 10 0 1 0 20 0a10 10 0 1 0-20 0M12 2q-9 10 0 20 9-10 0-20Z',
  blocks: 'M3 4h7v8H3Zm0 11h7v6H3ZM13 3h8v6h-8Zm0 9h8v9h-8Z',
  clock: 'M2 12a10 10 0 1 0 20 0a10 10 0 1 0-20 0M12 6v6l4 2',
  wand: 'M3 18 15 6l3 3L6 21Zm9-9 3 3M5 3v5M2.5 5.5h5M18 14v6m-3-3h6M20 1v4m-2-2h4',
  lock: 'M6 11V8a6 6 0 0 1 12 0v3M4 11h16v11H4ZM12 15v3',
  arrow: 'M6 18 18 6H8m10 0v10',
  more: 'M4 12h.01M12 12h.01M20 12h.01',
  help: 'M2 12a10 10 0 1 0 20 0a10 10 0 1 0-20 0M9 9a3 3 0 1 1 4 3q-1 .6-1 2m0 3v.1',
  handoff: 'M3 7h16l-4-4m4 4-4 4M21 17H5l4 4m-4-4 4-4',
}

export function svg(tag, attrs, ...nodes) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value))
  node.append(...nodes)
  return node
}

export function icon(name, size = 18) {
  return svg('svg', { class: 'icon', width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': 'true',
    fill: 'none', stroke: 'currentColor', 'stroke-width': name === 'more' ? 4 : 1.8,
    'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, svg('path', { d: shapes[name] || shapes.help }))
}

export function symbol(name, tone = 'blue') { return span('symbol ' + tone, icon(name, 20)) }
export const star = () => svg('svg', { class: 'star', width: 24, height: 24, viewBox: '0 0 24 24', 'aria-hidden': 'true' },
  svg('path', { d: 'M12 0Q13 11 24 12Q13 13 12 24Q11 13 0 12Q11 11 12 0', fill: 'url(#gemini-star)' }))

export function button(text, action, glyph, cls = 'btn', props = {}) {
  return el('button', { type: 'button', class: cls, onclick: action, ...props }, glyph && icon(glyph), text)
}

export function round(text, action, glyph, props = {}) {
  return button('', action, glyph, 'circle', { 'aria-label': text, title: text, ...props })
}

export function unit(label, hint, control, glyph) {
  return div('unit', glyph, div('grow', span('label', label), hint && span('hint', hint)), control)
}

export function drill(label, hint, value, action, glyph) {
  return el('button', { type: 'button', class: 'unit drill', onclick: action }, glyph,
    div('grow', span('label', label), hint && span('hint', hint)), span('value', value, icon('right', 15)))
}

export function segment(label, options, current, action, disabled = false) {
  return el('div', { class: 'segment', role: 'group', 'aria-label': label },
    options.map(([key, text, glyph]) => button(span('', text), () => action(key), glyph, 'choice',
      { 'aria-label': text, 'aria-pressed': String(current === key), disabled })))
}

export function toggle(label, checked, action, disabled = false) {
  return button(span('knob'), () => action(!checked), null, 'toggle',
    { role: 'switch', 'aria-checked': String(!!checked), 'aria-label': label, disabled })
}

export function select(label, options, current, action, disabled = false) {
  return span('select', el('select', { 'aria-label': label, onchange: event => action(event.target.value), disabled },
    options.map(([key, text]) => el('option', { value: key, selected: String(current) === String(key) }, text))),
  icon('down', 15))
}

export function field(label, input, hint) {
  return el('label', { class: 'field' }, span('label', label), input, hint && span('hint', hint))
}

export const steps = items => el('ol', { class: 'steps' }, items.map(text => el('li', {}, text)))
export const titleBar = (title, ...actions) => div('titlebar', el('h1', { tabindex: '-1' }, title),
  div('row actions', ...actions))
