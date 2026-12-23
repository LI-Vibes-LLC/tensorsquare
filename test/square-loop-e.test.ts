// The Loop as one careful person uses it for months: words that were forgotten and come back in other company, projects that change places, answers that break off,
// one thing that arrives by three doors, tests that are repeated elsewhere. One test for each way it once went wrong. Made-up data only, and nothing here leaves this computer.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { keyPath, restoreBackup, runBackup } from '../src/backup.ts';
import { FakeT3 } from '../src/demo/fake-t3.ts';
import { build } from '../src/main.ts';
import { recalled, scrub } from '../src/square/scrub.ts';
import { done, from, learned, mine, never, QUOTE, second, shelf, trial } from './loop-parts.ts';
import { DAY, KEY } from './square-parts.ts';
import { T3Error, wire } from '../src/t3client.ts';

const SECRET = 'Our customer Alder Valley will cancel everything next March.', INSIDE = `Message from Tuesday: ${SECRET} More soon.`, POST = 'https://x.com/example_ana/status/1800000000000000091', GARDEN = 'github.com/example/garden';
/** The owner had a sentence forgotten a while ago. */
const forgotten = async (s: any, text = SECRET) => { const e = s.p.bank.addEvidence({ project: 'general', source: 'note', role: 'owner', author: 'You', text }); await s.post('bank/forget', { evidence: e.id }); };
const read = async (s: any, ideas: object[] = [], findings: object[] = [], rest: object[] = []) => { Object.assign(s.say, { ideas, findings, rest }); await s.p.loop.sort(); await s.round(); };
const card = (s: any, id: string) => s.get(`idea?id=${encodeURIComponent(id)}`);
const issue = (p: any, title: string, n = 25, state = 'open') => p.db.run(`INSERT INTO gh_items(repo, n, kind, title, who, mine, state, comments, reactions, created_at, updated_at) VALUES('example/shop', ?, 'issue', ?, 'example_mika', 0, ?, 5, 0, 1, 1) ON CONFLICT(repo, n) DO UPDATE SET title = excluded.title, state = excluded.state`, n, title, state);
/** T3 Code gives the place of the shop to another project. */
const swap = async ({ p, t3 }: any, key = 'example.com/other', title = 'Other') => { t3.projects[0].repositoryIdentity.canonicalKey = key; t3.projects[0].title = title; p.hub.projectsAt = 0; await p.hub.sync(); };
const garden = (s: any) => { second(s.p, s.t3, s.machine, 'garden'); s.p.bank.ensureProject({ key: GARDEN, name: 'Garden' }); };
/** The answer to a start begins, and breaks off. T3 Code did what it was asked. */
function breaks(t: any): () => void {
  const { send } = wire;
  let bad = true;
  t.after(() => void (wire.send = send));
  wire.send = async (u, o, ms, lookup) => {
    const r = await send(u, o, ms, lookup);
    if (!bad || !u.endsWith('/mcp') || JSON.parse(o.body).params?.name !== 't3_thread_launch') return r;
    throw new T3Error('offline', 'T3 Code broke off its answer.', true);
  };
  return () => void (bad = false);
}
/** Nothing that is to be started ever gets there. */
function deaf(t: any): () => void {
  const { send } = wire;
  let bad = true;
  t.after(() => void (wire.send = send));
  wire.send = async (u, o, ms, lookup) => (bad && u.endsWith('/mcp') && JSON.parse(o.body).params?.name === 't3_thread_launch' ? Promise.reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })) : send(u, o, ms, lookup));
  return () => void (bad = false);
}

