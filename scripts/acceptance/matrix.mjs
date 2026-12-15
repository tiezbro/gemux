// An isolated live runner, never an installed service. No mock or bearer fallback.
// Start --blind-only first. Keep the same bridge key and inspect the browser-side
// transcript digests independently before passing --gate to any write scenario.
import { randomBytes } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { prepareTree, digest, short, paths, scenarios } from './fixture.mjs'
import { collectEvidence, checkGate, requireFact, saveGate } from './evidence.mjs'
import { loadPi, openPi } from './pi-host.mjs'

const usage = [
  'node scripts/acceptance/matrix.mjs --sdk /pi/package --root /fresh/run --port 8791 --blind-only [--lanes 2|4|6]',
  'node scripts/acceptance/matrix.mjs --sdk /pi/package --root /fresh/run --port 8791',
  '  --kind direct|handoff|interrupted|conflict|project|auto-handoff|auto-interrupted|auto-conflict|all --gate /approved/run/blind.json [--audit]',
  '  --pi-dir /private/pi-config --provider PROVIDER --model MODEL',
  'Read GEMUX_BRIDGE_TOKEN from the private launch environment. Never put it in a prompt or URL.',
  'The gate requires the same key. Review the independent Mac host evidence before using it.',
].join('\n')

function options() {
  const { values: input } = parseArgs({ options: {
    sdk: { type: 'string' }, root: { type: 'string' }, port: { type: 'string', default: '8791' },
    provider: { type: 'string' }, model: { type: 'string' }, 'pi-dir': { type: 'string' },
    lanes: { type: 'string',default:'2' }, audit: { type: 'boolean' }, kind: { type: 'string' }, gate: { type: 'string' }, 'blind-only': { type: 'boolean' },
  } })
  requireFact(['2','4','6'].includes(input.lanes),'INVALID_LANES')
  const automatic = input.kind?.startsWith('auto-')
  const kind = automatic ? input.kind.slice(5) : input.kind
  const kinds = input['blind-only'] ? [...'abcdef'.slice(0,Number(input.lanes))].map(c=>'blind-'+c)
    : kind === 'all' ? scenarios : [kind]
  const token = process.env.GEMUX_BRIDGE_TOKEN
  delete process.env.GEMUX_BRIDGE_TOKEN
  requireFact(token && /^[!-~]{32,4096}$/.test(token), 'INVALID_BRIDGE_TOKEN')
  requireFact(input.root && isAbsolute(input.root) && input.sdk && isAbsolute(input.sdk), 'ABSOLUTE_PATH_REQUIRED')
  requireFact(/^\d+$/.test(input.port) && +input.port >= 1024 && +input.port <= 65535, 'INVALID_PORT')
  if (input['blind-only']) {
    requireFact(!input.kind && !input.gate, 'INVALID_BLIND_OPTIONS')
    return { kinds, sdk: input.sdk, root: input.root, token, port: +input.port }
  }
  requireFact(kinds.every(k => scenarios.includes(k) || k==='project') && input.gate && isAbsolute(input.gate), 'BLIND_GATE_REQUIRED')
  const upstream = kinds.some(k => !['direct','project'].includes(k))
  const piDir = upstream ? input['pi-dir'] : undefined
  if (upstream) requireFact(piDir && isAbsolute(piDir) && input.provider && input.model, 'PI_MODEL_REQUIRED')
  return { kinds, automatic, sdk: input.sdk, root: input.root, token, port: +input.port, gate: input.gate, audit: input.audit,
    piDir, provider: upstream && input.provider, model: upstream ? input.model : undefined }
}

async function validatePair(context, trees) {
  const { runtime, registerPi, remote, observers, root, token, log } = context
  const members = []
  const bothActive = () => {
    const both = members.length === trees.length && members.every(({ data: { state } }) =>
      state.armed && state.confirmed && !state.retired && !state.lost)
    if (both) for (const member of members) member.data.state.overlap = true
    return both
  }
  try {
    for (const tree of trees) {
      const data = collectEvidence(tree, log, bothActive)
      const host = await openPi(runtime, tree, {
        registerPi, remote, observe(actor) {
          observers.set(actor.delegation_id, data)
          log({ kind: tree.kind, event: 'admitted', delegation: short(actor.delegation_id), owner: short(actor.session_id) })
        },
      })
      members.push({ host, data })
    }
    await Promise.all(members.map(async ({ host, data }) => {
      const receipt = await host.command('/gemux Read probe.txt in this worktree via batch_read. ' +
        'Deliver its text exactly, with no quotation marks, code fences or introduction.')
      const reply = receipt.details
      requireFact(reply.status === 'completed' && reply.delivery?.source === 'original' && reply.binding_id,
        'NO_ORIGINAL_DELIVERY')
      const resumed = await host.command('/gemux-resume ' + reply.delegation_id)
      requireFact(resumed.details.binding_id === reply.binding_id && !host.count(), 'PI_RECEIPT_REPLAY')
      Object.assign(data.state, {
        binding: short(reply.binding_id), owner: host.owner,
        received: digest(receipt.content), resumed: digest(resumed.content),
      })
    }))
    const pair = members.map(({ data }) => data.state)
    // The Pi callback may win the race with the final tool acknowledgement.
    for (let i = 0; i < 80 && !pair.every(t => t.retired && t.submitted); i++) await sleep(100)
    await saveGate(join(root, 'blind.json'), token, pair)
    log({ event: 'blind-pair-matched', lanes: pair.length, overlap: pair.every(t => t.overlap), modelTurns: 0,
      next: 'Reconcile the browser host evidence before approving any write test.' })
    // Keep the authenticated listener open for the browser host's post-retirement
    // negative controls. Both turns are already revoked, without a new dispatch.
    await sleep(5_000)
  } finally {
    for (const { host } of members) host.dispose()
  }
}

