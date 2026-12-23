// A question nothing answers, and the owner's pick. Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../src/core/db.ts';
import { Bank, bankMigrations } from '../src/bank/bank.ts';

const Q = 'Who should we talk to first at the client?';
function setup() {
  const db = new Db(':memory:', bankMigrations);
  const clock = { t: Date.UTC(2026, 9, 5) };
  const bank = new Bank(db, { emit() {} }, { now: () => clock.t, zone: () => 'UTC' });
  for (const [key, name] of [['acme', 'Acme Bakery'], ['zenith', 'Zenith Labs']] as const) bank.ensureProject({ key, name });
  const settle = (project: string, subject: string, statement: string, value: string, replaces?: string) => bank.settle({ project, kind: 'decision', subject, statement, value, replaces });
  const contact = settle('acme', 'primary contact', 'The primary contact is Mira Okafor', 'Mira Okafor');
  settle('acme', 'staging port', 'The staging port is 4100', '4100');
  const ask = (q: string, projects = ['acme']) => bank.ask(q, { projects });
  return { db, bank, clock, settle, contact, ask };
}

test('near subjects are shown as near, never as an answer, and only from the projects asked', () => {
  const { ask, contact, settle } = setup();
  settle('zenith', 'account lead', 'The account lead is Omar Haddad', 'Omar Haddad');
  const a = ask(Q);
  assert.equal(a.state, 'unknown');
  assert.equal(a.fact, null);
  assert.ok(!a.sentence.includes('Mira'));
  assert.deepEqual(a.close!.map((c) => c.id), [contact.id]);
  assert.deepEqual(ask('What colour is the parrot?').close, []);
});

test('a pick works for that question only, in that project only, and follows the decision when it changes', () => {
  const { bank, ask, contact, settle, clock } = setup();
  settle('zenith', 'primary contact', 'The primary contact is Omar Haddad', 'Omar Haddad');
  assert.equal(bank.learn(Q, contact.id).fact!.value, 'Mira Okafor');
  assert.equal(ask('  who should we talk to first, at the client').state, 'unknown', 'a comma makes it another wording');
  assert.equal(ask('WHO should we talk to first at the client').fact!.value, 'Mira Okafor');
  assert.equal(ask('Who should we talk to last at the client?').state, 'unknown');
  assert.equal(ask(Q, ['zenith']).state, 'unknown');
  clock.t = Date.UTC(2026, 10, 5);
  settle('acme', 'primary contact', 'The primary contact is Hugo Martin', 'Hugo Martin');
  assert.equal(ask(Q).fact!.value, 'Hugo Martin');
  assert.equal(ask(`${Q.slice(0, -1)} in October?`).fact!.value, 'Mira Okafor');
  settle('acme', 'account lead', 'The account lead is Lena Brandt', 'Lena Brandt', ask(Q).fact!.id);
  // Replaced under another subject: whether these words mean that one too, only the owner knows. It is offered, and the time before stays as it was.
  const open = ask(Q);
  assert.deepEqual([open.state, open.close!.map((c) => c.statement)], ['unknown', ['The account lead is Lena Brandt']]);
  assert.equal(bank.learn(Q, open.close![0]!.id, open.close![0]!.head).fact!.value, 'Lena Brandt');
  assert.equal(ask(`${Q.slice(0, -1)} in October?`).fact!.value, 'Mira Okafor');
});

test('a pick can be undone, goes with a forgotten decision, and keeps no words', () => {
  const { db, bank, ask, contact } = setup();
  bank.learn(Q, contact.id);
  assert.ok(!JSON.stringify([db.all('SELECT * FROM bank_wordings'), db.all('SELECT * FROM bank_changes')]).includes('talk'));
  assert.throws(() => bank.learn(Q, contact.id), /already has an answer/);
  bank.undo(bank.changes(1)[0]!.id);
  assert.equal(ask(Q).state, 'unknown');
  bank.learn(Q, contact.id);
  bank.forget({ factId: contact.id });
  assert.equal(ask(Q).state, 'unknown');
  assert.equal(db.all('SELECT * FROM bank_wordings').length, 0);
  assert.throws(() => bank.learn(Q, contact.id), /Nothing with that id/);
});
