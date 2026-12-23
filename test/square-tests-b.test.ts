// What a fresh reader found in the model tests, each with the steps that showed it. Stand-ins only, made-up data.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { problems } from '../site-kit/shape.ts';
import { scrub } from '../src/square/scrub.ts';
import { bare } from '../src/square/tests.ts';
import { bench, ONE, TWO } from './model-parts.ts';
import { filesOf, png } from './site-parts.ts';
import { KEY, until } from './square-parts.ts';

const of = (x: any) => ({ id: x.id, rev: x.rev }), FILE = 'tests/a-page-with-buttons.json', main = (hub: any) => filesOf(hub, 'main') as any;

test('a machine that is gone does not hold up every other test, and its agent is stopped when it is back', async (t) => {
  const { t3, p, post, runs, draft, one, get } = await bench(t);
  let x = await draft();
  x = await post('tests/start', of(x));
  // Away: it says so, and one can begin anew without waiting for it.
  t3.wait = () => { throw new Error('gone'); };
  const calls = t3.tool;
  t3.tool = () => { throw new Error('no answer'); };
  p.hub.turns = async () => { throw new Error('no answer'); };
  await p.tests.step();
  assert.match((await one(x.id)).error, /T3 Code does not answer/);
  t3.tool = calls;
  t3.wait = () => undefined;
  delete p.hub.turns;
  t3.deny.set(runs()[0].threadId, 'forbidden');
  x = await post('tests/again', of(await one(x.id)));
  assert.deepEqual([x.status, x.state, runs()[0].status], [200, 'draft', 'running'], x.error);
  t3.deny.clear();
  await p.hub.sync();
  assert.equal(runs()[0].status, 'interrupted', 'told to stop as soon as somebody answers there');
  // Disconnected in the middle: it stops, says why, and others can start.
  x = await post('tests/start', of(x));
  const conns = p.secrets.get('t3'), row = p.db.get('SELECT * FROM machines');
  p.hub.disconnect(t3.environmentId);
  await p.tests.step();
  x = await one(x.id);
  assert.deepEqual([x.state, /not connected any more/.test(x.error)], ['stopped', true]);
  p.secrets.set('t3', conns);
  p.db.run(`INSERT INTO machines(id, label, status, last_ok) VALUES(?, 'Laptop', 'ok', ?)`, row!.id, Date.now());
  await p.hub.sync();
  x = await post('tests/resume', of(x));
  assert.deepEqual([x.status, x.state, runs().filter((r: any) => r.status === 'running').length], [200, 'running', 1], 'and it goes on where it was');
  void get;
});

test('a task that was deleted in T3 Code: the test can begin anew', async (t) => {
  const { t3, p, post, runs, draft, one } = await bench(t);
  let x = await draft();
  x = await post('tests/start', of(x));
  t3.threads.delete(runs()[0].threadId);
  await p.hub.sync();
  x = await one(x.id);
  assert.deepEqual([x.state, /does not know the task/.test(x.error)], ['stopped', true]);
  x = await post('tests/again', of(x));
  assert.deepEqual([x.status, x.state, x.error], [200, 'draft', null], x.error);
});

test('a press that was meant for the first one never ends the second', async (t) => {
  const { p, post, runs, draft, done, one } = await bench(t);
  let x = await draft();
  x = await post('tests/start', of(x));
  const first = x.runs.find((r: any) => r.state === 'runs').letter;
  await done(46);
  const r = await post('tests/end', { ...of(x), letter: first });
  assert.match(r.error, /is done already/);
  assert.equal(runs()[1].status, 'running');
  const second = first === 'A' ? 'B' : 'A';
  assert.equal((await post('tests/end', { ...of(await one(x.id)), letter: second })).status, 200);
  await p.hub.sync();
  assert.equal((await one(x.id)).runs.find((y: any) => y.letter === second).state, 'late');
});

