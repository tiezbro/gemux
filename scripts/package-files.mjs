import assert from 'node:assert/strict'

export const publicFiles = [
  'LICENSE', 'NOTICE', 'SECURITY.md', 'CHANGELOG.md', 'README.md', 'README.zh-CN.md', 'gemux.example.yaml',
  'examples/pi/gemux.js', 'examples/pi/README.md',
  ...['checks', 'connections', 'gemux', 'handoff', 'overview', 'preferences', 'timeline']
    .map(name => 'assets/readme/' + name + '.png'),
  ...['architecture', 'connections', 'delegation', 'session']
    .flatMap(name => ['.svg', '.zh-CN.svg'].map(ext => 'assets/readme/' + name + ext)),
]

export function checkFiles(files) {
  const expected = new Set(['package.json', 'dist/cli.js', 'dist/index.js', 'dist/types/index.d.ts', ...publicFiles])
  for (const name of files) {
    if (expected.delete(name)) continue
    assert(/^dist\/(chunk|cli|turn|self-test)-[A-Z0-9]{8}\.js$/.test(name) ||
      /^dist\/types\/(?:[a-z-]+\/)*[a-z-]+\.d\.ts$/.test(name), 'Unexpected file in the npm archive')
  }
  assert.equal(expected.size, 0, 'Missing required files: ' + [...expected].join(', '))
}
