import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import TreeSitter from '@vscode/tree-sitter-wasm';
import { expect, test } from 'vitest';

test('the test runtime can execute queries with built-in SQLite', () => {
  const database = new DatabaseSync(':memory:');
  try {
    expect(database.prepare('SELECT 42 AS answer').get()).toEqual({ answer: 42 });
  } finally {
    database.close();
  }
});

test('the installed WASM grammars parse the supported source formats offline', async () => {
  const require = createRequire(import.meta.url);
  await TreeSitter.Parser.init();
  const parser = new TreeSitter.Parser();
  try {
    for (const [grammar, sample] of [
      ['typescript', 'const n: number = 1;'],
      ['tsx', 'const view = (n: number) => <p>{n}</p>;'],
      ['javascript', 'function view() { return <p>Ready</p>; }'],
      ['go', 'package main\nfunc main() {}\n'],
      ['rust', 'fn main() {}'],
      ['python', 'def main():\n    pass\n'],
    ]) {
      const path = require.resolve(`@vscode/tree-sitter-wasm/wasm/tree-sitter-${grammar}.wasm`);
      parser.setLanguage(await TreeSitter.Language.load(path));
      const tree = parser.parse(sample);
      try {
        expect(tree?.rootNode.hasError, grammar).toBe(false);
      } finally {
        tree?.delete();
      }
    }
  } finally {
    parser.delete();
  }
});
