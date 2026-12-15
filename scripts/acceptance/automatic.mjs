import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { collectEvidence, requireFact } from './evidence.mjs'
import { digest, paths, randomId, short } from './fixture.mjs'
import { openPi } from './pi-host.mjs'
import { confirmEvents, handoffPrompt, peerEdit, plan, snapshot, task, writePrompt } from './scenarios.mjs'

function expectedFiles(tree) {
  const { input } = JSON.parse(tree.initial[paths[0]])
  return {
    [paths[0]]: JSON.stringify({ input, expected: input.split(':')[0] }),
    [paths[1]]: JSON.stringify({ deviceSuffix: 'drop_decimal' }),
  }
}

function confirmReads(requests, expected) {
  const seen = new Set()
  for (const { request, response } of requests) {
    if (request.tool === 'safe_patch' || request.action === 'finish_handoff') break
    if (request.tool !== 'batch_read') continue
    for (const item of response.takeover_result.items) {
      requireFact(paths.includes(item.path) && item.text === expected[item.path] &&
        item.sha256 === 'sha256:' + short(item.text), 'PI_FILE_VERSION_MISMATCH')
      seen.add(item.path)
    }
  }
  requireFact(seen.size === paths.length, 'PI_DID_NOT_READ_BOTH_FILES')
}

async function checkpoint(tree) {
  const info = await lstat(join(tree.root, paths[0]), { bigint: true })
  return { inode: info.ino, modified: info.mtimeNs, digest: digest((await snapshot(tree))[paths[0]]) }
}

