// The Loop where the outside world says no, or says nothing: an agent nobody could stop, an answer that got lost, a project that moved, a source that went private.
// One test for each way it once went wrong. Made-up data only, and nothing here leaves this computer.
import assert from 'node:assert/strict';
import test from 'node:test';
import { repair } from '../src/square/repair.ts';
import { recalled } from '../src/square/scrub.ts';
import { done, from, idea, learned, mine, never, QUOTE, second, shelf as square, trial } from './loop-parts.ts';
import { DAY, KEY, nap } from './square-parts.ts';

/** Some of these reach into what is private, to break it where it broke. */
const shelf = (t: any, o: any = {}): Promise<any> => square(t, o);
const SECRET = 'Our biggest client Harrowgate Mills is leaving us in March.';
const note = (p: any) => p.bank.addEvidence({ project: 'general', source: 'note', role: 'owner', author: 'You', text: SECRET });
const auto = (s: any, ...ids: string[]) => ids.forEach((id) => s.seed(id, 'queued', { queued_by: 'auto', plan: s.p.loop.planOf(s.p.db.get('SELECT * FROM aims WHERE id = ?', s.aim.id)) }));
const running = (t3: any) => [...t3.threads.values()].filter((x: any) => x.title.startsWith('Try:') && x.status === 'running').length;

test('an agent that takes too long and that nobody could stop still runs, still counts, and says so', async (t) => {
  const s = await shelf(t, { ask: false }), { t3, p, row, post, get } = s;
  t3.work = 999;
  auto(s, 'one', 'two', 'three', 'four');
  await p.loop.testNow();
  for (const h of t3.threads.values()) (h.until = Date.now() + 2 * DAY), t3.deny.set(h.threadId, 'denied');
  p.db.run('UPDATE helpers SET started_at = started_at - ?', 61 * 60_000);
  await p.hub.sync();
  assert.deepEqual([running(t3), row('one').state, row('two').state], [2, 'trying', 'trying']);
  assert.match((await get('idea?id=one')).stuck, /longer than 60 minutes, and T3 Code did not stop it/);
  await post('loop/now');
  assert.equal(running(t3), 2, 'nothing new takes a place that is not free');
  // It lets itself be stopped now.
  t3.deny.clear();
  await p.hub.sync();
  assert.deepEqual([running(t3), row('one').state], [0, 'found']);
  assert.match(JSON.parse(row('one').trial).error, /longer than 60 minutes, so it was stopped/);
});

test('an answer that got lost, and then a no, is still an answer that got lost: the same idea is not started twice', async (t) => {
  const s = await shelf(t, { ask: false }), { t3, p, row, post } = s;
  t3.work = 999;
  auto(s, 'one', 'two');
  t3.lose = (n: string) => n === 't3_thread_launch';
  t3.wait = (n: string, a: any) => { if (n === 't3_thread_launch' && t3.named.has(a.clientRequestId)) throw new Error('temporarily refused'); };
  await post('loop/now');
  assert.deepEqual([running(t3), row('one').state, row('two').state], [2, 'trying', 'trying']);
  t3.lose = () => false;
  t3.wait = () => undefined;
  await p.hub.sync();
  repair(p.db);
  await post('loop/now');
  assert.deepEqual([running(t3), row('one').state], [2, 'trying']);
  assert.equal(p.db.get("SELECT COUNT(*) n FROM helpers WHERE thread_id IS NOT NULL AND status = 'running'")!.n, 2, 'both were found in T3 Code by their names');
});