export async function runMatrix(input) {
  const { startDaemon, createPiNorth, registerPi } = await import('../../dist/index.js')
  if (input.gate) await checkGate(input.gate, input.token)
  await mkdir(input.root, { mode: 0o700 })
  const root = await realpath(input.root)
  const log = record => {
    const line = JSON.stringify({ time: new Date().toISOString(), ...record }) + '\n'
    appendFileSync(join(root, 'events.jsonl'), line, { mode: 0o600 })
    process.stdout.write(line)
  }
  process.env.PI_OFFLINE = '1'
  process.env.PI_CODING_AGENT_DIR = join(root, 'pi')
  const runtime = await loadPi({ ...input, root })
  const project = input.kinds[0] === 'project' ? await import('./live-project.mjs') : undefined
  const trees = await Promise.all(input.kinds.map(kind => project ? project.prepareProject(root) : prepareTree(root, kind)))
  const name = 'pi'
  const workspaces = Object.fromEntries(trees.map(t => [t.kind, { ...t.workspace, turn_timeout_sec: 1200 }]))
  const configPath = join(root, 'gemux.yaml')
  const stateDir = join(root, 'state')
  const key = () => randomBytes(32).toString('hex')
  const dataPort = Number(process.env.GEMUX_ACCEPTANCE_PORT ?? 0)
  const south = process.env.GEMUX_ACCEPTANCE_SOUTH
  delete process.env.GEMUX_ACCEPTANCE_SOUTH
  requireFact(Number.isInteger(dataPort) && (!dataPort || (dataPort >= 1024 && dataPort <= 65535 &&
    /^[0-9a-f]{64}$/.test(south ?? ''))), 'INVALID_ACCEPTANCE_ENDPOINT')
  const env = { HOST: key(), SOUTH: south ?? key(), ADMIN: key() }
  const mention = process.env.GEMUX_ACCEPTANCE_MENTION ?? '@gemux'
  requireFact(/^@[a-zA-Z0-9_.-]+(?: [a-zA-Z0-9_.-]+)*$/.test(mention) && mention.length <= 65, 'INVALID_MENTION')
  await writeFile(configPath, JSON.stringify({
    server: { public_host: '127.0.0.1', app_mention: mention, mcp_secret: '${SOUTH}', admin_token: '${ADMIN}' },
    upstream_agents: [{
      id: name, type: 'native', adapter: 'pi', token: '${HOST}', workspaces: Object.keys(workspaces),
      modes: input.gate ? ['readonly', 'patch'] : ['readonly'],
    }],
    workspaces,
  }), { mode: 0o600, flag: 'wx' })
  const observers = new Map()
  let ready
  const connected = new Promise(resolve => { ready = resolve })
  const bridge = {
    token: input.token, port: input.port, capacity: 6, onConnect: ready,
    checks: input.gate && !project ? trees.map(t => ({ root: t.root, paths, check: t.check })) : [],
    allowTool: event => observers.get(event.wake.delegation_id)?.allow?.(event) ?? observers.has(event.wake.delegation_id),
    onTool: event => observers.get(event.wake.delegation_id)?.tool(event),
    onEvent: event => observers.get(event.delegation_id)?.event(event),
  }
  const daemon = await startDaemon({ configPath, stateDir, env, bridge, testLoopback: { data: dataPort, control: 0 } })
  try {
    const remote = createPiNorth({ agent: name, token: env.HOST, testLoopbackUrl: daemon.northUrl })
    const context = { ...input, runtime, registerPi, remote, observers, root, log, daemon }
    log({ event: 'waiting-for-browser', sdk: runtime.version, port: input.port })
    const abort = new AbortController()
    try {
      await Promise.race([connected, sleep(dataPort ? 3_600_000 : 300_000, null, { signal: abort.signal }).then(() => {
        requireFact(false, 'BROWSER_NOT_CONNECTED')
      })])
    } finally { abort.abort() }
    log({ event: 'browser-connected' })
    if (!input.gate) return await validatePair(context, trees)
    const { exercise } = await import('./scenarios.mjs')
    for (const tree of trees) {
      if (project) await project.exerciseProject(context,tree)
      else if (input.automatic) await (await import('./automatic.mjs')).exerciseAutomatic(context,tree,tree.kind)
      else await exercise(context, tree)
    }
    // Leave time for the paired host to observe retirement and for the
    // final native response to reach its caller before stopping this fixture.
    await sleep(5000)
  } finally {
    await daemon.close()
    await runtime.modelRuntime.settleCredentialWrites()
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.umask(0o077)
  if (process.argv.includes('--help')) console.log(usage)
  else {
    try { await runMatrix(options()) }
    catch (error) {
      const reason = /^[A-Z][A-Z0-9_]{1,63}$/.test(error?.code) ? error.code : 'MATRIX_FAILED'
      // SDK errors can contain secrets, paths, provider responses and model text.
      console.error(JSON.stringify({ event: 'stopped', reason }))
      process.exitCode = 1
    }
  }
}
