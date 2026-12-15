import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const { prepareTree } = await import(new URL('../scripts/acceptance/fixture.mjs', import.meta.url).href)

it('verifies the independent regression and policy steps without evaluating project code', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gemux-matrix-'))
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const fixture = await prepareTree(dir, 'interrupted')
  const cases = await readFile(join(fixture.root, 'cases.json'), 'utf8')
  const policy = await readFile(join(fixture.root, 'parser.json'), 'utf8')
  const actual = { 'cases.json': cases, 'parser.json': policy }
  const expected = JSON.parse(cases).input.split(':')[0]
  expect(fixture.check(actual)).toMatchObject({ passed: 7, assertions: expect.any(Array) })
  actual['cases.json'] = cases.replace('null', JSON.stringify(expected))
  expect(fixture.check(actual).assertions).toHaveLength(7)
  actual['parser.json'] = policy.replace('keep', 'drop_decimal')
  expect(fixture.check(actual)).toEqual({ passed: 14, assertions: [] })
  actual['cases.json'] = cases
  expect(fixture.check(actual).passed).toBeLessThan(14)
  actual['cases.json'] = '{invalid}'
  expect(fixture.check(actual).passed).toBeLessThan(14)
  await expect(prepareTree(dir, 'interrupted')).rejects.toMatchObject({ code: 'EEXIST' })
})

it('requires distinct authenticated page, chat, claim, read and receipt evidence in both directions', async () => {
  const { verifyBlindPair } = await import(new URL('../scripts/acceptance/evidence.mjs', import.meta.url).href)
  const both = ['a', 'b'].map((side, i) => ({
    turn: side, page: side, chat: side, owner: side, binding: side, probe: side,
    claimed: true, read: side, submitted: side, received: side, resumed: side,
    overlap: true, armed: true, confirmed: true, retired: true,
  }))
  expect(() => verifyBlindPair(both)).not.toThrow()
  for (const defect of [
    { overlap: false }, { drift: true }, { chat: 'b' }, { page: 'b' }, { claimed: false }, { read: 'b' },
    { received: 'b' }, { submitted: undefined }, { binding: 'b' }, { resumed: 'b' }, { retired: false },
  ]) expect(() => verifyBlindPair([{ ...both[0], ...defect }, both[1]])).toThrow()
})

it('only accepts real model edits to the still-pending steps and never offers a conflicted plan', async () => {
  const { editsFromModel } = await import(new URL('../scripts/acceptance/scenarios.mjs', import.meta.url).href)
  const files = {
    'cases.json': '{"input":"account:17@chat.invalid","expected":"account"}',
    'parser.json': '{"deviceSuffix":"keep"}',
  }
  const model = { 'parser.json': { deviceSuffix: 'drop_decimal' } }
  expect(editsFromModel(files, ['policy'], model)).toEqual([
    { path: 'parser.json', step: 'policy', old_str: files['parser.json'], new_str: '{"deviceSuffix":"drop_decimal"}' },
  ])
  expect(() => editsFromModel(files, ['policy'], { ...model, 'cases.json': {} })).toThrow()
  expect(() => editsFromModel(files, ['policy'], {})).toThrow()
  expect(() => editsFromModel(files, ['policy'], { 'parser.json': { deviceSuffix: 'any' } })).toThrow()
  expect(() => editsFromModel(files, [], model)).toThrow()
})

it('rejects inconsistent dispatch metadata without logging credentials', async () => {
  const { collectEvidence } = await import(new URL('../scripts/acceptance/evidence.mjs', import.meta.url).href)
  const events: string[] = []
  const tree = { kind: 'blind-a', initial: { 'probe.txt': 'private-value' } }
  const proof = collectEvidence(tree, (e: object) => events.push(JSON.stringify(e)), () => false)
  proof.tool({
    wake: { turn_id: 'opaque-a', stage_id: 'stage-id' }, tool: 'claim_turn', args: { turn_id: 'opaque-b' },
    result: { isError: true, structuredContent: { code: 'FORBIDDEN' } }, pageId: 'page-id', chatId: 'chat-id',
  })
  expect(proof.state.drift).toBe(true)
  expect(events.join()).not.toMatch(/private-value|opaque-|stage-id|page-id|chat-id/)
})
