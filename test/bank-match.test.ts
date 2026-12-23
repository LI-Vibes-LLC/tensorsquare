// What may answer a question about something that was settled, and what may not. Each of these once got the wrong answer. Made-up data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Bank, bankMigrations } from '../src/bank/bank.ts';
import { Db } from '../src/core/db.ts';
import { scrub } from '../src/square/scrub.ts';
import { shop } from './square-parts.ts';

function bank() {
  const clock = { t: Date.UTC(2026, 9, 5) }, b = new Bank(new Db(':memory:', bankMigrations), { emit() {} }, { now: () => (clock.t += 500), zone: () => 'UTC' });
  for (const [key, name] of [['acme', 'Acme'], ['zenith', 'Zenith Labs']] as const) b.ensureProject({ key, name });
  return {
    b, november: () => { clock.t = Date.UTC(2026, 10, 10); },
    settle: (subject: string, statement: string, o: object = {}) => b.settle({ project: 'acme', kind: 'decision', subject, statement, ...o }),
    report: (subject: string, statement: string, o: object = {}) => b.suggest({ project: 'acme', kind: 'decision', subject, statement, level: 'agent', ...o }),
    ask: (q: string, projects = ['acme']) => b.ask(q, { projects }),
  };
}

test('F16: the owner’s pick goes before a line somebody wrote, also when a weak report fits the words better', () => {
  const { b, settle, report, ask } = bank(), q = 'Who handles customer refund requests?', lead = settle('operations lead', 'Mira Okafor leads operations.', { value: 'Mira Okafor' });
  b.learn(q, lead.id);
  const routed = report('payment routing', 'Customer requests go to Bob.', { asks: [q] });
  settle('payment routing', 'Customer requests go to Bob.', { replaces: routed.id });
  assert.equal(ask(q).fact!.id, lead.id);
  report('refund', 'Refund requests are rare.');
  assert.equal(ask(q).fact!.id, lead.id);
  // What the owner settled in these very words still goes first.
  const own = settle('customer refund requests', 'Lena Brandt handles customer refund requests.', { value: 'Lena Brandt' });
  assert.equal(ask(q).fact!.id, own.id);
});

test('F19: a question that names one project is not answered from another, and not shown another one’s decisions', () => {
  const { b, settle, ask } = bank(), both = ['acme', 'zenith'];
  settle('backup time', 'Copies run at 03:00.', { asks: ['When is the nightly snapshot?'] });
  const a = ask('When is the Zenith Labs nightly snapshot?', both);
  assert.deepEqual([a.state, a.fact, a.close], ['unknown', null, []]);
  assert.equal(ask('When is the Acme nightly snapshot?', both).state, 'current');
  assert.equal(ask('When is the nightly snapshot?', both).state, 'current', 'where no project is named, any of them may answer');
  b.settle({ project: 'general', kind: 'decision', subject: 'support hours', statement: 'Support answers between 9:00 and 17:00.' });
  assert.equal(ask('What are the support hours of Zenith Labs?', ['general', ...both]).state, 'current', 'what belongs to no project counts for all');
});

test('F19: a line finds a decision only for a question it can be the answer to', () => {
  const { settle, ask } = bank();
  settle('backup time', 'Copies run at 03:00.', { asks: ['When is the nightly snapshot?'] });
  settle('primary contact', 'The primary contact is Mira Okafor', { value: 'Mira Okafor', asks: ['Who do we phone at the bakery?'] });
  settle('pro price', 'Pro costs $29', { value: '$29', asks: ['How much is the monthly subscription?'] });
  assert.equal(ask('When is the nightly snapshot?').state, 'current');
  for (const q of ['Who is on the nightly snapshot?', 'How much is the nightly snapshot?', 'When do we phone the bakery?', 'How many phone the bakery?', 'Who has the monthly subscription?', 'How much is the monthly subscription without the discount?']) assert.equal(ask(q).state, 'unknown', q);
  assert.equal(ask('How much is the monthly subscription?').fact!.value, '$29');
  assert.equal(ask('Who should we phone at the bakery?').fact!.value, 'Mira Okafor');
});