test('what was switched off or taken away between the two questions is not asked for again', async (t) => {
  const change: Record<string, (s: any, ev: string) => unknown> = {
    'its goal deleted': (s) => s.p.loop.dropAim(s.aim.id), 'its goal rests': (s) => s.p.loop.activeAim(s.aim.id, false), 'asks first now': (s) => s.p.db.run('UPDATE aims SET auto = 0'), 'the Loop off': (s) => s.p.settings.set({ loop: false }),
    'words forgotten': (s, ev) => s.post('bank/forget', { evidence: ev }), 'something settled': (s) => s.p.bank.settle({ project: KEY, kind: 'rule', subject: 'late', statement: 'Never do what late does.' }), 'nothing (as a check)': () => undefined,
  };
  for (const [what, go] of Object.entries(change)) {
    const s = await shelf(t, { ask: false }), { t3, p, row } = s, ev = note(p);
    p.settings.set({ loop: true });
    auto(s, 'late');
    // The first question never arrives. Then the reason goes, and the second question would be the one that starts it.
    const asked = never(t, () => go(s, ev.id));
    await p.loop.night(() => undefined).catch(() => undefined);
    const tried = [...t3.threads.values()].filter((x: any) => x.title.startsWith('Try:')).length;
    if (what.startsWith('nothing')) assert.deepEqual([asked() >= 2, tried], [true, 1], 'without a reason it is asked once more, under the same name');
    else assert.equal(tried, 0, what);
    assert.notEqual(row('late')?.state, 'queued', what);
  }
});

test('a goal that is deleted while its idea waits to be started takes the start along', async (t) => {
  const { p, machine, aim, row, seed, tries } = await shelf(t);
  p.settings.set({ loop: true });
  seed('orphan');
  p.hub.looked.delete(machine);
  const sync = p.hub.sync.bind(p.hub);
  p.hub.sync = async () => (p.loop.dropAim(aim.id), sync());
  await p.loop.night(() => undefined);
  assert.deepEqual([row('orphan').state, tries()], ['found', []]);
  assert.match(JSON.parse(row('orphan').trial).note, /Its goal is gone/);
  await p.loop.night(() => undefined);
  assert.deepEqual(tries(), []);
});

test('what T3 Code said no to keeps its place in the night, because nobody can be sure that nothing began', async (t) => {
  const { p, seed, t3, round, say } = await shelf(t, { ask: false });
  p.settings.set({ loop: true });
  seed('A'), seed('B');
  const x = mine(p);
  say.ideas = [from(x, { title: 'C' }), from(x, { title: 'D' })];
  const tool = t3.tool.bind(t3);
  t3.tool = (n: string, a: any) => { const out = tool(n, a); if (n === 't3_thread_launch' && /^Try: [AB] /.test(a.title)) throw new Error('No.'); return out; };
  await p.loop.night(() => undefined);
  await round();
  assert.ok(t3.threads.size <= 4, [...t3.threads.values()].map((h: any) => h.title).join(', '));
});

test('an idea that goes against a rule the agent had before it and did not name is not tested by itself, and the rule is shown', async (t) => {
  const { p, say, round, aim, tries, all, get } = await shelf(t, { ask: false });
  p.bank.settle({ project: KEY, kind: 'rule', subject: 'Checkout fields limit', statement: 'Never remove checkout fields.' });
  p.bank.settle({ project: KEY, kind: 'decision', subject: 'Form colours', statement: 'The form stays blue on every page of the shop.' });
  const ref = mine(p);
  say.ideas = [from(ref, { title: 'Remove checkout fields', goal: aim.id }), from(mine(p, `${QUOTE} Again.`), { title: 'Load the pictures later', what: 'Pictures come when they are seen.', goal: aim.id })];
  say.rest = [];
  await p.loop.sort();
  await round();
  assert.deepEqual(tries(), ['Load the pictures later']);
  const i = (await get('loop')).ideas.find((x: any) => x.title === 'Remove checkout fields');
  assert.deepEqual([i.state, i.before.text], ['found', 'Never remove checkout fields.']);
  assert.match(i.trial.note, /comes near something you settled/);
  assert.equal(all().length, 2);
});

