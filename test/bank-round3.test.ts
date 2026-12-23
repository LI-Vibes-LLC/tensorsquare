// Round 3 of the outside review, the memory part. Each test was written to fail first. Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../src/core/db.ts';
import { Bank, bankMigrations } from '../src/bank/bank.ts';

function setup(now?: () => number) {
  const db = new Db(':memory:', bankMigrations);
  const bank = new Bank(db, { emit() {} }, now ? { now } : {});
  for (const [key, name] of [['shop', 'Shop'], ['site', 'Site']]) bank.ensureProject({ key: key!, name: name! });
  return { db, bank };
}
const LONG = 'The window display goes up on the first Monday of every month, with the dark blue sky.';

test('F5: an answer and the same words in a task are one text to Forget, whichever goes first', () => {
  const { db, bank } = setup();
  const answer = bank.addEvidence({ project: 'shop', source: 'answer', ref: 'five/q1', author: 'Owner', role: 'owner', text: LONG, asked: { by: 'Agent', text: 'When does the display go up?' } })!.id;
  const task = bank.addEvidence({ project: 'shop', source: 'thread', ref: 'm1/t1#3', author: 'Owner', role: 'owner', text: LONG })!.id;
  assert.deepEqual(bank.forgetPlan({ evidenceId: answer }).evidence.map((e) => e.id).sort(), [answer, task].sort(), 'the preview names both');
  bank.forget({ evidenceId: answer });
  assert.equal(db.get('SELECT count(*) n FROM bank_evidence')!.n, 0, 'the task copy went too');
  assert.equal(bank.forgotten(LONG), true);
  assert.equal(bank.forgotten(`  ${LONG.toUpperCase()}  `), true, 'the same words, however spaced or written');
  assert.equal(bank.forgotten('Something else entirely, long enough to count as words of their own.'), false);
  // Imported again under any question, or as a task message, it stays out.
  assert.equal(bank.addEvidence({ project: 'site', source: 'answer', ref: 'five/q2', author: 'Owner', role: 'owner', text: LONG, asked: { by: 'Agent', text: 'Another question?' } }), null);
  assert.equal(bank.addEvidence({ project: 'site', source: 'thread', ref: 'm2/t9#1', author: 'Owner', role: 'owner', text: LONG }), null);
});

test('F5: forgetting the task first keeps the answer out too, and short words stay per project', () => {
  const { bank } = setup();
  const task = bank.addEvidence({ project: 'shop', source: 'thread', ref: 'm1/t1#3', author: 'Owner', role: 'owner', text: LONG })!.id;
  bank.forget({ evidenceId: task });
  assert.equal(bank.addEvidence({ project: 'shop', source: 'answer', ref: 'five/q7', author: 'Owner', role: 'owner', text: LONG, asked: { by: 'Agent', text: 'What about the window?' } }), null);
  const short = bank.addEvidence({ project: 'shop', source: 'answer', ref: 'five/q8', author: 'Owner', role: 'owner', text: 'Yes, on Friday.', asked: { by: 'Agent', text: 'Is it Friday?' } })!.id;
  bank.forget({ evidenceId: short });
  assert.equal(bank.forgotten('Yes, on Friday.', 'shop'), true);
  assert.equal(bank.forgotten('Yes, on Friday.', 'site'), false, 'a few common words are forgotten in their own project only');
  assert.equal(bank.forgotten('Yes, on Friday.'), true, 'without a project, any project counts');
  assert.ok(bank.addEvidence({ project: 'site', source: 'thread', ref: 'x#1', author: 'Owner', role: 'owner', text: 'Yes, on Friday.' }));
});

