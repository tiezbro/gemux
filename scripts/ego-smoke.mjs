// Run explicitly after pnpm build. Requires an installed Chromium-based binary.
// The registered host is always intercepted in memory, with all other requests blocked.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { chromium } from 'playwright-core'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createPiNorth, startDaemon, EgoDriver } from '../dist/index.js'

const executablePath = process.env.GEMUX_EGO_BINARY
if (!executablePath || !isAbsolute(executablePath)) throw Error('Set GEMUX_EGO_BINARY to an absolute executable path.')
const home = await mkdtemp(join(tmpdir(), 'gemux-ego-smoke-'))
const fixture = `<!doctype html>
<meta charset=utf-8>
<p id=account>owner@example.invalid</p>
<p id=login hidden>login required</p>
<p id=approval hidden>external confirmation</p>
<p id=blocked hidden>unrecognized obstruction</p>
<input id=editor>
<button id=appOption onclick="appChip.hidden=false;editor.value=''">@gemux</button>
<span id=appChip hidden>@gemux</span>
<button id=modeTask onclick="chooseTask.hidden=false;modeTask.hidden=true">task</button>
<button id=chooseTask hidden onclick="modeTask.hidden=false;chooseTask.hidden=true">select task</button>
<span id=availableTaskNeon>task neon</span>
<button id=availableTaskAuto disabled>auto</button>
<span id=availableTaskCarbon hidden>carbon</span>
<span id=modelNeon>Neon</span>
<input type=file id=fileInput multiple onchange="attachment.textContent=this.files[0].name;attachment.hidden=false">
<span id=attachment hidden></span>
<button id=send onclick="go()">post</button>
<p id=active hidden>running</p>
<button id=stopButton hidden onclick="active.hidden=stopButton.hidden=true;stopped.hidden=false">stop</button>
<p id=stopped hidden>stopped</p>
<script>
let count = 0
function go(){
  count++
  const sent=document.createElement('p')
  sent.className='sent'
  sent.textContent=appChip.textContent + editor.value
  document.body.append(sent)
  editor.value=''
  appChip.hidden=attachment.hidden=stopped.hidden=true
  if (location.pathname==='/app') history.replaceState(null,'','/app/' + crypto.randomUUID())
  stopButton.hidden=active.hidden=false
}
</script>`
const selectors = Object.fromEntries([
  'account', 'editor', 'appOption', 'appChip', 'fileInput', 'attachment', 'uploading', 'blocked',
  'modeTask', 'chooseTask', 'modelNeon', 'send', 'active', 'stop', 'stopped', 'deleted',
  'availableTaskNeon', 'availableTaskAuto', 'availableTaskCarbon', 'login', 'approval',
].map(key => [key, '#' + key]))
selectors.stop = '#stopButton'
selectors.sent = '.sent'
let browser
const original = chromium.launchPersistentContext
const pages = []
const blocked = []
chromium.launchPersistentContext = async function (dir, opts) {
  browser = await original.call(this, dir, { ...opts, offline: true, env: { ...opts.env, HOME: home } })
  await browser.route('**/*', route => {
    if (/^https:\/\/gemini\.google\.com\/app(?:\/[a-zA-Z0-9_-]+)?$/.test(route.request().url())) {
      return route.fulfill({ status: 200, contentType: 'text/html', body: fixture })
    }
    blocked.push(route.request().resourceType())
    return route.abort()
  })
  browser.on('page', page => pages.push(page))
  return browser
}

