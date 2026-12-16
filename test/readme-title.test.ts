import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

test('the Chinese README keeps its agreed product headline exactly once', () => {
  const headings = readFileSync('README.zh-CN.md', 'utf8').split(/\r?\n/)
  const title = '## 把 agent 的推理交给 gemini web，尽可能0token 消耗'
  expect(headings.filter(line => line === title)).toHaveLength(1)
})