test('begun anew after it was on the site: another test, so the old votes are not its votes', async (t) => {
  const { p, post, ready, up, go, item, one, site, vote, reply, done, words } = await bench(t);
  site.key = (await post('site/mailkey')).key;
  let x = await up(await ready());
  for (let i = 0; i < 5; i++) await vote(x.id, 'A');
  assert.match((await post('tests/again', of(await one(x.id)))).error, /Take it back first/);
  await go('back', x.id, 'back');
  const old = x.id;
  x = await post('tests/again', of(await one(old)));
  assert.deepEqual([x.status, x.id !== old, item(old), x.tries], [200, true, undefined, 2], x.error);
  x = await post('tests/start', of(x));
  await done(5);
  await done(6);
  await reply(/Describe a model test/, words());
  x = await one(x.id);
  for (const on of ['A', 'B']) x = await post('tests/show', { ...of(x), on, value: 'https://example.com/x', alt: 'It' });
  await up(x);
  await post('site/collect');
  assert.deepEqual((await one(x.id)).site.votes, { A: 0, B: 0, tie: 0 });
  void p;
});

test('what ended early, was helped, or took too long is said, and no rule on the page is untrue', async (t) => {
  const { t3, p, post, runs, ready, draft, done, one, reply, words, up, hub } = await bench(t);
  // One breaks off, the other one ran on while nobody could look at the clock.
  let x = await draft();
  x = await post('tests/start', of(x));
  await done(4, 'I had to stop here.', 'interrupted');
  await done(180);
  await reply(/Describe a model test/, words());
  x = await one(x.id);
  const broke = x.runs.find((r: any) => r.state === 'broke').letter, long = broke === 'A' ? 'B' : 'A';
  assert.deepEqual([...x.auto].sort(), [`${broke} ended before it was done, after 4 minutes.`, `${long} worked for 180 minutes. That is longer than the 60 minutes that were allowed.`].sort());
  for (const on of ['A', 'B']) x = await post('tests/show', { ...of(x), on, value: 'https://example.com/x', alt: 'It' });
  await up(x);
  assert.ok(!main(hub)[FILE].rules.some((r: string) => /minutes at most/.test(r)));
  // One asked something, and somebody answered: no page says that nobody helped.
  x = await draft({ title: 'Another page' });
  x = await post('tests/start', of(x));
  const a = runs().at(-1)!;
  t3.ask(a, [{ id: 'q', question: 'Which colour?', options: [] }]);
  await p.hub.sync();
  assert.equal((await one(x.id)).runs.find((r: any) => r.asked).waiting, true);
  t3.requests.clear();
  Object.assign(a, { status: 'running', waitingForInput: false });
  await p.hub.sync();
  assert.equal((await one(x.id)).runs.find((r: any) => r.asked).waiting, false, 'it works again');
  await done(3);
  await done(3);
  await reply(/Describe a model test/, words());
  x = await one(x.id);
  for (const on of ['A', 'B']) x = await post('tests/show', { ...of(x), on, value: 'https://example.com/x', alt: 'It' });
  await up(x);
  assert.ok(!main(hub)['tests/another-page.json'].rules.includes('No help from a person'));
  void ready;
});

test('a public repository shows who is who, so no blind test goes there, and other pages do', async (t) => {
  const { post, ready, hub, item, live, press } = await bench(t);
  const x = await ready();
  await post('tests/site', of(x));
  hub.before = (m: string, q: string) => (m === 'GET' && q === '/repos/example/site' ? Response.json({ full_name: 'Example/Site', default_branch: 'main', private: false }) : undefined);
  await press('send', x.id);
  await until(() => item(x.id).state === 'failed');
  assert.match(item(x.id).error, /repository of your site is public/);
  assert.equal([...hub.refs.keys()].some((r: string) => r.startsWith('square/')), false, 'not even a preview');
  assert.equal((await live('article')).state, 'live');
});