// ---- H1, H11: what is forgotten ----
test('H1: forgotten words do not come in again inside other words, whichever door they take', async (t) => {
  const s = await shelf(t), { p, post, machine, aim, get } = s;
  await forgotten(s);
  assert.equal(p.loop.bring({ text: INSIDE }, 'Bot').lost, true);
  assert.equal((await post('loop/bring', { text: `He wrote: “${SECRET.slice(0, -1)}”, and that was it.`, one: true })).status, 409);
  const bare = p.loop.bring({ url: POST }, 'You').id;
  assert.equal((await post('loop/fill', { id: bare, text: INSIDE })).status, 409);
  const heard = p.hear.add({ kind: 'request', handle: 'example_sol', text: INSIDE }, 'You').id;
  p.db.run("UPDATE aims SET repo = 'example/shop' WHERE id = ?", aim.id);
  issue(p, INSIDE);
  p.loop.gather();
  assert.deepEqual([p.db.all("SELECT 1 x FROM finds WHERE text != ''").length, (await get('loop')).waits], [0, []], 'nothing came in, and nothing is said to wait');
  assert.equal((await post('loop/heard', { id: heard, machine, t3Project: 'p1' })).status, 409);
  assert.equal(p.loop.bring({ text: 'Our customer Birch Valley will renew everything next March.' }, 'Bot').isNew, true, 'other words are other words');
});
test('H1: nor in anything an agent hands back, down to its own notes about its work', async (t) => {
  const s = await shelf(t), { p, say, t3, aim, get, post, row, seed, round } = s;
  await forgotten(s);
  const a = mine(p), b = mine(p, 'New cards for the shop.');
  // An idea that fits no goal is named in the diary. Not with these words.
  p.loop.saveAim({ kind: 'build', title: 'A second goal', machine: s.machine, t3Project: 'p1' });
  t3.reply = (x: any) => (/^Sort/.test(x.title) ? { ideas: [from(a, { goal: aim.id, title: SECRET, kind: 'words' })], findings: [], rest: [{ ref: b, why: INSIDE.slice(0, 150) }], looked: INSIDE, skipped: INSIDE } : say.trial);
  await p.loop.sort();
  await round();
  const l = await get('loop');
  assert.equal(JSON.stringify([l, p.db.all('SELECT * FROM looks'), p.db.all('SELECT * FROM finds'), p.db.all('SELECT * FROM ideas')]).includes('Alder Valley'), false);
  assert.equal(l.none.find((f: any) => f.id === b).why, 'It leads to nothing for you');
  for (const field of ['summary', 'how', 'risk', 'unit']) {
    seed(field);
    say.trial = trial({ [field]: `Seen: ${SECRET}` });
    await post('loop/now');
    await round();
    assert.deepEqual([row(field).state, String(row(field).trial).includes('Alder')], ['found', false], field);
  }
});
test('H1: and right before something goes out it is looked through once more', async (t) => {
  const s = await shelf(t), { p, seed, post, launched } = s;
  await forgotten(s);
  // However they got there.
  seed('try', 'found', { what: INSIDE }), seed('keep', 'ready', { trial: JSON.stringify(trial({ summary: INSIDE })) }), seed('tell', 'shipped', { trial: JSON.stringify(trial({ summary: INSIDE })), shipped_at: Date.now() }), seed('quote', 'queued', { evidence: JSON.stringify([{ ref: '', url: null, source: 'You', quote: SECRET, checked: 'found in what was brought in' }]) });
  for (const [id, press] of [['try', 'try'], ['keep', 'keep'], ['tell', 'tell']]) assert.match((await post(`loop/${press}`, { id })).error, /words you asked to forget/, id);
  assert.match((await post('loop/now')).held[0].why, /words you asked to forget/);
  p.db.run("INSERT INTO finds(id, source, text, by, state, at, dedupe) VALUES('find_x', 'you', ?, 'You', 'new', 1, 'x')", INSIDE);
  mine(p);
  await p.loop.sort();
  assert.deepEqual([launched().length, JSON.stringify(launched()).includes('Alder Valley')], [1, false]);
});
test('H1: a long day of texts is looked through quickly, and the same ones only once', async (t) => {
  const s = await shelf(t), { p } = s, texts = (x: string) => Array.from({ length: 20 }, (_, n) => `${Array.from({ length: 65 }, (_, k) => x + k).join(' ')} ${n}.`), time = (x: string) => { const at = performance.now(); assert.equal(recalled(p, texts(x), ['general', KEY]), null); return performance.now() - at; };
  await forgotten(s);
  time('warm');
  assert.ok(Math.min(time('a'), time('b'), time('c')) < 120, 'a busy computer has four times as long as it needs');
  assert.ok(Math.min(time('a'), time('a')) < 15);
  assert.ok(recalled(p, [...texts('d'), INSIDE], ['general', KEY]));
});
test('H11: forgetting one note leaves what else came of the same reading, and gives the others back what they lost', async (t) => {
  const s = await shelf(t), { p, post, aim, get } = s, blue = 'Blue brushes sell well in seaside shops during holidays.';
  const ev = p.bank.addEvidence({ project: 'general', source: 'note', role: 'owner', author: 'You', text: SECRET })!;
  const one = mine(p, SECRET), two = mine(p, blue), three = mine(p), four = mine(p, 'Green paper is cheaper in the spring than in the autumn.');
  s.t3.reply = () => ({ rest: [], looked: `Read four notes. ${SECRET}`, skipped: 'Nothing.', ideas: [from(three, { goal: aim.id, title: 'Call them first', what: `Because ${SECRET}` })], findings: [learned(one, { goal: aim.id, says: 'They may cancel', quote: SECRET }), learned(two, { goal: aim.id, says: 'Blue brushes sell well', quote: blue }), learned(four, { goal: aim.id, says: `Paper is cheap, and ${SECRET}`, quote: 'Green paper is cheaper' })] });
  await p.loop.sort();
  await s.round();
  const was = p.db.get('SELECT * FROM looks')!, n = (await get('loop')).news.find((f: any) => f.says === 'Blue brushes sell well').n;
  assert.deepEqual([(await get('loop')).news.length, s.all().length], [3, 1]);
  await post('bank/forget', { evidence: ev.id });
  const state = () => [(p.loop.list().news as any[]).map((f) => [f.says, f.n]), s.all().length, Object.fromEntries(p.db.all('SELECT id, state FROM finds').map((f: any) => [f.id, f.state]))];
  assert.deepEqual(state(), [[['Blue brushes sell well', n]], 0, { [two]: 'used', [three]: 'new', [four]: 'new' }], 'it keeps its place, and what lost its only result is read once more');
  const l = p.db.get('SELECT * FROM looks')!;
  assert.deepEqual([JSON.stringify(l).includes('Alder'), l.note], [false, '']);
  // The same with the diary of a backup from before.
  p.db.run('UPDATE looks SET findings = ?, note = ?, skipped = ? WHERE id = ?', was.findings, was.note, was.skipped, was.id);
  scrub(p.db, p.files, p.bank);
  assert.deepEqual([JSON.stringify(p.db.all('SELECT * FROM looks')).includes('Alder'), (p.loop.list().news as any[]).map((f) => f.says)], [false, ['Blue brushes sell well']]);
  // It can still be answered, and the empty ones cannot.
  const f = p.loop.list().news[0];
  assert.equal((await post('loop/remember', { id: f.lid, n: f.n, seen: f.seen })).status, 200);
  assert.equal((await post('loop/skip', { id: f.lid, n: (n + 1) % 3, seen: 'x' })).status, 404);
});
test('H11: a finding that had become an idea has no answer again when that idea goes', async (t) => {
  const s = await shelf(t), { p, post, aim } = s, ev = p.bank.addEvidence({ project: 'general', source: 'note', role: 'owner', author: 'You', text: SECRET })!, ref = mine(p);
  await read(s, [from(ref, { goal: aim.id, what: `Because ${SECRET}` })], [learned(ref, { goal: aim.id })]);
  assert.equal(p.loop.list().news.length, 0);
  await post('bank/forget', { evidence: ev.id });
  assert.deepEqual([s.all().length, p.loop.list().news.length, p.db.get('SELECT state FROM finds')!.state], [0, 1, 'used']);
});

