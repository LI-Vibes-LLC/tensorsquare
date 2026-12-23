// holds(), onRecord() and isErased(): the helpers the Square uses before trusting words.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../src/core/db.ts';
import { Bank, bankMigrations } from '../src/bank/bank.ts';
import { holds, onlyNumber } from '../src/bank/text.ts';

test('holds: whole words and whole numbers only, after flattening case, quotes and spaces', () => {
  const no: [string, string][] = [['costs 1400 now', '14'], ['version 14.5', '14'], ['about 1,400 people', '400'], ['about 1,400 people', '1'], ['upgrade to v14', '14'], ['the garden path', 'garden pat'], ['the garden path', 'he garden'], ['nothing here', ''], ['abc', 'abcd']];
  const yes: [string, string][] = [['Pro is for $14.', '$14'], ['Pro is for $14.', '14'], ['We said 14, not 15', '14'], ['It\u2019s  DONE   now', "it's done"], ['\u201cShip it\u201d, she said', '"ship it"'], ['Caf\u00e9 opens at 9', 'cafe opens'], ['1,400 people', '1,400'], ['14.5 is fine', '14.5']];
  for (const [t, q] of no) assert.equal(holds(t, q), false, `${q} in ${t}`);
  for (const [t, q] of yes) assert.equal(holds(t, q), true, `${q} in ${t}`);
  assert.equal(holds('14 and 1400', '14'), true, 'a later whole match still counts');
  for (const q of ['14', '$14', '14%', '1,400', '- 3.5 :']) assert.equal(onlyNumber(q), true, q);
  for (const q of ['Pro is $14', 'v14', 'abc']) assert.equal(onlyNumber(q), false, q);
});

function setup() {
  const db = new Db(':memory:', bankMigrations);
  const bank = new Bank(db, { emit() {} });
  bank.ensureProject({ key: 'acme', name: 'Acme' });
  bank.ensureProject({ key: 'zenith', name: 'Zenith' });
  return { db, bank };
}

test('onRecord: a bare number never proves a claim, and numbers inside longer ones do not count', () => {
  const { bank } = setup();
  bank.addEvidence({ project: 'acme', source: 'thread', author: 'Owner', role: 'owner', text: 'We will charge $1400 for the setup. Version 14.5 ships Friday.' });
  assert.deepEqual(bank.onRecord(['$14', '14', '1400', 'charge $1400', 'version 14', 'Version 14.5 ships Friday', 'ships friday'], ['acme']), [false, false, false, true, false, true, true]);
  assert.deepEqual(bank.onRecord(['ships friday'], ['zenith']), [false], 'another project is not a record');
  bank.addEvidence({ project: 'acme', source: 'note', author: 'Codex', role: 'agent', text: 'Agents say the launch is on Monday.' });
  assert.deepEqual(bank.onRecord(['launch is on Monday'], ['acme']), [false], 'a note an agent saved is not a record');
});

test('isErased: the place, long words anywhere, short words per project', () => {
  const { bank } = setup();
  const long = 'Client asked us to keep the merger with Orbank quiet until May, please.';
  const a = bank.addEvidence({ project: 'acme', source: 'thread', ref: 'thread-1/item-2', author: 'Owner', role: 'owner', text: long })!;
  const b = bank.addEvidence({ project: 'acme', source: 'thread', ref: 'thread-1/item-3', author: 'Owner', role: 'owner', text: 'Yes, on Friday.' })!;
  assert.equal(bank.isErased({ source: 'thread', ref: 'thread-1/item-2' }), false);
  bank.forget({ evidenceId: a.id });
  bank.forget({ evidenceId: b.id });
  assert.equal(bank.isErased({ source: 'thread', ref: 'thread-1/item-2' }), true, 'the place');
  assert.equal(bank.isErased({ source: 'answer', ref: 'thread-1/item-2' }), false, 'same ref, other source');
  assert.equal(bank.isErased({ source: 'import', text: `  ${long.toUpperCase()} ` }), true, 'the same long words, from anywhere');
  assert.equal(bank.isErased({ source: 'thread', text: 'Yes, on Friday.' }), true, 'short words: any project when none is named');
  assert.equal(bank.isErased({ source: 'thread', text: 'Yes, on Friday.', project: 'acme' }), true);
  assert.equal(bank.isErased({ source: 'thread', text: 'Yes, on Friday.', project: 'zenith' }), false, 'short words are forgotten in their own project only');
  assert.equal(bank.isErased({ source: 'thread', text: 'Something else entirely that nobody forgot at all, long enough.' }), false);
  // Secrets are removed before the digest, so the check matches what was stored.
  const withKey = 'Deploy key sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX123 goes in the vault, never in chat.';
  const c = bank.addEvidence({ project: 'acme', source: 'thread', author: 'Owner', role: 'owner', text: withKey })!;
  bank.forget({ evidenceId: c.id });
  assert.equal(bank.isErased({ source: 'thread', text: withKey }), true);
  assert.equal(bank.addEvidence({ project: 'acme', source: 'thread', ref: 'thread-1/item-2', author: 'Owner', role: 'owner', text: 'edited' }), null, 'agrees with addEvidence');
});

const PRO = { project: 'acme', kind: 'decision' as const, subject: 'Pro price' };

