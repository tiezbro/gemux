import { readFileSync } from 'node:fs'

// Both unbundled src/ and the CLI/SDK chunks under dist/ share this manifest.
export const version: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
