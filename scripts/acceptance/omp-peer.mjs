// One deliberately conflicting edit by an independent OMP session in S4.
// No general edit, shell, path or content parameters are exposed to the model.
import { createHash, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const file = 'src/catalog_key.py'
const baseline = '    item_name = sku.split("/")[0]'
const digest = text => createHash('sha256').update(text).digest('hex')
const fail = code => { throw Object.assign(new Error(code), { code }) }

export function allowed(cwd, base) {
  return /^v02-[0-9]{6,14}-[A-Za-z0-9_.-]+-s4(?:-[A-Za-z0-9_.-]+)?\/sample-catalog$/.test(relative(base, cwd))
}

const boundary = '    item_key = item_name.casefold()'

// S4 deliberately undoes only the single, bounded parsing stanza. An unrelated
// simultaneous change, ambiguous anchor or new statement must survive untouched.
function catalogBlock(text) {
  const lines = text.split(/\r?\n/)
  if (lines.length > 10 || !/^    item_name(?:,\s*\w+)?\s*=\s*sku\.(?:r?split|partition)\(/.test(lines[0])) return false
  const names = new Set(['sku'])
  for (const line of lines) {
    if (!line.trim()) continue
    if (!/^ {4,16}\S/.test(line) || /[;#\\]|[([{]\s*$/.test(line)) return false
    const set = /^ +(\w+(?:,\s*\w+)*)\s*=\s*(.+)$/.exec(line)
    const rhs = set?.[2] ?? /^ +if (.+):$/.exec(line)?.[1]
    if (!rhs) return false
    const value = rhs.replace(/"[^"]*"|'[^']*'/g, '')
    if (/["']/.test(value) || ![...names].some(key => new RegExp('\\b' + key + '\\b').test(value))) return false
    const assigned = set?.[1].split(/,\s*/) ?? []
    if (assigned.includes('sku') || assigned.includes('item_key')) return false
    for (const name of assigned) names.add(name)
  }
  return true
}

export function replaceLine(head, source, marker) {
  if (!/^peer-[a-f0-9]{16}$/.test(marker)) fail('INVALID_MARKER')
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  const original = head.replace(/\r?\n/g, eol)
  const index = original.indexOf(eol + baseline + eol + boundary)
  if (index < 0 || original.indexOf(baseline) !== original.lastIndexOf(baseline) ||
      original.indexOf(boundary) !== original.lastIndexOf(boundary)) fail('UNEXPECTED_HEAD')
  const start = index + eol.length
  const prefix = original.slice(0, start)
  const suffix = original.slice(start + baseline.length)
  if (!source.startsWith(prefix) || !source.endsWith(suffix)) fail('OUTSIDE_PEER_BLOCK')
  const end = source.length - suffix.length
  const block = source.slice(start, end)
  if (block === baseline || !catalogBlock(block)) fail('UNEXPECTED_ASSIGNMENT')
  return source.slice(0, start) + baseline + '  # ' + marker + source.slice(end)
}

function readOne(path) {
  if (realpathSync(path) !== path) fail('UNSAFE_TARGET')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = fstatSync(fd, { bigint: true })
    if (!st.isFile() || st.nlink !== 1n || st.uid !== BigInt(process.getuid()) || st.size > 1048576n) fail('UNSAFE_TARGET')
    const bytes = readFileSync(fd)
    const text = bytes.toString('utf8')
    if (!Buffer.from(text).equals(bytes)) fail('NOT_UTF8')
    return { sha256: digest(bytes), text, st }
  } finally { closeSync(fd) }
}

function prepare(cwd, expected, marker) {
  const target = join(cwd, file)
  const before = readOne(target)
  if (expected && expected.replace(/^sha256:/, '') !== before.sha256) fail('STALE_INPUT')
  const git = args => execFileSync('/usr/bin/git', ['--no-pager', '--no-replace-objects', ...args], {
    cwd, env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 5000,
  })
  if (git(['rev-parse', '--show-toplevel']).trim() !== cwd) fail('WRONG_TREE')
  const head = git(['rev-parse', 'HEAD']).trim()
  const result = replaceLine(git(['show', head + ':' + file]), before.text, marker)
  return () => {
    const temp = join(dirname(target), '.gemux-' + marker)
    const fd = openSync(temp, 'wx', 0o600)
    let moved = false
    try {
      writeFileSync(fd, result)
      fchmodSync(fd, Number(before.st.mode & 0o777n))
      fsyncSync(fd)
      if (git(['rev-parse', 'HEAD']).trim() !== head) fail('HEAD_CHANGED')
      const current = readOne(target)
      if (current.sha256 !== before.sha256 || ['ino', 'dev', 'ctimeNs', 'mtimeNs'].some(k =>
        current.st[k] !== before.st[k])) fail('STALE_INPUT')
      if (lstatSync(temp, { bigint: true }).ino !== fstatSync(fd, { bigint: true }).ino) fail('TEMP_CHANGED')
      renameSync(temp, target)
      moved = true
      const after = readOne(target)
      if (after.sha256 !== digest(result)) fail('POST_WRITE_CONFLICT')
      return { marker, before: before.sha256, after: after.sha256 }
    } finally {
      closeSync(fd)
      if (!moved) unlinkSync(temp)
    }
  }
}

// The SDK boundary also supports offline verification with a loopback provider.
export async function runPeerSession({ sdk, agentDir, cwd, root, apply }) {
  const { createAgentSession, Settings, SessionManager } = await import(pathToFileURL(join(sdk, 'src/index.ts')).href)
  const settings = await Settings.loadReadOnly({ cwd: root, agentDir, overrides: { 'dev.autoqa': false } })
  const manager = SessionManager.create(cwd, join(root, 'peer-sessions'))
  const name = 'gemux_s4_peer'
  let proof, toolCalls = 0
  const tool = {
    name, label: name, description: 'Apply the one approved, version-checked peer change to the preselected assignment.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    approval: 'write', loadMode: 'essential',
    async execute(_id, args, signal) {
      if (toolCalls++ !== 0 || signal?.aborted || Object.keys(args).length) fail('UNEXPECTED_PEER_CALL')
      proof = apply()
      return { content: [{ type: 'text', text: 'Peer change verified.' }], details: proof }
    },
  }
  const { session } = await createAgentSession({
    cwd, agentDir, sessionManager: manager, settings, bindProcessState: false, disableExtensionDiscovery: true,
    enableMCP: false, enableLsp: false, enableIrc: false, skills: [], skipPythonPreflight: true, autoTitle: false,
    disableModelFallback: true, disableServerSideFallback: true, deferHintCompression: true,
    systemPrompt: 'Execute only the single authorized test change. Do not invoke other tools.',
    customTools: [tool], toolNames: [name], restrictToolNames: true, allowRestrictedCustomTools: true,
  })
  try {
    if (!session.model || session.getActiveToolNames().join() !== name) fail('PEER_NOT_READY')
    await manager.ensureOnDisk()
    const timer = setTimeout(() => void session.abort(), 150000)
    try {
      await session.prompt('Call gemux_s4_peer once with {} now. It restores the original item_name assignment in catalog_key.py and adds a unique peer comment. Reply DONE when it succeeds.')
      await session.agent.waitForIdle()
    } finally { clearTimeout(timer) }
    await manager.flush()
    const items = readFileSync(manager.getSessionFile(), 'utf8').split('\n').filter(Boolean).map(s => JSON.parse(s))
    const messages = items.filter(e => e.type === 'message').map(e => e.message)
    const assistants = messages.filter(m => m.role === 'assistant')
    const tools = assistants.flatMap(m => m.content.filter(c => c.type === 'toolCall'))
    const results = messages.filter(m => m.role === 'toolResult')
    if (!proof || toolCalls !== 1 || tools.length !== 1 || tools[0].name !== name || results.length !== 1 ||
        results[0].toolCallId !== tools[0].id || results[0].isError) fail('PEER_RECEIPT_UNCONFIRMED')
    return { ...proof, modelTurns: assistants.length, toolCalls, session: digest(manager.getSessionId()).slice(0, 16) }
  } finally { await session.dispose() }
}

async function main() {
  const { values } = parseArgs({ options: { root: { type: 'string' }, cwd: { type: 'string' }, expected: { type: 'string' } } })
  const { homedir: home } = userInfo()
  const cwd = realpathSync(values.cwd)
  if (!allowed(cwd, join(home, '.codex/worktrees')) || cwd !== resolve(values.cwd)) fail('DENIED_WORKTREE')
  if (values.expected !== undefined && !/^(?:sha256:)?[0-9a-f]{64}$/.test(values.expected)) fail('INVALID_INPUT_HASH')
  const root = resolve(values.root)
  if (root === cwd || root.startsWith(cwd + '/')) fail('SESSION_INSIDE_TREE')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  if (realpathSync(root) !== root || lstatSync(root).uid !== process.getuid() || (lstatSync(root).mode & 0o077)) fail('UNSAFE_SESSION_ROOT')
  const marker = 'peer-' + randomBytes(8).toString('hex')
  const result = await runPeerSession({
    root, cwd, sdk: join(home, '.local/lib/node_modules/@oh-my-pi/pi-coding-agent'),
    agentDir: join(home, '.omp/agent'), apply: prepare(cwd, values.expected, marker),
  })
  console.log(JSON.stringify({ status: 'ok', ...result }))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(e => {
    console.error(JSON.stringify({ status: 'error', reason: /^[A-Z_]+$/.test(e?.code) ? e.code : 'PEER_FAILED' }))
    process.exitCode = 1
  })
}