test('a post about a result is not sent when the words are forgotten or the project is closed while it is put together', async (t) => {
  for (const action of ['forget', 'close']) {
    const { p, post, launched, seed } = await shelf(t);
    seed('private', 'no', { trial: JSON.stringify(trial({ summary: SECRET, worked: 'no' })) });
    const ev = note(p), mat = p.share.material.bind(p.share);
    let first = true;
    p.share.material = async (o: any) => {
      if (first) (first = false), action === 'close' ? p.bank.updateProject(KEY, { shareable: false }) : await post('bank/forget', { evidence: ev.id });
      return mat(o);
    };
    const r = await post('loop/tell', { id: 'private' });
    assert.ok(r.error, `${action}: ${JSON.stringify(r)}`);
    assert.deepEqual([launched().filter((x: any) => x.message.includes(SECRET)).length, p.db.all('SELECT * FROM pieces').length], [0, 0], action);
  }
});

test('what came up in a project that is closed to drafts is not posted about through another goal, or through none', async (t) => {
  const { p, post, round, aim, say, launched, get, all } = await shelf(t);
  const reach = p.loop.saveAim({ kind: 'reach', title: 'Be heard' }), ref = mine(p, SECRET);
  say.ideas = [from(ref, { goal: aim.id, title: 'Call them first', evidence: [{ ref, quote: SECRET, url: '' }] })];
  say.findings = [learned(ref, { says: 'This buyer will not renew the contract.', quote: 'Harrowgate Mills is leaving us in March.', goal: aim.id })];
  await p.loop.sort();
  await round();
  const f = (await get('loop')).news[0] ?? { lid: p.db.get('SELECT id FROM looks')!.id, n: 0 }, i = all()[0]!, n = launched().length;
  // Open when it was moved, closed when it is written.
  await post('loop/place', { id: i.id, what: 'idea', go: 'post', aim: reach.id, seen: (await get(`idea?id=${i.id}`)).seen });
  await round();
  p.bank.updateProject(KEY, { shareable: false });
  const sent = launched().length;
  const again = p.db.get('SELECT * FROM ideas WHERE id = ?', i.id)!;
  assert.deepEqual(JSON.parse(again.evidence)[0].homes, [KEY], 'it still says whose it is');
  p.db.run("UPDATE ideas SET state = 'found', piece = NULL WHERE id = ?", i.id);
  assert.match((await post('loop/queue', { id: i.id, seen: (await get(`idea?id=${i.id}`)).seen })).error, /closed to drafts/);
  for (const a of [reach.id, undefined]) if (!f.idea) assert.match((await post('loop/place', { id: f.lid, n: f.n, what: 'finding', go: 'post', aim: a })).error ?? '', /closed to drafts|in the Loop already/);
  assert.equal(launched().length, sent);
  assert.ok(n > 0);
});

test('forgotten words do not come back: not from Hear, not in a quote, not inside a sentence, and not from what the Loop saved', async (t) => {
  const { p, post, machine, launched, round, say, facts, aim, seed, row, get, all } = await shelf(t), ev = note(p), keys = p.bank.projects().map((x: any) => x.key as string);
  const heard = p.hear.add({ kind: 'request', handle: 'example_sol', text: SECRET }, 'You').id, ref = mine(p, SECRET);
  say.findings = [learned(ref, { says: 'This buyer will not renew.', quote: SECRET, goal: aim.id })];
  say.ideas = [];
  await p.loop.sort();
  await round();
  const f = (await get('loop')).news[0];
  await post('loop/remember', { id: f.lid, n: f.n });
  assert.equal(facts().length, 1);
  const ahead = await get(`forgets?evidence=${ev.id}`);
  assert.ok(ahead.other.includes('a report in TensorBank'), 'and the question before says so');
  seed('late');
  say.trial = trial({ summary: `Checked again: ${SECRET}` });
  await post('loop/now');
  await post('bank/forget', { evidence: ev.id });
  assert.deepEqual(facts(), [], 'the line the Loop saved held the same words');
  await round();
  assert.equal(JSON.stringify(row('late')).includes('Harrowgate'), false);
  const n = launched().length;
  assert.match((await post('loop/heard', { id: heard, machine, t3Project: 'p1' })).error, /asked to forget/);
  assert.equal(launched().length, n);
  // An agent that repeats them in a quote brings the idea, and not the quote.
  const good = mine(p), other = mine(p, 'A different note about the form.');
  say.findings = [];
  say.rest = [];
  say.ideas = [from(good, { goal: aim.id, evidence: [{ ref: good, quote: QUOTE, url: '' }, { ref: other, quote: SECRET, url: '' }] })];
  await p.loop.sort();
  await round();
  assert.ok(all().some((i: any) => i.title === 'Ask for four fields') && !JSON.stringify(all()).includes('Harrowgate'));
  assert.equal(recalled(p, 'We counted twice, and our biggest client Harrowgate Mills is leaving us in March. Then we stopped.', keys) !== null, true);
  assert.equal(recalled(p, 'Our biggest client is staying, and nobody is leaving us in March.', keys), null);
});