const request = () => ({
  turn_id: 'turn_' + randomBytes(16).toString('hex'), appMention: '@gemux', mode: 'task',
  model: 'neon', beforeSend: async () => {},
})
let driver
try {
  driver = await EgoDriver.launch({
    executablePath, selectors, account: 'owner@example.invalid', timeoutMs: 12_000,
    profile: join(home, 'dedicated'), headless: true,
  })
  for (const concurrency of [2, 4, 6]) {
    const ids = await Promise.all(Array.from({ length: concurrency }, () => driver.open()))
    const chats = await Promise.all(ids.map(async (id, index) => {
      assert.deepEqual(await driver.available(id), [{ mode: 'task', model: 'neon' }])
      const wake = request()
      if (index === 0) Object.assign(wake, {
        attachments: [{ name: 'test.txt', mimeType: 'text/plain', buffer: Buffer.from('test') }],
      })
      const actual = await driver.send(id, wake)
      assert.deepEqual(await driver.available(id), [])
      assert.deepEqual(await driver.inspect(id), { status: 'blocked', chatId: actual })
      assert.equal(await driver.probe(id), 'active')
      await driver.stop(id)
      assert.equal(await driver.probe(id), 'stopped')
      assert.deepEqual(await driver.inspect(id), { status: 'ready', chatId: actual })
      await driver.close(id)
      return actual
    }))
    assert.equal(new Set(chats).size, concurrency)
    const restored = await driver.open(chats[0])
    assert.deepEqual(await driver.inspect(restored), { status: 'ready', chatId: chats[0] })
    assert.equal(await driver.send(restored, request()), chats[0])
    await driver.stop(restored)
    await driver.close(restored)
    console.log('Offline browser tabs, distinct receipts and restored chat:', concurrency)
  }

  const unselected = await driver.open()
  const unselectedPage = pages.at(-1)
  await unselectedPage.click('#modeTask')
  await assert.rejects(driver.send(unselected, { ...request(), mode: 'chat' }), { code: 'BROWSER_CONFIG' })
  await assert.rejects(driver.send(unselected, { ...request(), allow_chat_fallback: false }), { code: 'BROWSER_CONFIG' })
  assert.equal(await unselectedPage.inputValue('#editor'), '')
  assert.deepEqual(await driver.available(unselected), [{ mode: 'task', model: 'neon' }])
  await driver.send(unselected, request())
  assert.equal(await unselectedPage.isVisible('#modeTask'), true)
  assert.equal(await unselectedPage.locator('.sent').count(), 1)
  await driver.stop(unselected)
  await driver.close(unselected)

  await verifySharedEndpoint(driver)
  const multiword = await driver.open()
  const multiwordPage = pages.at(-1)
  await multiwordPage.evaluate(() => {
    appOption.textContent = appChip.textContent = 'Gemux South'
    const other = appOption.cloneNode(true)
    other.textContent = 'Gemux Southern'
    appOption.after(other)
  })
  await driver.send(multiword, { ...request(), appMention: '@Gemux South' })
  await driver.stop(multiword)
  await driver.close(multiword)
  const ambiguous = await driver.open()
  const ambiguousPage = pages.at(-1)
  await ambiguousPage.evaluate(() => {
    const duplicate = appOption.cloneNode(true)
    duplicate.textContent = 'Gemux'
    appOption.after(duplicate)
  })
  await assert.rejects(driver.send(ambiguous, request()), { code: 'PAGE_NOT_READY' })
  assert.equal(await ambiguousPage.locator('.sent').count(), 0)
  assert(!/turn_[a-f0-9]{32}/.test(await ambiguousPage.inputValue('#editor')))
  const id = await driver.open()
  const page = pages.at(-1)
  const visible = async (key, show) => page.locator('#' + key).evaluate((el, yes) => { el.hidden = !yes }, show)
  await visible('blocked', true)
  assert.deepEqual(await driver.inspect(id), { status: 'blocked' })
  await visible('blocked', false)
  await visible('account', false)
  assert.deepEqual(await driver.inspect(id), { status: 'blocked' })
  await visible('login', true)
  assert.deepEqual(await driver.inspect(id), { status: 'blocked', reason: 'login' })
  await visible('login', false)
  await visible('approval', true)
  assert.deepEqual(await driver.inspect(id), { status: 'blocked' })
  await visible('account', true)
  assert.deepEqual(await driver.inspect(id), { status: 'blocked', reason: 'approval' })
  await visible('approval', false)
  await page.fill('#editor', 'Existing draft')
  assert.deepEqual(await driver.inspect(id), { status: 'blocked', reason: 'draft' })
  assert.deepEqual(await driver.available(id), [])
  await assert.rejects(driver.send(id, request()), { code: 'PAGE_NOT_READY' })
  assert.equal(await page.inputValue('#editor'), 'Existing draft')
  await page.fill('#editor', '')
  const cancel = new AbortController()
  await assert.rejects(driver.send(id, { ...request(), signal: cancel.signal,
    beforeSend: async () => cancel.abort(),
  }), { code: 'PAGE_PENDING' })
  await assert.rejects(driver.send(id, request()), { code: 'PAGE_PENDING' })
  assert.equal(await page.locator('.sent').count(), 0)

  const race = await driver.open()
  const altered = pages.at(-1)
  await assert.rejects(driver.send(race, { ...request(),
    beforeSend: async () => altered.evaluate(() => document.querySelector('#account').textContent = 'changed'),
  }), { code: 'PAGE_PENDING' })
  assert.equal(await altered.locator('.sent').count(), 0)
  const wrongMode = await driver.open()
  const switched = pages.at(-1)
  await assert.rejects(driver.send(wrongMode, { ...request(),
    beforeSend: async () => switched.click('#modeTask'),
  }), { code: 'PAGE_PENDING' })
  assert.equal(await switched.locator('.sent').count(), 0)
  const wrongApp = await driver.open()
  const other = pages.at(-1)
  await other.evaluate(() => document.querySelector('#appChip').textContent = '@another')
  await assert.rejects(driver.send(wrongApp, request()), { code: 'PAGE_NOT_READY' })
  assert.equal(await other.inputValue('#editor'), '')
  for (const tamper of ['prefix', 'suffix', 'wrong-app', 'missing-app', 'duplicate', 'newer-message']) {
    const id = await driver.open()
    const tab = pages.at(-1)
    await tab.evaluate(mode => {
      const post = window.go
      window.go = () => {
        post()
        const line = document.querySelector('.sent')
        if (mode === 'prefix') line.textContent = 'unrelated ' + line.textContent
        if (mode === 'suffix') line.textContent += ' EXTRA'
        if (mode === 'wrong-app') line.textContent = line.textContent.replace('@gemux', '@other')
        if (mode === 'missing-app') line.textContent = line.textContent.replace('@gemux ', '')
        if (mode === 'duplicate') line.after(line.cloneNode(true))
        if (mode === 'newer-message') {
          const next = line.cloneNode(true)
          next.textContent = 'A different user message'
          line.after(next)
        }
      }
    }, tamper)
    await assert.rejects(driver.send(id, request()), { code: 'PAGE_PENDING' }, tamper)
    await assert.rejects(driver.send(id, request()), { code: 'PAGE_PENDING' })
    assert.equal(await tab.evaluate(() => count), 1)
  }
  for (const afterUpload of [false, true]) {
    const lease = await driver.open()
    const source = pages.at(-1)
    const uploaded = () => source.locator('#fileInput').evaluate(input => input.files.length)
    await assert.rejects(driver.send(lease, {
      ...request(), attachments: [{ name: 'fixture.txt', mimeType: 'text/plain', buffer: Buffer.from('test') }],
      checkAuthorization: async () => {
        if (!afterUpload || await uploaded()) throw Error('Revoked')
      },
    }), { code: 'PAGE_PENDING' })
    assert.equal(await uploaded(), afterUpload ? 1 : 0)
    assert.equal(await source.locator('.sent').count(), 0)
  }
  console.log('Draft, cancellation, blocked states, revocation before/after upload and no blind retries passed. Offline.')
} finally {
  chromium.launchPersistentContext = original
  if (driver) await driver.shutdown()
  else await browser?.close()
  await rm(home, { recursive: true, force: true })
}


