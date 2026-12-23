// A detail in a question (a project, a name, a qualifier, a date, what kind of thing is asked) may help to find a decision. Only the version that would answer says whether it does.
// Made-up data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Bank, bankMigrations } from '../src/bank/bank.ts';
import { Db } from '../src/core/db.ts';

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
const both = ['acme', 'zenith'], refused = (code: number, text: RegExp) => (e: unknown) => (e as { status: number }).status === code && text.test((e as Error).message);

/* ---- the project ---- */
test('G5: a question that names a project is answered from that one, also when another one mentions it', () => {
  const { b, settle, ask } = bank();
  settle('backup time', 'Acme copies run at 03:00, independently of Zenith Labs.', { asks: ['When is the nightly snapshot?'] });
  settle('payroll', 'Acme payroll goes to Mira, independently of Zenith Labs.', { value: 'Mira Walsh' });
  for (const q of ['When is the Zenith Labs nightly snapshot?', 'When is the nightly snapshot for Labs?', 'When is the Zenith backup time?', 'Who handles Zenith Labs payroll?']) for (const scope of [both, ['acme']]) {
    const a = ask(q, scope);
    assert.deepEqual([a.state, a.fact, a.close], ['unknown', null, []], `${q} in ${scope}`);
  }
  assert.equal(ask('When is the Acme nightly snapshot?', both).state, 'current');
  // Its own answer comes, and nothing of the other one beside it.
  b.settle({ project: 'zenith', kind: 'decision', subject: 'backup time', statement: 'Copies run at 05:00.' });
  assert.match(ask('When is the Zenith Labs backup time?', both).sentence, /^Copies run at 05:00\.$/);
  // What belongs to no project counts for all of them.
  b.settle({ project: 'general', kind: 'decision', subject: 'support hours', statement: 'Support answers from 9:00.' });
  assert.equal(ask('When are the support hours of Zenith Labs?', ['general', ...both]).fact!.project, 'general');
  assert.equal(b.search('Zenith Labs backup time', { projects: both })[0]!.project, 'zenith');
});
test('G5: what was written down in another project about the one that is named answers too, under its name', () => {
  const { b } = bank(), s = (project: string, subject: string, statement: string) => b.settle({ project, kind: 'decision', subject, statement });
  for (const [key, name] of [['northlight', 'Northlight'], ['lantern', 'Lantern'], ['site', 'Website']] as const) b.ensureProject({ key, name });
  s('northlight', 'Lantern release', 'Lantern 0.7 goes out on 4 November.');
  s('northlight', 'website host', 'The website runs at Harbor Host.');
  b.addEvidence({ project: 'northlight', source: 'note', author: 'Codex', role: 'agent', text: 'The Lantern server is small. It needs port 7410.' });
  b.addEvidence({ project: 'acme', source: 'note', author: 'Codex', role: 'agent', text: 'Our copies use port 9000, independently of Lantern.' });
  const every = ['general', 'acme', 'northlight', 'lantern', 'site'];
  // In everything, and by an agent that works in the other project.
  for (const scope of [every, ['northlight']]) {
    assert.match(b.ask('When does Lantern 0.7 go out?', { projects: scope }).sentence, /4 November/);
    assert.match(b.ask('Where does the website run?', { projects: scope }).sentence, /Harbor Host/);
    assert.match(b.ask('Which port does the Lantern server need?', { projects: scope }).sentence, /^Not settled\. Codex wrote.*7410/);
  }
  assert.match(b.ask('Where does the Northlight website run?', { projects: every }).sentence, /Harbor Host/, 'two names, and each is a word inside the other');
  assert.equal(b.ask('Which port do the Lantern copies use?', { projects: ['acme'] }).state, 'unknown', 'named only to set it apart');
  // The project itself has the last word about itself.
  s('lantern', 'Lantern release', 'Lantern 0.7 goes out on 9 November.');
  assert.match(b.ask('When does Lantern 0.7 go out?', { projects: every }).sentence, /9 November/);
  b.addEvidence({ project: 'northlight', source: 'note', author: 'Codex', role: 'agent', text: 'The mail server uses port 2525.' });
  assert.match(b.search('Lantern port', { projects: ['northlight'] }).filter((h) => h.type === 'passage')[0]!.text, /7410/, 'a name is a word to look for');
  // A pick may go where the subject carries the name.
  const f = s('northlight', 'Lantern owner', 'Lena looks after it.');
  assert.match(b.learn('Who is in charge of Lantern?', f.id).sentence, /Lena/);
});
test('G5: a pick for another project than the one that is named is refused, and was never offered', () => {
  const { b, settle, ask } = bank(), q = 'Who manages Zenith Labs payroll?', f = settle('operations lead', 'Mira Okafor takes care of Acme only.', { value: 'Mira Okafor' });
  assert.deepEqual(ask(q, both).close, []);
  assert.throws(() => b.learn(q, f.id), refused(409, /names Zenith Labs, and this was settled in Acme/));
  assert.equal(ask(q, both).state, 'unknown');
  assert.equal(b.learn('Who manages payroll?', f.id).fact!.id, f.id, 'without the name it is a fair pick');
});