// ---- H2: whose it is ----
test('H2: a note of a project that is closed to drafts reaches no writer, whatever goal it was given to and wherever it is moved', async (t) => {
  const s = await shelf(t), { p, post, get, launched, aim, machine, round, all } = s;
  garden(s);
  await p.hub.sync();
  p.bank.updateProject(GARDEN, { shareable: true });
  const other = p.loop.saveAim({ kind: 'build', title: 'Other goal', machine, t3Project: 'p2' }), note = (n: number) => p.loop.bring({ text: `${SECRET} Number ${n}.`, aim: aim.id }, 'You').id, [a, b, c] = [note(1), note(2), note(3)];
  await read(s, [from(b, { goal: other.id, title: 'Write to them', evidence: [{ ref: b, quote: `${SECRET} Number 2.`, url: '' }] })], [learned(a, { goal: other.id, says: 'They may leave', quote: `${SECRET} Number 1.` }), learned(c, { goal: other.id, says: 'They may leave soon', quote: `${SECRET} Number 3.` })]);
  p.bank.updateProject(KEY, { shareable: false });
  const l = await get('loop'), sent = launched().length;
  for (const aimed of [undefined, other.id]) assert.match((await post('loop/place', { what: 'finding', go: 'post', id: l.news[0].lid, n: l.news[0].n, seen: l.news[0].seen, aim: aimed })).error, /“Shop” is closed to drafts/);
  assert.match((await post('loop/place', { what: 'idea', go: 'post', id: all()[0]!.id })).error, /“Shop” is closed to drafts/);
  assert.equal(launched().length, sent);
  // Open when it was written, closed when it is to be changed.
  p.bank.updateProject(KEY, { shareable: true });
  const r = await post('loop/place', { what: 'finding', go: 'post', id: l.news[1].lid, n: l.news[1].n, seen: l.news[1].seen });
  await round();
  const piece = p.db.get('SELECT id FROM pieces')!.id;
  assert.equal(r.state, 'trying');
  p.bank.updateProject(KEY, { shareable: false });
  await assert.rejects(p.share.revise(piece, 'Shorter.', p.share.get(piece).rev), /“Shop” is closed to drafts/);
  await assert.rejects(p.share.make('post', { angle: 'Say it.', from: { project: GARDEN, alone: true, mat: [{ ref: 'said-1', title: 'A note', text: 'Words.', homes: [KEY] }] } }), /“Shop” is closed to drafts/);
});

