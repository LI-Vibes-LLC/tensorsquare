// A report about TensorSquare itself: nothing private in it, nobody but the owner reads or sends it, and nothing of it is kept. Made-up names and keys.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { ONLY_ME } from '../src/bank/bank.ts';
import { AREAS, INSTALLS, ISSUES, Report } from '../src/report.ts';
import { door } from './agents-parts.ts';
import { DAY, KEY, shop } from './square-parts.ts';

const root = path.resolve(import.meta.dirname, '..'), BY = { connection: 'c1', thread: 't1' };
const asked: [string, any][] = [], issues = (l: unknown[], status = 200) => async (url: string, o: any) => { asked.push([url, o.headers]); return new Response(JSON.stringify(l), { status }) as any; };
async function desk(t: TestContext, o: object = {}) {
  const x = await shop(t) as any, { p } = x;
  let changed = 0;
  const r = new Report({ db: p.db, bank: p.bank, settings: p.settings, version: '9.9.9', demo: false, install: () => 'service', beside: () => ['T3 Code: connected, may act'], machines: () => ['Dana’s Laptop', 'box.example-net.ts.net'], newer: () => null, guide: () => [], changed: () => changed++, get: issues([]), ...o } as any);
  return { ...x, p, r, changes: () => changed };
}
const whole = (d: any) => JSON.stringify(d.fields) + d.title + d.said + decodeURIComponent(d.url.replace(/\+/g, ' '));

test('The form it opens is the one that is there: the same fields, and the same words to choose from', () => {
  const form = fs.readFileSync(path.join(root, '.github/ISSUE_TEMPLATE/bug.yml'), 'utf8'), ids = [...form.matchAll(/^ {4}id: (\w+)\r?$/gm)].map((m) => m[1]);
  assert.deepEqual(ids, ['what', 'steps', 'install', 'version', 'area', 'logs']);
  for (const w of [...Object.values(AREAS), ...Object.values(INSTALLS)]) assert.ok(form.includes(`        - ${w}\n`) || form.includes(`        - ${w}\r\n`), w);
});

test('Everything the Square knows of its owner is taken out: names, places, people, and what was settled, also for the owner alone', async (t) => {
  const { r, p } = await desk(t), user = os.userInfo().username;
  p.settings.set({ ownerName: 'Dana Example', neverSay: 'Bluebird, Mr Smith' });
  p.bank.settle({ project: KEY, kind: 'decision', subject: 'Price', statement: 'Pro costs $29 a month.', value: '$29', exception: 'Not for schools', because: 'Nobody bought the cheap one' });
  p.bank.settle({ project: ONLY_ME, kind: 'decision', subject: 'Kappa-447', statement: 'CEO resigns.', value: '9 May' });
  p.bank.addEvidence({ project: ONLY_ME, source: 'note', author: 'You', role: 'owner', text: 'Investor withdrawal.\nIt is not told to anybody.' });
  p.bank.ensureProject({ key: 'example.com/acme/ox', name: 'OX' });
  p.connections.create({ name: 'Dana’s desk', kind: 'agent', projects: 'all' });
  p.db.run("INSERT INTO heard(id, kind, platform, handle, text, at, status, source, dedupe) VALUES('h1', 'reply', 'x', '@quietfox', 'Hello', 1, 'new', 'you', 'h1')");
  const text = `Dana Example pressed Go back on Dana’s Laptop. The Shop page of ${KEY} was empty, and ox too. CEO resigns, 9 May, Kappa-447. Investor withdrawal. Pro costs $29 a month, not for schools, because nobody bought the cheap one. Bluebird and quietfox know, on Dana’s desk.`;
  const d = await r.write({ what: text, steps: `1. Start it as ${user} on ${os.hostname()}.\n2. Press Go back.`, area: 'install', logs: `Error in ${os.homedir()}/work/acme/index.ts:12` }, null), all = whole(d);
  for (const x of ['Dana', 'Shop', KEY, /\box\b/i, 'CEO', '9 May', 'Kappa', 'Investor', '$29', 'schools', 'cheap', 'Bluebird', 'quietfox', 'acme', os.hostname()]) assert.ok(!(typeof x === 'string' ? all.includes(x) : x.test(all)), `${x} is still there: ${all.slice(0, 1500)}`);
  if (!/^(?:root|owner|user|admin|square|agents?)$/i.test(user)) assert.ok(!all.includes(user));
  for (const x of ['pressed Go back', 'index.ts:12', '[a project]', '[something you settled]', '[something only for you]', '[a person]', '2. Press Go back.']) assert.ok(all.includes(x), `${x} is gone: ${all.slice(0, 1500)}`);
  assert.ok(d.masked >= 14, String(d.masked));
  assert.deepEqual([d.fields.install, d.fields.version], [INSTALLS.service, '9.9.9']);
  assert.match(d.fields.logs, /^TensorSquare 9\.9\.9, Node /);
});

