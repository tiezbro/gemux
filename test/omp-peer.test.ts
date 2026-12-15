import { expect, test } from 'vitest'

const baseline = '    item_name = sku.split("/")[0]'
const anchor = '    item_key = item_name.casefold()'
const head = ['def parse(sku):', baseline, anchor, '    return item_key', ''].join('\n')
const current = head.replace('sku.split("/")[0]', 'sku.split("/", 1)[0].split("-", 1)[0]')
const block = [
  '    item_name, collection = sku.split("/", 1)',
  '    if collection == "warehouse":',
  '        base_part, sep, revision = item_name.rpartition("-")',
  '        if sep and revision.isascii() and revision.isdigit():',
  '            item_name = base_part',
].join('\n')
const marker = 'peer-199717f265a31c34'
const peer = () => import(new URL('../scripts/acceptance/omp-peer.mjs', import.meta.url).href)

test('restore only the HEAD catalog block, retaining the original prefix, item_key and suffix bytes', async () => {
  const { replaceLine } = await peer()
  for (const eol of ['\n', '\r\n']) {
    for (const input of [current, head.replace(baseline, block),
      head.replace(baseline, block.replaceAll('base_part', 'local_base').replace('isdigit', 'isdecimal'))]) {
      const actual = replaceLine(head, input.replaceAll('\n', eol), marker)
      expect(actual).toBe(head.replace(baseline, baseline + '  # ' + marker).replaceAll('\n', eol))
    }
  }
})

test('a stale, ambiguous, unrelated, oversized or unmodified block is not a peer conflict', async () => {
  const { replaceLine } = await peer()
  for (const source of [head, current + current, current.replace('item_name =', 'unknown ='),
    current.replace(' = sku', ' = (\n        sku'), current.replace(anchor, '    unrelated()\n' + anchor),
    current.replace(anchor, '    unrelated = 1\n' + anchor), current.replace('def parse', 'def unrelated'),
    current + '# unapproved\n', current.replace(anchor, '    new_value = 1'),
    head.replace(baseline, block + '\n    item_name = base_part'.repeat(6))]) {
    expect(() => replaceLine(head, source, marker)).toThrow()
  }
  expect(() => replaceLine(head + head, current, marker)).toThrow()
  expect(() => replaceLine(current, current, marker)).toThrow()
})

test('accept only immediate S4 worktrees, independently of run timestamp', async () => {
  const { allowed } = await peer()
  expect(allowed('/x/v02-223344-omp-s4/sample-catalog', '/x')).toBe(true)
  expect(allowed('/x/v02-111122-hermes-s4-2/sample-catalog', '/x')).toBe(true)
  for (const path of ['/x/v02-111122-omp-s3/sample-catalog', '/x/user/sample-catalog', '/x/v02-111122-omp-s4/test/sample-catalog',
    '/xx/v02-111122-omp-s4/sample-catalog', '/x/v02-111122-omp-s40/sample-catalog']) expect(allowed(path, '/x')).toBe(false)
})
