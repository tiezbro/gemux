import { Worker } from 'node:worker_threads';

import { failure } from './read-source.js';

// This fixed module works from both source and the single-file ESM bundle.
// All user strings are data. Even regex compilation and glob evaluation run off-thread.
const matcher = new URL('data:text/javascript,' + encodeURIComponent(String.raw`
  import { parentPort, workerData } from 'node:worker_threads';
  import { createRequire } from 'node:module';

  const { pattern, literal, glob } = workerData;
  let expression;
  function select(paths) {
    if (!literal && pattern !== undefined) {
      try { expression = new RegExp(pattern, 'u'); }
      catch { return { error: 'INVALID_REGEX' }; }
    }
    if (!glob) return paths;
    try {
      const picomatch = createRequire(workerData.base)('picomatch');
      const accepts = picomatch(glob, {
        dot: true, basename: !glob.includes('/'), nonegate: true, noext: true,
      });
      return paths.filter(path => accepts(path));
    } catch { return { error: 'INVALID_GLOB' }; }
  }
  function hits({ text, start, context, limit }) {
    const lines = [];
    for (let from = 0, line = 1; from < text.length; line++) {
      const newline = text.indexOf('\n', from);
      const end = newline < 0 ? text.length : newline;
      if (line >= start - context) {
        const value = text.slice(from, text[end - 1] === '\r' ? end - 1 : end);
        if (literal ? value.includes(pattern) : expression.test(value)) {
          lines.push(line);
          if (line >= start && --limit < 0) break;
        }
      }
      from = end + 1;
    }
    return lines;
  }
  parentPort.on('message', input => {
    parentPort.postMessage(input.paths ? select(input.paths) : hits(input));
  });
`));

export class Matcher {
  private readonly worker: Worker;
  private readonly deadline = Date.now() + 10000;

  constructor(query: { pattern?: string; literal?: boolean; glob?: string }) {
    this.worker = new Worker(matcher, {
      workerData: { ...query, base: import.meta.url },
      resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
      execArgv: [], env: {},
    });
  }

  private async run<T>(message: unknown): Promise<T> {
    const worker = this.worker;
    const result = await new Promise<T | { error: string }>(resolve => {
      function finish(value: T | { error: string }) {
        clearTimeout(timer);
        worker.off('error', failed);
        worker.off('exit', failed);
        worker.off('message', finish);
        resolve(value);
      }
      function failed() { finish({ error: 'SEARCH_FAILED' }); }
      const timer = setTimeout(() => finish({ error: 'SEARCH_TIMEOUT' }),
        Math.min(1500, this.deadline - Date.now()));
      worker.once('error', failed);
      worker.once('exit', failed);
      worker.once('message', finish);
      worker.postMessage(message);
    });
    if (result && typeof result === 'object' && 'error' in result) failure(result.error);
    return result as T;
  }

  async select(paths: string[]) {
    return new Set(await this.run<string[]>({ paths }));
  }

  matches(text: string, start: number, context: number, limit: number) {
    return this.run<number[]>({ text, start, context, limit });
  }

  async close() {
    await this.worker.terminate();
  }
}

export function* contextLines(text: string, hits: number[], context: number, start: number) {
  let index = 0;
  const matched = new Set(hits);
  for (let from = 0, line = 1; from < text.length; line++) {
    if (index >= hits.length) break;
    const newline = text.indexOf('\n', from);
    const end = newline < 0 ? text.length : newline;
    if (line >= start && line >= hits[index] - context) {
      const value = text.slice(from, text[end - 1] === '\r' ? end - 1 : end);
      yield { line, text: value, match: matched.has(line) };
    }
    if (line >= hits[index] + context) index++;
    from = end + 1;
  }
}