test('F20: what nobody settled never makes a question fit something settled, and what was taken back answers nothing', () => {
  const { b, settle, report, ask } = bank(), q = 'What is the nightly commission?';
  settle('backup time', 'Copies run at 03:00.', { asks: ['When is the nightly snapshot?'] });
  assert.equal(ask(q).state, 'unknown');
  report('backup time', 'Commission is payable monthly.');
  assert.ok(!ask(q).sentence.includes('03:00'), ask(q).sentence);
  // Its own words find a report, and then it is only that.
  const a = ask('Is the backup commission payable monthly?');
  assert.deepEqual([a.state, a.fact?.level], ['reported', 'agent']);
  assert.match(a.sentence, /^Not settled/);
  const line = 'Who authorises refunds?', bad = report('accounts', 'Mira does.', { asks: [line] });
  b.retire(bad.id, 'A bad guess');
  report('accounts', 'Bob works in accounts.');
  assert.equal(ask(line).state, 'unknown');
});

test('F21: a line belongs to the version it was written for', () => {
  const { settle, ask, november } = bank(), a = settle('default plan', 'The default is $15 for students.');
  november();
  settle('default plan', 'The default is $90 for enterprise.', { replaces: a.id, asks: ['What is the corporate subscription fee?'] });
  assert.equal(ask('What is the corporate subscription fee?').state, 'current');
  assert.ok(!ask('What was the corporate subscription fee in October?').sentence.includes('$15'));
});

test('F21: something that begins later is found, but its line says nothing about today', () => {
  const { b, settle, ask } = bank(), start = Date.UTC(2027, 0, 1);
  settle('team lunch', 'Lunch is on Friday', { value: 'Friday' });
  settle('team lunch', 'Lunch moves to Monday', { value: 'Monday', from: start, asks: ['When do we all eat together?'] });
  assert.ok(b.search('lunch Monday', { projects: ['acme'] }).some((h) => h.text.includes('Monday')));
  assert.match(ask('When is the team lunch?').sentence, /^Lunch is on Friday\. From .*Monday/);
  assert.equal(ask('When do we all eat together?').state, 'unknown');
});

test('F21: a pick follows what replaced it, and stops where that was retired', () => {
  const { b, settle, ask, november } = bank(), q = 'Who handles wages?', f = settle('primary contact', 'Mira is the primary contact for payroll.', { value: 'Mira Walsh' });
  b.learn(q, f.id);
  november();
  b.retire(f.id, 'Eliminated payroll');
  settle('primary contact', 'Bob is the primary contact for sales only.', { value: 'Bob Smith' });
  const a = ask(q);
  assert.equal(a.state, 'unknown');
  assert.match(a.sentence, /Nothing was in force.*Eliminated payroll/);
  assert.deepEqual(a.close!.map((c) => c.subject), ['primary contact'], 'and the owner may pick again');
});

test('F21: a pick for an earlier time shows who it was then, and works for now as well', () => {
  const { b, settle, ask, november } = bank(), f = settle('payroll', 'Mira Walsh', { value: 'Mira Walsh' });
  november();
  const g = settle('payroll', 'Olivia Perez', { value: 'Olivia Perez', replaces: f.id }), card = ask('Who handles wages in October?').close![0]!;
  assert.deepEqual([card.id, card.statement, card.from], [f.id, 'Mira Walsh', f.from]);
  assert.match(b.learn('Who handles wages in October?', card.id).sentence, /Mira Walsh/);
  assert.equal(ask('Who handles wages?').fact!.id, g.id);
  // The pick was made on the newest one. When that is taken back, the one before it stands again.
  b.undo(b.changes(20).find((c) => c.kind === 'settle')!.id);
  assert.notEqual(ask('Who handles wages?').fact?.value, 'Olivia Perez');
});

