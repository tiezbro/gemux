#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { isBuiltin } from 'node:module';
import { constants } from 'node:os';

// Keep the application in a separate ESM chunk. Its SQLite imports must wait
// until the runtime has enabled the module (Node 22.5–22.12 and 23.0–23.3).
if (isBuiltin('node:sqlite')) {
  await import('../src/cli.js');
} else {
  const child = spawn(process.execPath, [
    ...process.execArgv, '--experimental-sqlite', ...process.argv.slice(1),
  ], { stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => child.kill(signal));
  }
  child.once('exit', (code, signal) => {
    process.exitCode = code ?? (signal ? 128 + constants.signals[signal] : 1);
  });
}