test('a vote whose names were shown never becomes a blind one again: not by taking it back, not by an old backup, not after GitHub said no', async (t) => {
  const { p, post, ready, up, go, hub, item, at, one, site, connect, press } = await bench(t);
  site.key = (await post('site/mailkey')).key;
  let x = await up(await ready());
  // GitHub refuses the reveal, and the owner drops that change: nobody knows the names, so it goes on as before.
  hub.before = (m: string, q: string) => (m === 'PATCH' && q.endsWith('/heads/main') ? new Response('{"message":"no"}', { status: 403 }) : undefined);
  await post('tests/reveal', of(await one(x.id)));
  await until(() => item(x.id).state === 'failed');
  assert.match((await post('tests/edit', { ...of(await one(x.id)), notes: 'x' })).error, /did not get through/);
  hub.before = () => undefined;
  assert.equal((await press('drop', x.id)).status, 200);
  assert.equal((await one(x.id)).page, 'open');
  // Now for real.
  const old = p.db.get('SELECT * FROM model_tests')!, oldItem = p.db.get('SELECT * FROM site_items')!;
  assert.equal((await post('tests/reveal', of(await one(x.id)))).status, 200);
  await at(x.id, 'live');
  x = await one(x.id);
  assert.equal(x.page, 'revealed');
  // A backup from before is put back. The site says how far it came.
  p.db.run('UPDATE model_tests SET page = ?, rev = ?', old.page, old.rev);
  p.db.run('UPDATE site_items SET up = ?, body = ?, rev = ?', oldItem.up, oldItem.body, oldItem.rev);
  assert.equal((await connect({ key: '' })).status, 200);
  assert.equal((await one(x.id)).page, 'revealed');
  assert.match((await post('tests/edit', { ...of(await one(x.id)), notes: 'x' })).error, /Everybody knows/);
  await go('back', x.id, 'back');
  assert.equal(main(hub)[FILE], undefined, 'the page goes, and no blind vote stands there');
  assert.deepEqual(problems(main(hub)), []);
});

test('a draft from an old backup starts agents of its own and never takes over old results', async (t) => {
  const { p, post, draft, runs, done, one } = await bench(t);
  let x = await draft();
  const old = p.db.get('SELECT * FROM model_tests')!;
  x = await post('tests/start', of(x));
  await done(5);
  await done(5);
  p.db.run(`UPDATE model_tests SET runs = ?, state = 'draft', rev = ?, words = '{}' WHERE id = ?`, old.runs, old.rev, x.id);
  x = await post('tests/start', { id: x.id, rev: old.rev });
  assert.deepEqual([x.status, x.state, runs().length], [200, 'running', 3], x.error);
  void one;
});

test('the last count is asked for in the moment the vote ends', async (t) => {
  const { post, ready, up, at, hub, site, vote, one } = await bench(t);
  site.key = (await post('site/mailkey')).key;
  const x = await up(await ready());
  await vote(x.id, 'A');
  await post('site/collect');
  await post('tests/reveal', of(await one(x.id)));
  await at(x.id, 'live');
  for (let i = 0; i < 3; i++) await vote(x.id, 'B');
  site.mail = () => new Error('no answer');
  assert.ok((await post('tests/close', of(await one(x.id)))).status >= 400);
  assert.equal(main(hub)[FILE].state, 'revealed');
  site.mail = null;
  assert.equal((await post('tests/close', of(await one(x.id)))).status, 200);
  await at(x.id, 'live');
  assert.deepEqual(main(hub)[FILE].votes, { A: 1, B: 3, tie: 0 });
});

test('forgotten words go from everything about a test, its agent is stopped, and who wished for it waits again', async (t) => {
  const { t3, p, post, draft, runs, get } = await bench(t), said = 'The ViridianHarbor launch moves to the second week of March.', ev = (text = said) => p.bank.addEvidence({ project: KEY, source: 'note', author: 'Owner', role: 'owner', text }) as any, more = 'The TangerineLedger prices rise thirty percent before next autumn.';
  p.hear.fromSite({ seq: 1, key: 'k1', kind: 'idea', at: new Date().toISOString().replace(/\.\d+/, ''), body: { kind: 'test', subject: 'A page', message: 'Please.' } } as any);
  const h = (await get('hear')).heard[0], a = ev();
  let x = await post('tests/make', { heard: h.id });
  x = await post('tests/edit', { ...of(x), prompt: `Build this. ${said}`, models: [ONE, TWO], machine: t3.environmentId, t3Project: 'p1' });
  x = await post('tests/start', of(x));
  assert.equal(runs()[0].status, 'running');
  await post('bank/forget', { evidence: a.id });
  await p.hub.sync();
  assert.deepEqual([p.db.all('SELECT * FROM model_tests').length, runs()[0].status, (await get('hear')).heard[0].status], [0, 'interrupted', 'new']);
  // Only what the owner vouched for holds them.
  const b = ev(more);
  x = await draft();
  p.db.run('UPDATE model_tests SET checked = ? WHERE id = ?', JSON.stringify([{ claim: more, ref: 'owner', quote: more, ok: true }]), x.id);
  const f = await post('bank/forget', { evidence: b.id });
  assert.equal(f.status, 200, f.error);
  scrub(p.db, p.files, p.bank);
  assert.equal(JSON.stringify(p.db.all('SELECT * FROM model_tests')).includes('TangerineLedger'), false);
});

