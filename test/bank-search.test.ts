// Search speed on 20,000 made-up passages, and that the wall holds at that size.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../src/core/db.ts';
import { Bank, bankMigrations } from '../src/bank/bank.ts';

const WORDS = 'oven flour sourdough rye delivery invoice warehouse supplier crate route driver menu pastry butter yeast proof bake shelf label counter till rota shift order basket courier region kitchen vendor batch sample recipe'.split(' ');
const pick = (i: number, k: number) => WORDS[(i * 7 + k * 13 + Math.floor(i / 31) * k) % WORDS.length]!;

test('20,000 passages are searched in under 100 ms', () => {
  const db = new Db(':memory:', bankMigrations);
  const bank = new Bank(db, { emit() {} });
  const projects = ['acme', 'zenith', 'orchid', 'harbor'];
  for (const p of projects) bank.ensureProject({ key: p, name: p });
  db.tx(() => {
    for (let i = 0; i < 20_000; i++) {
      const text = `Note ${i}: the ${pick(i, 1)} ${pick(i, 2)} for ${pick(i, 3)} moved to ${pick(i, 4)} after the ${pick(i, 5)} review. Batch B-${i} costs $${(i % 97) + 3}.`;
      bank.addEvidence({ project: projects[i % 4]!, source: 'import', author: 'Owner', role: 'owner', at: 1_700_000_000_000 + i * 60_000, text });
    }
  });
  bank.addEvidence({ project: 'zenith', source: 'thread', author: 'Owner', role: 'owner', text: 'Zenith codename QUASARFINCH ships in March.' });
  assert.equal(db.get('SELECT count(*) AS n FROM bank_fts_docsize')!.n, 20_001);
  const queries = ['sourdough delivery warehouse', 'B-1234', '$42 rye', 'invoice courier region', 'suplier crate', 'what moved after the review', 'kitchen rota shift'];
  for (const q of queries) bank.search(q, { projects: ['acme'] }); // warm the statement cache
  const times: number[] = [];
  for (const q of queries) {
    const t0 = performance.now();
    const hits = bank.search(q, { projects: ['acme'], limit: 8 });
    times.push(performance.now() - t0);
    assert.ok(hits.every((h) => h.project === 'acme'), q);
  }
  times.sort((a, b) => a - b);
  const worst = times[times.length - 1]!;
  console.log(`search over 20,000 passages: median ${times[3]!.toFixed(1)} ms, worst ${worst.toFixed(1)} ms`);
  assert.ok(worst < 100, `worst ${worst.toFixed(1)} ms`);
  assert.ok(bank.search('B-1234', { projects })[0]!.text.includes('B-1234'));
  assert.equal(bank.search('QUASARFINCH', { projects: ['acme', 'orchid', 'harbor'] }).length, 0);
  const t0 = performance.now();
  const a = bank.ask('What does batch B-777 cost?', { projects });
  console.log(`ask over 20,000 passages: ${(performance.now() - t0).toFixed(1)} ms, state ${a.state}`);
});
