// The Loop where things happen at the same moment, or not as planned: taken back while it starts, changed on another screen, forgotten while it is read, an answer that got lost.
// One test for each way it once went wrong. Made-up data only, and nothing here leaves this computer.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Nightly } from '../src/nightly.ts';
import { localDay } from '../src/settings.ts';
import { quoteIn } from '../src/square/stranger.ts';
import { done, from, idea, learned, loop, mine, QUOTE, READS, second, shelf, trial } from './loop-parts.ts';
import { DAY, KEY, nap } from './square-parts.ts';

test('F1: what is taken out of the queue while the one before it starts is not started', async (t) => {
  const { p, t3, seed, row, tries, post } = await shelf(t);
  seed('first'), seed('second'), seed('third');
  t3.wait = (name: string, x: any) => { if (name === 't3_thread_launch' && x.title.startsWith('Try: first')) p.loop.unqueue('second'); };
  const r = await post('loop/now');
  assert.deepEqual([r.n, tries(), row('second').state, row('second').queued_by], [1, ['first'], 'found', null]);
  assert.deepEqual([r.held.map((x: any) => x.id), row('third').state], [['second'], 'queued'], 'and nothing the owner did not see takes its place');
  assert.match(r.held[0].why, /taken out/);
});

test('F13: an answer that got lost is asked for again under the same name, and two tests stay two', async (t) => {
  const { t3, seed, tries, post, p } = await shelf(t), lost = new Set<string>();
  for (const x of ['first', 'second', 'third', 'fourth']) seed(x);
  t3.lose = (name: string, x: any) => name === 't3_thread_launch' && !lost.has(x.clientRequestId) && !!lost.add(x.clientRequestId);
  assert.equal((await post('loop/now')).n, 2);
  assert.deepEqual([new Set(tries()).size, t3.threads.size, p.db.get("SELECT COUNT(*) n FROM ideas WHERE state = 'trying'")!.n, p.db.get("SELECT COUNT(*) n FROM ideas WHERE state = 'queued'")!.n], [2, 2, 2, 2]);
});

test('F13: where no answer ever comes it counts as started, and where T3 Code says no it is not asked six times', async (t) => {
  const { t3, seed, tries, post, row } = await shelf(t);
  for (const x of ['first', 'second', 'third', 'fourth', 'fifth']) seed(x);
  const fake = t3 as any, tool = fake.tool.bind(t3);
  fake.tool = (name: string, x: any) => { const r = tool(name, x); if (name === 't3_thread_launch') throw new Error('No.'); return r; };
  const no = await post('loop/now');
  assert.deepEqual([no.n, no.held.map((x: any) => x.id)], [0, ['first', 'second']]);
  assert.match(no.held[0].why, /No\./);
  assert.deepEqual([tries(), row('first').state, row('third').state], [['first', 'second'], 'queued', 'queued']);
  fake.tool = tool;
  t3.lose = (name: string) => name === 't3_thread_launch';
  const r = await post('loop/now');
  assert.deepEqual([r.n, row('first').state, row('third').state], [2, 'trying', 'queued'], 'nobody starts it a second time');
  assert.deepEqual(r.started.map((x: any) => x.sure), [false, false], 'and it says that T3 Code did not say so');
});

test('F25: a yes whose answer is late does not bring back what was stopped meanwhile, and says that the task runs', async (t) => {
  const { p, t3, seed, row, post, facts } = await shelf(t);
  seed('item', 'ready', { trial: done });
  t3.wait = (name: string) => { if (name === 't3_thread_launch') p.loop.stop('item', 'Not needed any more'); };
  const r = await post('loop/keep', { id: 'item' });
  assert.equal(r.status, 409);
  assert.match(r.error, /begun the task all the same/);
  assert.deepEqual([row('item').state, facts().length, /stopped it while it was being built: Not needed any more/.test(facts()[0]!.statement)], ['no', 1, true]);
  assert.ok(row('item').thread_id, 'and the task can still be found');
});

test('F13, F25: a yes whose answer got lost can be pressed again and is the same task', async (t) => {
  const { t3, seed, row, post } = await shelf(t);
  seed('item', 'ready', { trial: done });
  t3.lose = (name: string) => name === 't3_thread_launch';
  assert.equal((await post('loop/keep', { id: 'item' })).status, 503);
  assert.equal(row('item').state, 'ready');
  t3.lose = () => false;
  assert.equal((await post('loop/keep', { id: 'item' })).status, 200);
  assert.deepEqual([row('item').state, [...t3.threads.values()].filter((x: any) => x.title === 'item').length], ['building', 1]);
});

