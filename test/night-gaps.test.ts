import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Bank, bankMigrations } from '../src/bank/bank.ts';
import { Db } from '../src/core/db.ts';
import { bankTools } from '../src/mcp.ts';
import type { Caller } from '../src/core/types.ts';

const make = () => {
  const db = new Db(':memory:', bankMigrations), bank = new Bank(db, { emit() {} }, { zone: () => 'UTC' }), search = bankTools(bank).find((t) => t.name === 'memory_search')!;
  bank.ensureProject({ key: 'shop', name: 'Shop' });
  const who = (n: number, o: Partial<Caller> = {}): Caller => ({ kind: 'agent', connectionId: 'c1', name: 'Laptop', projects: 'all', project: 'shop', task: { machine: 'm', threadId: `t${n}` }, ...o });
  return { db, bank, look: (query: string, n: number, o: Partial<Caller> = {}) => search.run({ query }, who(n, o)) as any };
};

test('What two tasks looked up in vain is one line, and it goes when it is settled', () => {
  const { bank, look } = make();
  assert.equal(look('api rate limit', 1).answer.state, 'unknown');
  look('What is the rate limit per key?', 2);
  look('rate limit requests per minute', 2);
  const [g, ...rest] = bank.missing();
  assert.equal(rest.length, 0);
  assert.deepEqual([g!.n, g!.tasks, g!.text], [3, 2, 'What is the rate limit per key?']);
  bank.settle({ project: 'shop', kind: 'decision', subject: 'Rate limit', statement: 'The API allows 100 requests a minute for each key.', value: '100' });
  assert.equal(look('api rate limit', 3).answer.state, 'current');
  assert.ok(bank.missing().every((m) => m.near.length > 0), 'what is left can be answered by one pick');
});

test('Nothing is kept from a bot, a paused project, or a question about the past, and no key is kept', () => {
  const { db, bank, look } = make();
  look('refund policy', 1, { kind: 'bot' });
  bank.updateProject('shop', { savingPaused: true });
  look('refund policy', 1);
  assert.equal(bank.missing().length, 0);
  bank.updateProject('shop', { savingPaused: false });
  look('what is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ for', 1);
  assert.ok(!JSON.stringify(db.all('SELECT * FROM bank_gaps')).includes('abcdefghijklmnop'));
});

test('What the owner lets go stays quiet, also when it is asked again in other words', () => {
  const { bank, look } = make();
  look('tailwind container queries', 1);
  bank.gaps.letGo(bank.missing()[0]!.ids);
  look('container queries in tailwind', 2);
  assert.equal(bank.missing().length, 0);
  look('refund window', 2);
  assert.deepEqual(bank.missing().map((g) => g.text), ['refund window']);
});