test('F5: a forgotten statement and its exception count as forgotten words, wherever they come back', () => {
  const { bank } = setup();
  const ev = bank.addEvidence({ project: 'shop', source: 'note', author: 'Owner', role: 'owner', text: 'Deliveries come on Tuesday mornings before nine, except in August when they skip a week.' })!.id;
  const f = bank.settle({ project: 'shop', kind: 'rule', subject: 'deliveries', statement: 'Deliveries come on Tuesday mornings before nine', exception: 'August skips a week', evidenceId: ev, quote: 'Tuesday mornings before nine' });
  assert.equal(bank.forgotten('Deliveries come on Tuesday mornings before nine', 'shop'), false, 'kept words are not forgotten');
  bank.forget({ factId: f.id });
  assert.equal(bank.forgotten('Deliveries come on Tuesday mornings before nine', 'shop'), true);
  assert.equal(bank.forgotten('August skips a week', 'shop'), true);
  assert.equal(bank.forgotten('August skips a week', 'site'), false, 'short words stay per project');
});

test('F7: accepting a suggestion keeps the exception that stands, and refuses when what it replaces changed', () => {
  const { bank } = setup();
  const was = bank.settle({ project: 'shop', kind: 'decision', subject: 'Launch price', statement: 'The launch price is $29', value: '$29', exception: 'Founders keep the old rate.' });
  const sug = bank.suggest({ project: 'shop', kind: 'decision', subject: 'Launch price', statement: 'The launch price is $39', value: '$39', level: 'agent', by: 'Agent' });
  // The open list carries what a suggestion would replace, so the screen can show it and prefill the exception.
  const listed = bank.page({ part: 'open', project: 'shop' }).facts.find((f) => f.id === sug.id)!;
  assert.equal(listed.standing?.id, was.id);
  assert.equal(listed.standing?.exception, 'Founders keep the old rate.');
  assert.equal(bank.standing('shop', 'Launch price')?.id, was.id);
  // Meanwhile the owner changes the price on another screen.
  const now = bank.settle({ project: 'shop', kind: 'decision', subject: 'Launch price', statement: 'The launch price is $35', value: '$35', replaces: was.id, standing: was.id });
  assert.throws(() => bank.settle({ project: 'shop', kind: 'decision', subject: 'Launch price', statement: 'The launch price is $39', value: '$39', replaces: sug.id, standing: was.id }),
    (e: any) => e.status === 409 && /\$35/.test(e.message), 'it says what stands now');
  assert.equal(bank.standing('shop', 'Launch price')?.id, now.id, 'nothing changed');
  // Looking again, with the exception left out, the exception stays.
  const made = bank.settle({ project: 'shop', kind: 'decision', subject: 'Launch price', statement: 'The launch price is $39', value: '$39', replaces: sug.id, standing: now.id });
  assert.equal(made.exception, 'Founders keep the old rate.');
  assert.equal(made.value, '$39');
  assert.equal(bank.fact(sug.id)!.status, 'accepted');
});

test('F7: a fresh settlement on a subject that has one in force says so first; one with none goes through', () => {
  const { bank } = setup();
  const was = bank.settle({ project: 'shop', kind: 'decision', subject: 'Opening hours', statement: 'We open at nine', standing: null });
  assert.throws(() => bank.settle({ project: 'shop', kind: 'decision', subject: 'Opening hours', statement: 'We open at ten', standing: null }),
    (e: any) => e.status === 409 && /We open at nine/.test(e.message));
  const now = bank.settle({ project: 'shop', kind: 'decision', subject: 'Opening hours', statement: 'We open at ten', standing: was.id });
  assert.equal(now.previous?.id, was.id);
  assert.throws(() => bank.settle({ project: 'shop', kind: 'decision', subject: 'Opening hours', statement: 'We open at eleven', standing: 'fa_nothing' }), (e: any) => e.status === 409);
});