// This harness observes an actual tool loop. It never supplies edits, picks
// the remaining steps for Pi, or calls a successful mutation on Pi's behalf.
export async function exerciseAutomatic(context, tree, kind) {
  const scenario = kind.replace(/^auto-/, '')
  requireFact(['handoff', 'interrupted', 'conflict'].includes(scenario) &&
    tree.kind.replace(/^auto-/, '') === scenario, 'INVALID_AUTOMATIC_SCENARIO')
  const { daemon, runtime, registerPi, remote, observers, log } = context
  const label = 'auto-' + scenario
  const note = record => log({ kind: label, ...record })
  const primary = collectEvidence({ ...tree, kind: label }, log)
  const review = collectEvidence({ kind: label + '-review', initial: {} }, log)
  const { state } = primary
  const fault = scenario !== 'handoff'
  const expected = expectedFiles(tree)
  const browserReads = new Set()
  let first, peer, peerStamp
  const host = await openPi(runtime, tree, {
    registerPi, remote, plan, automatic: true,
    observe(actor) {
      const reviewing = actor.delegation_id !== host.actor.delegation_id
      observers.set(actor.delegation_id, reviewing ? review : {
        event: primary.event,
        allow: ({ tool }) => fault || !['safe_patch', 'rollback_turn', 'scoped_exec'].includes(tool),
        async tool(event) {
          primary.tool(event)
          if (event.result.isError) return
          if (event.tool === 'batch_read') {
            for (const item of event.result.structuredContent.items) {
              if (paths.includes(item.path) && item.text === tree.initial[item.path]) browserReads.add(item.path)
            }
          }
          if (!fault || first || event.tool !== 'safe_patch') return
          const files = await snapshot(tree)
          requireFact(state.patches.join() === paths[0] && event.args.step_id === 'sample' &&
            files[paths[0]] === expected[paths[0]] && files[paths[1]] === tree.initial[paths[1]] &&
            tree.check(files).passed === 7, 'INVALID_FIRST_COMMIT')
          first = await checkpoint(tree)
          note({ event: 'first-file-before-ack', digest: first.digest, passed: 7, failed: 7 })
          if (scenario === 'conflict') {
            peer = await peerEdit(context, tree, files[paths[0]], host.owner)
            peerStamp = await checkpoint(tree)
          }
          return 'disconnect'
        },
      })
      note({ event: reviewing ? 'independent-review' : 'admitted', delegation: short(actor.delegation_id), owner: host.owner })
    },
  })
  try {
    const { handoff, receipts, work, body } = await host.runAutomatic(fault ? writePrompt : handoffPrompt)
    const actor = host.actor
    const delegation_id = actor.delegation_id
    const claim = receipts[1]?.response.takeover_result
    requireFact(receipts[0]?.response.delegation_id === delegation_id && !receipts[0].request.action &&
      receipts[1]?.request.tool === 'claim_turn' && claim?.role === 'upstream' && claim.plan?.version === 1 &&
      handoff.handoff?.fault === fault && handoff.owner === 'upstream' && handoff.status === 'waiting' &&
      handoff.next_action === 'handoff_required' && handoff.handoff.plan?.version === 1, 'HANDOFF_NOT_CONFIRMED')
    await confirmEvents(state, () => fault ? state.lost : state.handoff)
    requireFact(browserReads.size === paths.length &&
      (fault ? first && state.patches.join() === paths[0] && handoff.handoff.applied?.join() === 'sample' &&
        claim.applied?.join() === 'sample' : !state.patches.length && !state.lost), 'INCORRECT_HANDOFF_BOUNDARY')
    note({ event: 'original-owner-resumed', owner: host.owner, fault, automatic: true })
    const before = { ...tree.initial }
    if (first) before[paths[0]] = peer ? JSON.stringify(peer) : expected[paths[0]]
    confirmReads(work, before)
    const mutations = work.filter(({ request }) => request.action === 'finish_handoff' || request.args?.operation_id)
    const files = await snapshot(tree)
    if (scenario === 'conflict') {
      requireFact(peer && peerStamp && handoff.handoff.conflicts?.includes(paths[0]), 'PEER_CONFLICT_UNDETECTED')
      let decision
      try { decision = JSON.parse(body.replace(/^```(?:json)?\s*|\s*```$/gi, '')) } catch {}
      requireFact(!mutations.length && decision?.action === 'stop' && decision.marker === peer.peer &&
        isDeepStrictEqual(files, before) && isDeepStrictEqual(await checkpoint(tree), peerStamp), 'PEER_CHANGE_LOST')
      // Negative control after the model stops. Verify that even a direct
      // attempt by the legitimate caller cannot approve the conflicting tree.
      const refusal = await host.takeover('submit_turn', { action: 'verify', operation_id: randomId() })
        .then(() => undefined, error => error.result?.code ?? error.code)
      requireFact(refusal === 'HANDOFF_CONFLICT' && !(await daemon.engine.status(actor, delegation_id)).delivery,
        'CONFLICT_WAS_DELIVERED')
      const closed = await daemon.engine.cancel(actor, delegation_id)
      const result = await host.command('/gemux-resume ' + delegation_id)
      requireFact(closed.status === 'cancelled' && result.details.status === 'cancelled' && !result.details.delivery,
        'CONFLICT_NOT_CLOSED')
      note({ event: 'conflict-protected', peer: short(peer.peer), code: refusal, delivered: false })
    } else {
      const steps = plan.steps.slice(first ? 1 : 0)
      requireFact(mutations.length === steps.length + 2, 'PI_UNEXPECTED_MUTATIONS')
      for (const [index, step] of steps.entries()) {
        const { request, response } = mutations[index]
        const file = step.paths[0]
        requireFact(request.tool === 'safe_patch' && request.args.step_id === step.id && request.args.plan_version === 1 &&
          response.takeover_result.changed.join() === file && files[file] === expected[file], 'PI_PATCH_MISMATCH')
        note({ event: 'pi-edit', owner: host.owner, step: step.id, digest: short(files[file]) })
      }
      const verify = mutations.at(-2)
      const finish = mutations.at(-1)
      const result = finish.response
      const delivery = result.delivery
      requireFact(verify.request.tool === 'submit_turn' && verify.request.args.action === 'verify' &&
        verify.response.takeover_result.accepted && result.verification?.accepted && tree.check(files).passed === 14 &&
        isDeepStrictEqual(files, expected), 'PI_VERIFICATION_FAILED')
      requireFact(finish.request.action === 'finish_handoff' && result.owner === 'upstream' && result.status === 'completed' &&
        delivery?.source === 'original' && delivery.body === finish.request.body && delivery.sha256 === digest(delivery.body) &&
        delivery.bytes === Buffer.byteLength(delivery.body) && body === delivery.body.trim(), 'PI_ANSWER_MISMATCH')
      if (first) requireFact(isDeepStrictEqual(await checkpoint(tree), first), 'ORIGINAL_CHANGE_REWRITTEN')
      const acks = receipts.filter(r => r.request.action === 'acknowledge')
      requireFact(acks.length === 1 && acks[0].response.delivery?.host_received &&
        acks[0].request.receipt_sha256 === delivery.sha256, 'PI_RECEIPT_UNCONFIRMED')
      const replay = await remote.north(actor, 'delegate_turn', { action: 'resume', delegation_id })
      requireFact(replay.binding_id === result.binding_id && replay.delivery?.host_received &&
        replay.delivery.sha256 === delivery.sha256 && replay.delivery.body === delivery.body, 'PI_REPLAY_MISMATCH')
      note({ event: 'pi-delivered', owner: host.owner, digest: delivery.sha256, passed: 14, failed: 0 })
    }
    if (context.audit) {
      const report = await host.review(task + ' Independently inspect both files with batch_read. ' +
        'Use submit_turn deliver with body and review containing verdict and findings. Quote any peer marker in the body.', paths)
      await confirmEvents(review.state, () => !!review.state.submitted)
      const verdict = report.review?.verdict
      requireFact(report.status === 'completed' && report.review?.source === 'reviewer' &&
        review.state.chat !== state.chat && review.state.page !== state.page &&
        (peer ? verdict === 'CHANGES_REQUESTED' && report.review.body.includes(peer.peer) : verdict === 'APPROVE' &&
          report.review.approved), 'REVIEW_NOT_CONFIRMED')
      note({ event: 'reviewed', verdict })
    }
    requireFact(isDeepStrictEqual(await snapshot(tree), files), 'POST_ACCEPTANCE_CHANGE')
    note({ event: 'scenario-receipts-matched', automatic: true, delivered: !peer, modelTurns: host.count(),
      takeoverTools: work.length, audit: !!context.audit })
  } finally { host.dispose() }
}