// Offline DOM and synthetic SDK clients exercise both actual MCP listeners.
// The shared south endpoint routes calls by the ticket in each confirmed wake.
async function verifySharedEndpoint(driver) {
  const configPath = join(home, 'config.yaml')
  const env = Object.fromEntries(['SOUTH', 'ADMIN', 'HOST'].map(k => [k, randomBytes(32).toString('hex')]))
  const keys = ['first', 'second']
  const workspaces = Object.fromEntries(keys.map(key => [key, { root: join(home, key) }]))
  const values = keys.map(() => randomBytes(8).toString('hex'))
  for (const [i, { root }] of Object.values(workspaces).entries()) {
    await mkdir(root)
    await writeFile(join(root, 'sample.txt'), values[i])
  }
  await writeFile(configPath, JSON.stringify({
    server: { mcp_secret: '${SOUTH}', admin_token: '${ADMIN}', public_host: '127.0.0.1' },
    upstream_agents: [{ id: 'pi', token: '${HOST}', type: 'native', adapter: 'pi', workspaces: keys }],
    workspaces,
  }))
  const daemon = await startDaemon({
    configPath, stateDir: join(home, 'state'), testLoopback: true, env,
    web: { driver, limits: () => ({ tabs: 2, concurrency: 2 }) },
  })
  const clients = []
  const outcomes = []
  try {
    const pi = createPiNorth({ agent: 'pi', token: env.HOST, testLoopbackUrl: daemon.northUrl })
    const calls = []
    for (const key of keys) {
      const opened = browser.waitForEvent('page', { timeout: 15_000 })
      const result = pi.north({
        agent: 'pi', caller: 'fixture', cwd: workspaces[key].root, session_id: 'shared',
        modes: ['readonly'], trigger: 'manual',
      }, 'delegate_turn', { delegation_id: key, prompt: 'Read the sample.', deadline: Date.now() + 30000 })
      outcomes.push(result)
      const page = await Promise.race([opened, result.then(() => assert.fail('No page'))])
      const line = await page.locator('.sent').textContent()
      const turn_id = line.match(/^@gemux Call claim_turn with turn_id="(turn_[a-f0-9]{32})"\. Follow the task and use submit_turn to finish\.$/)?.[1]
      assert(turn_id)
      const client = new Client({ name: 'synthetic', version: '1' })
      clients.push(client)
      await client.connect(new StreamableHTTPClientTransport(new URL(daemon.southUrl)))
      calls.push({ client, turn_id, page })
    }
    assert.equal(new Set(calls.map(call => call.turn_id)).size, 2)
    assert.equal(new Set(calls.map(call => call.page.url())).size, 2)
    await Promise.all(calls.map(async ({ client, turn_id, page }, i) => {
      const call = async (name, extra) => {
        const response = await client.callTool({ name, arguments: { turn_id, ...extra } })
        assert.equal(response.isError, false, name)
        return response.structuredContent
      }
      const denied = await client.callTool({ name: 'claim_turn', arguments: { turn_id: 'turn_' + '0'.repeat(32) } })
      assert(denied.isError && !JSON.stringify(denied).includes('sample.txt'))
      await call('claim_turn')
      const { items } = await call('batch_read', { items: [{ path: 'sample.txt' }] })
      assert.equal(items[0].text, values[i])
      await call('submit_turn', { action: 'deliver', operation_id: 'final', body: items[0].text })
      assert.equal((await outcomes[i]).delivery.body, values[i])
      assert.equal(await page.locator('.sent').count(), 1)
      const expired = await client.callTool({ name: 'claim_turn', arguments: { turn_id } })
      assert(expired.isError && !JSON.stringify(expired).includes('sample.txt'))
    }))
    console.log('Offline Ego + native MCP: 2 isolated reads, unknown and revoked tickets refused, 2 original deliveries.')
  } finally {
    await Promise.allSettled(clients.map(client => client.close()))
    await daemon.close()
    await Promise.allSettled(outcomes)
  }
}