test('F6: two sorts in a row have two automatic tests under way, never four', async (t) => {
  const { p, t3, aim, all, say, round, tries } = await shelf(t, { ask: false });
  t3.work = 999;
  for (const n of [1, 2]) {
    say.ideas = ['One', 'Two'].map((x) => from(mine(p, `${QUOTE} ${x}, number ${n}.`), { title: `${x} ${n}` }));
    const id = await p.loop.sort();
    // Only this one finishes. The tests go on.
    t3.threads.get(p.db.get('SELECT thread_id FROM helpers WHERE ref = ?', id)!.thread_id as string)!.until = 1;
    await round();
    assert.ok(p.db.get('SELECT 1 x FROM looks WHERE id = ? AND run IS NULL', id));
  }
  assert.deepEqual([tries(), all().map((i: any) => [i.state, i.queued_by])], [['One 1', 'Two 1'], [['trying', 'auto'], ['trying', 'auto'], ['queued', 'auto'], ['queued', 'auto']]]);
  const next = p.loop.list().ideas.find((i: any) => i.title === 'One 2');
  assert.match(next.holds, /Two that need no asking are under way/);
  assert.equal(next.asked, false, 'that passes by itself, so it asks the owner nothing');
  void aim;
});

test('F9, F11: an approval nobody pressed holds for the goal as it was, and an old dialog switches nothing back on', async (t) => {
  const { p, aim, machine, seed, row, get, post } = await shelf(t, { ask: false }), a = (await get('loop')).aims[0], plan = { id: aim.id, kind: 'build', title: a.title, look: a.look, proof: a.proof, machine, t3Project: 'p1' };
  const auto = () => { const x = p.db.get('SELECT * FROM aims WHERE id = ?', aim.id)!; return { queued_by: 'auto', plan: (p.loop as any).planOf(x) }; };
  seed('auto one', 'queued', auto()), seed('my own');
  // What to look for is for the next look. An approval that nobody pressed rests on it, and the owner's own does not.
  const l = await post('loop/aim', { ...plan, rev: a.rev, look: 'What else?' });
  assert.deepEqual([l.back, row('auto one').state, JSON.parse(row('auto one').trial).note, row('my own').state], [1, 'found', 'You changed its goal, so this asks you first.', 'queued']);
  // How it is measured is what the test is about, so both are asked about again.
  seed('auto two', 'queued', auto());
  const r = await post('loop/aim', { ...plan, look: 'What else?', rev: (await get('loop')).aims[0].rev, proof: 'Count something else' });
  assert.deepEqual([r.status, r.back, row('auto two').state, row('my own').state, JSON.parse(row('my own').trial).note], [200, 2, 'found', 'found', 'You changed its goal after you approved it, so it asks you again.']);
  // Switched off on one screen. The dialog on the other one still says on.
  const b = (await get('loop')).aims[0];
  assert.equal((await post('loop/aim', { ...plan, rev: b.rev, auto: false })).status, 200);
  assert.equal((await post('loop/aim', { ...plan, rev: b.rev, auto: true })).status, 409);
  assert.equal((await post('loop/aim', { ...plan, auto: true })).status, 400, 'and one that does not say what it saw changes nothing');
  assert.equal((await post('loop/open', { id: aim.id, on: true })).status, 200);
  const c = (await get('loop')).aims[0];
  assert.deepEqual([c.auto, c.open], [false, true], 'who may see it is only that');
});

test('F9: a goal that is deleted does not wake what was waiting for it', async (t) => {
  const { p, aim, seed, row, tries, post, get } = await shelf(t);
  p.settings.set({ loop: true });
  seed('waits'), seed('for nobody', 'queued', { aim: null });
  await post('loop/active', { id: aim.id, on: false });
  assert.equal((await get('loop')).tonight.tests, 1);
  assert.equal((await post('loop/dropaim', { id: aim.id })).back, 1);
  assert.deepEqual([row('waits').state, JSON.parse(row('waits').trial).note], ['found', 'Its goal is gone. Queue it again if you still want it.']);
  await p.loop.night(() => {});
  assert.deepEqual(tries(), ['for nobody']);
});

test('F14: a goal that is deleted while T3 Code is asked what it did today is not looked around for', async (t) => {
  const { p, aim, machine, launched } = await shelf(t);
  p.settings.set({ loop: true });
  const hub = p.hub as any, sync = hub.sync.bind(hub);
  hub.looked.delete(machine);
  hub.sync = async () => { p.loop.dropAim(aim.id); await sync(); };
  await p.loop.night(() => {}).catch(() => undefined);
  assert.deepEqual([launched().length, p.db.get('SELECT COUNT(*) n FROM looks')!.n], [0, 0]);
});