// ---- H3, H25: nobody knows whether it began ----
test('H3: an answer that breaks off in the middle is no answer: two ideas stay two tests, and one Keep is one task', async (t) => {
  const s = await shelf(t, { ask: false }), { p, t3, post, seed, aim, row } = s;
  t3.work = 999;
  for (const id of ['a', 'b']) seed(id, 'queued', { queued_by: 'auto', plan: (p.loop as any).planOf(p.db.get('SELECT * FROM aims WHERE id = ?', aim.id)) });
  seed('work', 'ready', { trial: done });
  const heal = breaks(t), first = await post('loop/now');
  assert.deepEqual(first.started.map((x: any) => [x.id, x.sure]), [['a', false], ['b', false]]);
  assert.match((await card(s, 'a')).stuck, /did not say whether it began/);
  const keep = await post('loop/keep', { id: 'work' });
  assert.deepEqual([keep.status, row('work').state, !!row('work').attempt], [503, 'ready', true]);
  heal();
  await p.hub.sync();
  assert.deepEqual([(await card(s, 'a')).stuck, row('work').state, row('work').attempt, !!row('work').thread_id], [null, 'building', null, true], 'T3 Code’s own list says what became of them');
  await post('loop/now');
  assert.deepEqual([...t3.threads.values()].map((x: any) => x.title.replace(/ \(.*/, '')).sort(), ['Try: a', 'Try: b', 'work']);
});
test('H3: while nobody knows whether a build began, nothing contradicts it. When it never did, that is known too', async (t) => {
  const s = await shelf(t), { p, t3, post, seed, row, facts } = s;
  seed('make', 'ready', { trial: done });
  t3.lose = (n: string) => n === 't3_thread_launch';
  assert.equal((await post('loop/keep', { id: 'make' })).status, 503);
  assert.match((await card(s, 'make')).stuck, /whether the build began/);
  for (const press of ['no', 'later']) assert.match((await post(`loop/${press}`, { id: 'make' })).error, /has not said yet whether the build began/, press);
  t3.lose = () => false;
  await p.hub.sync();
  assert.deepEqual([row('make').state, t3.threads.size, facts().some((f: any) => f.level === 'settled')], ['building', 1, false]);
  // This one never got there.
  seed('lost', 'ready', { trial: done });
  const heal = deaf(t);
  await post('loop/keep', { id: 'lost' });
  heal();
  await p.hub.sync();
  assert.equal((await post('loop/no', { id: 'lost' })).status, 409, 'too early to say');
  p.db.run("UPDATE ideas SET attempt_at = attempt_at - 130000 WHERE id = 'lost'");
  await p.hub.sync();
  assert.deepEqual([row('lost').attempt, row('lost').state, (await post('loop/no', { id: 'lost' })).status], [null, 'ready', 200]);
});
test('H3: a build that was found under another title is known by its mark, and one that was stopped meanwhile stays stopped', async (t) => {
  const s = await shelf(t), { p, t3, post, seed, row } = s;
  seed('make', 'ready', { trial: done });
  t3.work = 999;
  t3.lose = (n: string) => n === 't3_thread_launch';
  t3.wait = async (n: string, a: any) => { if (n === 't3_thread_launch' && !t3.threads.size) await post('loop/stop', { id: 'make', why: 'Not needed any more' }); };
  await post('loop/keep', { id: 'make' });
  t3.lose = () => false;
  assert.deepEqual([row('make').state, !!row('make').attempt], ['no', true]);
  [...t3.threads.values()][0]!.title = 'Renamed there';
  p.db.run("UPDATE ideas SET attempt_at = attempt_at - 130000 WHERE id = 'make'");
  [...t3.threads.values()][0]!.createdAt = new Date(Date.now()).toISOString();
  await p.hub.sync();
  assert.deepEqual([row('make').state, row('make').attempt, row('make').thread_id], ['no', null, [...t3.threads.keys()][0]]);
  await post('loop/back', { id: 'make' });
  assert.equal(row('make').state, 'building', 'and it is there when the owner takes the stop back');
});
test('H25: every press that starts something says whether T3 Code confirmed it', async (t) => {
  const s = await shelf(t), { p, post, seed, machine, row } = s, heal = deaf(t), heard = (text: string) => p.hear.add({ kind: 'request', handle: 'example_sol', text }, 'You').id;
  p.settings.set({ nightlyCap: 20 });
  p.db.run("UPDATE aims SET repo = 'example/shop'");
  p.db.run("INSERT INTO repos(id, created_at) VALUES('example/shop', 1)");
  issue(p, 'Let me pay by invoice');
  const all = async (n: string) => {
    seed(`t${n}`, 'found'), seed(`w${n}`, 'found', { kind: 'words', format: 'post', evidence: JSON.stringify([{ ref: '', url: null, source: 'You', quote: QUOTE, checked: 'found in what was brought in' }]) }), seed(`a${n}`, 'no', { trial: JSON.stringify(trial({ worked: 'no' })), tried_at: 1 });
    const out: any[] = [await post('loop/try', { id: `t${n}` }), await post('loop/queue', { id: `w${n}` }), await post('loop/again', { id: `a${n}` }), await post('loop/heard', { id: heard(`Please add number ${n}`), machine, t3Project: 'p1' })];
    if (n === '1') out.push(await post('loop/issue', { repo: 'example/shop', n: 25, machine, t3Project: 'p1' }));
    p.db.run("UPDATE ideas SET state = 'done' WHERE state IN ('trying','ready')"), p.db.run("UPDATE helpers SET status = 'failed'");
    return out.map((r) => [r.status, r.sure]);
  };
  assert.deepEqual(await all('1'), Array(5).fill([200, false]));
  heal();
  assert.deepEqual(await all('2'), Array(4).fill([200, true]));
  seed('k', 'ready', { trial: done });
  assert.equal((await post('loop/keep', { id: 'k' })).sure, true);
  void row;
});

// ---- H4, H28: a place that is another one now ----
test('H4: an old card does not start work in the project that took the place, and neither does the second question', async (t) => {
  const s = await shelf(t), { p, post, seed, launched, row } = s;
  seed('invoice', 'found');
  const old = await card(s, 'invoice');
  await swap(s);
  const now = await card(s, 'invoice');
  assert.deepEqual([old.shelf.name, now.shelf.name, now.elsewhere, old.seen === now.seen], ['Shop', 'Other', true, false], 'the card names the new one');
  assert.equal((await post('loop/try', { id: 'invoice', seen: old.seen })).status, 409);
  assert.equal(launched().length, 0);
  await post('loop/try', { id: 'invoice', seen: now.seen });
  assert.deepEqual([row('invoice').project, launched().length], ['example.com/other', 1]);
});
test('H4: a place that changes between the two questions stops the second one, for a test and for a build', async (t) => {
  for (const press of ['try', 'keep']) await t.test(press, async (t) => {
    const s = await shelf(t), { post, seed, launched, row, t3 } = s;
    seed('x', press === 'try' ? 'found' : 'ready', press === 'try' ? {} : { trial: done });
    const asked = never(t, () => swap(s));
    await post(`loop/${press}`, { id: 'x' });
    assert.deepEqual([asked(), t3.threads.size, launched().length, row('x').project], [1, 0, 0, KEY]);
  });
});
test('H28: a result from a place that is another project now can be tested again where the owner says, and needs a new yes there', async (t) => {
  const s = await shelf(t), { p, post, seed, machine, row, round, facts, launched } = s;
  garden(s);
  seed('trial', 'ready', { trial: done, tried_at: Date.now() });
  assert.match((await post('loop/again', { id: 'trial', machine, t3Project: 'p2' })).error, /did not help can be tried again/, 'not while its place is its own');
  await swap(s);
  assert.match((await post('loop/keep', { id: 'trial' })).error, /Choose where to test it again/);
  assert.match((await post('loop/again', { id: 'trial' })).error, /Say which project/);
  const sent = launched().length, r = await post('loop/again', { id: 'trial', machine, t3Project: 'p2' });
  assert.deepEqual([r.state, r.sure, launched().length, row('trial').project], ['trying', true, sent + 1, GARDEN]);
  await round();
  const c = await card(s, 'trial');
  assert.deepEqual([c.state, c.elsewhere, c.tries.length, c.tries[0].before], ['ready', false, 1, 74]);
  assert.deepEqual(facts().map((f: any) => f.project).sort(), [KEY, GARDEN].sort());
  void p;
});

// ---- H10, H31: what the owner settled ----
test('H10: a short ban stops what it forbids, and a word in common stops nothing', async (t) => {
  const s = await shelf(t, { ask: false }), { p, aim, tries, all, get, post, seed } = s;
  const near = (rule: string, title: string, what = '') => { const f = p.bank.settle({ project: KEY, kind: 'rule', subject: 'A rule', statement: rule }), i = { ...s.row('probe'), title, what, rules: JSON.stringify([f.id]) }, hit = (p.loop as any).clashes(i, true).length > 0; p.bank.retire(f.id, 'Only a probe.'); return hit; };
  seed('probe', 'later');
  for (const [rule, title, what] of [['Never add ads.', 'Add ads', 'Ads on the home page.'], ['No popups.', 'A popup for new people', 'It opens once.'], ['Do not use AI art.', 'AI art for the shop', 'Pictures are made by AI.'], ['We never send SMS.', 'Send an SMS', 'One when it ships.'], ['Don’t sell to Norway.', 'Sell in Norway', 'Open the shop there.'], ['Never remove checkout fields. We tried it.', 'Removing two checkout fields', 'Two go.']]) assert.equal(near(rule!, title!, what), true, rule);
  for (const [rule, title, what] of [['Don’t sell to Norway.', 'Sell gift cards', 'They don’t expire.'], ['Never add ads.', 'Add a search box', 'People find things.'], ['The form stays blue.', 'Load the pictures later', 'They come when they are seen.'], ['We ship on Fridays.', 'Shorter form', 'Four fields.']]) assert.equal(near(rule!, title!, what), false, rule);
  p.bank.settle({ project: KEY, kind: 'rule', subject: 'Ads', statement: 'Never add ads.' });
  await read(s, [from(mine(p), { goal: aim.id, title: 'Add ads', what: 'Add ads on the home page.' })]);
  assert.deepEqual([tries(), all().at(-1)!.state], [[], 'found']);
  // A yes counts for every rule that was shown, so every rule is.
  seed('Remove checkout fields', 'found', { what: 'Remove checkout fields from the payment form.' });
  for (let k = 0; k < 5; k++) p.bank.settle({ project: KEY, kind: 'rule', subject: `Checkout fields for zone ${k}`, statement: `Never remove checkout fields in zone ${k}.` });
  const c = await card(s, 'Remove checkout fields');
  assert.equal(new Set([c.before.text, ...c.before.more]).size, 5);
  assert.equal((await post('loop/queue', { id: c.id, seen: c.seen })).status, 200);
  assert.deepEqual(JSON.parse(s.row(c.id).knew).length, 5);
  void get;
});
test('H31: something settled for everything holds a test back only if it speaks of the same thing, and it is named', async (t) => {
  const s = await shelf(t, { ask: false }), { p, aim, post, tries, all } = s, settle = (project: string, statement: string) => p.bank.settle({ project, kind: 'decision', subject: statement, statement });
  p.settings.set({ nightlyCap: 1 });
  await read(s, [from(mine(p), { goal: aim.id })]);
  p.settings.set({ nightlyCap: 9 });
  settle('general', 'Buy coffee from Rose on Fridays.');
  assert.equal(p.loop.list().next.length, 1);
  settle('general', 'Every form is checked by Rose.');
  assert.match((await post('loop/now')).held[0].why, /so it asks you first: Every form is checked by Rose\./);
  assert.deepEqual([tries(), all()[0]!.state], [[], 'found']);
  p.settings.set({ nightlyCap: 1 });
  p.db.run('DELETE FROM ideas'), p.db.run('DELETE FROM helpers');
  await read(s, [from(mine(p, `${QUOTE} Once more.`), { goal: aim.id, title: 'Shorter page' })]);
  p.settings.set({ nightlyCap: 9 });
  settle(KEY, 'The shop closes at six.');
  assert.match((await post('loop/now')).held[0].why, /The shop closes at six\./, 'in its own project anything new may bear on it');
});

// ---- H12, H13, H26, H32: sources ----
test('H12: one post is one source by whichever door it comes, and one test of it begins by itself', async (t) => {
  const s = await shelf(t, { ask: false }), { p, aim, tries, all, post, machine, round, get } = s, ref = mine(p, QUOTE, POST);
  await read(s, [from(ref, { goal: aim.id }), from(ref, { goal: aim.id, title: 'Four questions instead of ten' })]);
  assert.deepEqual([tries(), all().map((i: any) => i.state)], [['Ask for four fields'], ['ready', 'found']]);
  assert.match(JSON.parse(all()[1]!.trial).note, /same source as “Ask for four fields”/);
  // Now somebody asks for it under Hear, in the same words, and in others.
  const ids = [QUOTE, 'Fewer questions, please.'].map((text) => p.hear.add({ kind: 'request', handle: 'example_ana', text, url: 'https://twitter.com/example_ana/status/1800000000000000091?s=20' }, 'You').id);
  p.loop.gather();
  assert.deepEqual([p.db.all('SELECT 1 x FROM finds').length, (await get('loop')).waits], [1, []]);
  assert.ok(ids.every((id) => p.loop.refs().get(`heard:${id}`)?.id === all()[0]!.id), 'Hear shows it as on its way');
  for (const id of ids) assert.equal((await post('loop/heard', { id, machine, t3Project: 'p1' })).status, 409);
  assert.equal(tries().length, 1);
  await post('loop/keep', { id: all()[0]!.id });
  await round();
  assert.ok(p.db.all('SELECT status FROM heard').every((h: any) => h.status !== 'new'), 'and whoever asked belongs to what is being built');
});
test('H12: the same post as a bookmark and as a request in one reading, in different words, is one idea that knows who asked', async (t) => {
  const s = await shelf(t, { ask: false }), { p, aim, tries, all, get } = s, ref = mine(p, QUOTE, POST), text = 'Fewer questions mean more people get to the end.', heard = `heard:${p.hear.add({ kind: 'request', handle: 'example_ana', text, url: POST }, 'You').id}`;
  await read(s, [from(ref, { goal: aim.id }), from(heard, { goal: aim.id, title: 'Shorter checkout', evidence: [{ ref: heard, quote: text, url: '' }] })]);
  assert.deepEqual([tries(), all().length], [['Ask for four fields'], 1]);
  assert.equal(p.loop.refs().get(heard)?.id, all()[0]!.id);
  assert.equal('also' in (await get('loop')).ideas[0].evidence[0], false, 'that is nothing for the screen');
});
test('H13: right before a test that nobody pressed for, its sources are read again as they are now', async (t) => {
  const s = await shelf(t, { ask: false }), { p, aim, tries, all, post } = s;
  p.db.run("UPDATE aims SET repo = 'example/shop'");
  issue(p, QUOTE);
  p.settings.set({ nightlyCap: 1 });
  await read(s, [from('issue:example/shop#25', { goal: aim.id })]);
  p.settings.set({ nightlyCap: 9 });
  assert.equal(all()[0]!.state, 'queued');
  issue(p, 'Wrong request, please keep all fields');
  assert.match((await post('loop/now')).held[0].why, /says something else now: Wrong request, please keep all fields/);
  assert.deepEqual([tries(), all()[0]!.state], [[], 'found']);
  // The owner says yes to that, with it on the screen. Then it changes once more.
  await post('loop/queue', { id: all()[0]!.id });
  assert.equal(p.loop.list().next.length, 1);
  issue(p, 'And now a third thing');
  assert.match(p.loop.list().ideas[0].holds, /a third thing/);
  await post('loop/queue', { id: all()[0]!.id });
  await post('loop/now');
  assert.equal(tries().length, 1);
});
test('H13: a test that begins by itself has words for every one of its sources, and all of them are still here', async (t) => {
  const s = await shelf(t, { ask: false }), { p, aim, tries, all, post } = s, a = mine(p), b = mine(p, 'This note is about something else.');
  await read(s, [from(a, { goal: aim.id, evidence: [{ ref: a, quote: QUOTE, url: '' }, { ref: b, quote: '', url: '' }] })]);
  assert.deepEqual([tries(), JSON.parse(all()[0]!.trial).note], [[], 'One of its sources could not be checked, so it asks you first.']);
  // One that nobody brought in is left out, and then the idea does not rest on what it says.
  const c = mine(p, `${QUOTE} Third.`);
  await read(s, [from(c, { goal: aim.id, title: 'Third', evidence: [{ ref: c, quote: QUOTE, url: '' }, { ref: 'find_nowhere', quote: 'Everybody does it.', url: '' }] })]);
  assert.deepEqual([tries(), all().at(-1)!.state], [[], 'found']);
  p.settings.set({ nightlyCap: 3 });
  await read(s, [from(mine(p, `${QUOTE} Twice.`), { goal: aim.id, title: 'Second' })]);
  p.settings.set({ nightlyCap: 9 });
  p.db.run("DELETE FROM finds WHERE text LIKE '%Twice.'");
  assert.match((await post('loop/now')).held[0].why, /not here any more/);
});
test('H26: a broken suggestion takes neither its title nor its source from the next one', async (t) => {
  const s = await shelf(t), { p, aim, all } = s, a = mine(p), b = mine(p, `${QUOTE} More detail.`);
  for (const broken of [{ effort: '' }, { kind: 'song' }, { hopes: '' }]) {
    p.db.run('DELETE FROM ideas'), p.db.run("UPDATE finds SET state = 'new', reads = 0, why = NULL");
    await read(s, [from(a, { ...broken, goal: aim.id }), from(b, { goal: aim.id })]);
    assert.deepEqual([all().map((i: any) => i.title), p.db.all('SELECT id, state FROM finds ORDER BY rowid').map((f: any) => f.state)], [['Ask for four fields'], ['new', 'used']], JSON.stringify(broken));
  }
});
test('H32: a goal put to rest while an agent reads gets nothing new, and what it was from is read again', async (t) => {
  const s = await shelf(t, { ask: false }), { p, say, aim, round, all, tries, get } = s, ref = mine(p), other = p.loop.saveAim({ kind: 'saved', title: 'Another' });
  Object.assign(say, { ideas: [from(ref, { goal: aim.id })], rest: [] });
  await p.loop.sort();
  p.loop.activeAim(aim.id, false);
  await round();
  assert.deepEqual([all().length, tries(), { ...p.db.get('SELECT state, reads FROM finds') }], [0, [], { state: 'new', reads: 0 }]);
  assert.match((await get('loop')).looks[0].skipped, /for a goal that rests now/);
  void other;
});

// ---- H16: a backup from the middle of it ----
test('H16: tests that run while a backup is put back go on running, keep their places, and still bring their result', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-back-')), key = keyPath(dir), t3 = await new FakeT3().start(), machine = t3.environmentId;
  t3.work = 999;
  t3.reply = () => trial();
  t3.projects.push({ id: 'p1', title: 'Shop', workspaceRoot: '/home/example/shop', repositoryIdentity: { canonicalKey: KEY }, env: machine });
  let p: any = build(dir, { emit() {} } as any);
  try {
    p.secrets.set('t3', [{ id: machine, base: t3.base, token: t3.token, expiresAt: Date.now() + DAY }]);
    p.db.run("INSERT INTO machines(id, label, status, last_ok) VALUES(?, 'Laptop', 'ok', ?)", machine, Date.now());
    await p.hub.sync();
    const goal = (id?: string) => p.loop.saveAim({ id, kind: 'build', title: 'Faster checkout', auto: true, machine, t3Project: 'p1' }), a = goal();
    const add = (id: string, n: number) => p.db.run("INSERT INTO ideas(id, mark, aim, kind, title, what, why, effort, hopes, state, queued_by, queued_at, plan, created_at, since, ord, on_machine, on_project, project) VALUES(?, ?, ?, 'build', ?, 'x', 'x', 'small', 'x', 'queued', 'auto', ?, ?, ?, ?, ?, ?, 'p1', ?)", id, id.padEnd(8, '0'), a.id, id, Date.now(), p.loop.planOf(p.db.get('SELECT * FROM aims')), Date.now(), Date.now(), n, machine, KEY);
    add('first', 1);
    await p.loop.testNow();
    const b = await runBackup(p.db, dir, key);
    // This one is not in the backup at all.
    add('second', 2);
    await p.loop.testNow();
    p.db.close();
    await restoreBackup(b.file, dir, key);
    p = build(dir, { emit() {} } as any);
    await p.hub.sync();
    assert.deepEqual(p.db.all('SELECT id, state FROM ideas').map((i: any) => [i.id, i.state]), [['first', 'trying']]);
    goal(a.id);
    add('third', 3), add('fourth', 4);
    const r = await p.loop.testNow();
    assert.deepEqual([r.n, [...t3.threads.values()].filter((x: any) => x.status === 'running').length], [0, 2], 'two run already');
    for (const x of t3.threads.values()) (x as any).until = 1;
    await p.hub.sync();
    assert.equal(p.db.get("SELECT state FROM ideas WHERE id = 'first'").state, 'ready');
    assert.equal((await p.loop.testNow()).n, 2, 'and now there is room');
  } finally {
    t3.stop();
    p.hub.stop();
    p.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- H17 ----
test('H17: Test now starts what was on the screen and nothing in its place', async (t) => {
  const { seed, get, post, t3, tries, row, p } = await shelf(t);
  for (const id of ['A', 'B', 'C']) seed(id);
  const l = await get('loop');
  for (const change of [() => post('loop/unqueue', { id: 'B' }), () => p.db.run("UPDATE ideas SET what = 'Something else.' WHERE id = 'B'")]) {
    p.db.run("UPDATE ideas SET state = 'queued', queued_by = 'You', trial = NULL"), p.db.run('DELETE FROM helpers');
    const before = tries().length;
    t3.wait = async (n: string, a: any) => { if (n === 't3_thread_launch' && a.title.startsWith('Try: A')) await change(); };
    const r = await post('loop/now');
    assert.deepEqual([r.started.map((x: any) => x.id), r.held.map((x: any) => x.id), tries().length - before, row('C').state], [['A'], ['B'], 1, 'queued']);
    assert.match(r.held[0].why, /(taken out|changed) while the one before it was starting/);
  }
  assert.deepEqual(l.next, ['A', 'B']);
});

// ---- H22, H24: what was counted, and which answer is about which ----
test('H22: what was counted in one project stays with that project', async (t) => {
  const s = await shelf(t), { p, post, say, seed, facts, machine, round, row } = s;
  garden(s);
  seed('speed');
  say.trial = trial({ worked: 'no', before: 20, after: 30, summary: 'Slower.' });
  await post('loop/now');
  await round();
  await post('loop/back', { id: 'speed' });
  say.trial = trial({ before: 90, after: 45, summary: 'Quicker.' });
  await post('loop/try', { id: 'speed', machine, t3Project: 'p2' });
  await round();
  const by = () => Object.fromEntries(facts().map((f: any) => [f.project, f.statement]));
  assert.deepEqual(Object.keys(by()).sort(), [KEY, GARDEN].sort());
  assert.ok(/Before 20, after 30/.test(by()[KEY]) && !/90/.test(by()[KEY]) && /Before 90, after 45/.test(by()[GARDEN]) && !/20|Tested before/.test(by()[GARDEN].replace(/2026|20\d\d-/g, '')), JSON.stringify(by()));
  await post('loop/no', { id: 'speed', why: 'Too big' });
  assert.deepEqual(facts().map((f: any) => [f.project, f.level]).sort(), [[KEY, 'agent'], [GARDEN, 'settled']].sort(), 'the owner’s no is about the last one');
  assert.equal(row('speed').owed, null);
});
test('H22: every test made while saving was paused is told afterwards, however many there were', async (t) => {
  const s = await shelf(t), { p, post, say, seed, facts, round } = s;
  seed('repeat');
  p.bank.updateProject(KEY, { savingPaused: true });
  for (let n = 0; n < 6; n++) {
    say.trial = trial({ worked: 'no', before: 101 + n, after: 201 + n });
    assert.equal((await post(n ? 'loop/again' : 'loop/try', { id: 'repeat' })).status, 200);
    await round();
  }
  assert.equal(facts().length, 0);
  p.bank.updateProject(KEY, { savingPaused: false });
  p.loop.follow();
  const f = facts()[0]!;
  for (let n = 0; n < 6; n++) assert.ok(f.statement.includes(String(101 + n)) && f.statement.includes(String(201 + n)), `${n}: ${f.statement}`);
  // A long row of them still fits, and says what it leaves out.
  const tries = Array.from({ length: 200 }, (_, n) => ({ at: Date.now(), project: KEY, worked: 'no', before: 1000 + n, after: 5000 + n, unit: 'seconds' }));
  p.db.run('UPDATE ideas SET tries = ?', JSON.stringify(tries));
  (p.loop as any).record('repeat');
  assert.ok(facts()[0]!.statement.length <= 1000 && /\d+ more, 11\d\d to 51\d\d/.test(facts()[0]!.statement), facts()[0]!.statement);
});
test('H24: a card from before a second count does not say whether it helped', async (t) => {
  const s = await shelf(t), { p, t3, post, seed, row, facts } = s;
  seed('speed', 'ready', { trial: done });
  t3.work = 999;
  await post('loop/keep', { id: 'speed' });
  await post('loop/shipped', { id: 'speed' });
  const old = await card(s, 'speed'), th = t3.threads.get(row('speed').thread_id)!;
  t3.push(th, 'agent', `Square idea ${row('speed').mark}: did not hold up, before 10, after 90`);
  Object.assign(th, { status: 'completed', until: undefined });
  await p.hub.sync();
  await p.loop.recount();
  assert.equal((await post('loop/end', { id: 'speed', worth: true, seen: old.seen })).status, 409);
  assert.equal(facts().some((f: any) => f.level === 'settled'), false);
  assert.equal((await post('loop/end', { id: 'speed', worth: false })).status, 200);
});
test('H24: an Undo is about one answer, and an old page writes over nothing', async (t) => {
  const s = await shelf(t), { p, post, aim, get } = s, bare = p.loop.bring({ url: POST }, 'You').id;
  await read(s, [], [learned(mine(p), { goal: aim.id })]);
  const f = (await get('loop')).news[0], skip = (seen: string, on?: boolean) => post('loop/skip', { id: f.lid, n: f.n, seen, ...(on === false ? { on } : {}) });
  const one = await skip(f.seen), back = await skip(one.seen, false), two = await skip(back.seen);
  assert.equal((await skip(one.seen, false)).status, 409, 'that Undo was for the first one');
  assert.equal((await skip(two.seen, false)).status, 200);
  assert.equal((await post('loop/fill', { id: bare, text: 'What the post says.' })).status, 200);
  p.db.run("UPDATE finds SET state = 'none' WHERE id = ?", bare);
  assert.equal((await post('loop/fill', { id: bare, text: 'Something else from an old page.' })).status, 409);
  assert.deepEqual({ ...p.db.get('SELECT text, state FROM finds WHERE id = ?', bare) }, { text: 'What the post says.', state: 'none' });
});

// ---- H27, H30: a long time ----
test('H27: the long lists say how many there are, and give all of them when asked', async (t) => {
  const { p, get } = await shelf(t);
  p.db.tx(() => {
    for (let i = 0; i < 310; i++) p.loop.bring({ url: `https://x.com/example_ana/status/${1800000000000000000n + BigInt(i)}` }, 'You');
    for (let i = 0; i < 130; i++) p.db.run("UPDATE finds SET state = 'none', why = 'No.', read_at = ? WHERE id = ?", Date.now() - i * 3_600_000, mine(p, `A note about article ${i}.`));
    p.db.run("UPDATE finds SET read_at = ? WHERE text = 'A note about article 129.'", Date.now() - 20 * DAY);
  });
  const a = await get('loop'), b = await get('loop?finds=400&none=400');
  assert.deepEqual([a.finds.length, a.findsTotal, a.none.length, a.noneTotal], [300, 310, 100, 129]);
  assert.deepEqual([b.finds.length, b.none.length, b.ended.length], [310, 129, a.ended.length]);
});
test('H30: an answer given today counts for the next sort, however long ago the thing was read, and is not cut from the diary', async (t) => {
  const s = await shelf(t), { p, post, aim, get, launched, round } = s;
  await read(s, [], [learned(mine(p, QUOTE, POST), { goal: aim.id }), learned(mine(p, `${QUOTE} Two.`, 'https://x.com/example_sol/status/1800000000000000092'), { goal: aim.id, says: 'Another thing.', quote: QUOTE })]);
  p.db.run('UPDATE looks SET at = ?', Date.now() - 29 * DAY);
  for (let n = 0; n < 101; n++) p.db.run("INSERT INTO looks(id, at, goal) VALUES(?, ?, 'read')", `x${n}`, Date.now() - n * 20_000_000);
  const [a, b] = (await get('loop')).old;
  await post('loop/remember', { id: a.lid, n: a.n, seen: a.seen });
  await post('loop/skip', { id: b.lid, n: b.n, seen: b.seen });
  assert.deepEqual(p.loop.sources().map((x: any) => [x.picked, x.no]).sort(), [[0, 1], [1, 0]]);
  mine(p, 'Something new.');
  await p.loop.sort();
  const told = launched().at(-1).message;
  assert.ok(told.includes('@example_ana: the owner picked 1') && told.includes('@example_sol: the owner passed on 1') && told.includes('(the owner saved it)') && told.includes('(the owner passed on it)'));
  await round();
  assert.equal(p.loop.sources().length, 2, 'the answers stay when the diary is cut');
});

// ---- the end ----
test('what is under way when the app stops ends without a word, and any other fault is written down', async (t) => {
  const s = await shelf(t), said: string[] = [], was = console.error;
  t.after(() => void (console.error = was));
  console.error = (x: unknown) => void said.push(String(x));
  s.p.hub.aside(Promise.reject(new Error('a fault')));
  await new Promise((r) => setTimeout(r, 5));
  assert.match(said.join(), /In the background: .*a fault/);
  s.p.hub.stop();
  s.p.hub.aside(Promise.reject(new Error('database is not open')));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(said.length, 1);
});