/* ---- what the version itself says ---- */
test('G5: what only another version says does not make this one the answer', () => {
  const { b, settle, ask, november } = bank(), q = 'Who is the payroll contact?', f = settle('primary contact', 'Mira is the primary contact for payroll.', { value: 'Mira Walsh' });
  assert.equal(ask(q).fact!.id, f.id);
  november();
  b.retire(f.id, 'Payroll went to an agency');
  settle('primary contact', 'Bob is the primary contact for sales only.', { value: 'Bob Smith' });
  for (const s of [q, 'Who is the "payroll" contact?', 'Who is the primary contact for Mira?']) {
    const a = ask(s);
    assert.equal(a.state, 'unknown', s);
    assert.match(a.sentence, /^Nothing was in force\. "Mira is the primary contact for payroll\." was retired on 10 Nov 2026: Payroll went to an agency\.$/);
    assert.deepEqual(a.close!.map((c) => c.statement), ['Bob is the primary contact for sales only.']);
  }
  const then = ask('Who is the payroll contact in October?');
  assert.equal(then.fact!.id, f.id);
  assert.ok(!/since changed/.test(then.sentence), 'what was settled on that subject later is something else');
  assert.equal(ask('Who is the primary contact for sales in October?').state, 'unknown');
  assert.equal(ask('Who is the primary contact for sales?').fact!.value, 'Bob Smith');
});
test('G5: a price for one group is not the price for another, now or then, and the old amount still finds the new one', () => {
  const { settle, ask, november } = bank(), f = settle('default plan', 'Students pay $15 on the default plan.');
  november();
  settle('default plan', 'Enterprise customers pay $90 for the default plan.', { replaces: f.id });
  for (const q of ['How much is the student default plan?', 'How much is the default plan for students?']) {
    const a = ask(q);
    assert.deepEqual([a.state, a.close!.length], ['unknown', 1], q);
    assert.match(a.sentence, /"Students pay \$15 on the default plan\." was replaced on 10 Nov 2026, and what took its place does not say this\./);
  }
  assert.equal(ask('How much is the enterprise default plan?').state, 'current');
  assert.equal(ask('How much is the enterprise default plan in October?').state, 'unknown');
  assert.match(ask('How much was the student default plan in October?').sentence, /\$15.*It has since changed/);
  // An amount is another matter: "is it still $24" is about this price.
  const p = settle('pro price', 'Pro costs $24 a month.', { value: '$24' });
  settle('pro price', 'Pro costs $29.', { value: '$29', replaces: p.id });
  for (const q of ['Is the Pro price still $24?', 'How much is Pro a month?']) assert.equal(ask(q).fact?.value, '$29', q);
  // A number that names something is a name.
  const t = settle('ticket owner', 'B-77 goes to Mira.', { value: 'Mira' });
  settle('ticket owner', 'B-80 goes to Bob.', { value: 'Bob', replaces: t.id });
  assert.equal(ask('Who is the ticket owner of B-77?').state, 'unknown');
  assert.equal(ask('Who is the ticket owner of B-80?').fact!.value, 'Bob');
});
test('G5: what begins later is said as that, and is no answer for today', () => {
  const { settle, ask, november, report } = bank(), f = settle('default plan', 'The plan costs $15 for students.');
  report('default plan', 'Somebody said the plan is popular.');
  november();
  settle('default plan', 'The plan costs $90 for enterprise.', { replaces: f.id, from: Date.UTC(2027, 0, 1) });
  const a = ask('How much is the enterprise default plan?');
  assert.deepEqual([a.state, a.fact, a.sentence], ['unknown', null, 'Not yet. From 1 Jan 2027: The plan costs $90 for enterprise.']);
  assert.equal(ask('How much is the enterprise default plan in October?').state, 'unknown');
  assert.equal(ask('How much is the student default plan?').state, 'current');
});
test('G5: a name has to be the same name, and whom it is for has to be in it', () => {
  const { settle, ask } = bank();
  settle('refund approver', 'The refund approver for Maria is James.', { value: 'James' });
  settle('pro price', 'The Pro plan costs $29.', { value: '$29' });
  settle('invoice day', 'Invoices go out on Monday.');
  for (const q of ['Who is the refund approver for Marie?', 'Who is the refund approver for John?', 'Who is the refund approver for john?', 'Who is the refund approver for the bakery?']) {
    const a = ask(q);
    assert.deepEqual([a.state, a.close!.map((c) => c.subject)], ['unknown', ['refund approver']], q);
  }
  assert.equal(ask('Who is the refund approver for Maria?').fact!.value, 'James');
  assert.equal(ask('What is the price for the Pro tier?').fact!.value, '$29', 'what it is for is named, and that is there');
  assert.equal(ask('Do invoices go out on Mondays?').state, 'current');
});