test('F8: a subject keeps before, after, not, never, only and the like, so opposite rules stay two', async () => {
  const { keyOf } = await import('../src/bank/search.ts');
  assert.notEqual(keyOf('Price before launch'), keyOf('Price after launch'));
  assert.equal(keyOf('Pro price'), keyOf('price of Pro'), 'order and small words still do not matter');
  assert.equal(keyOf("Don't offer refunds"), keyOf('Do not offer refunds'));
  assert.notEqual(keyOf('Do not offer refunds'), keyOf('Offer refunds'));
  assert.notEqual(keyOf('Never email on Sunday'), keyOf('Email on Sunday'));
  assert.notEqual(keyOf('Deploy only on weekdays'), keyOf('Deploy on weekdays'));
  assert.notEqual(keyOf('Ship without tests'), keyOf('Ship with tests'));
  assert.notEqual(keyOf('Refunds unless opened'), keyOf('Refunds'));
  assert.notEqual(keyOf('Discount until March'), keyOf('Discount since March'));
});

test('F8: price before launch and price after launch both stand, and each answers its own question', () => {
  const { bank } = setup();
  const a = bank.settle({ project: 'shop', kind: 'decision', subject: 'Price before launch', statement: 'Charge $19 before launch', value: '$19', standing: null });
  const b = bank.settle({ project: 'shop', kind: 'decision', subject: 'Price after launch', statement: 'Charge $39 after launch', value: '$39', standing: null });
  assert.equal(bank.fact(a.id)!.status, 'current');
  assert.equal(bank.fact(b.id)!.status, 'current');
  const before = bank.ask('What is the price before launch?', { projects: ['shop'] });
  assert.equal(before.fact?.id, a.id, before.sentence);
  assert.equal(before.state, 'current');
  assert.equal(bank.ask('What is the price after launch?', { projects: ['shop'] }).fact?.id, b.id);
  const brief = bank.brief('shop');
  assert.match(brief, /\$19/);
  assert.match(brief, /\$39/);
});

test('F8: a lesson never replaces anything by likeness; it is replaced only when named', () => {
  const { bank } = setup();
  const d = bank.settle({ project: 'shop', kind: 'decision', subject: 'Offer refunds', statement: 'Offer refunds within 30 days' });
  const l1 = bank.settle({ project: 'shop', kind: 'lesson', subject: 'Offer refunds', statement: 'Do not offer refunds.' });
  const l2 = bank.settle({ project: 'shop', kind: 'lesson', subject: 'Offer refunds', statement: 'Refunds take a week to clear.' });
  for (const f of [d, l1, l2]) assert.equal(bank.fact(f.id)!.status, 'current', f.statement);
  assert.equal(l1.previous, null);
  assert.equal(bank.page({ part: 'facts', project: 'shop' }).lessons.length, 2);
  // Named, a lesson is replaced, and its history stays one line.
  const l3 = bank.settle({ project: 'shop', kind: 'lesson', subject: 'Offer refunds', statement: 'Refunds take two weeks to clear.', replaces: l2.id, standing: l2.id });
  assert.equal(bank.fact(l2.id)!.status, 'replaced');
  assert.equal(bank.fact(l1.id)!.status, 'current');
  assert.equal(bank.fact(d.id)!.status, 'current');
  const got = bank.get(l3.id, { projects: ['shop'] }) as { history: { id: string }[] };
  assert.deepEqual(got.history.map((h) => h.id), [l2.id, l3.id]);
});

const LONG_RULE = 'Every order that ships to a customer outside the country goes with a printed customs form, signed by whoever packed it, and a copy of the invoice in a sealed pocket on the outside of the box, so the courier never has to open it at the border.';
const LONG_EXC = 'Orders that go by the express courier carry the forms in their own system, so for those the printed form and the pocket are left out entirely.';

