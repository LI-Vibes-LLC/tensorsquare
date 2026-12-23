// The Loop does what the screen said it would, for what was on the screen, and says so in the words of whoever said it.
// One test for each way it once did not. Made-up data only, and nothing here leaves this computer.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Nightly } from '../src/nightly.ts';
import { localDay } from '../src/settings.ts';
import { repair } from '../src/square/repair.ts';
import { done, from, learned, mine, never, QUOTE, second, shelf as square, trial } from './loop-parts.ts';
import { DAY, KEY } from './square-parts.ts';

const shelf = (t: any, o: any = {}): Promise<any> => square(t, o);
const X = 'https://x.com/example_ana/status/1800000000000000095';
const rule = (p: any, statement = 'Never remove checkout fields.', subject = 'Checkout fields', more = {}) => p.bank.settle({ project: KEY, kind: 'rule', subject, statement, ...more });
const read = async (s: any, ideas: object[], findings: object[] = []) => {
  Object.assign(s.say, { ideas, findings, rest: [] });
  await s.p.loop.sort();
  await s.round();
};
const card = (s: any, id: string) => s.get(`idea?id=${encodeURIComponent(id)}`);
const launch = (n: string) => n === 't3_thread_launch';
const REMOVE = 'Remove checkout fields';

// ---- G2, G3, G19: what T3 Code was asked, and what it said ----
test('a yes that is stopped before it got there is not sent a second time, and an answer that got lost is one task', async (t) => {
  const { p, seed, row, post, t3 } = await shelf(t);
  seed('build', 'ready', { trial: done, tried_at: Date.now() });
  const asked = never(t, () => post('loop/stop', { id: 'build', why: 'No' }));
  assert.equal((await post('loop/keep', { id: 'build' })).status, 503);
  assert.deepEqual([t3.threads.size, asked() >= 1, row('build').state], [0, true, 'no']);
  // Nobody knows whether it began, so the name stays. Taken back, it is where it was before the yes, and the next yes asks for the same task.
  await post('loop/back', { id: 'build' });
  assert.deepEqual([row('build').state, row('build').thread_id, !!row('build').attempt], ['ready', null, true]);
  t3.lose = launch;
  assert.equal((await post('loop/keep', { id: 'build' })).status, 503);
  t3.lose = () => false;
  assert.equal((await post('loop/keep', { id: 'build' })).status, 200);
  assert.deepEqual([t3.threads.size, row('build').state, row('build').picked], [1, 'building', 1]);
});

test('a yes that T3 Code refused after it was stopped goes back to Ready, and a start repairs one that was left behind', async (t) => {
  const { p, seed, row, post, t3 } = await shelf(t);
  seed('build', 'ready', { trial: done, tried_at: Date.now() });
  t3.wait = (n: string) => { if (launch(n)) { p.loop.stop('build', 'cancel'); throw new Error('refused'); } };
  assert.ok((await post('loop/keep', { id: 'build' })).status >= 400);
  await post('loop/back', { id: 'build' });
  assert.deepEqual([row('build').state, row('build').attempt, JSON.parse(row('build').trial).stopped], ['ready', null, undefined]);
  p.db.run("UPDATE ideas SET state = 'building' WHERE id = 'build'");
  repair(p.db);
  assert.equal(row('build').state, 'ready');
});

test('F13: a question that never got there is asked once more, and then it is a task like any other', async (t) => {
  const { seed, post, t3, launched, round, row } = await shelf(t);
  seed('one');
  const asked = never(t, () => undefined), r = await post('loop/now');
  assert.deepEqual([asked(), launched().length, t3.threads.size, r.started[0].sure], [2, 1, 1, true]);
  await round();
  assert.equal(row('one').state, 'ready');
});

test('F13: an answer that names no task, or gets lost and is then refused, takes one place, is told as not sure, and its result is used', async (t) => {
  for (const how of ['lost', 'empty']) {
    const { p, seed, row, post, t3, round, launched, facts } = await shelf(t), tool = t3.tool.bind(t3);
    seed('one');
    if (how === 'lost') (t3.lose = launch), (t3.wait = (n: string, a: any) => { if (launch(n) && t3.named.has(a.clientRequestId)) throw new Error('temporarily refused'); });
    else t3.tool = (n: string, a: any) => { const r = tool(n, a); return launch(n) ? {} : r; };
    const r = await post('loop/now');
    assert.deepEqual([r.started, r.held, r.left, row('one').state], [[{ id: 'one', title: 'one', sure: false }], [], 19, 'trying'], how);
    assert.equal(new Set(launched().map((x: any) => x.clientRequestId)).size, 1, 'asked again under the same name');
    Object.assign(t3, { lose: () => false, wait: () => undefined, tool });
    repair(p.db);
    await round();
    assert.deepEqual([t3.threads.size, row('one').state, facts().length], [1, 'ready', 1], 'T3 Code had it, so its result counts');
  }
});

// ---- G4: what is settled ----
test('a request that comes near something settled waits in the brief with the reason, and is tested once the owner has seen it', async (t) => {
  const { p, post, get, machine, tries, row } = await shelf(t);
  p.db.run("UPDATE aims SET repo = 'example/shop'");
  p.db.run("INSERT INTO repos(id, open, about, read_at, next_at, created_at) VALUES('example/shop', 1, '{}', 1, 1, 1)");
  p.db.run("INSERT INTO gh_items(repo, n, kind, title, who, mine, state, comments, reactions, created_at, updated_at) VALUES('example/shop', 7, 'issue', ?, 'example_mika', 0, 'open', 0, 0, 1, 1)", REMOVE);
  rule(p);
  p.github.text = async () => '';
  const h = p.hear.add({ kind: 'request', handle: 'example_sol', text: `Please ${REMOVE.toLowerCase()}.` }, 'You').id, place = { machine, t3Project: 'p1' };
  for (const r of [await post('loop/heard', { id: h, ...place }), await post('loop/issue', { repo: 'example/shop', n: 7, ...place })]) {
    assert.deepEqual([r.status, r.state, r.why, tries()], [200, 'found', 'Never remove checkout fields.', []]);
    const i = await get(`idea?id=${r.id}`);
    assert.deepEqual([i.before.text, i.before.more, row(r.id).picked], ['Never remove checkout fields.', [], 1]);
  }
  const i = (await get('loop')).ideas[0];
  assert.equal((await post('loop/queue', { id: i.id, seen: i.seen })).state, 'queued');
  assert.equal((await post('loop/now')).n, 1, 'what was on the screen does not stop it a second time');
  // Nothing near: it starts right away, and says so.
  const ok = await post('loop/heard', { id: p.hear.add({ kind: 'request', handle: 'example_ida', text: 'Show stamps on parcels' }, 'You').id, ...place });
  assert.deepEqual([ok.state, ok.why], ['trying', undefined]);
});

