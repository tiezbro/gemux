import { parseArgs } from 'node:util'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { startDaemon } from './daemon.js'
import { launchEgo } from './browser/runtime.js'
import { ConfigManager } from './config/manager.js'
import { problem } from './config/schema.js'
import { Store } from './store/repositories.js'
import { toolError } from './mcp/results.js'
import { version } from './version.js'

const usage = [
  'Usage: gemux --config FILE --state-dir DIR [--env-file FILE] [--browser-check | --browser-login]',
  '       gemux --self-test     Check local MCP, Git, parsers and SQLite using a synthetic executor.',
  '       gemux --version | -v',
  '       gemux --help | -h',
].join('\n')

/** Explicit, foreground setup. No listener, external tool call or model prompt. */
async function inspectBrowser(path: string, dir: string, envFile: string | undefined, login: boolean) {
  if (login && (!process.stdin.isTTY || !process.stdout.isTTY)) throw problem('INTERACTIVE_REQUIRED')
  const stateDir = resolve(dir)
  const config = await ConfigManager.open(path, { envFile, stateDir })
  let state: Store | undefined
  try {
    if (config.current.egolite.launch !== 'start') throw problem('BROWSER_CONFIG')
    state = new Store(stateDir)
    const browser = await launchEgo(config.current, stateDir, login)
    try {
      if (login) {
        await browser.showLogin()
        const terminal = createInterface({ input: process.stdin, output: process.stdout })
        try {
          await terminal.question('Sign in inside the dedicated browser window, then press Enter here. ')
        } finally { terminal.close() }
      }
      const page = await browser.open()
      const status = await browser.inspect(page)
      if (status.status !== 'ready') throw problem('PAGE_NOT_READY')
      const available = await browser.available(page)
      console.log(JSON.stringify({ page: 'ready', available, source: 'unverified', dispatched: false }))
    } finally { await browser.shutdown() }
  } finally {
    state?.close()
    config.close()
  }
}

try {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      'state-dir': { type: 'string' },
      'env-file': { type: 'string' },
      'browser-check': { type: 'boolean' },
      'browser-login': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
      'self-test': { type: 'boolean' },
    },
  })
  if (values.version) {
    console.log(version)
  } else if (values.help) {
    console.log(usage)
  } else if (values['self-test']) {
    const { selfTest } = await import('./self-test.js')
    await selfTest()
  } else if (!values.config || !values['state-dir'] || values['env-file'] === '' ||
      (values['browser-check'] && values['browser-login'])) {
    console.error(usage)
    process.exitCode = 1
  } else if (values['browser-check'] || values['browser-login']) {
    await inspectBrowser(values.config, values['state-dir'], values['env-file'], !!values['browser-login'])
  } else {
    await startDaemon({
      configPath: values.config, stateDir: values['state-dir'], envFile: values['env-file'],
    })
    console.log('gemux listening. No executor connected (NOT_CONNECTED).')
  }
} catch (error) {
  // Never print parser messages, user-supplied paths or credential-bearing URLs.
  console.error('gemux failed to start (' + toolError(error).code + ')')
  process.exitCode = 1
}
