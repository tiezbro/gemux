import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, type TestContext } from 'vitest';
import type { PageState } from '../src/browser/pages.js';
import { Store } from '../src/store/repositories.js';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'gemux-pages-'));
  let store = new Store(dir);
  t.onTestFinished(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    store,
    reopen() {
      store.close();
      store = new Store(dir);
      return store;
    },
  };
}

it('preserves pending sends and archived chat identity across restarts without replacing binding metadata', t => {
  const { store, reopen } = fixture(t);
  const binding = store.bind({ identity: 'one', tree_id: 'tree', data: { handoff_summary: 'prior work' } });
  const id = binding.binding_id;
  expect(store.pages.load(id)).toBeUndefined();
  store.pages.save(id, { archived: false, pending: true });
  const second = reopen();
  expect(second.pages.load(id)).toEqual({ archived: false, pending: true });
  second.pages.save(id, { archived: false, chatId: 'thread-1' });
  second.pages.save(id, { archived: true, chatId: 'thread-1' });
  const third = reopen();
  expect(third.pages.load(id)).toEqual({ archived: true, chatId: 'thread-1' });
  expect(third.binding(id)).toEqual(binding);
  expect(third.pending()).toEqual([]);
});

it('does not transfer chat ownership after archive, replacement, reset or restart', t => {
  const { store, reopen } = fixture(t);
  const a = store.bind({ identity: 'one', tree_id: 'tree' }).binding_id;
  const b = store.bind({ identity: 'two', tree_id: 'tree' }).binding_id;
  const chat = { archived: false, chatId: 'thread-a' };
  const pending = { archived: false, pending: true };
  store.pages.save(a, chat);
  store.pages.save(b, pending);
  expect(() => store.pages.save(b, chat)).toThrow('PAGE_CONFLICT');
  expect(store.pages.load(b)).toEqual(pending);
  store.pages.save(a, { ...chat, archived: true });
  expect(() => store.pages.save(b, chat)).toThrow('PAGE_CONFLICT');
  store.pages.save(a, chat);
  store.pages.save(a, { archived: false });
  store.pages.save(a, { archived: false, chatId: 'replacement' });
  const next = store.reset(a).binding_id;
  const second = reopen();
  expect(() => second.pages.save(next, chat)).toThrow('PAGE_CONFLICT');
  expect(() => second.pages.save(b, chat)).toThrow('PAGE_CONFLICT');
  expect(() => second.pages.save(a, chat)).toThrow('PAGE_CONFLICT');
  expect(second.pages.load(next)).toBeUndefined();
  expect(second.pages.load(b)).toEqual(pending);
  expect(second.pages.load(a)?.chatId).toBe('replacement');
});

it('accepts only page continuity fields and non-credential chat IDs', t => {
  const { store } = fixture(t);
  const id = store.bind({ identity: 'one', tree_id: 'tree' }).binding_id;
  store.pages.save(id, { archived: false, pending: true });
  for (const patch of [
    { chatId: 'https://example.invalid/app/abc' },
    { chatId: 'turn_' + 'a'.repeat(32) },
    { chatId: 'd'.repeat(64) },
    { chatId: 'x'.repeat(129) },
    { chatId: 'a_b-c', body: 'unrelated page content' },
    { pending: 'false' },
  ]) {
    expect(() => store.pages.save(id, { archived: false, ...patch } as PageState)).toThrow('INVALID_PAGE_STATE');
  }
  expect(store.pages.load(id)).toEqual({ archived: false, pending: true });
});

it('prevents ordinary audit messages from masquerading as page ownership or continuity', t => {
  const { store } = fixture(t);
  const { binding_id } = store.bind({ identity: 'one', tree_id: 'tree' });
  store.pages.save(binding_id, { archived: false, pending: true });
  for (const kind of ['page_state', 'page_owner']) {
    expect(() => store.audit({ binding_id, kind, data: { archived: false } })).toThrow('RESERVED_AUDIT_KIND');
  }
  expect(store.pages.load(binding_id)?.pending).toBe(true);
});

it('rolls back chat claims with the binding transaction and rejects unknown bindings', t => {
  const { store, reopen } = fixture(t);
  const chat = { archived: false, chatId: 'rollback-test' };
  expect(() => store.pages.save('unknown', chat)).toThrow('BINDING_CONFLICT');
  const original = store.bind({ identity: 'one', tree_id: 'tree' });
  expect(() => store.transaction(() => {
    store.pages.save(original.binding_id, chat);
    throw new Error('abort');
  })).toThrow('abort');
  const second = reopen();
  expect(second.pages.load(original.binding_id)).toBeUndefined();
  const other = second.bind({ identity: 'two', tree_id: 'tree' });
  second.pages.save(other.binding_id, chat);
  expect(second.pages.load(other.binding_id)).toEqual(chat);
});