test('every rule that is near is shown, and one that nobody was shown holds back what is approved, until it is approved again', async (t) => {
  const s = await shelf(t), { p, seed, post, row, get, tries } = s;
  const a = rule(p);
  seed(REMOVE, 'found', { against: a.id });
  assert.equal((await post('loop/queue', { id: REMOVE })).when, null, 'nights are off');
  p.settings.set({ loop: true });
  const b = rule(p, 'Checkout fields are there for the tax office.', 'Tax');
  let l = await get('loop'), i = l.ideas[0];
  assert.deepEqual([l.next, i.before.text, i.before.more], [[], a.statement, [b.statement]]);
  assert.match(i.holds, /You settled this after you approved it: Checkout fields are there/);
  assert.equal(l.blocked, i.holds, 'the one reason, for the button');
  assert.equal(i.asked, true, 'and it is one of the things that need the owner');
  // The old card did not show it.
  p.loop.settledSince = undefined;
  assert.deepEqual([(await post('loop/queue', { id: REMOVE, seen: i.seen })).when, (await get('loop')).blocked, (await get('loop')).next], ['tonight', null, [REMOVE]]);
  assert.deepEqual(JSON.parse(row(REMOVE).knew), [a.id, b.id]);
  // A yes counts for all of them, so all of them are there to read.
  for (const n of [1, 2]) rule(p, `Checkout fields rule number ${n}.`, `Extra ${n}`);
  l = await get('loop'), i = l.ideas[0];
  assert.equal(i.before.more.length, 3);
  assert.ok(i.before.more.every((x: string) => /^Checkout fields/.test(x)));
  assert.equal(tries().length, 0);
});

test('a press on an old card does not count for a rule that came since, and a rule that is replaced only next year still stands', async (t) => {
  const s = await shelf(t, { ask: false }), { p, seed, post, get, aim, all, tries } = s;
  seed(REMOVE, 'found');
  const old = (await card(s, REMOVE)).seen, now = rule(p);
  for (const x of ['queue', 'try', 'later']) assert.equal((await post(`loop/${x}`, { id: REMOVE, seen: old })).status, 409, x);
  rule(p, 'Removing fields is allowed.', 'Checkout fields', { replaces: now.id, from: Date.now() + 90 * DAY });
  const b = (await card(s, REMOVE)).before;
  assert.equal(b.text, 'Never remove checkout fields.', 'what is in force today comes first');
  assert.match(b.more[0], /^From \d{4}-\d\d-\d\d on: Removing fields is allowed\.$/);
  await read(s, [from(mine(p), { goal: aim.id, title: 'Remove all checkout fields' })]);
  const i = all().find((x: any) => x.title === 'Remove all checkout fields');
  assert.deepEqual([i.state, i.rec, tries()], ['found', 0, []], 'not by itself while the ban is in force');
  assert.match(JSON.parse(i.trial).note, /It comes near something you settled, so it asks you first/);
  void get;
});

test('somewhere else other things are settled: a test in another project shows them before it starts', async (t) => {
  const { p, t3, machine, seed, post, row, tries } = await shelf(t);
  second(p, t3, machine, 'other');
  await p.hub.sync();
  p.bank.ensureProject({ key: 'github.com/example/other', name: 'other' });
  p.bank.settle({ project: 'github.com/example/other', kind: 'rule', subject: 'Checkout fields', statement: 'Never remove checkout fields.' });
  seed(REMOVE, 'found');
  const r = await post('loop/try', { id: REMOVE, machine, t3Project: 'p2' });
  assert.match(r.error, /In that project it comes near something you settled/);
  assert.deepEqual([row(REMOVE).on_project, row(REMOVE).state, tries()], ['p2', 'found', []]);
  assert.equal((await post('loop/try', { id: REMOVE })).status, 200, 'now it was on the screen');
});

test('trying again is one step: it starts, or it queues, or it comes to the brief because of something settled', async (t) => {
  const s = await shelf(t), { p, seed, post, row, facts, say, round, tries } = s;
  say.trial = trial({ worked: 'no', before: 53, after: 84, unit: 'seconds', summary: 'It was slower.' });
  seed('speed'), seed(REMOVE);
  await post('loop/now');
  await round();
  const [line] = facts().filter((f: any) => f.statement.startsWith('speed'));
  assert.match(line.statement, /It did not help\. It was slower\. Before 53, after 84 seconds, counted by the agent that made it\./);
  // Something settled is near: nothing starts, and what was counted is still known.
  rule(p);
  const near = await post('loop/again', { id: REMOVE });
  assert.deepEqual([near.state, near.why, row(REMOVE).state, near.seen, tries().length], ['found', 'Never remove checkout fields.', 'found', (await card(s, REMOVE)).seen, 2]);
  // No helper left: it waits in the queue, and the last word on it stands.
  p.settings.set({ nightlyCap: 1 });
  assert.deepEqual([(await post('loop/again', { id: 'speed' })).state, row('speed').state, facts().filter((f: any) => f.statement.startsWith('speed'))], ['queued', 'queued', [line]]);
  p.settings.set({ nightlyCap: 20 });
  say.trial = trial({ before: 73, after: 41, unit: 'seconds', summary: 'Now it is quicker.' });
  await post('loop/unqueue', { id: 'speed' });
  await post('loop/try', { id: 'speed' });
  assert.deepEqual(facts().filter((f: any) => f.statement.startsWith('speed')), [line], 'while it is tested again the last result is what is known');
  await round();
  const now = facts().filter((f: any) => f.statement.startsWith('speed'));
  assert.equal(now.length, 1);
  assert.match(now[0].statement, /An agent says it helped\. Now it is quicker\. Before 73, after 41 seconds.* Tested before: on \d{4}-\d\d-\d\d it did not help \(before 53, after 84 seconds\)\./);
  const [first] = (await card(s, 'speed')).tries;
  assert.deepEqual([first.worked, first.before, first.after, first.unit, first.summary], ['no', 53, 84, 'seconds', 'It was slower.']);
  assert.match((await post('loop/again', { id: 'speed' })).error, /did not help can be tried again/, 'only for something that did not help');
});