/* ---- the kind of thing that is asked ---- */
test('G5: a time is no person, no amount and no number, and a name is no time, however the question was found', () => {
  const { settle, ask } = bank();
  settle('backup time', 'Copies run at 03:00.', { asks: ['When is the nightly snapshot?'] });
  settle('plan fee', 'The price is $29.', { value: '$29', asks: ['How much is the monthly subscription?'] });
  settle('operations lead', 'Mira works 40 hours a week.', { value: 'Mira Okafor (40 hours)', asks: ['Who handles refund requests?'] });
  settle('quality manager', 'James May', { value: 'James May', asks: ['Who checks new shipments?'] });
  settle('seats', 'We rent 12 desks.', { asks: ['How many people fit in the office?'] });
  for (const q of ['Who controls backup time?', 'How much is backup time?', 'How many backup times?', 'Who is on the nightly snapshot?', 'How much is the nightly snapshot?', 'When is the monthly subscription?', 'When does the monthly subscription start?', 'How many monthly subscriptions?', 'When is the operations lead?', 'When does somebody check new shipments?']) assert.equal(ask(q).state, 'unknown', q);
  for (const [q, value] of [['When is backup time?', null], ['When is the nightly snapshot?', null], ['How much is the monthly subscription?', '$29'], ['How much is the plan fee?', '$29'], ['Who handles refund requests?', 'Mira Okafor (40 hours)'], ['Who checks new shipments?', 'James May'], ['Who is the quality manager?', 'James May'], ['How many people fit in the office?', null]] as const) {
    const a = ask(q);
    assert.deepEqual([a.state, a.fact?.value], ['current', value], q);
  }
});
test('G5: "without" has to be in what answers, by whichever way it was found', () => {
  const { settle, ask } = bank();
  settle('backup time', 'Copies run at 03:00.', { asks: ['When is the nightly snapshot?', 'When is the copy made without encryption?'] });
  for (const q of ['Who runs the backup without encryption?', 'When is the nightly snapshot without encryption?', 'When is backup time unless somebody works late?']) assert.equal(ask(q).state, 'unknown', q);
  assert.equal(ask('When is the copy made without encryption?').state, 'current');
  settle('stock count', 'The weekly stock count starts at 07:00.');
  assert.equal(ask('When does the weekly stock count start?').state, 'current');
  assert.equal(ask('When does the weekly stock count start without Bob?').state, 'unknown', 'by its own words');
  assert.equal(ask('When does the weekly stock count start except in winter?').state, 'unknown');
});

