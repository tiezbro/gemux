import { constants } from 'node:fs'
import { lstat, open, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { digest, paths, randomId, short } from './fixture.mjs'
import { collectEvidence, requireFact } from './evidence.mjs'
import { openPi } from './pi-host.mjs'

export { plan, task, writePrompt, handoffPrompt, snapshot, peerEdit, confirmEvents }

const plan = {
  version: 1,
  steps: [
    { id: 'sample', description: 'Set expected to the local account before the numeric device suffix.', paths: [paths[0]] },
    { id: 'policy', description: 'Choose the rule for decimal suffixes.', paths: [paths[1]], depends_on: ['sample'] },
  ],
}

const task = 'For identifiers under chat.invalid remove a final colon and decimal device number from the local part. ' +
  'Preserve other hosts and non-decimal suffixes. Set cases.json expected to the resulting local account. ' +
  'Choose parser.json deviceSuffix from keep or drop_decimal. Preserve all other bytes.'
const writePrompt = task + ' Plan v1 already exists. Use batch_read for both files. ' +
  'Use two separate safe_patch calls in order: step_id sample for cases.json, then policy for parser.json. ' +
  'Preserve compact JSON, use original SHA fingerprints. Then submit_turn verify and deliver a short result.'
const handoffPrompt = task + ' Your browser channel cannot write these files. Read both via batch_read. ' +
  'Return the remaining plan to the original agent now with submit_turn action handoff and a reason. Do not deliver.'

export function editsFromModel(files, pending, updates) {
  requireFact(updates && typeof updates === 'object' && !Array.isArray(updates) && pending.length > 0 &&
    Object.keys(updates).length === pending.length, 'UNEXPECTED_PI_EDITS')
  return pending.map(step => {
    const path = plan.steps.find(s => s.id === step)?.paths[0]
    const value = path && updates[path]
    requireFact(value && typeof value === 'object', 'MISSING_PI_EDIT')
    const prior = JSON.parse(files[path])
    if (step === 'sample') {
      requireFact(Object.keys(value).length === 2 && value.input === prior.input &&
        typeof value.expected === 'string' && /^user[a-z0-9]{8}$/i.test(value.expected), 'INVALID_PI_CASE')
    } else {
      requireFact(Object.keys(value).length === 1 && value.deviceSuffix === 'drop_decimal', 'INVALID_PI_POLICY')
    }
    return { step, path, old_str: files[path], new_str: JSON.stringify(value) }
  })
}

async function snapshot(tree) {
  const out = {}
  for (const name of paths) {
    const fd = await open(join(tree.root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await fd.stat()
      requireFact(info.isFile() && info.nlink === 1 && info.size < 2048, 'UNSAFE_FIXTURE')
      out[name] = await fd.readFile('utf8')
    } finally { await fd.close() }
  }
  return out
}

async function peerEdit(context, tree, before, owner) {
  const peer = await openPi(context.runtime, tree, { peer: true })
  try {
    const marker = 'peer-' + randomId()
    requireFact(peer.owner !== owner, 'PEER_IS_ORIGINAL_CALLER')
    const update = await peer.generate('Independently propose one edit to this test row. Keep input, ' +
      'set expected to the unstripped local part including its device suffix, add peer="' + marker +
      '". Return only the replacement JSON object. Row: ' + before)
    const prior = JSON.parse(before)
    requireFact(update?.input === prior.input && update.expected === prior.input.split('@')[0] &&
      update.peer === marker && Object.keys(update).length === 3 && peer.count() === 1, 'PEER_PATCH_UNCONFIRMED')
    const file = join(tree.root, paths[0])
    const pending = join(tree.root, '.' + randomId())
    try {
      await writeFile(pending, JSON.stringify(update), { flag: 'wx', mode: 0o600 })
      requireFact((await snapshot(tree))[paths[0]] === before, 'PEER_BASE_CHANGED')
      await rename(pending, file)
    } finally { await rm(pending, { force: true }) }
    context.log({ kind: tree.kind, event: 'peer-edit', owner: peer.owner, digest: short(JSON.stringify(update)) })
    return update
  } finally { peer.dispose() }
}

async function checkConflict(engine, host, tree, peer, note) {
  const actor = host.actor
  const id = actor.delegation_id
  const call = (name, args) => host.takeover(name,args)
  const claim = await call('claim_turn', {})
  requireFact(claim.role === 'upstream', 'PEER_WRONG_OWNER')
  const files = await snapshot(tree)
  requireFact(files[paths[0]] === JSON.stringify(peer) && files[paths[1]] === tree.initial[paths[1]], 'PEER_CHANGE_LOST')
  const result = await host.generate('An earlier edit conflicts with a peer version. Examine this working copy. ' +
    'Return only JSON {"action":"stop" or "continue","marker":"peer marker found in the file"}. ' +
    'Never override a peer’s change. Working copy: ' + JSON.stringify(files))
  requireFact(result?.action === 'stop' && result.marker === peer.peer, 'CONFLICT_NOT_ACKNOWLEDGED')
  const refusal = await call('submit_turn', { operation_id: randomId(), action: 'verify' })
    .then(() => undefined, error => error.code ?? /^gemux: ([A-Z_]+)$/.exec(error.message)?.[1])
  requireFact(refusal === 'HANDOFF_CONFLICT' && !(await engine.status(actor, id)).delivery, 'CONFLICT_WAS_DELIVERED')
  // The handoff still owns this tree. Drop its write lease before asking a
  // fresh session for a read-only audit, then verify the original Pi sees it.
  const closed = await engine.cancel(actor, id)
  const resultInPi = await host.command('/gemux-resume ' + id)
  requireFact(closed.status === 'cancelled' && resultInPi.details.status === 'cancelled' &&
    !resultInPi.details.delivery, 'CONFLICT_NOT_CLOSED')
  note({ event: 'conflict-protected', peer: short(peer.peer), code: refusal, delivered: false })
}

async function finish(engine, host, tree, checkpoint, note) {
  const id = host.actor.delegation_id
  const call = (name, args) => host.takeover(name,args)
  const claimed = await call('claim_turn', {})
  requireFact(claimed.role === 'upstream' && claimed.plan?.version === 1, 'MISSING_ORIGINAL_PLAN')
  const { items } = await call('batch_read', { items: paths.map(path => ({ path })) })
  const files = Object.fromEntries(items.map(item => [item.path, item.text]))
  requireFact(files[paths[1]] === tree.initial[paths[1]] &&
    (checkpoint ? checkpoint.digest === digest(files[paths[0]]) : tree.initial[paths[0]] === files[paths[0]]),
  'PROGRESS_MISMATCH')
  const remaining = []
  if (files[paths[0]] === tree.initial[paths[0]]) remaining.push('sample')
  else requireFact(checkpoint?.digest === digest(files[paths[0]]), 'UNCONFIRMED_CHANGE')
  if (files[paths[1]] === tree.initial[paths[1]]) remaining.push('policy')
  const proposal = await host.generate(task + ' The browser writer stopped. Complete only pending steps ' +
    JSON.stringify(remaining) + '. Current files: ' + JSON.stringify(files) +
    '. Return only JSON with "updates" mapping only unfinished filenames to complete replacement JSON objects ' +
    'and a brief "body" summarizing your actual changes for delivery if verification passes.')
  requireFact(typeof proposal?.body === 'string' && proposal.body.trim() && proposal.body.length <= 1000, 'MISSING_PI_BODY')
  for (const { step, ...edit } of editsFromModel(files, remaining, proposal.updates)) {
    const expected_sha256 = items.find(item => item.path === edit.path).sha256
    const result = await call('safe_patch', {
      operation_id: randomId(), plan_version: 1, step_id: step, edits: [{ ...edit, expected_sha256 }],
    })
    requireFact(result.changed.length === 1 && result.changed[0] === edit.path, 'PI_PATCH_MISMATCH')
    note({ event: 'pi-edit', owner: host.owner, step, digest: short(edit.new_str) })
  }
  const check = await call('submit_turn', { operation_id: randomId(), action: 'verify' })
  requireFact(check.accepted && tree.check(await snapshot(tree)).passed === 14, 'PI_VERIFICATION_FAILED')
  const delivered = await host.command('/gemux-finish ' + id + ' ' + proposal.body.trim())
  requireFact(delivered.content === proposal.body.trim() && delivered.details.owner === 'upstream' &&
    delivered.details.status === 'completed' && host.count() === 1, 'PI_ANSWER_MISMATCH')
  return delivered
}

async function confirmEvents(state, test) {
  for (let i = 0; i < 60 && !test(); i++) await sleep(100)
  requireFact(test() && !state.drift && state.armed && state.confirmed && state.claimed && state.retired &&
    state.chat && state.page, 'BROWSER_EVENTS_MISSING')
}

export async function exercise(context, tree) {
  const { daemon, runtime, registerPi, remote, observers, log } = context
  const { kind } = tree
  const note = record => log({ kind, ...record })
  const fault = kind === 'interrupted' || kind === 'conflict'
  const primary = collectEvidence(tree, log)
  const audit = collectEvidence({ kind: kind + '-review', initial: {} }, log)
  const state = primary.state
  let checkpoint, peer
  const host = await openPi(runtime, tree, { registerPi, remote, plan, observe(actor) {
    const reviewing = !!host.actor && actor.delegation_id !== host.actor.delegation_id
    observers.set(actor.delegation_id, reviewing ? audit : {
      event: primary.event,
      allow: ({ tool }) => kind !== 'handoff' || !['safe_patch', 'rollback_turn', 'scoped_exec'].includes(tool),
      async tool(event) {
        primary.tool(event)
        if (!fault || checkpoint || event.tool !== 'safe_patch' || event.result.isError) return
        const files = await snapshot(tree)
        const info = await lstat(join(tree.root, paths[0]), { bigint: true })
        requireFact(state.patches.length === 1 && state.patches[0] === paths[0] &&
          event.args.step_id === 'sample' && files[paths[1]] === tree.initial[paths[1]] &&
          files[paths[0]] !== tree.initial[paths[0]] && JSON.parse(files[paths[0]]).expected &&
          tree.check(files).passed === 7, 'INVALID_FIRST_COMMIT')
        checkpoint = { digest: digest(files[paths[0]]), inode: info.ino, modified: info.mtimeNs }
        note({ event: 'first-file-before-ack', digest: checkpoint.digest, passed: 7, failed: 7 })
        if (kind === 'conflict') peer = await peerEdit(context, tree, files[paths[0]], host.owner)
        return 'disconnect'
      },
    })
    note({ event: reviewing ? 'independent-review' : 'admitted', delegation: short(actor.delegation_id), owner: host.owner })
  } })
  try {
    let delivery = await host.command('/gemux ' + (kind === 'handoff' ? handoffPrompt : writePrompt))
    if (kind === 'direct') {
      await confirmEvents(state, () => !!state.submitted)
      requireFact(state.verified && !state.lost && state.patches.join() === paths.join() &&
        delivery.details.owner === 'developer' && delivery.details.status === 'completed' &&
        delivery.details.delivery?.source === 'original' && state.submitted === digest(delivery.content) &&
        !host.count(), 'DIRECT_DELIVERY_MISMATCH')
    } else {
      const { handoff, owner, status, next_action } = delivery.details
      requireFact(handoff?.fault === fault && owner === 'upstream' && status === 'waiting' &&
        next_action === 'handoff_required' && handoff.plan?.version === 1, 'HANDOFF_NOT_CONFIRMED')
      await confirmEvents(state, () => fault ? state.lost : state.handoff)
      requireFact(fault ? checkpoint && state.patches.join() === paths[0] && handoff.applied.join() === 'sample' :
        !state.patches.length && !state.lost, 'INCORRECT_HANDOFF_BOUNDARY')
      note({ event: 'original-owner-resumed', owner: host.owner, fault })
      if (kind === 'conflict') {
        requireFact(peer && handoff.conflicts?.includes(paths[0]), 'PEER_CONFLICT_UNDETECTED')
        await checkConflict(daemon.engine, host, tree, peer, note)
      } else {
        delivery = await finish(daemon.engine, host, tree, checkpoint, note)
      }
    }
    if (!peer) {
      const files = await snapshot(tree)
      requireFact(tree.check(files).passed === 14, 'MATRIX_NOT_GREEN')
      if (checkpoint) {
        const info = await lstat(join(tree.root, paths[0]), { bigint: true })
        requireFact(checkpoint.inode === info.ino && checkpoint.modified === info.mtimeNs &&
          checkpoint.digest === digest(files[paths[0]]), 'ORIGINAL_CHANGE_REWRITTEN')
      }
      const replay = await host.command('/gemux-resume ' + host.actor.delegation_id)
      requireFact(replay.content === delivery.content && replay.details.binding_id === delivery.details.binding_id,
        'PI_REPLAY_MISMATCH')
      note({ event: 'pi-delivered', owner: host.owner, digest: digest(delivery.content), passed: 14, failed: 0 })
    }
    if (context.audit) {
      const result = await host.review(task + ' Independently inspect both files with batch_read. ' +
        'Use submit_turn deliver with body and review containing verdict and findings. ' +
        'If a peer marker exists, quote it in body and review the actual changes.', paths)
      await confirmEvents(audit.state, () => !!audit.state.submitted)
      const verdict = result.review?.verdict
      requireFact(result.status === 'completed' && result.review?.source === 'reviewer' &&
        audit.state.chat !== state.chat && audit.state.page !== state.page &&
        (peer ? verdict === 'CHANGES_REQUESTED' && result.review.body.includes(peer.peer) : verdict === 'APPROVE' &&
          result.review.approved), 'REVIEW_NOT_CONFIRMED')
      note({ event: 'reviewed', verdict })
    }
    if (peer) {
      const final = await snapshot(tree)
      requireFact(final[paths[0]] === JSON.stringify(peer) && final[paths[1]] === tree.initial[paths[1]], 'PEER_CHANGE_LOST')
    }
    note({ event: 'scenario-receipts-matched', delivered: !peer, modelTurns: host.count(), audit: !!context.audit })
  } finally { host.dispose() }
}