test('described again: a page that waits for a yes gets the new words, and waits for a new preview', async (t) => {
  const { post, ready, go, item, reply, words, one } = await bench(t);
  let x = await ready();
  await post('tests/site', of(x));
  await go('send', x.id, 'preview');
  x = await post('tests/write', of(await one(x.id)));
  assert.equal(x.state, 'writing', x.error);
  await reply(/Describe a model test/, { ...words(), entries: words().entries.map((e: any) => ({ ...e, summary: `${e.letter} made a better page.` })) });
  assert.deepEqual([item(x.id).state, item(x.id).can.includes('publish')], ['draft', false]);
});

test('what T3 Code calls a model tells as much as its name', async (t) => {
  const { post, draft, ready, one, press, item } = await bench(t), big = { ...ONE, name: 'Big Al' };
  let x = await draft({ models: [big, TWO], title: 'Can alder-5-6 be beaten?' });
  assert.match((await post('tests/start', of(x))).error, /The name of the test names one/);
  await post('tests/bin', of(x));
  x = await ready({ models: [big, TWO] });
  x = await post('tests/show', { ...of(x), on: 'A', value: 'https://example.com/a', alt: 'Made by Alder 5.6' });
  assert.match(x.missing.join(' '), /What is shown names one of the two/);
  x = await post('tests/unshow', { ...of(x), n: x.media.length - 1 });
  assert.equal((await post('tests/site', of(x))).status, 200);
  await press('edit', x.id, { slug: 'alder-5-6-at-work' });
  assert.match((await press('send', x.id)).error, /names one of the two models.*also in its address/);
  void item;
  void one;
});

test('small things that were not true', async (t) => {
  const { t3, p, post, draft, runs, one, done, hub, connect, item, ready, up } = await bench(t);
  // No agent ever worked, so it is still the first try.
  let x = await draft();
  t3.tool = ((was) => (name: string, a: any) => { if (name === 't3_thread_launch' && /model test/.test(a.title) && x.no) throw new Error(JSON.stringify({ _tag: 'OrchestratorMcpFailure', code: 'invalid_request', message: 'Not now.' })); return was(name, a); })(t3.tool);
  x.no = true;
  let y = await post('tests/start', of(x));
  assert.equal(y.state, 'stopped');
  y = await post('tests/again', of(y));
  assert.deepEqual([y.tries, y.auto], [1, []]);
  x.no = false;
  // It came to its own end in the very moment it was told to stop.
  y = await post('tests/start', of(y));
  p.db.run(`UPDATE model_tests SET runs = json_set(runs, '$[0].stopping', json('true'), '$[1].stopping', json('true'))`);
  await done(5);
  assert.equal((await one(y.id)).runs.find((r: any) => r.minutes > 0).state, 'done');
  await post('tests/again', of(await one(y.id)));
  await p.hub.sync();
  assert.ok(runs().every((r: any) => r.status !== 'running'));
  // Somebody broke the file with the names by hand: the other pages are still learned.
  x = await up(await ready({ title: 'A third page' }));
  hub.push('main', { 'src/data/square/reveals.json': '{ not json', 'src/data/square/pages/by-hand.json': JSON.stringify({ v: 1, kind: 'page', id: 'page_hand', slug: 'by-hand', rev: 1, title: 'By hand', published: '2026-12-01T00:00:00Z', summary: 'x', markdown: 'x', media: [], section: 'notes' }) });
  assert.equal((await connect({ key: '' })).status, 200);
  assert.deepEqual([item('page_hand')?.state, item(x.id).state], ['live', 'live']);
  assert.match(item(x.id).error, /does not fit any more/);
  // Not connected: a change is kept here, and nothing complains.
  await post('site/disconnect');
  assert.equal((await post('tests/edit', { ...of(await one(x.id)), notes: 'Kept.' })).status, 200);
});

