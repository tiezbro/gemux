import { createHash, randomBytes } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { runGeminiHost, type BrowserPort } from '../src/hosts/gemini.js'
import { type BridgeJob } from '../src/browser/bridge-client.js'

// Node's timers/promises uses its own timer implementation. Route these
// sleeps through the test clock to exercise a stalled inspect deterministically.
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number) => new Promise<void>(resolve => setTimeout(resolve,ms)),
}))

function fixture(overrides: Partial<BridgeJob> = {}) {
  const job: BridgeJob = {
    stage_id: 'private-stage', delegation_id: 'private-job', binding_id: 'private-binding', role: 'developer',
    deadline: Date.now()+60_000, turn_id: 'turn_'+randomBytes(16).toString('hex'), appMention: '@gemux',
    preferences: { mode: 'task', model: 'neon' }, ...overrides,
  }
  const events: string[] = []
  const trace = vi.fn()
  const bridge = {
    arm: vi.fn(async () => { events.push('arm'); return {} }),
    confirm: vi.fn(async () => { events.push('confirm') }),
    active: vi.fn(async (_job: BridgeJob, _page: string, chatId?: string) => !chatId),
    fail: vi.fn(async (_job: BridgeJob, _reason: string) => { events.push('fail') }),
    call: vi.fn(), poll: vi.fn(),
  }
  const read = vi.fn(async () => ({chatId:'chatA', receipt:1, text:'{"tool":"claim_turn","args":{}}'}))
  const port = {
    open: vi.fn(async () => { events.push('open'); return 'pageA' }),
    send: vi.fn<BrowserPort['send']>(async (_page, input) => {
      events.push('send')
      return {chatId:'chatA', receipt:1, queryHash:createHash('sha256').update(input.text).digest('hex')}
    }),
    inspect: vi.fn(async () => { events.push('inspect') }),
    release: vi.fn(async () => { events.push('release') }),
    read,
  }
  return { job, bridge, port, events, trace }
}

it('sends one native wake, confirms only its receipt, and never executes or relays model prose', async () => {
  const t = fixture()
  await runGeminiHost(t)
  expect(t.events).toEqual(['open','arm','send','confirm','release'])
  const [page, input] = t.port.send.mock.calls[0]!
  expect(page).toBe('pageA')
  expect(input.text).toContain('claim_turn')
  expect(input.text).toContain('submit_turn')
  expect(input.text.match(/turn_[a-f0-9]{32}/g)).toEqual([t.job.turn_id])
  expect(input.text).not.toMatch(/private-|JSON|\{|\}/)
  expect(t.bridge.confirm.mock.calls[0]?.slice(0,3)).toEqual([t.job,'pageA','chatA'])
  expect(t.port.read).not.toHaveBeenCalled()
  expect(t.bridge.call).not.toHaveBeenCalled()
  expect(JSON.stringify([t.port.open.mock.calls,t.trace.mock.calls])).not.toContain(t.job.turn_id)
  expect(JSON.stringify(t.trace.mock.calls)).not.toMatch(/private-|finished|delivered/)
})

it.each([
  {turn_id:'turn_invalid'}, {appMention:'@gemux\n@other'}, {deadline:1}, {chatId:'../other'},
])('blocks invalid or expired wake before opening an editor', async overrides => {
  const t = fixture(overrides)
  await runGeminiHost(t)
  expect(t.events).toEqual(['fail'])
})

it('checks cancellation again after reserving the page and discloses no ticket on revocation', async () => {
  const t = fixture()
  t.bridge.active.mockResolvedValue(false)
  await runGeminiHost(t)
  expect(t.events).toEqual(['open','arm','fail','release'])
})

it.each([
  {chatId:'chatB'}, {receipt:0}, {queryHash:'mismatch'},
])('never confirms or retries a mismatched sent receipt', async difference => {
  const t = fixture({chatId:'chatA'})
  const send = t.port.send.getMockImplementation()!
  t.port.send.mockImplementation(async (...args) => ({...await send(...args),...difference}))
  await runGeminiHost(t)
  expect(t.events).toEqual(['open','arm','send','fail','release'])
  expect(t.bridge.fail).toHaveBeenCalledWith(t.job,'PAGE_MISMATCH')
})

it('fails closed if the page drifts before the native tool stage retires', async () => {
  const t = fixture({chatId:'chatA'})
  t.bridge.active.mockResolvedValue(true)
  t.port.inspect.mockImplementation(async () => { throw Object.assign(new Error(t.job.turn_id),{code:'PAGE_MISMATCH'}) })
  await runGeminiHost(t)
  expect(t.bridge.fail).toHaveBeenCalledWith(t.job,'PAGE_MISMATCH')
  expect(t.port.send).toHaveBeenCalledTimes(1)
  expect(t.port.read).not.toHaveBeenCalled()
  expect(JSON.stringify(t.trace.mock.calls)).not.toContain(t.job.turn_id)
})