test('F7: a rule the agent named wrongly, a goal it made up, and a rule from after the sort all bring the idea before the owner', async (t) => {
  const { p, all, say, round, tries, get, post } = await shelf(t, { ask: false }), ref = mine(p);
  say.ideas = [from(ref, { title: 'Wrong goal', goal: 'aim_invented' }), from(ref, { title: 'Wrong rule', against: 'fa_invented' })];
  await p.loop.sort();
  await round();
  assert.deepEqual([all().map((i: any) => [i.title, i.state, i.rec]), tries()], [[['Wrong rule', 'found', 0]], []], 'a goal nobody gave it is no goal');
  assert.match(p.loop.list().looks[0].skipped, /Wrong goal/);
  // Approved, and then something was settled that bears on it.
  await post('loop/queue', { id: all()[0]!.id });
  p.bank.settle({ project: KEY, kind: 'rule', subject: 'Form length', statement: 'The form keeps all of its fields.' });
  const i = (await get('loop')).ideas[0];
  assert.match(i.before.text, /did not say which one/);
});

test('F7: something settled after the approval holds a test back, whoever approved it', async (t) => {
  const { p, seed, row, tries, post, get, aim } = await shelf(t, { ask: false }), a = p.db.get('SELECT * FROM aims WHERE id = ?', aim.id)!, plan = (p.loop as any).planOf(a), old = { created_at: Date.now() - 1000, queued_at: Date.now() - 900 };
  seed('Remove checkout fields', 'queued', old), seed('Something else', 'queued', { ...old, queued_by: 'auto', plan, title: 'Paint it blue' }), seed('Unrelated', 'queued', old);
  p.bank.settle({ project: KEY, kind: 'rule', subject: 'Checkout fields', statement: 'Never remove checkout fields.' });
  const r = await post('loop/now');
  assert.deepEqual([r.started.map((x: any) => x.title), tries()], [['Unrelated'], ['Unrelated']]);
  assert.match(JSON.parse(row('Remove checkout fields').trial).note, /You settled this after you approved it: Never remove checkout fields/);
  assert.match(JSON.parse(row('Something else').trial).note, /You settled something since/, 'nobody pressed for that one, so anything new counts');
  const i = (await get('loop')).ideas.find((x: any) => x.id === 'Remove checkout fields');
  assert.deepEqual([i.before.text, i.rec], ['Never remove checkout fields.', false]);
  // Seen and approved all the same: that counts.
  await post('loop/queue', { id: 'Remove checkout fields' });
  assert.equal((await post('loop/now')).started[0].title, 'Remove checkout fields');
});

test('F15: a button on an old screen does nothing to what is there now', async (t) => {
  const { p, aim, seed, row, get, post, launched } = await shelf(t);
  seed('idea', 'found', { kind: 'words', format: 'post' });
  const old = (await get('idea?id=idea')).seen;
  await post('loop/place', { what: 'idea', id: 'idea', go: 'test', aim: aim.id });
  assert.equal(row('idea').state, 'queued');
  for (const x of ['no', 'later', 'unqueue', 'queue']) assert.equal((await post(`loop/${x}`, { id: 'idea', seen: old })).status, 409, x);
  assert.equal((await post('loop/no', { id: 'idea', seen: '' })).status, 409);
  assert.deepEqual([row('idea').state, launched().length], ['queued', 0]);
  // Not only the idea: what it is for, and what was settled about it, were on that screen too.
  const now = (await get('idea?id=idea')).seen;
  p.loop.activeAim(aim.id, false);
  assert.equal((await post('loop/unqueue', { id: 'idea', seen: now })).status, 409);
  assert.equal((await post('loop/unqueue', { id: 'idea' })).status, 200);
});

test('F15: every press on an idea says what it saw', async (t) => {
  const { base, cookie, seed } = await shelf(t);
  seed('idea', 'ready', { trial: done });
  for (const x of ['queue', 'unqueue', 'try', 'keep', 'later', 'no', 'back', 'shipped', 'stop', 'tell', 'end', 'place']) {
    const r = await fetch(`${base}/api/loop/${x}`, { method: 'POST', headers: { origin: base, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ id: 'idea', what: 'idea', go: 'save' }) });
    assert.equal(r.status, 400, x);
  }
});

test('F3: what was thrown away or forgotten does not come back with the next collection', async (t) => {
  const { p, get, post } = await shelf(t), h = p.hear.add({ kind: 'request', handle: 'example_sol', text: QUOTE }, 'You').id, at = () => p.db.all('SELECT text FROM finds').length;
  p.loop.gather();
  assert.equal(at(), 1);
  await post('loop/dropfind', { id: p.db.get('SELECT id FROM finds')!.id });
  p.loop.gather();
  assert.deepEqual([at(), p.db.get('SELECT status FROM heard WHERE id = ?', h)!.status, (await get('loop')).waits], [0, 'new', []], 'it still waits under Hear, where it was not thrown away');
  // The same words, forgotten in TensorBank. Hear had its own copy.
  const words = 'The Harrowgate order is cancelled in March, says the buyer.', ev = p.bank.addEvidence({ project: 'general', source: 'note', role: 'owner', author: 'You', text: words })!;
  p.hear.add({ kind: 'request', handle: 'example_lou', text: words }, 'You');
  p.loop.gather();
  assert.equal(at(), 1);
  await post('bank/forget', { evidence: ev.id });
  p.loop.gather();
  p.loop.gather();
  assert.equal(at(), 0);
});