test('A name that is an everyday word of ours is left alone, unless the owner never says it', async (t) => {
  const { r, p } = await desk(t, { machines: () => ['T3 Code'] }), b = { what: 'TensorSquare does not answer beside T3 Code on Ubuntu.', steps: '1. Look.' };
  p.bank.ensureProject({ key: 'example.com/tensorsquare', name: 'TensorSquare' });
  let d = await r.write(b, null);
  assert.deepEqual([d.fields.what, d.masked], [b.what, 0]);
  // Projects are named after folders, and a decision can be one everyday word. The report has to go on saying something.
  for (const n of ['server', 'api', 'docs', 'data']) p.bank.ensureProject({ key: `example.com/${n}`, name: n });
  p.bank.settle({ project: KEY, kind: 'decision', subject: 'Database', statement: 'We store everything in SQLite.', value: 'SQLite' });
  p.settings.set({ ownerName: 'Will Turner' });
  const plain = 'The server does not answer. The docs say that the data folder is fine. GET http://127.0.0.1:7777/api/make 500. SQLite says the database is locked. It will not start.';
  assert.equal((await r.write({ what: plain, steps: '1.' }, null)).fields.what, plain);
  assert.equal((await r.write({ what: 'Will saw it, in /srv/will/x.js, and We store everything in SQLite.', steps: '1.' }, null)).fields.what, '[your name] saw it, in /…/x.js, and [something you settled].');
  p.settings.set({ neverSay: 'T3 Code' });
  d = await r.write(b, null);
  assert.equal(d.fields.what, 'TensorSquare does not answer beside [on your never-say list] on Ubuntu.');
});

test('The title is made of the clean text, so a cut leaves no half of a key or a sentence', async (t) => {
  const { r, p } = await desk(t);
  p.bank.settle({ project: KEY, kind: 'decision', subject: 'Buy', statement: 'Buy Zephyr Industries before the summer. Then tell nobody.' });
  let d = await r.write({ what: `${'It stops when it reads what stands here in the middle of a long line '.repeat(2).slice(0, 110)} ghp_${'A'.repeat(36)} and goes on.`, steps: '1.' }, null);
  assert.ok(!/ghp_|A{5}/.test(whole(d)), d.title);
  assert.ok([...d.title].length <= 120);
  d = await r.write({ what: 'Buy Zephyr Industries before the summer. Then tell nobody. It hangs.', steps: '1.' }, null);
  assert.ok(!/Zephy/.test(whole(d)), d.title);
});

test('The address holds what the owner read, sign for sign, and never more than GitHub takes', async (t) => {
  const { r, p } = await desk(t), d = await r.write({ what: 'It stops.', steps: '1. Press.\n2. Wait & see = nothing? &labels=x#title', area: 'screens', title: 'It stops' }, null), u = new URL(d.url);
  assert.equal(u.origin + u.pathname, 'https://github.com/LI-Vibes-LLC/tensorsquare/issues/new');
  assert.deepEqual(Object.fromEntries(u.searchParams), { template: 'bug.yml', title: 'It stops', ...d.fields });
  assert.equal(d.cut, false);
  p.settings.set({ neverSay: 'HR, list, say, never' });
  for (const o of [{ logs: 'ä line\n'.repeat(2000) }, { what: 'Wörter und Wörter. '.repeat(300), steps: '1. Ünd so.\n'.repeat(500) }, { what: '🙂🙃'.repeat(1400), steps: '🙂 '.repeat(1900), logs: '🙂'.repeat(9000), title: '🙂'.repeat(90) }, { title: 'HR '.repeat(66).trim(), what: 'HR '.repeat(1900) }, { what: '字'.repeat(5900), steps: '字'.repeat(5900) }]) {
    const long = await r.write({ what: 'It stops.', steps: '1. Press.', ...o }, null), q = Object.fromEntries(new URL(long.url).searchParams);
    assert.ok(long.url.length <= 7600, String(long.url.length));
    assert.equal(long.cut, true);
    assert.deepEqual(q, { template: 'bug.yml', title: long.title, ...long.fields });
    for (const x of [long.title, ...Object.values(long.fields)]) assert.ok((x as string).isWellFormed());
    assert.match(long.fields.logs, /^TensorSquare 9\.9\.9, Node /, 'what the program says of itself stays');
  }
});