test('a project in T3 Code that is another one now: nothing starts there by itself, and a press is for the one that is there', async (t) => {
  const s = await shelf(t, { ask: false }), { p, t3, row, post, launched, get } = s;
  auto(s, 'old');
  s.seed('mine', 'queued');
  s.seed('ready', 'ready', { trial: done, tried_at: Date.now() });
  t3.projects[0].repositoryIdentity.canonicalKey = 'example.com/second';
  t3.projects[0].title = 'Second';
  p.hub.projectsAt = 0;
  await p.hub.sync();
  await post('loop/now');
  assert.deepEqual([row('old').state, row('mine').state, launched().length], ['found', 'found', 0]);
  assert.match(JSON.parse(row('mine').trial).note, /another project in that place/);
  assert.match((await post('loop/keep', { id: 'ready', seen: (await get('idea?id=ready')).seen })).error, /another project in the place/);
  await post('loop/queue', { id: 'mine', seen: (await get('idea?id=mine')).seen });
  await post('loop/now');
  assert.deepEqual([row('mine').project, row('mine').state, launched().length], ['example.com/second', 'trying', 1]);
});

test('one request becomes one idea, also when an agent makes two of it', async (t) => {
  const { p, say, round, aim, all, tries } = await shelf(t, { ask: false }), ref = `heard:${p.hear.add({ kind: 'request', handle: 'example_sol', text: QUOTE }, 'You').id}`;
  say.ideas = [from(ref, { title: 'Shorten checkout', goal: aim.id }), from(ref, { title: 'Trim checkout', goal: aim.id })];
  say.rest = [];
  await p.loop.sort();
  await round();
  assert.deepEqual([all().map((i: any) => i.title), tries()], [['Shorten checkout'], ['Shorten checkout']]);
});

test('one post on X that is a bookmark and a message under Hear is one thing', async (t) => {
  for (const first of ['bookmark', 'message']) {
    const { p } = await shelf(t), url = 'https://x.com/example_ana/status/1800000000000000091';
    const keep = () => p.loop.bring({ text: QUOTE, url }, 'You'), hear = () => (p.hear.add({ kind: 'mention', handle: 'example_ana', text: QUOTE, url }, 'You'), p.loop.gather());
    first === 'bookmark' ? (keep(), hear()) : (hear(), keep());
    const all = p.db.all('SELECT ref FROM finds');
    assert.deepEqual([all.length, /^heard:/.test(all[0]!.ref ?? '')], [1, true], first);
    p.loop.gather();
    assert.equal(p.db.all('SELECT 1 x FROM finds').length, 1, 'and it stays one');
  }
});

test('words that a bot adds to a link the owner kept are the bot’s words', async (t) => {
  const { p } = await shelf(t), url = 'https://example.com/forms';
  const { id } = p.loop.bring({ url }, 'You');
  p.loop.bring({ url, text: QUOTE }, 'Helper bot');
  assert.deepEqual({ ...p.db.get('SELECT mine, by, text FROM finds WHERE id = ?', id) }, { mine: 1, by: 'Helper bot', text: QUOTE });
  const other = p.loop.bring({ url: 'https://example.com/more' }, 'You').id;
  p.loop.fill(other, 'What I read there myself.');
  assert.deepEqual({ ...p.db.get('SELECT mine, by FROM finds WHERE id = ?', other) }, { mine: 1, by: 'You' });
});