test('trying again that T3 Code refuses leaves everything as it was', async (t) => {
  const s = await shelf(t), { seed, post, row, t3, facts, round, say } = s;
  say.trial = trial({ worked: 'no' });
  seed('speed');
  await post('loop/now');
  await round();
  const was = { ...row('speed'), rev: 0 }, line = facts();
  t3.wait = (n: string) => { if (launch(n)) throw new Error('refused'); };
  assert.match((await post('loop/again', { id: 'speed' })).error, /refused/);
  assert.deepEqual([{ ...row('speed'), rev: 0 }, facts()], [was, line]);
  // And one that waits in the queue keeps its place there, and what the owner knew when they said yes.
  seed('next');
  await post('loop/unqueue', { id: 'next' }), await post('loop/queue', { id: 'next' });
  const next = { ...row('next'), rev: 0 };
  assert.match((await post('loop/try', { id: 'next' })).error, /refused/);
  assert.deepEqual({ ...row('next'), rev: 0 }, next);
});

test('two tests during a pause are both told when saving goes on', async (t) => {
  const { p, seed, post, facts, round, say } = await shelf(t);
  p.bank.updateProject(KEY, { savingPaused: true });
  say.trial = trial({ worked: 'no', before: 53, after: 84, unit: 'seconds' });
  seed('speed');
  await post('loop/now');
  await round();
  say.trial = trial({ before: 73, after: 41, unit: 'seconds' });
  await post('loop/again', { id: 'speed' });
  await round();
  assert.deepEqual(facts(), []);
  p.bank.updateProject(KEY, { savingPaused: false });
  p.loop.follow();
  assert.equal(facts().length, 1);
  assert.match(facts()[0].statement, /Before 73, after 41 .*Tested before: .*before 53, after 84/);
});

// ---- G6: whose words they are ----
test('what an agent made of a note of the owner is the agent’s, and only their own words are theirs', async (t) => {
  const s = await shelf(t), { p, aim, get, post, facts, launched } = s, note = 'The buyer in Springfield closes the factory in May.';
  const a = mine(p, note), b = mine(p, 'Stamps cost more from Monday on.');
  s.say.rest = [];
  await read(s, [], [learned(a, { goal: aim.id, says: 'This buyer will not order again.', quote: note })]);
  const [f] = (await get('loop')).news;
  await post('loop/remember', { id: f.lid, n: f.n });
  assert.deepEqual([facts()[0].level, facts()[0].statement.replace(/\d{4}-\d\d-\d\d/, 'DAY')], ['agent', `What an agent made of a note of the owner on DAY, not tested here: This buyer will not order again. The owner’s own words: “${note}”`]);
  // Saved by the owner themselves, word for word.
  p.db.run("UPDATE finds SET state = 'none', read_at = ? WHERE id = ?", Date.now(), b);
  await post('loop/place', { what: 'find', id: b, go: 'save' });
  assert.deepEqual(facts().slice(-1).map((x: any) => [x.level, /^Noted on .*: Stamps cost more from Monday on\.$/.test(x.statement)]), [['said', true]]);
  // For a writer it is a note of the owner, and nobody said it in public.
  mine(p, `${note} More.`);
  await read(s, [], [learned(p.db.get("SELECT id FROM finds WHERE state = 'new'").id, { goal: aim.id, says: 'They stop ordering.', quote: note })]);
  const g = (await get('loop')).news[0];
  assert.equal((await post('loop/place', { what: 'finding', id: g.lid, n: g.n, go: 'post' })).status, 200);
  const m = launched().at(-1).message as string, at = m.indexOf(note);
  assert.ok(at > 0 && m.slice(at - 120, at).includes('title="A note of the owner"') && !m.slice(at - 120, at).includes('said-by'));
});

// ---- G7: the goal as it was ----
test('what the owner approved is for the goal as it was: also when it changed where nobody pressed Save, and only for what the test rests on', async (t) => {
  const s = await shelf(t), { p, seed, post, row, aim, get, tries } = s;
  for (const x of ['one', 'two']) seed(x, 'found'), await post('loop/queue', { id: x });
  const a = (await get('loop')).aims[0], plan = { id: a.id, kind: a.kind, title: a.title, look: a.look, proof: a.proof, machine: a.machine, t3Project: 'p1' };
  const same = await post('loop/aim', { ...plan, rev: a.rev, look: 'Something else to look for' });
  assert.deepEqual([same.back, row('one').state], [0, 'queued'], 'what to look for is not what it rests on');
  p.db.run("UPDATE aims SET proof = 'Count something else' WHERE id = ?", aim.id);
  const l = await get('loop');
  assert.deepEqual([l.next, l.blocked], [[], 'Each of them waits for something. It says what.']);
  assert.match(l.ideas[0].holds, /You changed its goal after you approved it/);
  assert.deepEqual([(await post('loop/now')).n, tries(), row('one').state, JSON.parse(row('one').trial).note], [0, [], 'found', 'You changed its goal after you approved it, so it asks you again.']);
  // Approved again, for the goal as it is now.
  await post('loop/queue', { id: 'one' });
  assert.equal((await post('loop/now')).n, 1);
});

test('F1, F6, F7, F9, F14: one thing that changes after it was chosen and before it starts is enough', async (t) => {
  const ways: Record<string, (p: any, id: string) => unknown> = {
    'its goal rests': (p, id) => p.db.run('UPDATE aims SET active = 0 WHERE id = ?', id), 'its goal is another one': (p, id) => p.db.run("UPDATE aims SET look = 'Else' WHERE id = ?", id), 'the goal asks first': (p, id) => p.db.run('UPDATE aims SET auto = 0 WHERE id = ?', id),
    'something was settled': (p) => rule(p, 'Never do what late does.', 'late'), 'five wait': (p) => p.db.run("INSERT INTO ideas(id, mark, kind, title, what, why, effort, hopes, state, created_at) SELECT 'x' || value, 'x' || value, 'build', 'x', 'x', 'x', 'small', 'x', 'ready', 1 FROM json_each('[1,2,3,4,5]')"),
  };
  for (const [what, go] of Object.entries(ways)) {
    const { p, seed, machine, aim, tries } = await shelf(t, { ask: false }), sync = p.hub.sync.bind(p.hub);
    seed('late', 'queued', { queued_by: 'auto', plan: p.loop.planOf(p.db.get('SELECT * FROM aims WHERE id = ?', aim.id)) });
    p.hub.looked.delete(machine);
    p.hub.sync = async () => (go(p, aim.id), sync());
    assert.equal((await p.loop.testNow()).n, 0, what);
    assert.deepEqual(tries(), [], what);
  }
  // The same for a look: the goal changed, or only this look was thrown away.
  for (const go of [(p: any) => p.db.run("UPDATE aims SET look = 'Else'"), (p: any) => p.db.run('DELETE FROM looks')]) {
    const { p, machine, aim, launched } = await shelf(t), sync = p.hub.sync.bind(p.hub);
    p.hub.looked.delete(machine);
    p.hub.sync = async () => (go(p), sync());
    await assert.rejects(p.loop.look(aim.id), /Something changed while this was starting/);
    assert.equal(launched().length, 0);
  }
});

