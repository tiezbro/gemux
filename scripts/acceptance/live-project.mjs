import { execFileSync } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { collectEvidence, requireFact } from './evidence.mjs'
import { digest, randomId, short } from './fixture.mjs'
import { openPi } from './pi-host.mjs'

const file = 'clamp.js'
const script = 'check.mjs'
const preset = 'bounds'
const plan = { version: 1, steps: [
  { id: 'floor', description: 'Implement only the lower bound, then request verification.', paths: [file] },
  { id: 'cap', description: 'Repair the reported upper-bound error, then verify again.', paths: [file], depends_on: ['floor'] },
] }

// The observer and the independent script both restrict the edited source.
// Evaluate exactly the checked bytes, never re-open a model-editable module.
function sources(base, upper) {
  const both = (fn, left, right) => [`Math.${fn}(${left},${right})`, `Math.${fn}(${right},${left})`]
  const floor = both('max', 0, 'value')
  const cap = [...floor.flatMap(min => both('min', upper, min)),
    ...both('min', upper, 'value').flatMap(max => both('max', 0, max))]
  return [floor, cap].map(group => group.map(expr => base.replace('return value;', 'return ' + expr + ';')))
}

function compact(text) {
  return text.replace(/([,(])[ \t]+/g, '$1').replace(/[ \t]+([,)])/g, '$1')
}

function evaluator(base, upper) {
  return `import { readFileSync } from 'node:fs'
const run_id = process.env.GEMUX_RUN_ID
const source = readFileSync('clamp.js', 'utf8')
const approved = ${JSON.stringify(sources(base, upper).flat())}
if (!/^[a-f0-9]{32}$/.test(run_id) || !approved.includes((${compact.toString()})(source))) {
  throw new Error('UNAPPROVED_PROJECT_SOURCE')
}
const { clamp } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))
const cases = [[-5, 0], [0, 0], [7, 7], [100, ${upper}]]
const assertions = []
for (const [input, expected] of cases) {
  if (clamp(input) !== expected) assertions.push({
    file: 'clamp.js', line: 3, column: 3,
    message: 'Clamp to maximum ${upper} using Math.min while preserving the lower bound.'
  })
}
console.log(JSON.stringify({ run_id, passed: cases.length - assertions.length, failed: assertions.length, skipped: 0, assertions }))
if (assertions.length) process.exitCode = 1
`
}

export async function prepareProject(dir) {
  const root = join(await realpath(dir), 'project')
  await mkdir(root, { mode: 0o700 })
  const base = '// Synthetic bounds ' + randomId() + '\nexport function clamp(value) {\n  return value;\n}\n'
  const upper = randomInt(20, 90)
  const initial = { [file]: base, [script]: evaluator(base, upper), 'package.json': '{"type":"module","private":true}\n' }
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: root, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: 'ignore', timeout: 5000,
  })
  git('init', '-q', '-b', 'main')
  for (const [name, text] of Object.entries(initial)) {
    await writeFile(join(root, name), text, { mode: 0o600, flag: 'wx' })
  }
  git('add', '--', ...Object.keys(initial))
  git('-c', 'user.name=gemux', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm',
    'Keep the JavaScript acceptance task separate from user repositories')
  return {
    root, kind: 'project', initial, upper,
    workspace: {
      root, trusted: true, modes: ['readonly', 'patch'], allowed_write_globs: [file],
      presets: { [preset]: {
        cmd: process.execPath, args: [script], usage: ['verify'], kind: 'test', min_tests: 4,
        entries: [script, 'package.json'], inputs: [file], timeout_sec: 30,
      } },
      gatekeeper: { enabled: true, verify_presets: [preset], max_self_heal_retries: 3 },
    },
  }
}

const task = [
  'Use the original gemux tool calls for this synthetic two-stage JavaScript task. Plan version 1 is already saved.',
  'Read clamp.js with batch_read. Only edit its return statement. Preserve all other bytes.',
  'First safe_patch step_id floor: clamp negative values to zero with Math.max(0, value). No upper bound yet.',
  'Now submit_turn action verify. One expected failure will reveal the required maximum.',
  'Read clamp.js again with batch_read, then safe_patch step_id cap: nest Math.min and Math.max with that numeric maximum.',
  'Use the latest sha256 for each edit, and a fresh operation_id for each mutation.',
  'Verify again. Only if accepted, submit_turn action deliver with a brief plain-text body.',
  'Do not run commands or change the plan. If blocked, use submit_turn action handoff with a reason.',
].join(' ')

