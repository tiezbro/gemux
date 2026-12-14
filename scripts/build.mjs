import { build } from 'esbuild'

await build({
  entryPoints: { cli: 'scripts/cli.mjs', index: 'src/index.ts' },
  bundle: true, splitting: true, platform: 'node', format: 'esm',
  target: 'node22.5', packages: 'external',
  outdir: process.argv[2] ?? 'dist',
})
