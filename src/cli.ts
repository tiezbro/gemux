import { parseArgs } from 'node:util'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { deploymentReport } from './hosts/report.js'
import { load } from './config/file.js'
import { verifyListener } from './hosts/listener-proof.js'
import { applyNetwork } from './hosts/network-apply.js'
import { bootstrap } from './hosts/bootstrap.js'
import { initialize, networkPlan } from './hosts/setup.js'
import { hostNames, runOnboarding } from './hosts/onboard.js'
import { runHostHook } from './hosts/stdio-hook.js'
import { runStdioHost } from './hosts/stdio.js'
import { userUnit } from './hosts/autostart.js'
import { startDaemon } from './daemon.js'
import { launchEgo } from './browser/runtime.js'
import { ConfigManager } from './config/manager.js'
import { problem } from './config/schema.js'
import { Store } from './store/repositories.js'
import { toolError } from './mcp/results.js'
import { approveSetup } from './control-web/credentials.js'
import { version } from './version.js'

const usage = [
  'Usage: gemux --config FILE --state-dir DIR [--env-file FILE] [--browser-check | --browser-login]',
  '       gemux --report --config FILE --state-dir DIR [--env-file FILE]',
  '       Read the deployment report. Offline results show the configured management URL without claiming connectivity.',
  '       gemux --setup DIR --project ROOT --agent omp|hermes [--apply REVISION]',
  '              [--private-origin HTTPS_ORIGIN] [--public-origin HTTPS_ORIGIN] [--verify RELATIVE_NODE_SCRIPT]',
  '       Preview first. Apply only the returned revision to register the selected client.',
  '       gemux --init DIR --project ROOT [--agent omp|hermes] [--verify RELATIVE_NODE_SCRIPT]',
  '              [--public-origin HTTPS_ORIGIN] [--private-origin https://machine.tail.ts.net:8443]',
  '       --init --agent registers the selected native adapter with host policy. Use --onboard to install the client.',
  '       gemux --approve-setup DEVICE_ID --state-dir DIR     Approve your first browser on the service host.',
  '       gemux --network-apply private|public|both --config FILE --state-dir DIR [--env-file FILE]',
  '       Apply authorized mappings to the verified running daemon. Public enables a public MCP endpoint.',
  '       gemux --network-plan [--config FILE [--env-file FILE]]',
  '       Read-only Tailscale plan. Verify the private listener (8792) and MCP-only listener (8787 by default)',
  '       before applying any suggested routes. Never forward 8788 or the browser bridge.',
  '       gemux --stdio AGENT --config FILE [--env-file FILE]',
  '       gemux --onboard HOST --config FILE [--agent ID] [--env-file FILE] [--remove] [--apply REVISION] [--restore ID]',
  '       HOST = list | ' + hostNames.join(' | ') + ' (comma-separated host and agent lists are supported)',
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
      console.log(JSON.stringify({ page: 'ready', available, dispatched: false }))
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
      init: {type:'string'}, project:{type:'string'}, 'public-origin':{type:'string'}, verify:{type:'string'},
      'private-origin': { type: 'string' },
      setup: { type: 'string' }, 'network-apply': { type: 'string' },
      report: {type:'boolean'},
      'network-plan': { type: 'boolean' },
      'host-hook': { type: 'string' },
      stdio: { type: 'string' }, onboard: { type: 'string' }, agent: { type: 'string' },
      remove: { type: 'boolean' }, apply: { type: 'string' }, restore: { type: 'string' },
      'state-dir': { type: 'string' }, 'approve-setup': { type: 'string' },
      'env-file': { type: 'string' },
      'browser-check': { type: 'boolean' },
      'browser-login': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
      'self-test': { type: 'boolean' },
    },
  })
  if (values.report) {
    if (!values.config || !values['state-dir'] || values['env-file'] === '' ||
        Object.keys(values).some(k => !['report','config','state-dir','env-file'].includes(k))) {
      throw problem('INVALID_REQUEST')
    }
    const stateDir = resolve(values['state-dir'])
    const { config } = await load(resolve(values.config), {stateDir, envFile:values['env-file']})
    console.log(JSON.stringify(await deploymentReport(config, stateDir)))
  } else if (values.version) {
    console.log(version)
  } else if (values.help) {
    console.log(usage)
  } else if (values.setup !== undefined) {
    if (!values.setup || !values.project || !values.agent ||
        (values.apply !== undefined && !/^[a-f0-9]{64}$/.test(values.apply)) ||
        Object.keys(values).some(k => !['setup','project','agent','apply','verify','private-origin','public-origin'].includes(k))) {
      throw problem('INVALID_REQUEST')
    }
    const report = await bootstrap({
      directory:values.setup, project:values.project, agent:values.agent, verify:values.verify, apply:values.apply,
      privateOrigin:values['private-origin'], publicOrigin:values['public-origin'],
    }, { cliPath: process.env.GEMUX_MANAGED_CLI || undefined })
    console.log(JSON.stringify(report))
    if (report.status === 'blocked') process.exitCode = 1
  } else if (values['network-apply'] !== undefined) {
    const mode = values['network-apply']
    if ((mode !== 'private' && mode !== 'public' && mode !== 'both') ||
        !values.config || !values['state-dir'] || values['env-file'] === '' ||
        Object.keys(values).some(k => !['network-apply','config','env-file','state-dir'].includes(k))) {
      throw problem('INVALID_REQUEST')
    }
    const result = await applyNetwork({ mode, configPath:values.config, stateDir:values['state-dir'],
      envFile:values['env-file'], verifyListener })
    console.log(JSON.stringify({ ...result, verified:'local_mappings', next:'check_https_and_delegate_readonly' }))
  } else if (values['private-origin'] !== undefined && !values.init) {
    throw problem('INVALID_REQUEST')
  } else if (values['approve-setup'] !== undefined) {
    if (!values['state-dir'] || Object.keys(values).length !== 2) throw problem('INVALID_REQUEST')
    await approveSetup(resolve(values['state-dir']), values['approve-setup'])
    console.log(JSON.stringify({ approved:true, next:'Set a new password in the approved browser.' }))
  } else if (values['network-plan']) {
    if (Object.keys(values).some(key => !['network-plan', 'config', 'env-file'].includes(key)) ||
        values.config === '' || values['env-file'] === '' || (values['env-file'] && !values.config)) {
      throw problem('INVALID_REQUEST')
    }
    console.log(JSON.stringify(await networkPlan({ configPath: values.config, envFile: values['env-file'] })))
  } else if (values['self-test']) {
    const { selfTest } = await import('./self-test.js')
    await selfTest()
  } else if (values.init) {
    if (Object.keys(values).some(key => !['init', 'project', 'public-origin', 'private-origin', 'verify', 'agent'].includes(key))) {
      throw problem('INVALID_REQUEST')
    }
    console.log(JSON.stringify(await initialize({
      directory: values.init, project: values.project, publicOrigin: values['public-origin'],
      privateOrigin: values['private-origin'], agent: values.agent, verify: values.verify,
    })))
  } else if (values['host-hook']) {
    if (!values.agent || !values.config || values.onboard || values.stdio) throw problem('INVALID_REQUEST')
    await runHostHook({host: values['host-hook'], agent: values.agent, configPath: resolve(values.config),
      envFile: values['env-file'] && resolve(values['env-file'])})
  } else if (values.stdio || values.onboard) {
    if (!values.config || (values.stdio && values.onboard) || values['browser-check'] || values['browser-login'] ||
        (values.stdio && (values.apply || values.restore || values.remove || values.agent))) throw problem('INVALID_REQUEST')
    const configPath = resolve(values.config)
    const envFile = values['env-file'] && resolve(values['env-file'])
    if (values.stdio) {
      await runStdioHost({ agent: values.stdio, configPath, envFile })
    } else {
      console.log(JSON.stringify(await runOnboarding({
        host: values.onboard!, agent: values.agent, remove: values.remove, apply: values.apply, restore: values.restore,
        configPath, envFile,
      })))
    }
  } else if (values.apply || values.agent || values.restore || values.remove || !values.config || !values['state-dir'] || values['env-file'] === '' ||
      (values['browser-check'] && values['browser-login'])) {
    console.error(usage)
    process.exitCode = 1
  } else if (values['browser-check'] || values['browser-login']) {
    await inspectBrowser(values.config, values['state-dir'], values['env-file'], !!values['browser-login'])
  } else {
    const daemon = await startDaemon({
      autostart: userUnit(), onboarding: { cliPath: process.env.GEMUX_MANAGED_CLI || undefined },
      configPath: values.config, stateDir: values['state-dir'], envFile: values['env-file'],
    })
    console.log(daemon.bridge ? 'gemux listening. Waiting for the paired browser host.'
      : daemon.web ? 'gemux listening. Managed browser enabled.' : 'gemux listening. No executor connected (NOT_CONNECTED).')
  }
} catch (error) {
  // Never print parser messages, user-supplied paths or credential-bearing URLs.
  console.error('gemux failed to start (' + toolError(error).code + ')')
  process.exitCode = 1
}
