// Other ways to ask, saved with a decision: they help find it, and are never shown, never proof, and go when forgotten.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Db } from '../src/core/db.ts';
import { Bank, bankMigrations } from '../src/bank/bank.ts';
import { shop } from './square-parts.ts';

const make = () => {
  const bank = new Bank(new Db(':memory:', bankMigrations), { emit() {} }, { zone: () => 'UTC' });
  bank.ensureProject({ key: 'acme', name: 'Acme' });
  return bank;
};
const base = { project: 'acme', kind: 'decision' as const, subject: 'backup time', statement: 'Backups run at 03:15 UTC', value: '03:15 UTC' };
const LINE = 'When does the nightly snapshot start?';
const ask = (b: Bank) => b.ask('When is the nightly snapshot?', { projects: ['acme'] });
const kept = (b: Bank) => b.db.all('SELECT asks FROM bank_facts WHERE asks IS NOT NULL').length;

test('another way to ask finds the decision, and is never shown', () => {
  const plain = make();
  plain.settle(base);
  assert.equal(ask(plain).state, 'unknown');
  const b = make(), f = b.settle({ ...base, asks: [LINE] });
  assert.equal(ask(b).fact?.id, f.id);
  assert.ok(!JSON.stringify([ask(b), b.search('nightly snapshot', { projects: ['acme'] }), b.get(f.id, { projects: ['acme'] }), b.facts(), b.page(), b.brief('acme'), b.changes()]).includes('snapshot'));
});

test('one shared word is not an answer, and only so many lines are kept', () => {
  const b = make();
  b.settle({ ...base, asks: [LINE] });
  assert.equal(b.ask('How long do we keep a snapshot?', { projects: ['acme'] }).state, 'unknown');
  const four = ['a b', 'c d', 'e f', 'g h'];
  assert.throws(() => b.suggest({ ...base, level: 'agent', asks: four }), /at most three/, 'an agent writes three');
  assert.throws(() => b.settle({ ...base, asks: [...four, 'i j', 'k l', 'm n'] }), /at most six/, 'the owner may add to them');
});

test('an unconfirmed note cannot steer questions to a settled decision; settling it keeps its lines', () => {
  const b = make();
  b.settle(base);
  const s = b.suggest({ ...base, statement: 'Backups run at 04:00 UTC', value: '04:00 UTC', level: 'outside', by: 'bot', asks: [LINE] });
  assert.equal(ask(b).state, 'unknown');
  b.settle({ ...base, statement: s.statement, value: s.value, replaces: s.id });
  assert.equal(ask(b).fact?.value, '04:00 UTC');
});

test('forgetting the words a line was written from takes the line too', () => {
  const b = make();
  const ev = b.addEvidence({ project: 'acme', source: 'note', author: 'Codex', role: 'agent', text: 'The nightly snapshot starts at 03:15 UTC.' })!;
  const s = b.suggest({ ...base, level: 'agent', evidenceId: ev.id, asks: [LINE] });
  b.settle({ ...base, replaces: s.id });
  assert.equal(kept(b), 2);
  b.forget({ evidenceId: ev.id });
  assert.equal(kept(b), 0);
});

test('what the owner picked for a question goes before a line somebody wrote down with another decision', () => {
  const b = make(), Q = 'Who looks after the nightly snapshot?';
  b.settle(base);
  const lead = b.settle({ project: 'acme', kind: 'decision', subject: 'operations lead', statement: 'Mira Okafor leads operations', value: 'Mira Okafor' });
  assert.equal(b.ask(Q, { projects: ['acme'] }).state, 'unknown');
  b.learn(Q, lead.id);
  b.settle({ ...base, asks: ['Who looks after the nightly snapshot?'] });
  assert.equal(b.ask(Q, { projects: ['acme'] }).fact?.value, 'Mira Okafor');
  assert.equal(ask(b).fact?.value, '03:15 UTC', 'other questions still find it by its line');
});

test('the owner sees the lines before settling, and one that was taken out does not work any more', () => {
  const b = make(), s = b.suggest({ ...base, level: 'agent', asks: [LINE, 'How late is the copy made?'] });
  assert.deepEqual(b.asksOf(s.id).asks, [LINE, 'How late is the copy made?']);
  const f = b.settle({ ...base, replaces: s.id });
  assert.equal(ask(b).fact?.id, f.id, 'left out, they stay');
  const g = b.settle({ ...base, statement: 'Backups run at 04:00 UTC', value: '04:00 UTC', replaces: f.id });
  assert.equal(ask(b).fact?.value, '04:00 UTC', 'also when the decision changes');
  b.settle({ ...base, statement: 'Backups run at 05:00 UTC', value: '05:00 UTC', replaces: g.id, asks: ['How late is the copy made?'] });
  assert.equal(ask(b).state, 'unknown', 'older versions do not bring it back');
  assert.equal(b.ask('How late is the copy made?', { projects: ['acme'] }).fact?.value, '05:00 UTC');
});

test('a line goes from every later version when the words it came from are forgotten', () => {
  const b = make();
  const ev = b.addEvidence({ project: 'acme', source: 'note', author: 'Codex', role: 'agent', text: 'The nightly snapshot starts at 03:15 UTC.' })!;
  const s = b.suggest({ ...base, level: 'agent', evidenceId: ev.id, asks: [LINE] });
  const f = b.settle({ ...base, replaces: s.id });
  b.settle({ ...base, statement: 'Backups run at 04:00 UTC', value: '04:00 UTC', replaces: f.id, asks: [LINE, 'How late is the copy made?'] });
  b.forget({ evidenceId: ev.id });
  assert.ok(!JSON.stringify(b.db.all('SELECT asks FROM bank_facts')).includes('snapshot'));
  assert.equal(b.ask('How late is the copy made?', { projects: ['acme'] }).fact?.value, '04:00 UTC', 'a line that was added later stays');
});

test('forgotten words also go from a line beside another decision, and the owner is told before', async (t) => {
  const { p, get, post } = await shop(t);
  p.bank.ensureProject({ key: 'acme', name: 'Acme' });
  const secret = 'Our biggest client Harrowgate Mills is leaving us in March.';
  const ev = p.bank.addEvidence({ project: 'acme', source: 'note', author: 'You', role: 'owner', text: secret })!;
  const f = p.bank.settle({ ...base, asks: ['Is our biggest client Harrowgate Mills leaving us in March?', LINE] });
  const seen = await get(`forgets?evidence=${ev.id}`);
  assert.ok(seen.other.includes('another way to ask about a decision'), JSON.stringify(seen));
  assert.equal((await post('bank/forget', { evidence: ev.id, seen: seen.seen })).status, 200);
  assert.deepEqual(p.bank.asksOf(f.id).asks, [LINE]);
  assert.equal(p.bank.fact(f.id)!.status, 'current');
});