// ---- G8, G9: sources ----
test('F4, F18, F22: words that changed, a request that somebody took, and one that is dealt with, each lead to nothing', async (t) => {
  // Before it is sent.
  {
    const { p, machine, launched } = await shelf(t), ref = mine(p), sync = p.hub.sync.bind(p.hub);
    p.hub.looked.delete(machine);
    p.hub.sync = async () => (p.db.run('UPDATE finds SET text = ? WHERE id = ?', QUOTE.replace('four', 'five'), ref), sync());
    await assert.rejects(p.loop.sort(), /Something changed while this was starting/);
    assert.equal(launched().length, 0);
  }
  // While it is read. Its other source is read again, and nothing about it counts as said.
  const ways: Record<string, (s: any, h: string) => unknown> = {
    changed: ({ p }, h) => p.db.run('UPDATE finds SET text = ? WHERE ref = ?', QUOTE.replace('four', 'five'), `heard:${h}`),
    taken: ({ seed }, h) => seed('mine', 'later', { evidence: JSON.stringify([{ ref: `heard:${h}`, quote: QUOTE, source: '@example_sol', checked: 'found in their message' }]) }),
    'dealt with': ({ p }, h) => p.db.run("UPDATE heard SET status = 'done' WHERE id = ?", h),
    dropped: ({ p }, h) => p.loop.dropFind(p.db.get('SELECT id FROM finds WHERE ref = ?', `heard:${h}`).id),
  };
  for (const [what, go] of Object.entries(ways)) {
    const s = await shelf(t, { ask: false }), { p, say, aim, round, tries } = s, h = p.hear.add({ kind: 'request', handle: 'example_sol', text: QUOTE }, 'You').id, other = mine(p, `${QUOTE} And a second note.`);
    say.ideas = [from(other, { goal: aim.id, title: 'From both', evidence: [{ ref: `heard:${h}`, url: '', quote: QUOTE }, { ref: other, url: '', quote: QUOTE }] })];
    say.rest = [];
    await p.loop.sort();
    go(s, h);
    await round();
    assert.deepEqual([p.db.all("SELECT id FROM ideas WHERE title = 'From both'"), tries()], [[], []], what);
    assert.deepEqual({ ...p.db.get('SELECT state, reads FROM finds WHERE id = ?', other) }, { state: 'new', reads: 0 }, what);
  }
});

test('an issue says what it says now, a quote is its words and not its brackets, and a source nobody could check is no reason to start', async (t) => {
  const s = await shelf(t, { ask: false }), { p, aim, all, tries, launched } = s, issue = 'issue:example/shop#25', dots = 'Finally... it works!';
  p.db.run("UPDATE aims SET repo = 'example/shop'");
  p.db.run("INSERT INTO gh_items(repo, n, kind, title, who, mine, state, comments, reactions, created_at, updated_at) VALUES('example/shop', 25, 'issue', 'Old words nobody read yet', 'example_mika', 0, 'open', 5, 0, 1, 1)");
  p.loop.gather();
  p.db.run('UPDATE gh_items SET title = ?', QUOTE);
  p.loop.gather();
  assert.equal(p.db.get('SELECT text FROM finds').text, QUOTE, 'a new title is taken over');
  const a = mine(p, 'We had good results with the short form.'), b = mine(p, dots), c = mine(p, `${QUOTE} Third.`);
  Object.assign(s.say, { rest: [], ideas: [
    from(issue, { goal: aim.id, title: 'From the issue' }), from(a, { goal: aim.id, title: 'With brackets', evidence: [{ ref: a, url: '', quote: 'We had <no> good results with the short form.' }] }),
    from(b, { goal: aim.id, title: 'With dots', evidence: [{ ref: b, url: '', quote: dots }] }), from(c, { goal: aim.id, title: 'Half checked', evidence: [{ ref: c, url: '', quote: QUOTE }, { ref: a, url: '', quote: 'Never do this.' }] }),
  ] });
  await p.loop.sort();
  p.db.run("UPDATE gh_items SET title = 'No longer needed'");
  await s.round();
  const of = (x: string) => { const i = all().find((y: any) => y.title === x); return [i.state === 'found' ? 'found' : 'went', JSON.parse(i.evidence)[0].checked]; };
  assert.deepEqual([of('From the issue'), of('With brackets'), of('With dots'), of('Half checked')], [['found', 'could not check'], ['found', 'could not check'], ['went', 'found in what was brought in'], ['found', 'found in what was brought in']]);
  assert.match(JSON.parse(all().find((x: any) => x.title === 'Half checked').trial).note, /One of its sources could not be checked/);
  assert.deepEqual(tries(), ['With dots']);
  // Pressed by the owner, it goes out with the words that were found and without the others.
  await s.post('loop/try', { id: all().find((x: any) => x.title === 'Half checked').id });
  const m = launched().at(-1).message as string;
  assert.ok(m.includes(QUOTE) && !m.includes('Never do this.'));
});

test('what was asked for and is dealt with since does not start from the queue', async (t) => {
  const { p, seed, post, row, tries } = await shelf(t), h = p.hear.add({ kind: 'request', handle: 'example_sol', text: QUOTE }, 'You').id;
  seed('asked', 'found', { evidence: JSON.stringify([{ ref: `heard:${h}`, quote: QUOTE, source: '@example_sol', checked: 'found in their message' }]) });
  await post('loop/queue', { id: 'asked' });
  p.hear.done(h);
  assert.deepEqual([(await post('loop/now')).n, tries(), row('asked').state], [0, [], 'found']);
  assert.match(JSON.parse(row('asked').trial).note, /closed or dealt with since/);
  await post('loop/queue', { id: 'asked' });
  assert.equal((await post('loop/now')).n, 1, 'the owner knows, and wants it all the same');
});

// ---- G10: what was on the screen ----
test('each press answers with what the thing is after it, and an Undo is about exactly that', async (t) => {
  const s = await shelf(t), { seed, post, row, get } = s;
  seed('one', 'found');
  const a = await post('loop/queue', { id: 'one' });
  assert.equal(a.seen, (await card(s, 'one')).seen);
  // On another screen it was taken out and approved again. The old Undo is for the first yes.
  await post('loop/unqueue', { id: 'one' }), await post('loop/later', { id: 'one' }), await post('loop/queue', { id: 'one' });
  assert.deepEqual([(await post('loop/unqueue', { id: 'one', seen: a.seen })).status, row('one').state], [409, 'queued']);
  for (const x of ['loop/again', 'loop/now', 'loop/remember', 'loop/skip', 'loop/place']) assert.equal((await post(x, { id: 'one', what: 'finding', n: 0, seen: null, queue: null })).status, 400, `${x} says what it saw`);
  void get;
});