test('F4: forgotten while an agent reads, nothing of what comes back is kept, and the rest is read again', async (t) => {
  const { p, all, say, round, get, post } = await shelf(t), words = `The first words. ${QUOTE}`, a = mine(p, words), b = mine(p, 'The second words, about something quite different.');
  say.ideas = [from(a)];
  await p.loop.sort();
  const ev = p.bank.addEvidence({ project: 'general', source: 'note', role: 'owner', author: 'You', text: words })!;
  await post('bank/forget', { evidence: ev.id });
  await round();
  const l = await get('loop');
  assert.deepEqual([all().length, l.finds.map((f: any) => f.id), JSON.stringify(p.db.all('SELECT * FROM looks')).includes(QUOTE)], [0, [b], false]);
  assert.match(l.looks[0].error, /You had something forgotten while this was being read/);
});

test('F5: "Save it" is a report with its source and its words, never a settled lesson, and a paused project gets nothing', async (t) => {
  const { p, say, round, get, post, facts } = await shelf(t), ref = mine(p, `${QUOTE} And more.`, 'https://x.com/example_ana/status/1800000000000000091');
  say.ideas = [], say.findings = [learned(ref), learned(ref, { says: 'People leave at the fifth field.' })];
  await p.loop.sort();
  await round();
  const n = (await get('loop')).news;
  assert.deepEqual([n.length, n[0].shelf], [2, { name: 'Shop', paused: false }]);
  p.bank.updateProject(KEY, { savingPaused: true });
  const no = await post('loop/remember', { id: n[0].lid, n: 0 });
  assert.deepEqual([no.status, facts().length, (await get('loop')).news.length], [409, 0, 2], 'it stays where it can be answered');
  assert.match(no.error, /Saving is paused for/);
  p.bank.updateProject(KEY, { savingPaused: false });
  assert.equal((await post('loop/remember', { id: n[0].lid, n: 0 })).status, 200);
  const f = facts()[0]!;
  assert.deepEqual([f.project, f.level, f.status], [KEY, 'outside', 'suggested']);
  assert.ok(f.statement.includes('not tested here') && f.statement.includes('In their words') && f.statement.includes('https://x.com/example_ana/status/1800000000000000091'));
});

test('F8: what was tested in a closed project is told nowhere, not even as the owner’s own words', async (t) => {
  const { p, seed, launched, get, post } = await shelf(t);
  seed('secret', 'no', { trial: JSON.stringify(trial({ worked: 'no', summary: 'The Harrowgate margin dropped.' })) });
  p.bank.updateProject(KEY, { shareable: false });
  const i = (await get('loop')).ended[0];
  assert.match(i.tell.no, /closed/);
  assert.equal((await post('loop/tell', { id: 'secret' })).status, 409);
  assert.deepEqual([launched().length, p.db.get('SELECT COUNT(*) n FROM pieces')!.n], [0, 0]);
  p.bank.updateProject(KEY, { shareable: true });
  assert.equal((await post('loop/tell', { id: 'secret' })).status, 200);
  const m = launched()[0].message as string;
  assert.ok(m.includes('What an agent tested for the owner') && !m.includes('The owner, just now'));
});

test('F10: a goal that moved to another project takes nothing along: no words, no lesson, no issue', async (t) => {
  const { p, t3, aim, machine, say, round, launched, post, get, facts, seed } = await shelf(t);
  second(p, t3, machine, 'other');
  await p.hub.sync();
  const ref = mine(p), a = p.db.get('SELECT * FROM aims WHERE id = ?', aim.id)!;
  say.ideas = [from(ref, { title: 'Only for the shop' })], say.findings = [learned(ref, { quote: 'people stopped giving up halfway', says: 'Known in the shop.' })];
  await p.loop.sort();
  await round();
  seed('old build', 'shipped', { shipped_at: Date.now() - 4 * DAY, trial: done });
  await post('loop/aim', { id: aim.id, rev: a.rev, kind: 'build', title: a.title, look: a.look, proof: a.proof, machine, t3Project: 'p2' });
  await p.loop.look(aim.id);
  const m = launched().at(-1).message as string;
  assert.ok(!m.includes('Only for the shop') && !m.includes('Known in the shop'));
  await post('loop/end', { id: 'old build', worth: true });
  assert.deepEqual(facts().map((f: any) => f.project), [KEY], 'a lesson belongs to the project it was learned in');
  void get;
});