it('does not couple two concurrent wake requests to whichever page opened last', async () => {
  const a = fixture({chatId:'chatA'})
  const b = fixture({chatId:'chatB',stage_id:'other',binding_id:'other'})
  b.port.open.mockResolvedValue('pageB')
  b.port.send.mockImplementation(async (_, input) => ({
    chatId:'chatB', receipt:4, queryHash:createHash('sha256').update(input.text).digest('hex'),
  }))
  await Promise.all([runGeminiHost(a), runGeminiHost(b)])
  for (const [test, page] of [[a,'pageA'],[b,'pageB']] as const) {
    expect(test.port.send.mock.calls[0]?.[0]).toBe(page)
    expect(test.port.send.mock.calls[0]?.[1].text.match(/turn_[a-f0-9]{32}/g)).toEqual([test.job.turn_id])
    expect(test.bridge.confirm.mock.calls[0]?.slice(0,3)).toEqual([test.job,page,test.job.chatId])
  }
})

it('accepts a complete spaced display name without allowing arbitrary injected text',async()=>{
  const t=fixture({appMention:'@Gemux South',maxTabs:3})
  await runGeminiHost(t)
  expect(t.port.open).toHaveBeenCalledWith(expect.objectContaining({appMention:'@Gemux South',maxTabs:3}),expect.anything())
  expect(t.bridge.confirm).toHaveBeenCalledOnce()
})

it.each(['EGO_PAGE_EVALUATION_TIMED_OUT','EGO_PAGE_NAVIGATION_TIMED_OUT','EGO_PAGE_UNRESPONSIVE'])(
  'keeps the original confirmed stage alive after inspection reports %s', async code=>{
    const t=fixture()
    t.bridge.active.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false)
    t.port.inspect.mockRejectedValueOnce(Object.assign(new Error(t.job.turn_id),{code}))
    vi.useFakeTimers()
    try {
      const running=runGeminiHost(t)
      await vi.advanceTimersByTimeAsync(1600)
      await running
      expect(t.bridge.fail).not.toHaveBeenCalled()
      expect(t.bridge.active).toHaveBeenCalledTimes(3)
      expect(t.port.send).toHaveBeenCalledTimes(1)
      expect(t.port.release).toHaveBeenCalledWith('pageA',true)
      expect(JSON.stringify(t.trace.mock.calls)).not.toContain(t.job.turn_id)
    } finally { vi.useRealTimers() }
  })
it('continues server polling while the only in-flight inspection has not returned',async()=>{
  const t=fixture()
  let resolve!:()=>void
  const pending=new Promise<void>(done=>{resolve=done})
  t.bridge.active.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false)
  t.port.inspect.mockReturnValue(pending)
  vi.useFakeTimers()
  try {
    const running=runGeminiHost(t)
    await vi.advanceTimersByTimeAsync(3100)
    expect(t.port.inspect).toHaveBeenCalledTimes(1)
    expect(t.port.release).toHaveBeenCalledWith('pageA',true)
    expect(t.bridge.fail).not.toHaveBeenCalled()
    await running
  } finally {resolve();vi.useRealTimers()}
})
it('does not suppress an ambiguous send timeout',async()=>{
  const t=fixture()
  t.port.send.mockRejectedValueOnce(Object.assign(new Error('send'),{code:'EGO_PAGE_EVALUATION_TIMED_OUT'}))
  await runGeminiHost(t)
  expect(t.port.send).toHaveBeenCalledTimes(1)
  expect(t.bridge.fail).toHaveBeenCalledOnce()
  expect(t.bridge.confirm).not.toHaveBeenCalled()
})

it('only signals an ended page after two consecutive confirmed observations, without reading prose or resending',async()=>{
  const t=fixture()
  const inspect=vi.fn().mockResolvedValueOnce({settled:true}).mockResolvedValueOnce(undefined)
    .mockResolvedValue({settled:true})
  const active=vi.fn(async (_job:BridgeJob,_page:string,_chat?:string,ended?:boolean)=>!ended)
  vi.useFakeTimers()
  try {
    const run=runGeminiHost({...t,port:{...t.port,inspect},bridge:{...t.bridge,active}})
    await vi.advanceTimersByTimeAsync(6100)
    expect(active).toHaveBeenLastCalledWith(t.job,'pageA','chatA',true)
    expect(inspect).toHaveBeenCalledTimes(4)
    expect(t.port.read).not.toHaveBeenCalled()
    expect(t.port.send).toHaveBeenCalledOnce()
    await run
  }finally{vi.useRealTimers()}
})

it.each([{mode:'chat',model:'neon'},{mode:'task',model:'neon',thinking:'high'},{mode:'task',model:'neon',allow_chat_fallback:false}])(
  'rejects legacy preferences before opening a browser tab: %j', async preferences=>{
    const t=fixture({preferences:preferences as never})
    await runGeminiHost(t)
    expect(t.port.open).not.toHaveBeenCalled()
    expect(t.bridge.fail).toHaveBeenCalledWith(t.job,'MODEL_UNAVAILABLE')
  })