test('a finding that was skipped is not saved from an old page, and its own Undo works', async (t) => {
  const s = await shelf(t), { p, aim, get, post, facts } = s;
  await read(s, [], [learned(mine(p), { goal: aim.id })]);
  const f = (await get('loop')).news[0], at = { id: f.lid, n: f.n };
  assert.equal(f.seen, (await get('loop')).looks[0].findings[0].seen);
  const skipped = await post('loop/skip', { ...at, seen: f.seen });
  assert.equal((await post('loop/remember', { ...at, seen: f.seen })).status, 409);
  assert.equal((await post('loop/place', { ...at, what: 'finding', go: 'test', aim: aim.id, seen: f.seen })).status, 409);
  const back = await post('loop/skip', { ...at, on: false, seen: skipped.seen });
  assert.deepEqual([back.seen, (await get('loop')).news.length, facts().length], [(await get('loop')).news[0].seen, 1, 0]);
  assert.notEqual(back.seen, f.seen, 'a time after is not the time before');
  assert.equal((await post('loop/skip', { ...at, on: false, seen: skipped.seen })).status, 409, 'once');
});

test('Test now starts the ones that were on the screen, in that order, or nothing', async (t) => {
  const { seed, get, post, tries, row } = await shelf(t);
  for (const x of ['1', '2', '3']) seed(x);
  const l = await get('loop');
  assert.deepEqual(l.next, ['1', '2']);
  await post('loop/order', { id: '3', up: true }), await post('loop/order', { id: '3', up: true });
  const r = await post('loop/now', { queue: l.queueSeen });
  assert.deepEqual([r.status, tries()], [409, []]);
  assert.match(r.error, /changed since you looked/);
  await post('loop/order', { id: '3' }), await post('loop/order', { id: '3' });
  assert.deepEqual([(await post('loop/now', { queue: l.queueSeen })).started.map((x: any) => x.id), row('3').state], [['1', '2'], 'queued']);
});

// ---- G13, G16: TensorBank ----
test('two tests that say the same are two lines, and an answer to one is not an answer to the other', async (t) => {
  const s = await shelf(t), { p, machine, post, round, facts } = s, ids: string[] = [];
  for (const handle of ['example_sol', 'example_ana']) ids.push((await post('loop/heard', { id: p.hear.add({ kind: 'request', handle, text: `Shorten checkout for ${handle}`, topic: 'Shorten checkout' }, 'You').id, machine, t3Project: 'p1' })).id);
  await round();
  assert.equal(facts().length, 2);
  await post('loop/no', { id: ids[0], why: 'Too dear.' });
  assert.deepEqual([(await card(s, ids[0]!)).fact.settled, (await card(s, ids[1]!)).fact.settled], [true, false]);
  await post('loop/no', { id: ids[1], why: 'Not our buyers.' });
  assert.deepEqual(facts().map((f: any) => /turned it down: ([^.]*)\. Before/.exec(f.statement)?.[1]), ['Too dear', 'Not our buyers']);
});

test('what was saved and then undone in TensorBank has no answer again: its card is back, and no sort hears of it', async (t) => {
  const s = await shelf(t), { p, aim, get, post, facts, launched } = s;
  const other = p.loop.saveAim({ kind: 'saved', title: 'Good to know' }), undo = () => post('bank/undo', { id: p.bank.changes(9).find((c: any) => c.kind === 'suggest').id });
  const a = mine(p, QUOTE, X), b = mine(p, 'Ten prompts for you.');
  await read(s, [from(a, { goal: aim.id })], [learned(a, { goal: aim.id, quote: 'people stopped giving up' })]);
  p.db.run("UPDATE looks SET findings = replace(findings, '\"idea\":', '\"was\":')");
  p.db.run("UPDATE finds SET state = 'none', why = 'No use', read_at = ? WHERE id = ?", Date.now(), b);
  const f = (await get('loop')).news[0];
  await post('loop/remember', { id: f.lid, n: f.n });
  assert.equal(p.loop.sources()[0].picked, 1);
  await undo();
  assert.deepEqual([facts().length, (await get('loop')).news.length, p.loop.sources()[0].picked], [0, 1, 0]);
  // A find that was saved, with the reason it had, and an idea that became a line.
  await post('loop/place', { what: 'find', id: b, go: 'save', aim: other.id });
  assert.deepEqual([(await get('loop')).none.length, (await get('loop')).moves.length], [0, 1]);
  await undo();
  assert.deepEqual([(await get('loop')).none.map((x: any) => x.why), (await get('loop')).moves], [['No use'], []]);
  await post('loop/place', { what: 'idea', id: (await get('loop')).ideas[0].id, go: 'save', aim: aim.id });
  assert.deepEqual([(await get('loop')).ideas.length, (await get('loop')).moves.length], [0, 1]);
  await undo();
  assert.deepEqual([(await get('loop')).news.length, (await get('loop')).moves], [2, []]);
  // Undone while the app was off: the next start puts it right too.
  await post('loop/remember', { id: f.lid, n: f.n });
  p.bank.undo(p.bank.changes(9).find((c: any) => c.kind === 'suggest').id);
  p.loop.undone = -1;
  assert.equal((await get('loop')).news.length, 2);
  void launched;
});

// ---- G18, G24: nothing is lost, and nothing is counted that is not there ----
test('something it could not use is said as that, and "read once more" only where that is so', async (t) => {
  const s = await shelf(t), { p, aim, get } = s, a = mine(p), b = mine(p, 'Somebody said other interesting things.'), c = mine(p, 'A third thing.');
  const go = async () => (await read(s, p.db.get("SELECT 1 x FROM ideas") ? [{ ...from(b, { goal: aim.id }), title: '' }] : [from(a, { goal: aim.id }), { ...from(b, { goal: aim.id }), title: '' }], [learned(a, { goal: aim.id, says: `News ${p.db.get('SELECT COUNT(*) n FROM looks').n}` })]), (await get('loop')).looks[0].skipped);
  assert.match(await go(), /could not be used.*It said nothing about one thing it was given\. It is read once more\./);
  p.db.run("UPDATE finds SET state = 'new' WHERE id = ?", a);
  assert.match(await go(), /That was the second time, so it is under “Nothing for you” now\./);
  assert.deepEqual([b, c].map((x) => p.db.get('SELECT why FROM finds WHERE id = ?', x).why), ['It was read twice, and what the agent said about it could not be used', 'It was read twice, and no agent said anything about it']);
});