test('F10: where nobody can say which project it was, TensorBank gets nothing until somebody can', async (t) => {
  const { p, seed, facts, row, get, machine } = await shelf(t);
  seed('price', 'shipped', { shipped_at: Date.now() - 4 * DAY, trial: done, project: null, on_project: 'gone' });
  p.loop.end('price', true);
  assert.deepEqual([facts(), row('price').state], [[], 'done'], 'and never "general"');
  assert.match((await get('idea?id=price')).owed, /Nobody can say which project/);
  p.db.run("UPDATE ideas SET on_project = 'p1' WHERE id = 'price'");
  p.loop.follow();
  assert.deepEqual([facts().map((f: any) => f.project), (await get('idea?id=price')).owed], [[KEY], null]);
  void machine;
});

test('F12: a bot’s words at the address of an issue are the bot’s, and what somebody asked in one repository is not built in another', async (t) => {
  const { p, t3, machine, aim, all, say, round, tries, get } = await shelf(t, { ask: false });
  p.db.run("UPDATE aims SET repo = 'example/shop' WHERE id = ?", aim.id);
  p.loop.bring({ url: 'https://github.com/example/shop/issues/25', text: QUOTE }, 'Bot');
  p.db.run("INSERT INTO gh_items(repo, n, kind, title, who, mine, state, comments, reactions, created_at, updated_at) VALUES('example/shop', 25, 'issue', 'Help with printing', 'example_mika', 0, 'open', 5, 0, 1, 1)");
  p.loop.gather();
  const refs = p.db.all('SELECT ref, text, id FROM finds ORDER BY rowid');
  assert.ok(refs.every((f: any) => f.ref === null || f.text === 'Help with printing'), 'the issue keeps its own title');
  say.ideas = refs.map((f: any, n: number) => idea({ title: `Take ${n}`, evidence: [{ ref: f.ref ?? f.id, url: '', quote: QUOTE }] }));
  await p.loop.sort();
  await round();
  assert.deepEqual([all().every((i: any) => !i.rec && i.state === 'found' && !/^found/.test(JSON.parse(i.evidence)[0].checked)), tries()], [true, []]);
  // Another project's goal does not get this repository's issue.
  second(p, t3, machine, 'other');
  const b = p.loop.saveAim({ kind: 'build', title: 'Another project', machine, t3Project: 'p2' });
  p.db.run('DELETE FROM ideas');
  p.db.run("UPDATE finds SET state = 'new'");
  say.rest = [];
  say.ideas = [idea({ title: 'Do this elsewhere', goal: b.id, evidence: [{ ref: 'issue:example/shop#25', url: '', quote: 'Help with printing' }] })];
  await p.loop.sort();
  await round();
  assert.ok(!all().some((i: any) => i.title === 'Do this elsewhere'));
  assert.ok((await get('loop')).none.some((f: any) => /another project/.test(f.why)));
});

test('F12: a "no" at the front counts, however short it is', () => {
  const page = 'we had good results with the short form.';
  assert.ok(!quoteIn('no ... good results', page) && !quoteIn('No ... good results', page, true));
  assert.ok(!quoteIn('We had ... no good results', page, true) && !quoteIn('good result', page), 'whole words, all of them');
  assert.ok(quoteIn('we had good ... with the short form', page, true));
});

test('F18: what an agent says nothing about is read once more, and then the owner sees that', async (t) => {
  const { p, say, round, get, launched } = await shelf(t), bike = mine(p, `${QUOTE} Bike 🚲 and flag 🇳🇱.`), quiet = mine(p, 'Nobody says a word about this one.');
  say.ideas = [], say.rest = [{ ref: bike, why: 'Not about the form.' }];
  await p.loop.sort();
  await round();
  let l = await get('loop');
  assert.deepEqual([l.finds.map((f: any) => f.id), l.none.map((f: any) => [f.id, f.why])], [[quiet], [[bike, 'Not about the form.']]], 'signs that count double do not come back for ever');
  assert.match(l.looks[0].skipped, /said nothing about one thing it was given. It is read once more/);
  say.rest = [];
  await p.loop.sort();
  await round();
  l = await get('loop');
  assert.deepEqual([l.finds.length, l.none.find((f: any) => f.id === quiet).why], [0, 'It was read twice, and no agent said anything about it']);
  // A long note goes whole, to its last word.
  mine(p, `${'abc '.repeat(1400)}END OF THE REQUEST`);
  await p.loop.sort();
  assert.ok(launched().at(-1).message.includes('END OF THE REQUEST'));
});

test('F22: tested straight from Hear while a sort reads the same message, it is one test', async (t) => {
  const { p, machine, all, say, round, post } = await shelf(t, { ask: false }), h = p.hear.add({ kind: 'request', handle: 'example_sol', text: QUOTE }, 'You').id;
  say.ideas = [from(`heard:${h}`, { title: 'The same request' })];
  await p.loop.sort();
  assert.equal((await post('loop/heard', { id: h, machine, t3Project: 'p1' })).status, 200);
  await round();
  assert.equal(all().filter((i: any) => i.evidence.includes(h)).length, 1);
  assert.equal((await post('loop/heard', { id: h, machine, t3Project: 'p1' })).status, 409);
});

