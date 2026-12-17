import assert from 'node:assert/strict'

export const webFiles = {
  ...Object.fromEntries([
    'index.html', 'console.css', 'app.js', 'i18n.js', 'status.js', 'ui.js', 'settings.js', 'overview.js', 'connections.js', 'prompts.js', 'connector-copy.js',
  ].map(name => [name, 'src/control-ui/' + name])),
  'gemux.png': 'assets/readme/gemux.png',
}

export const publicFiles = [
  'assets/readme/gemux.svg', 'assets/readme/gemux.png', 'LICENSE', 'NOTICE', 'SECURITY.md', 'CHANGELOG.md', 'README.md', 'README.zh-CN.md', 'gemux.example.yaml',
  'scripts/user-service.mjs', 'scripts/ego-host.mjs', 'scripts/ego-worker.mjs', 'scripts/host-service.mjs', 'scripts/host-pair.mjs', 'scripts/host-connector.mjs',
  'examples/operations.md', 'examples/stdio/README.md', 'examples/pi/gemux.js', 'examples/pi/README.md',
  'examples/omp/gemux.js', 'examples/hermes/plugin.yaml', 'examples/hermes/__init__.py',
  'examples/hermes/north.mjs', 'examples/hermes/README.md', 'examples/omp/README.md',
  ...['approve', 'checks', 'connections', 'connector', 'delegation-default', 'handoff', 'model', 'network',
    'overview', 'pair', 'preferences', 'report', 'timeline', 'wizard', 'diagnostics', 'verification', 'login']
    .flatMap(name => ['.png', '.en.png'].map(ext => 'assets/readme/' + name + ext)),
  ...['architecture', 'connections', 'delegation', 'session']
    .flatMap(name => ['.svg', '.zh-CN.svg'].map(ext => 'assets/readme/' + name + ext)),
]

export function checkFiles(files) {
  const expected = new Set(['package.json', 'dist/cli.js', 'dist/index.js', 'dist/types/index.d.ts',
    ...Object.keys(webFiles).map(file => 'dist/web/' + file), ...publicFiles])
  for (const name of files) {
    if (expected.delete(name)) continue
    assert(/^dist\/(chunk|cli|turn|self-test)-[A-Z0-9]{8}\.js$/.test(name) ||
      /^dist\/types\/(?:[a-z-]+\/)*[a-z-]+\.d\.ts$/.test(name), 'Unexpected file in the npm archive')
  }
  assert.equal(expected.size, 0, 'Missing required files: ' + [...expected].join(', '))
}