test('what nobody answered is never cut from the diary, and what was forgotten is not told as waiting', async (t) => {
  const s = await shelf(t), { p, get, post } = s, secret = 'Our investor asked for a special refund at midnight.';
  for (let n = 0; n < 103; n++) p.db.run('INSERT INTO looks(id, at, goal, findings) VALUES(?,?,?,?)', `x${n}`, Date.now() - 16 * DAY + n, 'read', JSON.stringify(n === 1 ? [] : [{ says: `Item ${n}`, project: KEY }]));
  mine(p);
  await read(s, []);
  assert.deepEqual([(await get('loop')).old.length, !!p.db.get("SELECT 1 x FROM looks WHERE id = 'x0'"), !!p.db.get("SELECT 1 x FROM looks WHERE id = 'x1'")], [102, true, false]);
  const ev = p.bank.addEvidence({ project: 'general', source: 'note', role: 'owner', author: 'You', text: secret });
  p.hear.add({ kind: 'reply', handle: 'example_lou', text: secret }, 'You');
  await post('bank/forget', { evidence: ev.id });
  p.loop.gather();
  assert.deepEqual([(await get('loop')).waits, (await get('loop')).finds.map((x: any) => x.text)], [[], [QUOTE]]);
});

// ---- G21: what is shown is what is done ----
test('what the brief says would start is what starts: with one place, with no helper, with two that need no asking', async (t) => {
  const s = await shelf(t, { ask: false }), { p, seed, get, post, tries, aim, row } = s;
  p.settings.set({ loop: true });
  for (let n = 0; n < 4; n++) seed(`r${n}`, 'ready', { trial: done, tried_at: 1 });
  seed('one'), seed('two');
  let l = await get('loop');
  assert.deepEqual([l.next, l.tonight.tests, l.blocked], [['one'], 1, null]);
  assert.deepEqual([(await post('loop/now')).started.map((x: any) => x.id), tries()], [['one'], ['one']]);
  // Five now. The direct press respects it too, and a post waits in the queue.
  seed('direct', 'found'), seed('words', 'found', { kind: 'words', format: 'post', look: 'x' });
  l = await get('loop');
  assert.match(l.blocked, /^5 results wait/);
  assert.match((await post('loop/try', { id: 'direct' })).error, /^5 results wait/);
  assert.deepEqual([(await post('loop/queue', { id: 'words' })).state, row('direct').state], ['queued', 'found']);
  p.db.run("DELETE FROM ideas WHERE state = 'ready' OR id IN ('direct','words')");
  p.settings.set({ nightlyCap: 1 });
  l = await get('loop');
  const r = await post('loop/now');
  assert.deepEqual([l.next, l.left, r.n, r.started, r.held.map((x: any) => x.id), r.held[0].why, row('two').state], [[], 0, 0, [], ['two'], l.blocked, 'queued']);
  assert.match(l.blocked, /helpers are used up/);
  assert.equal((await post('loop/queue', { id: 'two' })).when, null, 'and not tonight either, with the helper of an hour ago still counting');
  p.settings.set({ nightlyCap: 20 });
  assert.equal((await post('loop/queue', { id: 'two' })).when, 'tonight');
  // Of what was approved by itself, two at a time.
  const plan = p.loop.planOf(p.db.get('SELECT * FROM aims WHERE id = ?', aim.id));
  p.db.run("UPDATE ideas SET state = 'trying', queued_by = 'auto' WHERE id = 'one'");
  seed('a1', 'queued', { queued_by: 'auto', plan }), seed('a2', 'queued', { queued_by: 'auto', plan });
  assert.deepEqual((await get('loop')).next, ['two', 'a1']);
  assert.deepEqual((await post('loop/now')).started.map((x: any) => x.id), ['two', 'a1']);
});

test('F31: with one helper left what was approved goes first, and the last place is the Loop’s before it is anybody else’s', async (t) => {
  const run = async (cap: number, due: boolean, queued: string[]) => {
    const s = await shelf(t), { p, seed, work, launched, round, say } = s;
    await work();
    const now = Date.now() + (3 - localDay(Date.now(), p.settings.all().timeZone).hour) * 3_600_000;
    p.settings.set({ nightlyCap: cap, loop: true, nights: true, drafts: true, night: false, stranger: false, nightHour: 3 });
    if (due) seed('finished', 'shipped', { shipped_at: now - DAY, trial: done, tried_at: now - 2 * DAY });
    queued.forEach((x) => seed(x));
    mine(p);
    say.ideas = [];
    const tick = new Nightly(p);
    t.after(() => tick.stop());
    await tick.tick(now);
    await round();
    return launched().map((x: any) => (x.message.includes('finished is out now') ? 'Tell' : String(x.title).split(':')[0]!));
  };
  assert.deepEqual(await run(1, true, ['first']), ['Try'], 'one place');
  assert.deepEqual(await run(3, true, ['first']), ['Try', 'Sort what came in', 'Tell'], 'the draft of the night does not take the place the Loop still needs');
  assert.deepEqual(await run(3, false, ['first']), ['Try', 'Sort what came in', 'Look around']);
  const all = await run(9, true, ['first', 'second', 'third']);
  assert.deepEqual([all.filter((x: string) => x === 'Try').length, all.filter((x: string) => x === 'Tell').length, all.includes('Look around'), all.filter((x: string) => x !== 'Draft').length], [2, 1, false, 4], all.join(' | '));
});

// ---- G22: what is told ----
test('a week that is over and a post that is out are told once, as not confirmed, and a draft nobody posted is not a result', async (t) => {
  const { p, seed, post, facts, work, round, row } = await shelf(t);
  seed('week', 'found', { kind: 'habit', trial: JSON.stringify({ counted: 'followers' }) });
  await post('loop/keep', { id: 'week' });
  const end = Date.now() + 8 * DAY;
  p.loop.follow(end);
  assert.deepEqual([facts().length, facts()[0].level, /Nobody said yet whether it helped\.$/.test(facts()[0].statement)], [1, 'agent', true]);
  // The numbers are read a day late.
  const { from: a, until: b } = JSON.parse(row('week').trial);
  for (const [v, at] of [[100, a], [140, b + DAY]]) p.db.run("INSERT INTO measures(piece, name, value, at, source) VALUES(NULL, 'followers', ?, ?, 'Bot')", v, at);
  p.loop.follow(end + DAY);
  assert.deepEqual([facts().length, /from 100 to 140 followers/.test(facts()[0].statement)], [1, true]);
  await work();
  seed('words', 'found', { kind: 'words', format: 'post', look: 'x' });
  await post('loop/queue', { id: 'words' });
  await round();
  await post('loop/later', { id: 'words' });
  assert.equal(facts().length, 1, 'a draft is not a result');
  await post('loop/back', { id: 'words' });
  p.db.run("UPDATE pieces SET status = 'posted', posted_at = ? WHERE id = ?", Date.now(), row('words').piece);
  p.loop.follow();
  assert.deepEqual([row('words').state, facts().filter((f: any) => /^words, posted on .* Nobody said yet whether it helped\.$/.test(f.statement)).length], ['told', 1]);
  await post('loop/end', { id: 'words', worth: true });
  assert.deepEqual(facts().filter((f: any) => f.statement.startsWith('words')).map((f: any) => f.level), ['settled'], 'one line, and now it is the owner’s');
});