test('F26: a request that another task took is not told it is out when the Loop ships, and not given back when it stops', async (t) => {
  const { p, machine, seed, post } = await shelf(t), h = p.hear.add({ kind: 'request', handle: 'example_sol', text: QUOTE }, 'You').id, at = () => { const x = p.db.get('SELECT status, thread_id, reply FROM heard WHERE id = ?', h)!; return [x.status, x.thread_id, x.reply]; };
  const ev = JSON.stringify([{ ref: `heard:${h}`, source: '@example_sol', quote: QUOTE, checked: 'found in their message' }]);
  p.hear.underway([h], { machine, thread_id: 'another' });
  seed('later build', 'building', { machine, thread_id: 'mine', evidence: ev }), seed('stopped build', 'building', { machine, thread_id: 'mine', evidence: ev });
  await post('loop/shipped', { id: 'later build' });
  await post('loop/stop', { id: 'stopped build', why: 'No' });
  assert.deepEqual(at(), ['task', 'another', null]);
});

test('F28: replies are sorted too, and what is new never hides what is older', async (t) => {
  const { p, aim, get } = await shelf(t);
  p.db.run("UPDATE aims SET repo = 'example/shop' WHERE id = ?", aim.id);
  p.hear.add({ kind: 'reply', handle: 'example_lou', text: 'Please support CSV uploads too' }, 'You');
  for (let n = 1; n <= 61; n++) {
    p.hear.add({ kind: 'request', handle: 'example_sol', text: `${QUOTE} Request ${n}.` }, 'You');
    p.db.run("INSERT INTO gh_items(repo, n, kind, title, who, mine, state, comments, reactions, created_at, updated_at) VALUES('example/shop',?,'issue',?,'example_mika',0,'open',?,0,1,1)", n, `Issue ${n}`, n);
  }
  p.loop.gather();
  assert.deepEqual((await get('loop')).waits, [{ from: 'Hear', n: 22 }, { from: 'example/shop', n: 53 }], 'and how many more there are is shown');
  for (let i = 0; i < 9; i++) p.db.run("UPDATE finds SET state = 'none', read_at = 1"), p.loop.gather();
  assert.deepEqual([p.db.get("SELECT COUNT(*) n FROM finds WHERE ref LIKE 'heard:%'")!.n, p.db.get("SELECT COUNT(*) n FROM finds WHERE ref LIKE 'issue:%'")!.n, (await get('loop')).waits], [62, 61, []]);
});

test('F34: one bad link stops nothing', async (t) => {
  const { p, seed } = await shelf(t);
  assert.throws(() => p.hear.add({ kind: 'request', handle: 'example_sol', text: 'Broken', url: 'https://example.test/<post>' }, 'You'), /link must start with https/);
  // One that came in before that was checked.
  const h = p.hear.add({ kind: 'request', handle: 'example_sol', text: 'Please add dates' }, 'You').id;
  p.db.run("UPDATE heard SET url = 'https://example.test/<post>' WHERE id = ?", h);
  p.hear.add({ kind: 'request', handle: 'example_lou', text: QUOTE }, 'You');
  p.loop.gather();
  assert.deepEqual(p.db.all('SELECT text, url FROM finds ORDER BY text').map((f: any) => [f.text, f.url]), [['Please add dates', null], [QUOTE, null]].sort());
  void seed;
});

test('F29: a finding is itself something to write from, as somebody else’s words, and what nobody could check is not', async (t) => {
  const { p, say, round, get, post, launched, row } = await shelf(t);
  p.bank.updateProject(KEY, { shareable: true });
  const good = p.loop.bring({ text: `${QUOTE} And more.`, url: 'https://x.com/example_ana/status/1800000000000000092' }, 'Bot').id, bad = p.loop.bring({ text: 'A note without an address, signed by nobody.' }, 'Bot').id;
  say.ideas = [], say.findings = [learned(good), learned(bad, { says: 'Somebody said so.', quote: 'A note without an address' })];
  await p.loop.sort();
  await round();
  const n = (await get('loop')).news, g = n.find((x: any) => x.says.startsWith('Shorter')), b = n.find((x: any) => x.says.startsWith('Somebody'));
  const r = await post('loop/place', { what: 'finding', id: g.lid, n: g.n, go: 'post' });
  assert.equal(r.status, 200);
  const m = launched().at(-1).message as string;
  assert.ok(launched().at(-1).title.startsWith('Draft: post') && m.includes(QUOTE) && m.includes('said-by="somebody else, in public"'));
  assert.equal(row(r.id).state, 'trying');
  const no = await post('loop/place', { what: 'finding', id: b.lid, n: b.n, go: 'post' });
  assert.equal(no.status, 409);
  assert.match(no.error, /nothing to rest on/);
  assert.deepEqual((await get('loop')).news.map((x: any) => x.says), ['Somebody said so.'], 'and it can still be saved, moved or skipped');
});