test('nothing is left behind a picture, also when it is a second picture', () => {
  const seg = (m: number, s: string) => Buffer.concat([Buffer.from([0xff, m, 0, s.length + 2]), Buffer.from(s)]), jpg = (note: string) => Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe1, `Exif ${note}`), seg(0xdb, 'table'), seg(0xda, 'scan'), Buffer.from([1, 0xff, 0, 2, 0xff, 0xd3, 3]), seg(0xc4, 'more'), seg(0xda, 'scan'), Buffer.from([4, 5, 0xff, 0xd9])]);
  const out = bare(Buffer.concat([jpg('Alder'), jpg('Birch')]), 'image/jpeg');
  assert.ok(!/Alder|Birch/.test(out.toString('latin1')) && out.length === jpg('Alder').length - seg(0xe1, 'Exif Alder').length);
  assert.ok(out.includes(Buffer.from([1, 0xff, 0, 2, 0xff, 0xd3, 3])) && out.subarray(-2).equals(Buffer.from([0xff, 0xd9])));
  assert.throws(() => bare(jpg('x').subarray(0, -3), 'image/jpeg'), /cut off/);
  void png;
});

test('what people voted on stays as it was: no way of changing it is open once the names went out, or may have', async (t) => {
  const { p, post, ready, up, hub, item, at, one, press, connect, base, cookie } = await bench(t), clip = (n: string) => fs.readFileSync(new URL(`../site-kit/examples/public/square/example-paper-boat/${n}`, import.meta.url)).toString('base64');
  const x = await up(await ready()), stage = () => [main(hub)[FILE].state, item(x.id).shows], picture = { method: 'POST', headers: { origin: base, cookie, 'content-type': 'image/png' }, body: new Uint8Array(Buffer.from(png(0), 'base64')) };
  const ways: Record<string, (y: any) => Promise<any>> = {
    words: (y) => post('tests/edit', { ...of(y), notes: 'x' }), link: (y) => post('tests/show', { ...of(y), on: 'A', value: 'Some words', alt: 'Words' }), away: (y) => post('tests/unshow', { ...of(y), n: 0 }),
    loop: (y) => post('tests/loop', { ...of(y), on: 'A', alt: 'A boat', film: clip('a-loop.mp4'), still: clip('a-still.jpg') }), picture: async (y) => (await fetch(`${base}/api/upload?for=${y.id}&role=picture&on=A&alt=x&rev=${y.rev}`, picture)).json(),
  }, shut = async (why: RegExp) => { for (const [n, way] of Object.entries(ways)) assert.match((await way(await one(x.id))).error ?? 'it was taken', why, n); };
  const no = (m: string, q: string) => (m === 'PATCH' && q.endsWith('/main') ? new Response('{"message":"no"}', { status: 403 }) : undefined);
  // GitHub said no, and the page here is the one with the names.
  hub.before = no;
  await post('tests/reveal', of(await one(x.id)));
  await until(() => item(x.id).state === 'failed');
  hub.before = () => undefined;
  assert.deepEqual([stage(), (await one(x.id)).page], [['open', 'revealed'], 'open']);
  await shut(/did not get through/);
  assert.match((await post('tests/site', of(await one(x.id)))).error, /did not get through/);
  // A tick about a number is kept here, and leaves the page alone.
  assert.equal((await post('tests/vouch', of(await one(x.id)))).status, 200);
  assert.deepEqual(stage(), ['open', 'revealed']);
  // A new preview of it is the same page, and so it stays shut.
  await press('send', x.id);
  await at(x.id, 'preview');
  await shut(/did not get through/);
  // Now GitHub takes the names, and its answer gets lost.
  hub.after = no;
  await press('publish', x.id);
  await until(() => item(x.id).state === 'failed');
  hub.after = () => undefined;
  assert.deepEqual(stage(), ['revealed', 'revealed']);
  await shut(/did not get through/);
  // Read again, the site itself says so.
  assert.equal((await connect({ key: '' })).status, 200);
  assert.equal((await one(x.id)).page, 'revealed');
  await shut(/Everybody knows/);
  assert.equal((await post('tests/vouch', of(await one(x.id)))).status, 200);
  assert.deepEqual([stage(), item(x.id).state, p.db.all("SELECT 1 x FROM files WHERE owner LIKE 'pic_%'").length], [['revealed', 'revealed'], 'live', 0]);
});