test('two agents that counted are two counts, and a verdict without numbers is none', async (t) => {
  const s = await shelf(t), { p, seed, facts, post, t3, row, round } = s;
  const say = async (id: string, end: string) => {
    seed(id);
    await post('loop/now');
    await round();
    await post('loop/keep', { id });
    const th = t3.threads.get(row(id).thread_id);
    t3.push(th, 'agent', `Square idea ${row(id).mark}: ${end}`);
    Object.assign(th, { status: 'completed', until: undefined });
    await p.hub.sync();
    await p.loop.recount();
    return facts().find((f: any) => f.statement.startsWith(id)).statement as string;
  };
  const both = await say('both', 'held up, before 81, after 42');
  assert.match(both, /A second agent counted again, and it held up\..*Before 74, after 31 seconds to fill in the form, counted by the agent that made it\. A second agent counted before 81, after 42\.$/);
  const none = await say('none', 'did not hold up');
  assert.ok(/The agent that built it says it did not hold up/.test(none) && !/second agent|counted again|twice/.test(none), none);
  assert.deepEqual([(await card(s, 'both')).again.counted, (await card(s, 'none')).again.counted], [true, false]);
  await post('loop/stop', { id: 'none', why: 'did not hold up' });
  assert.ok(!/counted again/.test(facts().find((f: any) => f.statement.startsWith('none')).statement));
});

test('F17, F36: a test that nobody answers is told as that when its days are over, and every step before leaves one line', async (t) => {
  const { p, seed, post, facts, round, row } = await shelf(t), says = (x: RegExp) => { const l = facts(); assert.equal(l.length, 1, JSON.stringify(l)); assert.match(l[0].statement, x); return l[0].level; };
  seed('speed');
  await post('loop/now');
  await round();
  assert.equal(says(/tested here .* An agent says it helped/), 'agent');
  await post('loop/no', { id: 'speed', why: 'Not now' });
  assert.equal(says(/The owner turned it down: Not now\./), 'settled');
  await post('loop/back', { id: 'speed' });
  assert.equal(says(/An agent says it helped/), 'agent');
  await post('loop/keep', { id: 'speed' }), await post('loop/shipped', { id: 'speed' }), await post('loop/quiet', { id: 'speed' });
  p.loop.follow(Date.now() + 15 * DAY);
  assert.equal(row('speed').state, 'done');
  assert.equal(says(/built here and out .* Nobody said whether it helped\. Before 74/), 'agent');
});

// ---- G23: a move that is refused ----
test('a move that is refused leaves the approval, its place and what was said before as they were', async (t) => {
  const s = await shelf(t), { p, aim, post, get, row, all, launched } = s;
  await read(s, [from(mine(p), { goal: aim.id })]);
  const id = all()[0].id, reach = p.loop.saveAim({ kind: 'reach', title: 'Be heard' });
  await post('loop/place', { what: 'idea', id, go: 'test', aim: aim.id });
  await post('loop/queue', { id });
  p.db.run("INSERT INTO moves(id, item, words, was, put, project, at) VALUES('m1', ?, 'Before', 'test', 'save', ?, 5)", `idea:${id}`, KEY);
  p.bank.updateProject(KEY, { shareable: false });
  const was = { ...row(id), rev: 0 }, n = launched().length;
  assert.equal((await post('loop/place', { what: 'idea', id, go: 'post', aim: reach.id })).status, 409);
  // Refused by the writer, after the move was made.
  p.bank.updateProject(KEY, { shareable: true });
  s.t3.wait = (x: string) => { if (launch(x)) throw new Error('writer refused'); };
  assert.match((await post('loop/place', { what: 'idea', id, go: 'post', aim: reach.id })).error, /writer refused/);
  assert.deepEqual([{ ...row(id), rev: 0 }, p.db.all('SELECT id, item FROM moves').map((x: any) => x.id), (await get('loop')).next, launched().length], [was, ['m1'], [id], n]);
});

test('a draft that was refused gives back its own finding and not the one that was saved meanwhile', async (t) => {
  const s = await shelf(t), { p, aim, post, get, facts, t3 } = s, ref = mine(p);
  await read(s, [], [learned(ref, { goal: aim.id }), learned(ref, { goal: aim.id, says: 'A second claim.' })]);
  const [a, b] = (await get('loop')).news;
  t3.wait = async (n: string) => { if (launch(n)) { await post('loop/remember', { id: b.lid, n: b.n }); throw new Error('writer refused'); } };
  assert.match((await post('loop/place', { what: 'finding', id: a.lid, n: a.n, go: 'post' })).error, /writer refused/);
  assert.deepEqual([(await get('loop')).news.map((x: any) => x.says), facts().length, (await get('loop')).moves], [[a.says], 1, []]);
});

test('a post with one checked quote behind it is written, whatever way it came', async (t) => {
  const s = await shelf(t, { kind: 'reach' }), { p, aim, post, all, launched } = s;
  await read(s, [from(mine(p, QUOTE, X), { goal: aim.id, kind: 'words', format: 'post', counted: 'none' })]);
  assert.equal((await post('loop/queue', { id: all()[0].id })).state, 'trying');
  const m = launched().at(-1).message as string;
  assert.ok(m.includes(QUOTE) && m.includes('said-by="somebody else, in public"'));
});

test('F8, F29: a draft is not changed by a writer once its project is closed', async (t) => {
  const { p, seed, post, launched, round, row } = await shelf(t);
  seed('launch', 'shipped', { shipped_at: Date.now(), trial: done });
  await post('loop/tell', { id: 'launch' });
  await round();
  p.bank.updateProject(KEY, { shareable: false });
  const n = launched().length;
  assert.match((await post('share/revise', { id: row('launch').piece, change: 'Shorter' })).error, /closed to drafts/);
  assert.equal(launched().length, n);
});