test('F21: at most three cards, a pick works at once and stays, and one that is picked again leaves the earlier time as it was', () => {
  const { b, settle, ask, november } = bank(), q = 'Who handles wages?', lead = settle('operations lead', 'Mira Walsh', { value: 'Mira Walsh' });
  for (const [subject, who] of [['primary contact', 'Bob Smith'], ['finance lead', 'Lena Brandt'], ['front desk', 'Sue Smith']] as const) settle(subject, who, { value: who });
  assert.equal(ask(q).close!.length, 3, 'four people could be meant');
  // One decision, one version, and nothing changed since.
  assert.equal(b.learn(q, lead.id, lead.id).fact!.id, lead.id);
  for (let i = 0; i < 2; i++) assert.deepEqual([ask(q).fact?.id, ask(q).state], [lead.id, 'current']);
  november();
  b.retire(lead.id, 'No such job any more');
  const again = ask(q), next = again.close!.find((c) => c.subject === 'finance lead')!;
  assert.deepEqual([again.state, again.close!.length], ['unknown', 3]);
  assert.equal(b.learn(q, next.id, next.head).fact!.value, 'Lena Brandt');
  assert.equal(ask(q).fact!.value, 'Lena Brandt');
  assert.equal(ask('Who handles wages in October?').fact!.value, 'Mira Walsh', 'who it was then does not change');
  // A pick for an earlier time says nothing about now either.
  const late = settle('stock', 'Ann Green', { value: 'Ann Green' }), s = 'Who counts boxes?', old = ask('Who counts boxes in October?').close!;
  b.learn(s, late.id);
  b.learn('Who counts boxes in October?', old[0]!.id, old[0]!.head);
  assert.deepEqual([ask(s).fact!.id, ask('Who counts boxes in October?').fact!.id], [late.id, old[0]!.id]);
  b.undo(b.changes(20).find((c) => c.kind === 'learn' && c.summary.endsWith(old[0]!.subject))!.id);
  // Taken back, the last pick goes, and the one before it is still what it was.
  b.undo(b.changes(20).find((c) => c.kind === 'learn' && c.summary.endsWith(next.subject))!.id);
  assert.equal(ask(q).state, 'unknown');
  assert.equal(ask('Who handles wages in October?').fact!.value, 'Mira Walsh');
});

test('F33: forgetting takes the lines that hold the words, once and for each line, and never the same line of something else', async (t) => {
  const { p } = await shop(t), other = 'Who signs advertisements?', secret = 'Our biggest client Harrowgate Mills is leaving us in March.', general = { project: 'general', kind: 'decision' as const };
  const f = p.bank.settle({ ...general, subject: 'Marketing manager', statement: 'Marie Klein', value: 'Marie Klein', asks: [secret, other] }), ev = p.bank.addEvidence({ project: 'general', source: 'note', role: 'owner', author: 'You', text: secret })!;
  p.bank.forget({ evidenceId: ev.id });
  for (let i = 0; i < 3; i++) {
    scrub(p.db, p.files, p.bank);
    assert.deepEqual(p.bank.asksOf(f.id).asks, [other], `after ${i + 1}`);
  }
  // As an older backup has it: both lines are back, and only the one that was forgotten goes again.
  p.db.run('UPDATE bank_facts SET asks = ? WHERE id = ?', `${secret}\n${other}`, f.id);
  scrub(p.db, p.files, p.bank);
  assert.deepEqual(p.bank.asksOf(f.id).asks, [other]);
  // The same question beside two decisions. One is forgotten, and the other keeps what the owner wrote there.
  const line = 'Who approves final estimates?', a = p.bank.settle({ ...general, subject: 'budget', statement: 'Mira signs.', asks: [line] }), b = p.bank.suggest({ ...general, subject: 'staffing', statement: 'Bob signs.', level: 'agent', asks: [line] });
  p.bank.forget({ factId: b.id });
  scrub(p.db, p.files, p.bank);
  assert.deepEqual(p.bank.asksOf(a.id).asks, [line]);
});