/* ---- what goes first ---- */
test('G5: complete words first, then the pick, then most of the words, then a line somebody wrote', () => {
  const { b, settle, report, ask } = bank(), q = 'Who owns payroll reconciliation?', f = settle('operations lead', 'Mira Okafor.', { value: 'Mira Okafor' });
  b.learn(q, f.id);
  const s = report('payroll', 'Bob owns sales.', { value: 'Bob', asks: [q] });
  assert.equal(ask(q).fact!.id, f.id);
  settle('payroll', 'Bob owns sales.', { value: 'Bob', replaces: s.id });
  assert.deepEqual([ask(q).fact!.id, ask(q).state], [f.id, 'current']);
  const own = settle('payroll reconciliation', 'Lena owns payroll reconciliation.', { value: 'Lena' });
  assert.equal(ask(q).fact!.id, own.id);
});
test('G5: a line somebody wrote does not lift a weak answer over a better one, nor make it a dispute', () => {
  const { settle, report, ask } = bank(), q = 'Who handles customer refund requests?', lena = settle('refund team', 'Lena handles refund requests.', { value: 'Lena' });
  settle('customer service', 'Bob handles sales.', { value: 'Bob' });
  const s = report('customer service', 'Bob handles sales.', { asks: [q] });
  settle('customer service', 'Bob handles sales.', { replaces: s.id });
  assert.deepEqual([ask(q).fact!.id, ask(q).state], [lena.id, 'current']);
});

/* ---- what nobody settled ---- */
test('G14: only a report that fits the question itself is quoted, disputes something, or answers', () => {
  const { b, report, settle, ask, november } = bank(), q = 'Who is the payroll contact?';
  const mira = report('primary contact', 'Mira is the primary contact for payroll.', { value: 'Mira Walsh' });
  report('primary contact', 'Bob is the primary contact for sales.', { value: 'Bob Smith' });
  const a = ask(q);
  assert.deepEqual([a.state, a.fact!.id], ['reported', mira.id]);
  assert.ok(!/Bob/.test(a.sentence + a.history.map((h) => h.statement)), a.sentence);
  assert.equal(ask('Who is the primary contact?').state, 'conflicting', 'both of them fit this one');
  november();
  b.retire(mira.id, 'Wrong');
  assert.equal(ask(q).state, 'unknown');
  const own = settle('primary contact', 'Lena is the primary contact for payroll.', { value: 'Lena' });
  assert.deepEqual([ask(q).fact!.id, ask(q).state], [own.id, 'current']);
  assert.ok(!/Bob/.test(ask(q).sentence));
});
test('G14: a pick that was retired, or a decision that begins later, does not fall through to somebody else’s report', () => {
  const { b, settle, report, ask, november } = bank(), q = 'Who handles wages?', f = settle('primary contact', 'Mira Walsh', { value: 'Mira Walsh' });
  b.learn(q, f.id);
  november();
  b.retire(f.id, 'Payroll closed');
  report('primary contact', 'Bob is the primary contact for sales only.', { value: 'Bob Smith' });
  assert.match(ask(q).sentence, /^Nothing was in force\. "Mira Walsh" was retired/);
  report('wages', 'Sue handles wages at the moment.', { value: 'Sue' });
  assert.equal(ask(q).fact!.value, 'Sue', 'a report that fits is still told, as not settled');
  assert.equal(ask(q).state, 'reported');
});

