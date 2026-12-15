import { mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { expect, test, vi, type TestContext } from 'vitest'
import { EgoDriver, type EgoOptions } from '../src/browser/ego.js'

const launch = vi.hoisted(() => vi.fn())
vi.mock('playwright-core', () => ({ chromium: { launchPersistentContext: launch } }))

async function options(t: TestContext): Promise<EgoOptions> {
  const profile = await mkdtemp(join(tmpdir(), 'gemux-ego-'))
  t.onTestFinished(() => rm(profile, { force: true, recursive: true }))
  launch.mockClear()
  return {
    profile, executablePath: process.execPath, account: 'owner@example.invalid',
    selectors: Object.fromEntries([
      'account', 'editor', 'appOption', 'appChip', 'send', 'sent', 'blocked', 'active',
      'attachment', 'uploading', 'modeTask', 'modelNeon',
    ].map(key => [key, '#' + key])),
  }
}

test('refuses an existing personal profile before launching or writing to it', async t => {
  const config = await options(t)
  await writeFile(join(config.profile, 'Preferences'), '{}')
  await expect(EgoDriver.launch(config)).rejects.toMatchObject({ code: 'UNSAFE_PROFILE' })
  expect(launch).not.toHaveBeenCalled()
  expect(await readdir(config.profile)).toEqual(['Preferences'])
})

function fakeContext() {
  const context = {
    pages: () => [],
    newCDPSession: async () => ({
      send: async () => ({ targetInfo: { type: 'page', targetId: 'target-1' } }),
      detach: async () => {},
    }),
    newPage: vi.fn(), close: vi.fn(async () => {}), setDefaultTimeout: vi.fn(),
  }
  launch.mockResolvedValue(context)
  return context
}

test('reuses just the managed profile, with a fixed account and no inherited gateway secrets', async t => {
  const config = await options(t)
  const context = fakeContext()
  const driver = await EgoDriver.launch(config)
  const [, settings] = launch.mock.calls[0]
  expect(settings).toMatchObject({
    executablePath: config.executablePath, acceptDownloads: false, headless: true, chromiumSandbox: true,
  })
  expect(Object.keys(settings.env)).not.toContain('GEMUX_MCP_SECRET')
  expect(Object.keys(settings.env)).toEqual(expect.arrayContaining(['PATH']))
  await driver.shutdown()
  expect(context.close).toHaveBeenCalledTimes(1)
  await (await EgoDriver.launch(config)).shutdown()
  await expect(EgoDriver.launch({ ...config, account: 'another@example.invalid' }))
    .rejects.toMatchObject({ code: 'UNSAFE_PROFILE' })
  await symlink(config.profile, join(config.profile, 'alias'))
  await expect(EgoDriver.launch({ ...config, profile: join(config.profile, 'alias') }))
    .rejects.toMatchObject({ code: 'UNSAFE_PROFILE' })
  expect(launch).toHaveBeenCalledTimes(2)
})

test('only navigates owned pages to a bounded Gemini chat ID, and fails closed on navigation errors', async t => {
  const config = await options(t)
  const context = fakeContext()
  const page = {
    goto: vi.fn().mockRejectedValue(new Error('private browser detail')),
    close: vi.fn(async () => {}),
  }
  context.newPage.mockResolvedValue(page)
  const driver = await EgoDriver.launch(config)
  await expect(driver.open('../outside')).rejects.toMatchObject({ code: 'INVALID_CHAT' })
  expect(context.newPage).not.toHaveBeenCalled()
  await expect(driver.open('abc123')).rejects.toMatchObject({ code: 'PAGE_OPEN_FAILED', message: 'PAGE_OPEN_FAILED' })
  expect(page.goto.mock.calls[0][0]).toBe('https://gemini.google.com/app/abc123')
  expect(page.close).toHaveBeenCalledTimes(1)
  await expect(driver.inspect('foreign')).resolves.toEqual({ status: 'missing' })
  await expect(driver.probe('foreign')).resolves.toBe('unknown')
  await driver.shutdown()
  await expect(driver.open()).rejects.toMatchObject({ code: 'PAGE_CLOSED' })
})

const wake = {
  turn_id: 'turn_' + 'a'.repeat(32),
  appMention: '@gemux', mode: 'task', model: 'neon',
  beforeSend: async () => {},
} as const

test('never fills a draft, uses an unrecognized mode, or sends to a cancelled tab', async t => {
  const config = await options(t)
  // Even a caller supplying stale CSS selectors cannot opt back into old modes.
  config.selectors.modeChat = '#modeChat'
  config.selectors.thinkingHigh = '#thinkingHigh'
  const context = fakeContext()
  const page = {
    goto: vi.fn(), close: vi.fn(async () => {}), isClosed: () => false,
    waitForSelector: vi.fn(), evaluate: vi.fn(async () => ({ status: 'blocked', activity: 'unknown' })),
    locator: vi.fn(),
  }
  context.newPage.mockResolvedValue(page)
  const driver = await EgoDriver.launch(config)
  const id = await driver.open()
  for (const removed of [
    { mode: 'chat' }, { mode: 'chat', thinking: 'high' },
    { thinking: 'default' }, { thinking: 'high' }, { allow_chat_fallback: false }, { allow_chat_fallback: true },
  ]) {
    await expect(driver.send(id, { ...wake, ...removed } as typeof wake)).rejects.toMatchObject({ code: 'BROWSER_CONFIG' })
  }
  expect(page.evaluate).not.toHaveBeenCalled()
  await expect(driver.send(id, { ...wake, appMention: '@gemux  extra' }))
    .rejects.toMatchObject({ code: 'BROWSER_CONFIG' })
  await expect(driver.send(id, { ...wake, signal: AbortSignal.abort() }))
    .rejects.toMatchObject({ code: 'CANCELLED' })
  await expect(driver.send(id, wake)).rejects.toMatchObject({ code: 'PAGE_NOT_READY' })
  expect(page.locator).not.toHaveBeenCalled()
  await driver.shutdown()
})

test('a protected page must not be closed even if the tab lease ended first', async t => {
  const config = await options(t)
  const context = fakeContext()
  const page = {
    goto: vi.fn(), close: vi.fn(async () => {}), isClosed: () => false, waitForSelector: vi.fn(),
    evaluate: vi.fn().mockResolvedValueOnce({ status: 'blocked' }).mockResolvedValueOnce({ status: 'deleted' }),
  }
  context.newPage.mockResolvedValue(page)
  const driver = await EgoDriver.launch(config)
  const id = await driver.open('safe-id')
  await expect(driver.close(id)).rejects.toMatchObject({ code: 'PAGE_NOT_READY' })
  expect(page.close).not.toHaveBeenCalled()
  await driver.close(id)
  expect(page.close).toHaveBeenCalledTimes(1)
  await driver.shutdown()
})

test('never guesses the model on a blocked or foreign page', async t => {
  const config = await options(t)
  const context = fakeContext()
  const page = {
    goto: vi.fn(), isClosed: () => false, waitForSelector: vi.fn(),
    evaluate: vi.fn().mockResolvedValue({ status: 'blocked' }),
  }
  context.newPage.mockResolvedValue(page)
  const driver = await EgoDriver.launch(config)
  await expect(driver.available('foreign')).resolves.toEqual([])
  await expect(driver.available(await driver.open())).resolves.toEqual([])
  await driver.shutdown()
})

test('advertises only complete Task options when the page starts in a different mode', async t => {
  const config = await options(t)
  const context = fakeContext()
  const visible = new Set(['account', 'editor', 'modeChat', 'thinkingHigh', 'modelNeon', 'availableTaskCarbon'])
  for (const key of visible) config.selectors[key] = '#' + key
  const page = {
    goto: vi.fn(), isClosed: () => false, waitForSelector: vi.fn(),
    evaluate: async (fn: Function, args: unknown) => runInNewContext('(' + fn + ')(args)', {
      args, location: new URL('https://gemini.google.com/app'), __name: (f: Function) => f,
      HTMLTextAreaElement: class {}, HTMLInputElement: class {},
      getComputedStyle: () => ({ visibility: 'visible' }),
      document: { querySelectorAll: (selector: string) => visible.has(selector.slice(1)) ? [{
        getClientRects: () => [{}], textContent: selector === '#account' ? config.account : '',
        getAttribute: () => null, matches: () => false,
      }] : [] },
    }),
  }
  context.newPage.mockResolvedValue(page)
  const driver = await EgoDriver.launch(config)
  const id = await driver.open()
  await expect(driver.available(id)).resolves.toEqual([{ mode: 'task', model: 'carbon' }])
  visible.delete('modeChat')
  visible.add('modeTask')
  await expect(driver.available(id)).resolves.toEqual([{ mode: 'task', model: 'neon' }, { mode: 'task', model: 'carbon' }])
  await driver.shutdown()
})

test('does not put a ticket into the composer until the selected application is verified', async t => {
  const config = await options(t)
  const context = fakeContext()
  let blocked = false
  const editor = { fill: vi.fn(), press: vi.fn(), waitFor: vi.fn(), click: () => { blocked = true }, isVisible: () => true }
  const page = {
    goto: vi.fn(), isClosed: () => false, waitForSelector: vi.fn(), locator: () => editor,
    evaluate: async () => ({ status: blocked ? 'blocked' : 'ready' }),
    keyboard: { insertText: vi.fn() },
  }
  context.newPage.mockResolvedValue(page)
  const driver = await EgoDriver.launch(config)
  await expect(driver.send(await driver.open(), wake)).rejects.toMatchObject({ code: 'PAGE_NOT_READY' })
  expect(page.keyboard.insertText).not.toHaveBeenCalled()
  await driver.shutdown()
})

test.for(['before_upload', 'after_upload', 'no_files'])('revocation at %s prevents a stale browser commit', async (phase, t) => {
  const config = await options(t)
  config.selectors.fileInput = '#fileInput'
  const context = fakeContext()
  let uploaded = false
  const setInputFiles = async () => { uploaded = true }
  const element = {
    fill: vi.fn(), click: vi.fn(), waitFor: vi.fn(), press: vi.fn(), isVisible: () => true,
    elementHandle: async () => ({ setInputFiles, dispose: async () => {} }),
    nth: () => element, first: () => element, setInputFiles,
  }
  const page = {
    goto: vi.fn(), isClosed: () => false, waitForSelector: vi.fn(), locator: () => element,
    keyboard: { insertText: vi.fn() },
    evaluate: async () => ({ status: 'ready' }),
    waitForFunction: vi.fn(async () => ({ jsonValue: async () => 'unexpected-send', dispose: async () => {} })),
  }
  context.newPage.mockResolvedValue(page)
  const driver = await EgoDriver.launch(config)
  const seen: boolean[] = []
  await expect(driver.send(await driver.open(), {
    ...wake, attachments: phase === 'no_files' ? [] : [{ name: 'sample.txt', mimeType: 'text/plain', buffer: Buffer.from('text') }],
    checkAuthorization: async () => {
      seen.push(uploaded)
      if (phase !== 'after_upload' || uploaded) throw Error('Revoked')
    },
  })).rejects.toMatchObject({ code: 'PAGE_PENDING' })
  expect(seen).toEqual(phase === 'after_upload' ? [false, true] : [false])
  expect(uploaded).toBe(phase === 'after_upload')
  expect(page.waitForFunction).not.toHaveBeenCalled()
  await driver.shutdown()
})

test('only forwards an explicitly recognized reason for a blocked tab', async t => {
  const config = await options(t)
  const context = fakeContext()
  let reason: string | undefined
  const page = {
    goto: vi.fn(), isClosed: () => false, waitForSelector: vi.fn(),
    evaluate: async () => ({ status: 'blocked', reason }),
  }
  context.newPage.mockResolvedValue(page)
  const driver = await EgoDriver.launch(config)
  const id = await driver.open()
  for (reason of [undefined, 'unknown', 'stale user content']) {
    await expect(driver.inspect(id)).resolves.toEqual({ status: 'blocked' })
  }
  for (reason of ['login', 'approval', 'draft']) {
    await expect(driver.inspect(id)).resolves.toEqual({ status: 'blocked', reason })
  }
  await driver.shutdown()
})

test('only an owned page with a distinct browser target can be armed by the host', async t => {
  const config = await options(t)
  const context = fakeContext()
  const page = { goto: vi.fn(), close: vi.fn(), isClosed: () => false, waitForSelector: vi.fn() }
  context.newPage.mockImplementation(async () => ({ ...page, close: async () => {} }))
  const driver = await EgoDriver.launch(config)
  await expect(driver.open()).resolves.toBe('target-1')
  await expect(driver.open()).rejects.toMatchObject({ code: 'PAGE_OPEN_FAILED' })
  await driver.shutdown()
})