test('F33: undoing an old retirement never gives two decisions in force; the database refuses it too', () => {
  const { bank, db } = setup();
  const a = bank.settle({ ...PRO, statement: 'Pro is $60', value: '$60' });
  bank.retire(a.id, 'Paused sales');
  const retired = bank.changes(1)[0]!;
  bank.settle({ ...PRO, statement: 'Pro is $70', value: '$70' });
  assert.throws(() => bank.undo(retired.id), /cannot come back: "Pro is \$70" was settled on the same subject since/);
  assert.equal(bank.facts({ project: 'acme' }).filter((f) => f.status === 'current').length, 1);
  assert.ok(!bank.brief('acme').includes('$60'));
  assert.throws(() => db.run("UPDATE bank_facts SET status = 'current' WHERE id = ?", a.id), /UNIQUE/);
  // Settle, change, undo, forget: always exactly one in force.
  const c = bank.settle({ ...PRO, statement: 'Pro is $80', value: '$80' });
  bank.undo(bank.changes(1)[0]!.id);
  assert.equal(bank.facts({ project: 'acme' }).filter((f) => f.status === 'current').map((f) => f.value).join(), '$70');
  const d = bank.settle({ ...PRO, statement: 'Pro is $90', value: '$90' });
  bank.forget({ factId: d.id });
  assert.equal(bank.facts({ project: 'acme' }).filter((f) => f.status === 'current').map((f) => f.value).join(), '$70');
  assert.equal(bank.fact(c.id), null);
});

test('F34: left out keeps, empty clears, new replaces, for value, exception and due', () => {
  const { bank } = setup();
  bank.settle({ ...PRO, kind: 'promise', subject: 'launch', statement: 'Launch at $24', value: '$24', exception: 'Early buyers keep $19', due: Date.UTC(2027, 0, 5) });
  const kept = bank.settle({ ...PRO, kind: 'promise', subject: 'launch', statement: 'Launch at $24, in January' });
  assert.deepEqual([kept.value, kept.exception, kept.due], ['$24', 'Early buyers keep $19', Date.UTC(2027, 0, 5)]);
  const cleared = bank.settle({ ...PRO, kind: 'promise', subject: 'launch', statement: 'Launch at $45', value: '$45', exception: '', due: '' });
  assert.deepEqual([cleared.value, cleared.exception, cleared.due], ['$45', null, null]);
  const nulls = bank.settle({ ...PRO, kind: 'promise', subject: 'launch', statement: 'Launch, price open', value: null, exception: null, due: null });
  assert.deepEqual([nulls.value, nulls.exception, nulls.due], [null, null, null]);
  assert.ok(!bank.ask('What is the launch price?', { projects: ['acme'] }).sentence.includes('Early buyers'));
});

test('F35: settling a suggestion closes it as accepted, and undo opens it again', () => {
  const { bank } = setup();
  const s = bank.suggest({ project: 'acme', kind: 'rule', subject: 'refund window', statement: 'Refunds within 14 days', value: '14 days', level: 'said' });
  const f = bank.settle({ project: 'acme', kind: 'rule', subject: 'refund window', statement: 'Refunds within 14 days', replaces: s.id });
  assert.equal(bank.fact(s.id)!.status, 'accepted');
  assert.equal(f.value, '14 days', 'what the suggestion said is kept when the screen leaves it out');
  assert.equal(bank.page({ part: 'open' }).total, 0);
  bank.undo(bank.changes(1)[0]!.id);
  assert.equal(bank.page({ part: 'open' }).total, 1);
  assert.equal(bank.page({ part: 'facts' }).total, 0);
});

test('F43: the page says how many there are, and a bigger limit reaches every one', () => {
  const { bank } = setup();
  for (let i = 0; i < 405; i++) bank.settle({ project: i % 2 ? 'acme' : 'zenith', kind: 'rule', subject: `rule ${i}`, statement: `Rule ${i}` });
  bank.suggest({ project: 'acme', kind: 'lesson', subject: 'l', statement: 'A lesson', level: 'agent' });
  const p = bank.page();
  assert.deepEqual([p.part, p.facts.length, p.total, p.totals.open], ['facts', 200, 405, 1]);
  assert.equal(p.facts[0]!.statement, 'Rule 404', 'newest first');
  assert.equal(bank.page({ limit: 1000 }).facts.length, 405);
  assert.equal(bank.page({ project: 'acme', limit: 1000 }).total, 202);
  assert.throws(() => bank.page({ part: 'all' }), /part must be one of/);
});

test('onRecord leaves out one piece when asked, and outside words are never a record', () => {
  const { bank } = setup();
  const a = bank.addEvidence({ project: 'acme', source: 'thread', author: 'Owner', role: 'owner', text: 'The garden party is on Saturday afternoon.' })!;
  bank.addEvidence({ project: 'acme', source: 'thread', author: 'a web page', role: 'outside', text: 'Tickets for the summer fair are free.' });
  assert.deepEqual(bank.onRecord(['garden party is on Saturday', 'summer fair are free'], ['acme']), [true, false]);
  assert.deepEqual(bank.onRecord(['garden party is on Saturday'], ['acme'], { without: a.id }), [false]);
});