test('F30: another goal and "just save it" are lessons for the next sort, taken back they are not, and a press nobody made is not the owner’s', async (t) => {
  const { p, aim, machine, t3, say, all, round, get, post, launched } = await shelf(t, { ask: false });
  p.loop.saveAim({ ...p.db.get('SELECT * FROM aims WHERE id = ?', aim.id), id: aim.id, t3Project: 'p1', machine, auto: false });
  const b = p.loop.saveAim({ kind: 'build', title: 'Another goal', machine, t3Project: 'p1' }), ref = mine(p, `${QUOTE} More.`, 'https://x.com/example_ana/status/1800000000000000093');
  say.ideas = [from(ref, { goal: aim.id, title: 'Try a small form' }), from(ref, { goal: aim.id, title: 'Give a discount' })];
  await p.loop.sort();
  await round();
  const x = all()[0]!, y = all()[1]!;
  await post('loop/place', { what: 'idea', id: x.id, go: 'test', aim: b.id });
  await post('loop/place', { what: 'idea', id: y.id, go: 'save', aim: aim.id });
  const moves = (await get('loop')).moves;
  assert.ok(moves.some((m: any) => /Try a small form.*Another goal/.test(m.text)) && moves.some((m: any) => /Give a discount.*saved/.test(m.text)));
  mine(p, 'Something new to read.');
  say.ideas = [];
  await p.loop.sort();
  const m = launched().at(-1).message as string;
  assert.ok(m.includes('Try a small form') && m.includes('Give a discount'));
  await round();
  await post('loop/unmove', { id: moves.find((q: any) => /discount/.test(q.text)).id });
  assert.ok(!(await get('loop')).moves.some((q: any) => /discount/.test(q.text)));
  assert.equal(p.loop.sources().find((s: any) => s.name === '@example_ana')!.picked, 2);
  // An automatic yes says nothing about what the owner likes.
  p.db.run("UPDATE ideas SET queued_by = 'auto', state = 'queued', picked = NULL WHERE id = ?", x.id);
  assert.equal(p.loop.sources().find((s: any) => s.name === '@example_ana')!.picked, 1, 'only the one that was saved');
  void t3;
});

