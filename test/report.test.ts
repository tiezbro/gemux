import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { parseConfig } from '../src/config/schema.js'
import { answerReport, deploymentReport } from '../src/hosts/report.js'

const cli = fileURLToPath(new URL('../scripts/cli.mjs', import.meta.url))
const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', cli, ...args], {
  env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 20_000,
})
const secrets = () => randomBytes(32).toString('hex')
const config = parseConfig({
  server: { public_host: '127.0.0.1', mcp_secret: secrets(), admin_token: secrets() },
  bridge: { port: 8791, public_origin: 'https://tools.example.org', private_origin: 'https://dev.sample.ts.net:8443' },
  upstream_agents: [], workspaces: {},
})

it('only requests an authenticated deployment report from the matching local service', async () => {
  const log: string[] = []
  const state = '/demo/state'
  let corrupt = false
  const service = createServer(async (req,res) => {
    log.push(JSON.stringify([req.url, req.headers]))
    const response = await answerReport(req, config, state, async () => ({
      version: '0.3.1', managementUrl: config.bridge!.private_origin, hostOnline: true, remote: true,
    }))
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(corrupt ? JSON.stringify({hostOnline:true, managementUrl:'https://invalid.example'}) : await response.text())
  })
  service.listen(0,'127.0.0.1')
  await once(service,'listening')
  onTestFinished(() => {service.close();service.closeAllConnections()})
  const address = service.address()
  if (!address || typeof address === 'string') throw Error()
  expect(await deploymentReport(config, state, address.port)).toMatchObject({
    daemon:'online', hostOnline:true, managementUrl:config.bridge!.private_origin,
  })
  expect(await deploymentReport(config, state + '-other', address.port)).toMatchObject({daemon:'unconfirmed'})
  corrupt = true
  expect(await deploymentReport(config, state, address.port)).toMatchObject({
    daemon:'unconfirmed', managementUrl:config.bridge!.private_origin,
  })
  const local = {...config, bridge:undefined}
  expect(await deploymentReport(local, state, address.port)).toMatchObject({
    daemon:'unconfirmed', managementUrl:'http://127.0.0.1:8788/', remote:false,
  })
  expect(log.join('')).not.toContain(config.server.admin_token)
  expect(log.join('')).not.toContain(config.server.mcp_secret)
  expect(log.join('')).not.toContain(state)
  expect((await fetch('http://127.0.0.1:' + address.port + '/console-api/report')).ok).toBe(false)
})

it('advertises the private address offline without asserting connectivity or printing secrets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gemux-report-'))
  onTestFinished(() => rm(dir,{recursive:true,force:true}))
  const home = join(dir,'private')
  expect(run('--help').stdout).toContain('--report')
  const project = await mkdtemp(join(dir,'project-'))
  expect(run('--init',home,'--project',project,'--private-origin',config.bridge!.private_origin!,
    '--public-origin', config.bridge!.public_origin!).status).toBe(0)
  const args = ['--report','--config',join(home,'gemux.yaml'),'--env-file',join(home,'credentials.env'),'--state-dir',join(home,'state')]
  const res = run(...args)
  expect(res.status).toBe(0)
  expect(JSON.parse(res.stdout)).toMatchObject({daemon:'unconfirmed',remote:true,managementUrl:config.bridge!.private_origin})
  expect(res.stdout + res.stderr).not.toMatch(/tools\.example|[a-f0-9]{64}|\/mcp\//)
  expect(run(...args,'--network-plan').status).toBe(1)
}, 60000)