/* ---- what was only said ---- */
test('G5: words that back a decision which is over do not come back as an answer, and newer words do', () => {
  const { b, settle, ask, november } = bank(), wrote = (text: string) => b.addEvidence({ project: 'acme', source: 'note', role: 'owner', author: 'You', text })!.id;
  const f = settle('payroll contact', 'Mira Walsh is the payroll contact.', { value: 'Mira Walsh', evidenceId: wrote('After the call: Mira Walsh is the payroll contact.') });
  const g = settle('API rate limit', 'The API rate limit is 200 requests a minute.', { value: '200 requests a minute', evidenceId: wrote('A customer can make 200 calls a minute to the API.') });
  wrote('Lee May sits beside the payroll contact.');
  november();
  b.retire(f.id, 'Payroll went to an agency');
  settle('API rate limit', 'The API rate limit is 380 requests a minute.', { value: '380 requests a minute', replaces: g.id });
  assert.match(ask('Who is the payroll contact?').sentence, /^Nothing was in force/);
  assert.ok(!/200/.test(ask('How many calls a minute can a customer make?').sentence));
  settle('launch party', 'The launch party costs $90 a head.', { from: Date.UTC(2027, 0, 1), evidenceId: wrote('From January the launch party costs $90 a head.') });
  assert.match(ask('How much is the launch party?').sentence, /^Not yet\. From 1 Jan 2027: /);
  wrote('Lena Brandt is the payroll contact at the agency.');
  assert.match(ask('Who is the payroll contact?').sentence, /^Not settled\. You wrote on 10 Nov 2026: "Lena Brandt/);
});

/* ---- picks ---- */
test('G15: a pick from an old screen is refused, and nothing of it is kept', () => {
  const { b, settle, ask, november } = bank(), q = 'Who handles wages?', f = settle('primary contact', 'Mira handles paperwork.', { value: 'Mira Walsh' }), card = ask(q).close![0]!;
  assert.deepEqual([card.id, card.head], [f.id, f.id]);
  november();
  const g = settle('primary contact', 'Lee handles only sales.', { replaces: f.id, value: 'Lee' }), n = b.changes(20).length;
  for (const head of [undefined, card.head, g.id]) assert.throws(() => b.learn(q, card.id, head), refused(409, /changed since you asked/));
  // A question that says nothing can not be kept for anything.
  assert.throws(() => b.learn('Who is it?', g.id), refused(409, /would still not find/));
  assert.deepEqual([ask(q).state, b.changes(20).length], ['unknown', n]);
  // The same version, asked about its own time, is what was shown. A newer one behind it is noticed.
  const then = 'Who handles wages in October?', old = ask(then).close![0]!;
  assert.deepEqual([old.id, old.head], [f.id, g.id]);
  settle('primary contact', 'Ann handles only sales.', { replaces: g.id, value: 'Ann' });
  assert.throws(() => b.learn(then, old.id, old.head), refused(409, /changed since you asked/));
  assert.equal(b.learn(then, old.id, ask(then).close![0]!.head).fact!.id, f.id);
});
test('G15: what was retired does not stand in the way of a pick', () => {
  const { b, settle, ask, november } = bank(), q = 'Who handles payroll requests?', f = settle('payroll requests', 'Bob handles payroll requests.', { value: 'Bob Smith' }), g = settle('finance lead', 'Mira Okafor', { value: 'Mira Okafor' });
  november();
  b.retire(f.id, 'Bob left');
  assert.match(ask(q).sentence, /^Nothing was in force.*Bob left/);
  assert.deepEqual(ask(q).close!.map((c) => c.id), [g.id]);
  assert.equal(b.learn(q, g.id).fact!.id, g.id);
  assert.equal(ask(q).fact!.id, g.id);
  assert.equal(ask('Who handles payroll requests in October?').fact!.id, f.id);
});
test('G15: a pick goes with what it was made on when that is forgotten, and the one before it is still there', () => {
  const { b, settle, ask, november } = bank(), q = 'Who handles wages?', f = settle('primary contact', 'Mira Walsh', { value: 'Mira Walsh' });
  b.learn(q, f.id);
  november();
  const g = settle('primary contact', 'Kathy Green', { value: 'Kathy Green', replaces: f.id });
  b.retire(g.id, 'Payroll closed');
  const jon = settle('payroll', 'Jon Brown', { value: 'Jon Brown' });
  b.learn(q, jon.id);
  assert.equal(ask(q).fact!.id, jon.id);
  assert.equal(ask('Who handles wages in October?').fact!.id, f.id);
  b.forget({ factId: jon.id });
  assert.equal(ask(q).state, 'unknown');
  assert.equal(ask('Who handles wages in October?').fact!.id, f.id);
});

/* ---- the other ways to ask ---- */
const line = 'Who signs advertisements?';
test('G17: Forget takes a line along only while it was passed on, and never one that was entered again or came from something else', () => {
  const { b, settle, report } = bank();
  // Taken out on purpose, and entered again later.
  const f = report('marketing', 'Marie Klein', { asks: [line] }), g = settle('marketing', 'Marie Klein', { replaces: f.id, asks: [] }), j = settle('marketing', 'Anne James', { replaces: g.id, asks: [line] });
  // Passed on all the way.
  const k = report('press', 'Marie Klein', { asks: [line, 'Who talks to papers?'] }), l = settle('press', 'Marie Klein', { replaces: k.id }), m = settle('press', 'Anne James', { replaces: l.id, asks: [line, 'Who answers reporters?'] });
  // From two places at once: the one that is forgotten, and what stood before.
  const n = settle('events', 'Marie Klein', { asks: [line] }), o = report('events', 'Anne James', { asks: [line, 'Who books the hall?'] }), p = settle('events', 'Anne James', { replaces: o.id });
  for (const id of [f.id, k.id, o.id]) b.forget({ factId: id });
  assert.deepEqual(b.asksOf(j.id).asks, [line]);
  assert.deepEqual([b.asksOf(l.id).asks, b.asksOf(m.id).asks], [[], ['Who answers reporters?']]);
  assert.deepEqual([b.asksOf(n.id).asks, b.asksOf(p.id).asks], [[line], [line]]);
  // When the other place goes too, so does the line.
  b.forget({ factId: n.id });
  assert.deepEqual(b.asksOf(p.id).asks, []);
});
test('G17: a form that was open during a Forget does not bring a line back', () => {
  const { b, settle, report } = bank(), s = report('marketing', 'Marie Klein', { asks: [line] }), f = settle('marketing', 'Marie Klein', { replaces: s.id }), seen = b.asksOf(f.id);
  assert.deepEqual(seen.asks, [line]);
  b.forget({ factId: s.id });
  assert.throws(() => settle('marketing', 'Anne James', { replaces: f.id, asks: seen.asks, asksRev: seen.rev }), refused(409, /other ways to ask changed/));
  assert.equal(b.fact(f.id)!.status, 'current', 'and nothing was closed');
  const now = b.asksOf(f.id), g = settle('marketing', 'Anne James', { replaces: f.id, asks: ['Who writes the ads?'], asksRev: now.rev });
  assert.deepEqual(b.asksOf(g.id).asks, ['Who writes the ads?']);
  // Something new on a subject where nothing stood, and where something came to stand meanwhile. Without a version it goes as before.
  settle('press', 'Ann', { asksRev: '' });
  assert.throws(() => settle('press', 'Bob', { asksRev: '' }), refused(409, /other ways to ask changed/));
  settle('press', 'Bob', { asks: [line] });
});

/* ---- lessons ---- */
test('G13: a lesson that says where it comes from never meets another one, and is the same one when it comes again', () => {
  const { b } = bank(), tell = (statement: string, tag?: string) => b.suggest({ project: 'acme', kind: 'lesson', subject: 'Four fields', statement, level: 'agent', tag }), one = tell('Fewer fields, more answers.', 'loop:a');
  assert.equal(tell('Fewer fields, more answers.', 'loop:a').id, one.id);
  const two = tell('Fewer fields, more answers.', 'loop:b');
  assert.notEqual(two.id, one.id);
  const kept = b.settle({ project: 'acme', kind: 'lesson', subject: 'Four fields', statement: 'Four fields are enough.', replaces: one.id });
  assert.deepEqual([kept.level, b.fact(one.id)!.status, b.fact(two.id)!.status], ['settled', 'accepted', 'suggested']);
  // Without a tag it is as before: the same words are one lesson.
  assert.equal(tell('Ask twice.').id, tell('Ask twice.').id);
});

test('H8: an amount is an amount and never a day, however it is written, and a day has to be a real one', () => {
  const { b, settle } = bank(), at = (v: string, q: string) => { const f = settle('delivery', 'What it is.', { value: v }); const a = b.ask(q, { projects: ['acme'] }); return a.fact?.id === f.id ? v : null; };
  const much = 'How much is the delivery?', when = 'When is the delivery?', many = 'How many for the delivery?';
  for (const v of ['$19.95', '19.95 euros', '€19.95', '19,95 €', '1,400.50', '$1,400.50', '12.5%', '99.95']) assert.deepEqual([at(v, much), at(v, when)], [v, null], v);
  for (const v of ['19.12.', '19.12.2026', '12/19/2026', '3 March', '2026-12-19', '03:00', 'in 2027']) assert.deepEqual([at(v, when), at(v, much)], [v, null], v);
  assert.deepEqual([at('2027', when), at('2048', many), at('30.13.2026', when)], ['2027', '2048', null], 'a round number may look like a year, and there is no 13th month');
  assert.equal(at('$19.95', many), null, 'a price is no count');
  const { settle: s, ask } = bank();
  s('office hours', 'Open on Mondays from 9 to 5.', { asks: ['When do you open?'] });
  assert.equal(ask('when do you open').state, 'current', 'the very line that was reviewed, however few words it has');
  s('standard price', 'The price is $19.95.', { value: '$19.95', asks: ['How much do I pay for delivery?'] });
  assert.equal(ask('How much do I pay for delivery?').fact?.value, '$19.95', 'the same check on every way to an answer');
  s('plan', 'The plan costs 19.95 euros from 3 March.');
  assert.deepEqual(['How much is the plan?', 'When is the plan?'].map((q) => ask(q).state), ['current', 'current'], 'both are in it');
  s('reimbursements', 'Maria approves reimbursements.');
  assert.equal(ask('When are the reimbursements?').state, 'unknown', 'who does it is no time');
});

test('H9: a word that tells the thing apart has to be in the answer, wherever it stands in the question. Without it there is a card', () => {
  const { b, settle, report, ask } = bank();
  settle('default plan', 'Enterprise buyers pay $90 for the default plan.', { value: '$90' });
  settle('backup time', 'Copies run at 03:00.', { value: '03:00', asks: ['When is the data dump taken?'] });
  settle('staging port', 'The staging port is 7228.', { value: '7228' });
  settle('approver', 'Maria approves reimbursements.');
  settle('Pro plan price', 'The Pro plan costs $20 a month.', { value: '$20' });
  settle('release branch', 'The release branch is release/2.', { value: 'release/2' });
  const card = (q: string, text: RegExp) => { const a = ask(q); assert.equal(a.state, 'unknown', q); assert.match(a.close!.map((c) => c.statement).join(' '), text, q); };
  for (const q of ['How much is the student default plan?', 'How much is the default plan for students?', 'How much do students pay for the default plan?', 'How much is the basic default plan?']) card(q, /Enterprise buyers/);
  card('When is the offsite backup time?', /03:00/);
  card('What port does the staging database use?', /7228/);
  card('When is the customer data archive dump taken?', /03:00/);
  for (const q of ['Is marie the approver?', 'Is Marie the approver?', 'Who is the approver for marie?']) assert.equal(ask(q).state, 'unknown', q);
  // What only stresses it, names its sort, asks by the rest of the question, or does something, turns no right answer into a card.
  for (const [q, v] of [['What is the exact price of the default plan?', '$90'], ['When does the nightly backup run?', '03:00'], ['When is the backup job?', '03:00'], ['Which port does staging listen on?', '7228'], ['What is the staging port number?', '7228'],
    ['What is the monthly fee on our Pro tier?', '$20'], ['What does a Pro subscriber pay monthly?', '$20'], ['Which git branch do we ship from?', 'release/2'], ['When is the data dump taken?', '03:00']] as const) assert.equal(ask(q).fact?.value, v, q);
  // The same for what nobody settled, and for what somebody only wrote.
  report('primary contact', 'Bob handles sales only.', { value: 'Bob Smith' });
  assert.equal(ask('Who is the payroll contact?').state, 'unknown');
  assert.equal(ask('Who is the primary contact?').state, 'reported');
  b.addEvidence({ project: 'acme', source: 'note', author: 'Codex', role: 'agent', text: 'The warehouse rental fee is 400 euros.' });
  assert.match(ask('How much is the warehouse rental fee?').sentence, /400/);
  assert.equal(ask('How much is the summer warehouse rental fee?').state, 'unknown');
});

test('H9: a project that goes by one word counts in small letters too, against what does not say it', () => {
  const { b, settle, ask } = bank();
  b.ensureProject({ key: 'lantern', name: 'Lantern' });
  settle('backup time', 'Copies run at 03:00.', { value: '03:00' });
  for (const q of ['When is lantern backup time?', 'When is the backup time at lantern?', 'When is the backup time at Lantern?']) assert.equal(ask(q).state, 'unknown', q);
  assert.equal(ask('When is the backup time?').state, 'current');
  settle('lantern oil', 'The lantern oil costs $4.', { value: '$4' });
  assert.equal(ask('How much is the lantern oil?').fact?.value, '$4', 'there it is just a word');
});

test('H23: what the owner picked follows a new value, not something else that took its place', () => {
  const { b, settle, november, ask } = bank(), q = 'Who handles wages?', f = settle('payment lead', 'Mira handles payroll.', { value: 'Mira Walsh' });
  b.learn(q, f.id);
  november();
  const g = settle('payment lead', 'Hugo handles payroll.', { value: 'Hugo Martin', replaces: f.id });
  assert.equal(ask(q).fact!.value, 'Hugo Martin', 'only who it is changed');
  const h = settle('payment lead', 'Lee handles sales only.', { value: 'Lee Smith', replaces: g.id }), open = ask(q);
  assert.equal(open.state, 'unknown');
  assert.match(open.sentence, /what took its place does not say this/);
  assert.deepEqual(open.close!.map((c) => c.id), [h.id], 'and it is offered, not given');
  assert.equal(ask('Who handles wages in October?').fact!.value, 'Mira Walsh');
  // Offered also when nothing in the question leads to it.
  const p = settle('parcel desk', 'Hugo Martin', { value: 'Hugo Martin' });
  b.learn('Who signs for boxes?', p.id);
  const n = settle('parcel desk', 'Trucks come twice a week.', { value: 'twice', replaces: p.id });
  assert.ok(ask('Who signs for boxes?').close!.some((c) => c.id === n.id));
  // Only the value was written down: that is still the same thing.
  const { b: c, settle: s, ask: a } = bank(), x = s('office', 'Harbor Street 4');
  c.learn('Where do we meet guests?', x.id);
  s('office', 'Mill Lane 9', { replaces: x.id });
  assert.equal(a('Where do we meet guests?').fact!.statement, 'Mill Lane 9');
});