test('F31: everything the Loop starts by itself in one night takes one of four places', async (t) => {
  const { p, seed, work, launched, round, say, tries } = await shelf(t);
  await work();
  const s = p.settings.all(), now = Date.now() + (3 - localDay(Date.now(), s.timeZone).hour) * 3_600_000;
  p.settings.set({ loop: true, nights: true, drafts: true, night: false, nightHour: localDay(now, s.timeZone).hour });
  seed('finished', 'shipped', { shipped_at: now - DAY, trial: done, tried_at: now - 2 * DAY });
  seed('first'), seed('second');
  mine(p);
  say.ideas = [];
  const tick = new Nightly(p);
  t.after(() => tick.stop());
  await tick.tick(now);
  await round();
  await tick.tick(now + 60_000);
  await round();
  // Share's own draft for the night is not the Loop's.
  const all = launched().map((x: any) => String(x.title).replace(/ \(.*/, '')), own = all.filter((x: string) => !x.startsWith('Draft: ')).length + launched().filter((x: any) => x.message.includes('finished is out now')).length;
  assert.deepEqual([tries(), own <= 4, all.filter((x: string) => READS.test(x)).length >= 1], [['first', 'second'], true, true], all.join(' | '));
});

test('F17: every test leaves one unconfirmed line, whatever came of it, and a long one keeps its numbers', async (t) => {
  const { p, seed, facts, post } = await shelf(t), tried = (id: string, o: object) => (seed(id.slice(0, 20), 'trying', { tried_at: Date.now(), title: id }), (p.loop as any).tried(id.slice(0, 20), trial(o), null));
  tried('It helped', {}), tried('Nobody knows', { worked: 'unclear' }), tried('T'.repeat(110), { worked: 'no', summary: 'S'.repeat(690), before: 1234, after: 5678, unit: 'u'.repeat(118) });
  assert.deepEqual(facts().map((f: any) => [f.level, f.status]), Array(3).fill(['agent', 'suggested']));
  assert.ok(facts().every((f: any) => f.statement.length <= 1000) && facts()[2]!.statement.includes('Before 1234, after 5678'), 'the numbers are the last thing to go');
  await post('loop/later', { id: 'It helped' });
  assert.equal(facts().length, 3, 'not now is no other result');
  assert.equal(p.bank.ask('Did "It helped" help?', { projects: [KEY] }).state === 'current', false, 'nobody settled it');
});

test('F23: one idea is one line in TensorBank, also after an undo there, a pause, and a change by the owner', async (t) => {
  const { p, seed, facts, get, post } = await shelf(t);
  seed('decline', 'ready', { trial: done, tried_at: Date.now() });
  await post('loop/no', { id: 'decline', why: 'Too big' });
  await post('loop/back', { id: 'decline' });
  p.bank.undo(p.bank.changes(1)[0]!.id);
  await post('loop/no', { id: 'decline', why: 'Not for me' });
  assert.deepEqual([facts().length, facts()[0]!.level, /Not for me/.test(facts()[0]!.statement)], [1, 'settled', true]);
  // Yes, and then no while saving is paused. The old answer still stands there, and the idea says so until it is put right.
  seed('launch', 'shipped', { shipped_at: Date.now() - 5 * DAY, trial: done });
  await post('loop/end', { id: 'launch', worth: true });
  p.bank.updateProject(KEY, { savingPaused: true });
  await post('loop/end', { id: 'launch', worth: false });
  assert.match((await get('idea?id=launch')).owed, /still says what was so before/);
  p.bank.updateProject(KEY, { savingPaused: false });
  p.loop.follow();
  const said = facts().filter((f: any) => f.statement.startsWith('launch'));
  assert.deepEqual([said.length, /did not help/.test(said[0]!.statement), (await get('idea?id=launch')).owed], [1, true, null]);
  // The owner's own wording stays.
  const f = p.db.get("SELECT * FROM bank_facts WHERE status = 'current' AND statement LIKE 'launch%'")!;
  p.bank.settle({ project: KEY, kind: 'lesson', subject: f.subject, statement: 'Launching on a Friday was the mistake.', replaces: f.id });
  await post('loop/end', { id: 'launch', worth: true });
  assert.ok(facts().some((x: any) => x.statement === 'Launching on a Friday was the mistake.') && !facts().some((x: any) => x.statement.startsWith('launch')));
  assert.match((await get('idea?id=launch')).owed, /You changed what TensorBank says about this yourself/);
});

test('F32: a week that was stopped is a week that was stopped', async (t) => {
  const { p, seed, facts, post } = await shelf(t);
  seed('habit', 'found', { kind: 'habit', trial: JSON.stringify({ counted: 'followers' }) });
  await post('loop/keep', { id: 'habit' });
  await post('loop/stop', { id: 'habit', why: 'did not hold up' });
  const s = facts()[0]!.statement as string;
  assert.match(s, /The owner stopped after 0 of 7 days/);
  assert.ok(!/for a week|second agent|built/.test(s));
  void p;
});

test('F35: a finding that waited two weeks lies under Not now, can still be answered, and holds up no night', async (t) => {
  const { p, get, post, facts } = await shelf(t);
  p.settings.set({ loop: true });
  for (let i = 0; i < 56; i++) p.db.run('INSERT INTO looks(id, at, goal, findings) VALUES(?,?,?,?)', `l${i}`, Date.now() - (i < 40 ? i : 15 * DAY + i) - 1000, 'Read', JSON.stringify(i < 40 ? [] : [{ says: `Old ${i}`, means: 'Something', source: '@example_ana', quote: 'x', project: KEY }]));
  const l = await get('loop');
  assert.deepEqual([l.news.length, l.old.length, l.tonight.crowd], [0, 16, 0], 'what is counted is what is shown');
  assert.equal((await post('loop/remember', { id: l.old[0].lid, n: 0 })).status, 200);
  assert.deepEqual([(await get('loop')).old.length, facts().length], [15, 1]);
});

test('F36: "No need" is about the post. Whether it helped is asked when its days are over', async (t) => {
  const { seed, get, post } = await shelf(t);
  seed('release', 'shipped', { shipped_at: Date.now(), trial: done });
  await post('loop/quiet', { id: 'release' });
  const i = (await get('loop')).ideas[0];
  assert.ok(i.state === 'told' && i.asks > Date.now() + 2 * DAY, 'not on the day itself');
  assert.equal((await post('loop/tell', { id: 'release' })).status, 200, 'and the owner may change their mind');
});

test('F38: an idea is one draft, however many an agent hands back', async (t) => {
  const { p, t3, seed, work, round, row, get, post } = await shelf(t), reply = t3.reply;
  await work();
  t3.reply = (x: any) => { const r = reply(x) as any; return r.pieces ? { pieces: [r.pieces[0], { ...r.pieces[0], title: 'A second one' }] } : r; };
  seed('post', 'found', { kind: 'words', format: 'post', look: 'look_1' });
  await post('loop/queue', { id: 'post' });
  await round();
  await nap(50);
  assert.equal(row('post').state, 'ready', String(row('post').trial));
  assert.deepEqual([p.db.get('SELECT COUNT(*) n FROM pieces')!.n, JSON.stringify(await get('share')).includes('A second one')], [1, false]);
});