test('Known problems first: the guide, a newer version, and titles from GitHub, asked for in words that say nothing', async (t) => {
  asked.length = 0;
  const l = [{ number: 7, title: 'Go back press gets \u202elost right after an update', state: 'open' }, { number: 8, title: 'Go back press gets lost', state: 'open', pull_request: {} }, { number: 9, title: 'Dark mode is too dark', state: 'closed' }, { number: 'x', title: 'odd' }, null];
  const { r } = await desk(t, { get: issues(l), newer: () => '9.9.10', guide: (q: string) => [{ title: 'Known', text: q }] });
  const d = await r.write({ what: 'My press on Go back got lost after the update.', steps: '1. Press.' }, null);
  assert.deepEqual(d.known.issues, [{ n: 7, title: 'Go back press gets lost right after an update', open: true, url: 'https://github.com/LI-Vibes-LLC/tensorsquare/issues/7' }]);
  assert.deepEqual([d.known.newer, d.known.looked, d.known.guide.length], ['9.9.10', true, 1]);
  assert.deepEqual(asked, [[ISSUES, { 'user-agent': 'TensorSquare', accept: 'application/vnd.github+json' }]]);
  // A second report a moment later asks nobody again.
  await r.write({ what: 'Another thing entirely.', steps: '1. Look.' }, null);
  assert.equal(asked.length, 1);
  // Without GitHub it goes on, and says so.
  for (const get of [async () => { throw new Error('off'); }, issues([], 403)]) assert.deepEqual((await (await desk(t, { get })).r.write({ what: 'It stops.', steps: '1.' }, null)).known, { newer: null, guide: [], issues: [], looked: false });
});

test('What the owner writes is never kept here. What an agent wrote waits for a day, and only the one that was read is dropped', async (t) => {
  const { r, changes } = await desk(t), b = { what: 'It stops.', steps: '1.' };
  await r.write(b, null);
  assert.deepEqual([r.read(), r.waits(), changes()], [null, null, 0]);
  const one = await r.write(b, BY);
  assert.equal(r.read().fields.what, 'It stops.');
  // The owner writes one meanwhile: the other goes on waiting. And another task cannot put its own in its place.
  await r.write({ ...b, what: 'Mine.' }, null);
  assert.equal(r.read().id, one.id);
  await assert.rejects(r.write(b, { connection: 'c2', thread: 't1' }), /waits for the owner already/);
  const two = await r.write({ ...b, what: 'It stops again.' }, BY);
  assert.throws(() => r.drop(one.id), /does not wait any more/);
  assert.equal(r.waits().id, two.id);
  r.drop(two.id);
  assert.equal(r.read(), null);
  await r.write(b, BY);
  r.read().at = Date.now() - DAY;
  assert.deepEqual([r.waits(), r.read()], [null, null]);
  await assert.rejects(r.write({ what: '', steps: '1.' }, null), /What happened/);
  await assert.rejects(r.write({ what: 'x', steps: '1.', area: 'moon' }, null), /Where/);
});

test('Something is forgotten while GitHub is asked: nothing of that report comes back', async (t) => {
  let go = () => {};
  const { r } = await desk(t, { get: async () => { await new Promise<void>((ok) => { go = ok; }); return new Response('[]') as any; } });
  const waits = r.write({ what: 'Failure on Cobalt client visit', steps: '1.' }, BY);
  r.forget();
  go();
  await assert.rejects(waits, /forgotten meanwhile/);
  assert.equal(r.read(), null);
});

