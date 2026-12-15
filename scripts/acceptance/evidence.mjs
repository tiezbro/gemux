import { createHmac, timingSafeEqual } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { digest, short } from './fixture.mjs'

export function requireFact(value, code) {
  if (!value) throw Object.assign(new Error(code), { code })
}

// No response content, path, identity, bearer or raw ticket leaves this observer.
export function collectEvidence(tree, log, bothActive = () => false) {
  const state = { patches: [], probe: tree.initial['probe.txt'] && digest(tree.initial['probe.txt']) }
  const note = (event, fields = {}) => log({ kind: tree.kind, event, ...fields })
  const pin = (key, value) => {
    if (!value) return
    const fingerprint = short(value)
    if (state[key] && state[key] !== fingerprint) state.drift = true
    state[key] ??= fingerprint
  }
  function event({ kind, stage_id, pageId, chatId }) {
    if (['armed', 'confirmed', 'retired', 'lost'].includes(kind)) {
      state[kind] = true
      pin('stage', stage_id)
      pin('page', pageId)
      pin('chat', chatId)
    }
    note(kind, { stage: stage_id && short(stage_id), page: pageId && short(pageId), chat: chatId && short(chatId) })
  }
  function tool({ wake, tool, args, result, pageId, chatId }) {
    pin('stage', wake.stage_id)
    pin('turn', wake.turn_id)
    pin('page', pageId)
    pin('chat', chatId)
    const data = result.structuredContent
    const refused = result.isError === true
    // Verify dispatch fidelity at the paired host. Never distribute one task's
    // live ticket to another conversation as a test of this route.
    if (wake.turn_id !== args.turn_id || !state.confirmed) state.drift = true
    if (bothActive()) state.overlap = true
    const safe = !refused && !state.drift
    if (safe && tool === 'claim_turn') state.claimed = true
    if (safe && tool === 'batch_read') {
      for (const file of data.items) {
        if (file.path === 'probe.txt' && typeof file.text === 'string') state.read = digest(file.text)
      }
    }
    if (safe && tool === 'safe_patch') state.patches.push(...data.changed)
    if (safe && tool === 'submit_turn') {
      if (args.action === 'deliver' && data.body === args.body && data.source === 'original') {
        state.submitted = digest(data.body)
      }
      if (args.action === 'handoff') state.handoff = true
      if (args.action === 'verify' && data.accepted) state.verified = true
    }
    note('tool', {
      tool, action: tool === 'submit_turn' && ['verify', 'handoff', 'deliver', 'clarify', 'plan', 'fail'].includes(args.action)
        ? args.action : undefined, refused, overlap: state.overlap,
      page: state.page, chat: state.chat, stage: state.stage,
    })
  }
  return { event, tool, state }
}

export function verifyBlindPair(pair) {
  requireFact([2,4,6].includes(pair.length), 'BLIND_PAIR_MISSING')
  for (const key of ['turn', 'page', 'chat', 'owner', 'binding', 'probe']) {
    requireFact(pair.every(row => !!row[key]) && new Set(pair.map(row => row[key])).size===pair.length, 'NON_DISTINCT_' + key.toUpperCase())
  }
  for (const test of pair) {
    requireFact(!test.drift && !test.lost && test.armed && test.confirmed && test.retired, 'STAGE_UNCONFIRMED')
    requireFact(test.overlap, 'NO_CONCURRENT_DISPATCH')
    requireFact(test.claimed && [test.read, test.submitted, test.received, test.resumed].every(x => x === test.probe),
      'BLIND_RECEIPT_MISMATCH')
  }
}

function signature(token, record) {
  return createHmac('sha256', token).update('gemux/acceptance/v2\n' + JSON.stringify(record)).digest()
}

// The operator supplies this file only after independently reconciling browser-side events.
// Its signature ties the receipts to the same bridge secret. It does not establish browser identity.
export async function saveGate(path, token, pair) {
  verifyBlindPair(pair)
  const record = { created: Date.now(), pair }
  await writeFile(path, JSON.stringify({ record, mac: signature(token, record).toString('hex') }), { flag: 'wx', mode: 0o600 })
}

export async function checkGate(path, token) {
  const { record, mac } = JSON.parse(await readFile(path, 'utf8'))
  requireFact(/^[0-9a-f]{64}$/.test(mac) && timingSafeEqual(signature(token, record), Buffer.from(mac, 'hex')),
    'INVALID_BLIND_EVIDENCE')
  const age = Date.now() - record.created
  requireFact(age >= 0 && age <= 24 * 60 * 60 * 1000, 'EXPIRED_BLIND_EVIDENCE')
  verifyBlindPair(record.pair)
}