async function read(tree, name) {
  const fd = await open(join(tree.root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await fd.stat()
    requireFact(info.isFile() && info.nlink === 1 && info.size < 16384, 'UNSAFE_FIXTURE')
    return await fd.readFile('utf8')
  } finally { await fd.close() }
}

function candidate(args, before, allowed) {
  if (!before || !allowed || args.verify || args.plan_version !== 1 || args.edits?.length !== 1) return
  const edit = args.edits[0]
  if (edit.path !== file || edit.create || edit.expected_sha256 !== 'sha256:' + short(before) ||
    !edit.old_str || typeof edit.new_str !== 'string') return
  const pieces = before.split(edit.old_str)
  if (pieces.length !== 2) return
  const after = pieces.join(edit.new_str)
  if (allowed.includes(compact(after))) return after
}

function validateCheck(result, round, prior) {
  const first = round === 1
  const check = result.checks?.[0]
  const run = check?.execution
  const tests = check?.tests
  requireFact(result.checks?.length === 1 && check?.preset === preset && run?.preset === preset &&
    run.started && run.reason === 'exit' && run.cleanup_confirmed && !run.truncated &&
    run.exit_code === (first ? 1 : 0) && /^[a-f0-9]{32}$/.test(run.run_id) &&
    tests?.passed === (first ? 3 : 4) && tests.failed === Number(first) && !tests.skipped,
  'PROJECT_SCRIPT_EVIDENCE_MISSING')
  requireFact(result.round === round && result.remaining === 4 - round && result.accepted === !first &&
    result.cleanup_confirmed && /^[a-f0-9]{64}$/.test(result.version), 'PROJECT_VERIFICATION_MISMATCH')
  if (first) {
    const error = result.verification_errors?.[0]
    requireFact(result.repairable && result.next_action === 'repair' && result.verification_errors.length === 1 &&
      error.code === 'ASSERTION_FAILED' && error.file === file, 'PROJECT_FAILURE_NOT_REPAIRABLE')
  } else {
    requireFact(result.next_action === 'deliver' && !result.verification_errors.length &&
      prior.version !== result.version && prior.challenge !== short(run.run_id), 'PROJECT_STALE_VERIFICATION')
  }
  return { round, version: result.version, challenge: short(run.run_id), passed: tests.passed, failed: tests.failed }
}

export async function exerciseProject(context, tree) {
  const { runtime, registerPi, remote, observers, log } = context
  const note = fields => log({ kind: tree.kind, ...fields })
  const observer = collectEvidence(tree, log)
  const { state } = observer
  const approved = sources(tree.initial[file], tree.upper)
  let source = tree.initial[file], fresh, firstProblem, fatal, host
  const rounds = []
  const reasonFor = code => /^[A-Z][A-Z_]{1,62}$/.test(code) ? code : 'PROJECT_FAILED'
  const problem = code => {
    if (firstProblem) return
    firstProblem = reasonFor(code)
    note({ event: 'project-obstacle', reason: firstProblem, rounds: rounds.length })
  }
  function allow({ tool, args, wake }) {
    if (!state.confirmed || state.drift || wake.turn_id !== args.turn_id) return false
    if (fatal) return tool === 'submit_turn' && ['fail', 'handoff'].includes(args.action)
    if (tool === 'claim_turn') return true
    if (tool === 'batch_read') return args.items?.every(item => item.path === file)
    const patches = state.patches.length
    if (tool === 'safe_patch') {
      return patches === rounds.length && args.step_id === plan.steps[patches]?.id &&
        !!candidate(args, fresh, approved[patches])
    }
    if (tool !== 'submit_turn') return false
    if (args.action === 'verify') return patches === rounds.length + 1 && patches <= 2
    if (args.action === 'deliver') return rounds.length === 2
    return args.action === 'handoff' || args.action === 'fail'
  }
  async function observeTool(event) {
    const { tool, args, result } = event
    observer.tool(event)
    const data = result.structuredContent
    if (result.isError) {
      problem(data.code ?? 'PROJECT_TOOL_REFUSED')
      return
    }
    requireFact(!state.drift, 'PROJECT_SOURCE_DRIFT')
    if (tool === 'claim_turn' && !args.view) {
      requireFact(data.mode === 'patch' && data.role === 'developer' && data.capabilities?.verification === 'ready' &&
        data.verify_presets?.join() === preset && !data.capabilities.tools.includes('scoped_exec'),
      'PROJECT_RUNNER_UNAVAILABLE')
    }
    if (tool === 'batch_read') {
      const item = data.items.find(item => item.path === file)
      if (item?.text === source && item.sha256 === 'sha256:' + short(source)) fresh = source
    }
    if (tool === 'safe_patch') {
      const next = candidate(args, fresh, approved[rounds.length])
      requireFact(next && data.changed?.length === 1 && data.changed[0] === file &&
        data.hashes[file] === 'sha256:' + short(next) && await read(tree, file) === next, 'PROJECT_PATCH_MISMATCH')
      source = next
      fresh = undefined
      note({ event: 'project-patched', step: args.step_id, digest: digest(next) })
    }
    if (tool === 'submit_turn' && args.action === 'verify') {
      const check = validateCheck(data, rounds.length + 1, rounds[0])
      rounds.push(check)
      note({ event: 'project-verified', ...check })
      fresh = undefined
    }
    if (tool === 'submit_turn' && args.action === 'deliver') {
      requireFact(data.version === rounds[1].version && data.files_changed?.join() === file &&
        state.submitted && data.source === 'original', 'PROJECT_SUBMISSION_MISMATCH')
    }
  }

  try {
    host = await openPi(runtime, tree, { registerPi, remote, plan, observe(actor) {
      observers.set(actor.delegation_id, {
        event: observer.event,
        allow(event) {
          const permitted = allow(event)
          if (!permitted) problem('PROJECT_REQUEST_OUT_OF_SCOPE')
          return permitted
        },
        async tool(event) {
          try { await observeTool(event) }
          catch (error) {
            fatal = reasonFor(error?.code ?? 'PROJECT_OBSERVER_FAILED')
            problem(fatal)
            requireFact(false, fatal)
          }
        },
      })
      note({ event: 'admitted', delegation: short(actor.delegation_id), owner: host.owner })
    } })
    const delivery = await host.command('/gemux ' + task)
    requireFact(delivery.details.status === 'completed', delivery.details.error?.code ?? 'PROJECT_NOT_COMPLETED')
    for (let n = 0; n < 80 && !fatal && !(state.retired && state.submitted); n++) await sleep(100)
    requireFact(!fatal, fatal)
    requireFact(state.armed && state.confirmed && state.claimed && state.retired && state.page && state.chat &&
      !state.lost && !state.drift && state.verified && state.patches.join() === [file, file].join() &&
      rounds.length === 2, 'PROJECT_SEQUENCE_INCOMPLETE')
    requireFact(delivery.details.owner === 'developer' && delivery.details.binding_id &&
      delivery.details.delegation_id === host.actor.delegation_id && delivery.details.delivery?.source === 'original' &&
      delivery.details.delivery.sha256 === state.submitted && digest(delivery.content) === state.submitted &&
      !host.count(), 'PROJECT_DELIVERY_MISMATCH')
    const restored = await host.command('/gemux-resume ' + host.actor.delegation_id)
    requireFact(restored.details.binding_id === delivery.details.binding_id && restored.content === delivery.content &&
      !host.count(), 'PROJECT_REPLAY_MISMATCH')
    for (const [name, initial] of Object.entries(tree.initial)) {
      requireFact(await read(tree, name) === (name === file ? source : initial), 'PROJECT_END_STATE_CHANGED')
    }
    note({ event: 'scenario-receipts-matched', rounds: 2, passed: 4, failed: 0,
      delivered: true, modelTurns: 0, digest: state.submitted })
  } catch (error) {
    const reason = firstProblem ?? reasonFor(error?.code)
    note({ event: 'project-failed', reason, claimed: !!state.claimed, patches: state.patches.length, rounds: rounds.length })
    requireFact(false, reason)
  } finally { host?.dispose() }
}