test('Of two that one task writes at once the later one waits, and what is private is looked up again when the owner reads it', async (t) => {
  const go: (() => void)[] = [], { r, p } = await desk(t, { get: async () => { await new Promise<void>((ok) => { go.push(ok); }); return new Response('[]') as any; } });
  const first = r.write({ what: 'Earlier draft', steps: '1.' }, BY), second = r.write({ what: 'Later correction by Cinnabar', steps: '1.' }, BY);
  go[1]!();
  const two = await second;
  go[0]!();
  await assert.rejects(first, /later one was written/);
  assert.equal(r.read().fields.what, 'Later correction by Cinnabar');
  assert.equal(r.read().id, two.id, 'the same one, as long as nothing changed');
  p.settings.set({ neverSay: 'Cinnabar' });
  const now = r.read();
  assert.equal(now.fields.what, 'Later correction by [on your never-say list]');
  assert.ok(!now.url.includes('Cinnabar'));
  assert.notEqual(now.id, two.id, 'so a window with the old one cannot send it');
  assert.equal(r.waits().id, now.id);
});

test('An agent hears where its report waits, and nothing that hangs on what is private. No table, no list and no backup holds a word of it', async (t) => {
  const s = await door(t), { begin, get, post, p } = s, a = await begin('Look at the Square'), other = await begin('Another'), says = 'Purple elephants fill the screen when I press Go back right after an update.';
  p.bank.settle({ project: ONLY_ME, kind: 'decision', subject: 'Leaving', statement: 'The founder leaves in spring.' });
  const send = (what: string, who = a) => who.do('report/make', { what, steps: '1. Update.\n2. Press Go back.', area: 'install' }), plain = (x: string) => x.replace(/"read":"[^"]*"/, '');
  const r = await send(says);
  assert.ok(r.ok, r.text);
  assert.match(r.text, /#report/);
  assert.match(r.text, /Going back right after an update/);
  assert.match(r.text, /"sent":false/);
  assert.ok(!/issues\/new|masked|taken|Purple/.test(r.text), r.text);
  // A guess at what was settled for the owner alone looks like any other sentence.
  const guess = await send(says.replace('Purple elephants', 'The founder leaves in spring. Purple elephants')), miss = await send(says.replace('Purple elephants', 'The founder stays in winter. Purple elephants'));
  assert.equal(plain(guess.text), plain(miss.text));
  assert.match((await a.look('report')).text, /The owner reads it at #report/);
  assert.match((await a.do('report/drop', { id: 'x' })).text, /stays with the owner/);
  assert.match((await send('Mine is better.', other)).text, /waits for the owner already/);
  const { draft } = await get('report'), waits = (await get('make')).report;
  assert.equal(draft.fields.what, says.replace('Purple elephants', 'The founder stays in winter. Purple elephants'));
  assert.equal(waits.id, draft.id);
  for (const { name } of p.db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%fts%' AND name NOT LIKE 'sqlite_%'")) assert.ok(!JSON.stringify(p.db.all(`SELECT * FROM "${name}"`)).includes('elephants'), name);
  assert.ok(!JSON.stringify(await get('rights')).includes('elephants'));
  assert.equal((await fetch(`${s.base}/api/report`)).status, 401);
  assert.ok(!/newer/.test(r.text), 'what it may know of versions it looks up where that is allowed or not');
  await send(says);
  // Look only, ask me, nothing: it writes none, and what it wanted to say is written down nowhere.
  for (const level of ['look', 'ask', 'none']) {
    await s.rights({ areas: { settings: level } });
    const no = await send('Yellow giraffes.');
    assert.ok(!no.ok, level);
    assert.equal(JSON.stringify(p.db.all('SELECT * FROM agent_acts')).includes('giraffes'), false, level);
  }
  assert.equal((await get('report')).draft.fields.what, says);
  // Forgetting anything throws it away.
  const e = p.bank.addEvidence({ project: KEY, source: 'note', author: 'You', role: 'owner', text: 'Something small about the garden.' });
  assert.equal((await post('bank/forget', { evidence: e!.id })).status, 200);
  assert.deepEqual([(await get('report')).draft, (await get('make')).report], [null, null]);
  // The owner's own is answered, and kept nowhere.
  assert.equal((await post('report/make', { what: 'It stops.', steps: '1.' })).fields.what, 'It stops.');
  assert.equal((await get('report')).draft, null);
  assert.equal((await post('report/drop', { id: 'gone' })).status, 409);
});