test('F9: the brief gives a statement and its exception whole, or else the subject and "look it up"', () => {
  const { bank } = setup();
  assert.ok(LONG_RULE.length > 220 && LONG_EXC.length > 120);
  bank.settle({ project: 'shop', kind: 'rule', subject: 'Customs forms', statement: LONG_RULE, exception: LONG_EXC });
  let brief = bank.brief('shop');
  assert.ok(brief.includes(LONG_RULE), brief);
  assert.ok(brief.includes(LONG_EXC), brief);
  assert.doesNotMatch(brief, /…/);
  // Too many long ones for the note: the rest come as their subject, never cut in the middle.
  for (let i = 1; i <= 4; i++) bank.settle({ project: 'shop', kind: 'decision', subject: `Packing step ${i}`, statement: `${'Wrap every glass item twice in paper and once in bubble film before it goes in the box. '.repeat(4)}Step ${i}.` });
  brief = bank.brief('shop');
  assert.doesNotMatch(brief, /…/, brief);
  assert.ok(brief.length <= 1200, String(brief.length));
  for (const line of brief.split('\n').filter((l) => l.startsWith('- '))) {
    if (/look it up/i.test(line)) assert.match(line, /Packing step \d|Customs forms/);
    else assert.match(line, /\.$/, line);
  }
  assert.match(brief, /look (it|them) up/i);
});

test('F9: an answer quotes whole statements and whole sentences', () => {
  const { bank } = setup();
  bank.suggest({ project: 'shop', kind: 'rule', subject: 'Customs forms', statement: LONG_RULE, level: 'agent', by: 'Agent' });
  const a = bank.ask('What about customs forms?', { projects: ['shop'] });
  assert.ok(a.sentence.includes(LONG_RULE), a.sentence);
  bank.addEvidence({ project: 'site', source: 'note', author: 'Owner', role: 'owner', text: `Some notes. ${LONG_RULE.replace('printed customs form', 'printed customs form number 7731')} More later.` });
  const b = bank.ask('What is the customs form number?', { projects: ['site'] });
  assert.doesNotMatch(b.sentence, /…/, b.sentence);
  assert.ok(b.sentence.includes('so the courier never has to open it at the border.'), b.sentence);
});

/** The moment a wall clock in `zone` shows this day and hour. */
function wall(zone: string, y: number, m: number, d: number, h: number) {
  let t = Date.UTC(y, m - 1, d, h);
  for (let i = 0; i < 3; i++) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(t).map((x) => [x.type, x.value]));
    t += Date.UTC(y, m - 1, d, h) - Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!);
  }
  return t;
}

test('F16: a due date is the owner\'s calendar day, west and east of UTC and across both clock changes', () => {
  const cases: [string, number, number, number][] = [
    ['America/Los_Angeles', 2027, 3, 14], // spring forward
    ['America/Los_Angeles', 2027, 11, 7], // fall back
    ['America/Los_Angeles', 2027, 6, 30],
    ['Pacific/Auckland', 2027, 4, 4], // clocks go back
    ['Pacific/Auckland', 2027, 9, 26], // clocks go forward
    ['Pacific/Auckland', 2027, 1, 1],
  ];
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sept', 'Oct', 'Nov', 'Dec']; // as en-GB writes them
  for (const [zone, y, m, d] of cases) {
    for (const hour of [0, 9, 17, 23]) {
      const db = new Db(':memory:', bankMigrations);
      const bank = new Bank(db, { emit() {} }, { zone: () => zone, now: () => Date.UTC(2026, 11, 1) });
      bank.ensureProject({ key: 'shop', name: 'Shop' });
      const due = wall(zone, y, m, d, hour);
      const f = bank.settle({ project: 'shop', kind: 'promise', subject: 'Spring sale', statement: 'The spring sale opens', due });
      const want = `${d} ${MON[m - 1]} ${y}`, iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      assert.match(bank.brief('shop'), new RegExp(`Due ${want}\\.`), `${zone} ${iso} ${hour}:00`);
      assert.equal(bank.dayOf(f.due!), iso, `${zone} ${iso} ${hour}:00`);
      // The end of that day, for "as of" questions, is the last moment of the owner's day.
      const end = bank.endOfDay(iso);
      assert.equal(bank.dayOf(end), iso);
      assert.notEqual(bank.dayOf(end + 1), iso);
    }
  }
});