// ---- G25: what the owner picked ----
test('F30: only the owner’s own yes counts for a source, and it goes when they take it back', async (t) => {
  const s = await shelf(t, { ask: false }), { p, aim, post, all, launched, get } = s, picked = () => p.loop.sources().map((x: any) => [x.picked, x.no, x.open]);
  await read(s, [from(mine(p, QUOTE, X), { goal: aim.id })]);
  const id = all()[0].id;
  assert.deepEqual([all()[0].state, picked()], ['ready', [[0, 0, 1]]]);
  await post('loop/later', { id }), await post('loop/back', { id });
  assert.deepEqual(picked(), [[0, 0, 1]], '"Not now" and back is no answer');
  mine(p, 'Something new.');
  s.say.ideas = [];
  p.db.run("UPDATE ideas SET state = 'queued', queued_by = 'auto'");
  await p.loop.sort();
  assert.match(launched().at(-1).message, /Ask for four fields: on its way to be tested, because its goal needs no asking\. The owner has not said anything about it/);
  await s.round();
  p.db.run("UPDATE ideas SET state = 'found', queued_by = NULL");
  await post('loop/queue', { id });
  assert.deepEqual(picked(), [[1, 0, 0]]);
  await post('loop/later', { id }), await post('loop/back', { id });
  assert.deepEqual(picked(), [[1, 0, 0]], 'it was a yes, and "Not now" does not take it back');
  await post('loop/queue', { id }), await post('loop/unqueue', { id });
  assert.deepEqual(picked(), [[0, 0, 1]]);
  void get;
});

test('one save or one skip is told to the next sort, as one', async (t) => {
  const s = await shelf(t), { p, aim, post, get, launched } = s, a = mine(p, `${QUOTE} One.`, X), b = mine(p, `${QUOTE} Two.`, X.replace('ana', 'ben').replace('95', '96'));
  await read(s, [], [learned(a, { goal: aim.id, says: 'The first claim.' }), learned(b, { goal: aim.id, says: 'The second claim.' })]);
  for (const f of (await get('loop')).news) await post(f.says.startsWith('The first') ? 'loop/remember' : 'loop/skip', { id: f.lid, n: f.n });
  mine(p, 'Something new.');
  await p.loop.sort();
  const m = launched().at(-1).message as string;
  for (const x of ['- The first claim. (the owner saved it)', '- The second claim. (the owner passed on it)', '- @example_ana: the owner picked 1', '- @example_ben: the owner passed on 1']) assert.ok(m.includes(x), x);
  assert.match(m, /Sources with too few answers to say more/);
});

// ---- Beside the groups: what an earlier test let through ----
test('F26: a request goes with the task that took it, and only with that one: free after Stop, taken after Back, one reply when it is out', async (t) => {
  const { p, machine, seed, post } = await shelf(t), h = p.hear.add({ kind: 'request', handle: 'example_sol', text: QUOTE }, 'You').id, at = () => { const x = p.db.get('SELECT status, thread_id, reply FROM heard WHERE id = ?', h)!; return [x.status, x.thread_id, !!x.reply]; };
  p.hear.underway([h], { machine, thread_id: 'mine' });
  seed('build', 'building', { machine, thread_id: 'mine', trial: done, tried_at: Date.now(), evidence: JSON.stringify([{ ref: `heard:${h}`, source: '@example_sol', quote: QUOTE, checked: 'found in their message' }]) });
  await post('loop/stop', { id: 'build', why: 'No' });
  assert.deepEqual(at(), ['new', null, false]);
  await post('loop/back', { id: 'build' });
  assert.deepEqual(at(), ['task', 'mine', false]);
  await post('loop/shipped', { id: 'build' });
  assert.deepEqual(at(), ['shipped', 'mine', true]);
});

test('F22: two ideas in one answer that rest on the same request are one', async (t) => {
  const s = await shelf(t), { p, aim, all } = s, ref = `heard:${p.hear.add({ kind: 'request', handle: 'example_sol', text: QUOTE }, 'You').id}`, more = { goal: aim.id, evidence: [{ ref, url: '', quote: QUOTE }] };
  await read(s, [from(ref, { ...more, title: 'Ask for four fields' }), from(ref, { ...more, title: 'Shorten the form to four' })]);
  assert.deepEqual(all().map((i: any) => i.title), ['Ask for four fields']);
});

test('F23: each step leaves one line, also when an older one is brought back in TensorBank in between', async (t) => {
  const { p, seed, facts, post } = await shelf(t), one = (x: RegExp, level: string) => { const l = facts(); assert.equal(l.length, 1, JSON.stringify(l)); assert.match(l[0].statement, x); assert.equal(l[0].level, level); };
  seed('decline', 'ready', { trial: done, tried_at: Date.now() });
  await post('loop/no', { id: 'decline', why: 'Too big' });
  one(/turned it down: Too big/, 'settled');
  const said = p.db.get("SELECT id FROM bank_facts WHERE status = 'current' AND kind = 'lesson'")!.id;
  await post('loop/back', { id: 'decline' });
  one(/An agent says it helped/, 'agent');
  // The line from before is brought back there, by hand. The next answer replaces both.
  p.bank.undo(p.db.get("SELECT id FROM bank_changes WHERE kind = 'retire' AND undone = 0 AND (fact = ? OR prev = ?) ORDER BY rowid DESC", said, said)!.id);
  assert.equal(facts().length, 2);
  await post('loop/no', { id: 'decline', why: 'Not for me' });
  one(/turned it down: Not for me/, 'settled');
});

test('F31: what T3 Code refused in a night has had its place, so a fifth agent waits for the next one', async (t) => {
  const s = await shelf(t, { ask: false }), { p, seed, t3, aim, launched, round, row, all, say } = s, now = Date.now(), tool = t3.tool.bind(t3);
  p.settings.set({ loop: true, nights: false });
  seed('no 1'), seed('no 2');
  Object.assign(say, { rest: [], ideas: ['first', 'second'].map((x) => from(mine(p, `${QUOTE} The ${x} note.`), { goal: aim.id, title: `The ${x} of the sort`, what: `Does ${x}.` })) });
  t3.tool = (n: string, a: any) => { const r = tool(n, a); if (launch(n) && a.title.startsWith('Try: no')) throw new Error('No.'); return r; };
  await p.loop.night(() => undefined, now);
  await round();
  assert.deepEqual(launched().map((x: any) => x.title.replace(/( \(|: 2).*/, '')), ['Try: no 1', 'Try: no 2', 'Sort what came in', 'Try: The first of the sort']);
  const late = all().find((i: any) => i.title === 'The second of the sort');
  assert.deepEqual([late.state, row('no 1').state], ['queued', 'queued'], 'and nothing is lost');
});