test('one thing an agent got wrong does not spoil the rest of what it brought', async (t) => {
  const { p, say, round, aim, all, get } = await shelf(t), ref = mine(p);
  say.ideas = [from(ref, { goal: aim.id }), { ...from(ref, { goal: aim.id }), title: '' }];
  say.rest = [];
  await p.loop.sort();
  await round();
  const l = (await get('loop')).looks[0];
  assert.deepEqual([all().length, l.error], [1, null]);
  assert.match(l.skipped, /One thing it handed back could not be used/);
});

test('taking back a no never deletes what was counted, also while saving is paused, and an undo in TensorBank leaves one line', async (t) => {
  const { p, post, seed, facts, round, say, get } = await shelf(t);
  seed('failed');
  say.trial = trial({ worked: 'no', summary: 'The basket did not improve.' });
  await post('loop/now');
  await round();
  const [line] = facts();
  assert.match(line.statement, /It did not help.*Before 74, after 31/);
  p.bank.updateProject(KEY, { savingPaused: true });
  await post('loop/back', { id: 'failed', seen: (await get('idea?id=failed')).seen });
  assert.deepEqual([facts(), JSON.parse(p.db.get("SELECT tries FROM ideas WHERE id = 'failed'").tries)[0].after], [[line], 31]);
  p.bank.updateProject(KEY, { savingPaused: false });
  seed('mixed', 'ready', { trial: done, tried_at: Date.now() });
  await post('loop/no', { id: 'mixed', why: 'Too big' });
  await post('loop/back', { id: 'mixed' });
  const c = p.bank.changes(4).find((x: any) => x.kind === 'retire' && /turned it down/.test(x.summary));
  await post('bank/undo', { id: c.id });
  assert.deepEqual(facts().filter((f: any) => f.statement.startsWith('mixed')).map((f: any) => /turned it down/.test(f.statement)), [false]);
});

test('a goal that changed while the question was open is not where it goes, and a correction stays with its project', async (t) => {
  const { p, t3, machine, post, round, aim, say, launched, all, get } = await shelf(t);
  second(p, t3, machine, 'other');
  await p.hub.sync();
  const ref = mine(p);
  say.ideas = [from(ref, { goal: aim.id, title: 'Shop only sales tax workaround' })];
  say.findings = [learned(mine(p, 'Another note. ' + QUOTE), { goal: aim.id, quote: 'Another note.' })];
  say.rest = [];
  await p.loop.sort();
  await round();
  const l = await get('loop'), a = l.aims[0], f = l.news[0], i = all()[0]!;
  await post('loop/place', { id: i.id, what: 'idea', go: 'save', aim: aim.id, seen: (await get(`idea?id=${i.id}`)).seen });
  await post('loop/aim', { id: a.id, rev: a.rev, machine, t3Project: 'p2', kind: 'build', title: 'Second only' });
  assert.match((await post('loop/place', { id: f.lid, n: f.n, what: 'finding', go: 'test', aim: aim.id, aimRev: a.rev })).error, /goal was changed/);
  mine(p, 'New question about refunds');
  await p.loop.sort();
  assert.equal(launched().at(-1).message.includes('Shop only sales tax'), false, 'what the owner corrected in one project is not told in another');
});

test('a yes to a result counts for its source, also where the test needed no asking', async (t) => {
  const { p, seed, post, get } = await shelf(t), evidence = JSON.stringify([{ ref: '', url: null, source: '@example_ana', quote: QUOTE, checked: 'found in their message' }]);
  seed('kept', 'ready', { trial: done, tried_at: Date.now(), queued_by: 'auto', evidence });
  const of = () => p.loop.sources().map((x: any) => [x.name, x.picked, x.open]);
  assert.deepEqual(of(), [['@example_ana', 0, 1]]);
  await post('loop/keep', { id: 'kept', seen: (await get('idea?id=kept')).seen });
  assert.deepEqual(of(), [['@example_ana', 1, 0]]);
});
void nap, void idea;
