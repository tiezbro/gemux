import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Wake } from './browser/dispatcher.js'
import { startDaemon } from './daemon.js'
import { outputs, northResult } from './mcp/outputs.js'
import { PathGuard } from './sandbox/path-guard.js'
import { WorkspaceReader } from './sandbox/reader.js'
import { version } from './version.js'

/** Exercise the installed build with an isolated Git tree and temporary credentials. */
export async function selfTest() {
  const home = mkdtempSync(join(tmpdir(), 'gemux-self-test-'))
  try {
    console.log('Local self-test using a synthetic executor. No Gemini account or browser required.')
    await verify(home)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

async function verify(home: string) {
  const root = join(home, 'fixture')
  mkdirSync(root)
  const samples = {
    'test.ts': 'function typed(): number { return 42 }',
    'test.tsx': 'function TypedView() { return <p /> }',
    'test.js': 'function plain() {}',
    'test.jsx': 'function View() { return <p /> }',
    'test.rs': 'fn rust() {}',
    'test.go': 'package main\nfunc main() {}\n',
    'test.py': 'def python():\n    pass\n',
  }
  for (const [file, source] of Object.entries(samples)) writeFileSync(join(root, file), source)
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', timeout: 10_000,
    env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  })
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Seed fixture')
  const outline = await new WorkspaceReader(new PathGuard(root)).outline({})
  assert.equal(outline.incomplete, false)
  assert.equal(outline.files.length, 7)
  for (const file of outline.files) assert.equal(file.quality, 'complete', file.path)
  assert.deepEqual(outline.files.flatMap(file => file.symbols.map(symbol => symbol.name)).sort(),
    ['TypedView', 'View', 'main', 'plain', 'python', 'rust', 'typed'])
  console.log('WASM parsed TypeScript, TSX, JavaScript, JSX, Rust, Go and Python.')
  await delegate(home, root, samples['test.ts'])
  assert.equal(git('status', '--porcelain'), '')
}

async function delegate(home: string, root: string, source: string) {
  const env = {
    GEMUX_WORKSPACE_ROOT: root,
    GEMUX_AGENT_TOKEN: randomBytes(32).toString('hex'),
    GEMUX_ADMIN_TOKEN: randomBytes(32).toString('hex'),
    GEMUX_MCP_SECRET: randomBytes(32).toString('hex'),
  }
  let dispatch!: (value: Wake) => void
  const wake = new Promise<Wake>(resolve => { dispatch = resolve })
  const stateDir = join(home, 'state')
  const daemon = await startDaemon({
    configPath: fileURLToPath(new URL('../gemux.example.yaml', import.meta.url)), env, stateDir, testLoopback: true,
    resolveHost: agent => ({ agent, caller: 'fixture', session_id: 'smoke', cwd: root }),
    dispatcher: { dispatch },
  })
  const clients: Client[] = []
  async function connect(url: string, token: string, tools: number) {
    const client = new Client({ name: 'smoke', version: '1' })
    clients.push(client)
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: 'Bearer ' + token } },
    })
    await client.connect(transport)
    assert.equal(client.getServerVersion()?.version, version)
    assert.equal(transport.protocolVersion, '2025-11-25')
    assert.equal((await client.listTools()).tools.length, tools)
    return async (name: keyof typeof outputs, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args })
      assert.equal(result.isError, false, name)
      return result.structuredContent
    }
  }
  try {
    const north = await connect(daemon.northUrl, env.GEMUX_AGENT_TOKEN, 3)
    const prompt = 'Return the source of test.ts'
    const delivery = north('delegate_turn', { prompt, mode: 'readonly' })
    const { turn_id, executor } = await Promise.race([
      wake, delivery.then(() => assert.fail('Delegation ended before dispatch')),
    ])
    const south = await connect(daemon.southUrl, executor, 9)
    const claim = outputs.claim_turn.parse(await south('claim_turn', { turn_id }))
    assert.equal(claim.prompt, prompt)
    assert.equal(claim.mode, 'readonly')
    const { items } = outputs.batch_read.parse(await south('batch_read', { turn_id, items: [{ path: 'test.ts' }] }))
    assert.equal(items[0].text, source)
    await south('submit_turn', { turn_id, operation_id: 'report', action: 'deliver', body: items[0].text })
    const reply = northResult.parse(await delivery)
    assert.equal(reply.status, 'completed')
    assert(reply.delivery)
    assert.equal(reply.delivery.body, source)
    assert.equal(reply.delivery.source, 'original')
  } finally {
    try {
      await Promise.all(clients.map(client => client.close()))
    } finally {
      await daemon.close()
    }
  }
  const db = new DatabaseSync(join(stateDir, 'gemux.sqlite'))
  try {
    assert.equal(db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal')
    assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok')
  } finally {
    db.close()
  }
  console.log('Read-only delegation passed over both MCP endpoints. SQLite WAL integrity verified.')
}
