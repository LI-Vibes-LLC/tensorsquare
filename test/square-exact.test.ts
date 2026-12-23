// What the owner saw is what happens: a press, a recording, a guess and a yes each belong to one exact version. Made-up data only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { serve } from '../src/main.ts';
import { createPairingCode } from '../src/pairing.ts';
import { COUNT_MAX } from '../src/square/story.ts';
import { rewritten } from '../src/square/share.ts';
import { AGENT, DAY, KEY, shop, until } from './square-parts.ts';

const QUOTE = '14 old cases were checked and all of them send one receipt', beats = [{ act: 'say', line: 'Too many receipts', small: '', text: '', secs: 3 }, { act: 'happy', line: 'One receipt', small: '', text: '', secs: 3 }];
const one = (o: object = {}) => ({ pieces: [{ title: 'T', text: '14 old cases checked.', script: 'Hello there.', beats, sources: [{ claim: '14 old cases checked.', ref: 'task-1', quote: QUOTE }], guessed: [{ question: 'Name the shop?', chose: 'Leave it out', instead: 'Lead with the announcement about Brookfield' }], guess: { views: 500, because: 'x' }, ...o }] });
const launches = (t3: any) => t3.calls.filter((c: any) => c.name === 't3_thread_launch');
/** Holds one call up until told to go on. */
const hold = (t3: any, name: string, which: (a: any) => boolean = () => true) => {
  const seen: any[] = [];
  let go = () => {};
  const gate = new Promise<void>((r) => (go = r));
  t3.wait = (n: string, a: any) => (n === name && which(a) ? (seen.push(a), gate) : undefined);
  return { seen, go: () => (go(), (t3.wait = () => undefined)) };
};

for (const kind of ['draft', 'episode'] as const) test(`a video belongs to one recording and a recording to one script, for a ${kind}`, async (t) => {
  const { p, t3, work, post, base, cookie } = await shop(t);
  await work();
  let id: string;
  if (kind === 'draft') {
    t3.reply = () => one();
    id = await p.share.make('video');
    await p.hub.sync();
  } else {
    id = p.night.blank();
    p.night.approve(id);
  }
  const now = () => (kind === 'draft' ? p.share.get(id) : p.night.get(id)), voice = () => now().takes.split('|')[0], film = () => now().takes.split('|')[1], stale = () => !!(kind === 'draft' ? now().body.voiceStale : now().voiceStale);
  const up = async (role: string, o: { rev?: string; takes?: string; keep?: boolean } = {}) => (await fetch(`${base}/api/upload?${new URLSearchParams({ for: id, role, ...(o.rev ? { rev: o.rev } : {}), ...(o.takes === undefined ? {} : { takes: o.takes }), ...(o.keep ? { keep: '1' } : {}) })}`, { method: 'POST', headers: { origin: base, cookie, 'content-type': role === 'voice' ? 'audio/webm' : 'video/mp4' }, body: Buffer.from(`${role} ${Math.random()}`) })).status;
  const rev = now().rev;
  assert.equal(await up('voice', { rev, takes: '|' }), 200);
  const a = voice(), withA = now().takes;
  assert.equal(await up('voice', { rev, takes: '|' }), 409, 'another device recorded meanwhile, and that one is not thrown away unseen');
  assert.equal(voice(), a);
  assert.equal(await up('voice', { rev, takes: withA }), 200);
  assert.notEqual(voice(), a);
  assert.equal(await up('video', { rev, takes: withA }), 409, 'a film made with the first recording is not the film of the second');
  assert.equal(await up('video', { rev }), 409, 'and one that does not say is not taken either');
  assert.equal(film(), '');
  assert.equal(await up('video', { rev, takes: now().takes }), 200);
  // The words change while the owner is speaking. The recording is kept, as one for the earlier words.
  const takes = now().takes;
  if (kind === 'draft') await post('share/edit', { id, patch: { script: 'Something else entirely.' }, rev });
  else {
    await post('night/reopen', { id, rev, takes });
    await post('night/edit', { id, rev, patch: { beats: [{ act: 'say', line: 'Something else', small: '', text: '', secs: 3 }, { act: 'vote', line: 'Next?', small: '', text: '', secs: 4 }] } });
    p.night.approve(id);
  }
  assert.equal(await up('voice', { rev, takes: now().takes }), 409);
  assert.equal(await up('voice', { rev, takes: now().takes, keep: true }), 200);
  assert.deepEqual([stale(), film()], [true, ''], 'it says so, until the owner says it still fits');
  assert.equal(await up('video', { rev: now().rev, takes: now().takes }), 409);
  await post(kind === 'draft' ? 'share/keepvoice' : 'night/keepvoice', { id, rev: now().rev });
  assert.equal(await up('video', { rev: now().rev, takes: now().takes }), 200);
  assert.equal(p.db.get('SELECT COUNT(*) n FROM files')!.n, 2, 'nothing that was replaced or refused is left');
});

test('nothing is binned or reopened on a yes that was given for an earlier version', async (t) => {
  const { p, post, base, cookie } = await shop(t);
  const id = p.share.fromAgent('video', { ...one().pieces[0], material: [], sources: [] }, AGENT, KEY).id, ep = p.night.blank(), was = p.share.get(id), had = p.night.get(ep);
  p.share.edit(id, { text: 'Newer words, never seen on the other phone.' });
  p.night.edit(ep, { title: 'Newer' });
  for (const [path, b] of [['share/bin', { id, rev: was.rev, takes: was.takes }], ['night/bin', { id: ep, rev: had.rev, takes: had.takes }]] as const) assert.equal((await post(path, b)).status, 409, path);
  const now = p.share.get(id);
  assert.equal((await fetch(`${base}/api/upload?for=${id}&role=voice&rev=${now.rev}&takes=|`, { method: 'POST', headers: { origin: base, cookie, 'content-type': 'audio/webm' }, body: Buffer.from('my voice') })).status, 200);
  assert.equal((await post('share/bin', { id, rev: now.rev, takes: now.takes })).status, 409, 'a recording made since would be lost');
  assert.equal((await post('share/bin', { id, rev: now.rev, takes: p.share.get(id).takes })).status, 200);
  p.night.approve(ep);
  assert.equal((await post('night/reopen', { id: ep, rev: had.rev, takes: had.takes })).status, 409);
  // A press that does not say what it was about is no yes at all.
  const bare = async (path: string, b: object) => (await fetch(`${base}/api/${path}`, { method: 'POST', headers: { origin: base, cookie, 'content-type': 'application/json' }, body: JSON.stringify(b) })).status;
  assert.deepEqual([await bare('night/bin', { id: ep }), await bare('night/bin', { id: ep, rev: p.night.get(ep).rev }), await bare('share/pick', { id })], [400, 400, 400]);
});

test('Forget takes exactly what its question listed, or asks again', async (t) => {
  const { p, t3, get, post, work, base, cookie } = await shop(t);
  await work();
  const ev = p.db.get(`SELECT id FROM bank_evidence WHERE text LIKE '14 old%' OR text LIKE '%14 old cases%'`)!.id, before = await get(`forgets?evidence=${ev}`);
  assert.deepEqual(before.drafts, []);
  t3.reply = () => one();
  const id = await p.share.make('video');
  await p.hub.sync();
  await fetch(`${base}/api/upload?for=${id}&role=voice&takes=|`, { method: 'POST', headers: { origin: base, cookie, 'content-type': 'audio/webm' }, body: Buffer.from('my voice') });
  assert.equal((await post('bank/forget', { evidence: ev, seen: before.seen })).status, 409);
  assert.ok(p.share.get(id).body.voice, 'nothing went');
  const now = await get(`forgets?evidence=${ev}`);
  assert.deepEqual([now.drafts, now.recordings], [['T'], 1]);
  assert.equal((await post('bank/forget', { evidence: ev, seen: now.seen })).status, 200);
  assert.throws(() => p.share.get(id), /not here/);
});

test('words forgotten or closed while material is gathered never reach a writer, for drafts and episodes', async (t) => {
  for (const how of ['forget', 'close'] as const) for (const what of ['post', 'episode'] as const) await t.test(`${how}, ${what}`, async (t) => {
    const { p, t3, work, post } = await shop(t);
    await work('Important', 'I filed a confidential AutumnHarbor press release.');
    const two = await work('Notes', 'I packaged the release and tested it.');
    const ev = p.db.get(`SELECT id FROM bank_evidence WHERE text LIKE '%AutumnHarbor%'`)!.id, h = hold(t3, 't3_thread_read', (a) => a.threadId === two.threadId && a.limit === 14);
    const made = what === 'post' ? post('share/make', { kind: 'post' }) : post('night/make');
    await until(() => h.seen.length);
    if (how === 'forget') await post('bank/forget', { evidence: ev });
    else p.bank.updateProject(KEY, { shareable: false });
    h.go();
    assert.equal((await made).status, how === 'forget' ? 200 : 409);
    assert.ok(!launches(t3).some((c: any) => c.args.message.includes('AutumnHarbor')));
    assert.ok(!JSON.stringify([p.db.all('SELECT * FROM pieces'), p.db.all('SELECT * FROM episodes')]).includes('AutumnHarbor'));
  });
});

test('the five minutes start a post only from a project that is open to drafts, and say why not', async (t) => {
  const { p, t3, get, post } = await shop(t), th = t3.add({ title: 'Ledger', projectId: 'p1' });
  p.bank.settle({ project: KEY, kind: 'lesson', subject: 'Violet', statement: 'The violet ledger is secret.' });
  t3.ask(th, [{ id: 'a', question: 'Which sea?', options: [] }]);
  await p.hub.sync();
  p.bank.updateProject(KEY, { shareable: false });
  const q = (await get('five')).questions.find((x: any) => x.project === KEY);
  assert.match(q.closed, /closed to drafts/);
  const no = await post('five/answer', { id: q.id, text: 'NorthSea', draft: true });
  assert.deepEqual([no.status, p.db.get('SELECT state FROM five WHERE id = ?', q.id)!.state], [409, 'open'], 'and nothing typed is lost');
  assert.equal((await post('five/answer', { id: q.id, text: 'NorthSea' })).status, 200);
  assert.equal(launches(t3).length, 0);
  // Asked for while it was open, tried again after it was closed.
  p.bank.updateProject(KEY, { shareable: true });
  t3.reply = () => ({ pieces: [] });
  const id = await p.share.make('post', { about: 'NorthSea', five: q.id });
  await p.hub.sync();
  p.bank.updateProject(KEY, { shareable: false });
  assert.equal((await post('share/retry', { id })).status, 409);
  assert.equal(launches(t3).length, 1);
});

test('a draft cannot be changed by a writer once its project is closed', async (t) => {
  const { p, t3, work, post } = await shop(t);
  await work();
  t3.reply = () => one();
  const id = await p.share.make('post');
  await p.hub.sync();
  p.bank.updateProject(KEY, { shareable: false });
  const r = await post('share/revise', { id, change: 'Shorter' });
  assert.equal(r.status, 409);
  assert.match(r.error, /closed to drafts/);
  assert.equal(launches(t3).length, 1);
});

test('a suggestion the owner chose goes along whole, as an agent’s words and not the owner’s', async (t) => {
  const { p, t3, work, post } = await shop(t);
  await work();
  t3.reply = () => one();
  const id = await p.share.make('post');
  await p.hub.sync();
  assert.equal((await post('share/revise', { id, change: 5 })).status, 409, 'only one that is really there');
  assert.equal((await post('share/revise', { id, change: 0 })).status, 200);
  const said = launches(t3).at(-1).args.message as string;
  assert.ok(!said.includes('The owner asks'));
  assert.match(said, /<choice>\nQuestion: Name the shop\?\nInstead of: Leave it out\nUse: Lead with the announcement about Brookfield\n<\/choice>/);
  assert.equal(p.share.get(id).origin.changing, 'Use “Lead with the announcement about Brookfield”');
});

test('a recording goes with the question it was made for, and leaves with it', async (t) => {
  const { p, get, post, base, cookie } = await shop(t);
  p.hear.add({ kind: 'question', handle: 'ann', text: 'Is it blue?' }, 'bot');
  p.hear.add({ kind: 'question', handle: 'bo', text: 'Is it round?' }, 'bot');
  const [a, b] = (await get('five')).questions, up = async (id: string) => (await fetch(`${base}/api/upload?for=${id}&role=voice`, { method: 'POST', headers: { origin: base, cookie, 'content-type': 'audio/webm' }, body: Buffer.from('my voice') })).json() as any;
  const take = (await up(a.id)).file;
  await up(a.id);
  assert.equal((await post('five/answer', { id: b.id, text: 'Yes.', audio: take })).status, 409);
  assert.equal((await post('five/answer', { id: a.id, text: 'Yes.', audio: take })).status, 200);
  assert.deepEqual(p.db.all('SELECT id FROM files').map((x) => x.id), [take], 'the take that was not used is gone');
  await up(b.id);
  await post('five/skip', { id: b.id });
  assert.deepEqual(p.db.all('SELECT id FROM files').map((x) => x.id), [take]);
  assert.match((await up(b.id)).error, /not open any more/);
});

test('an answer counts as delivered only if it is the one that arrived', async (t) => {
  const { p, t3, get, post } = await shop(t), became = async () => (await get('five')).questions[0].became.at(-1).what as string, ask = async (title: string) => {
    const th = t3.add({ title, projectId: 'p1' });
    const rid = t3.ask(th, [{ id: 'a', question: 'When?', options: [] }]);
    await p.hub.sync();
    return { th, rid, id: p.hub.openQuestions()[0]!.id as string };
  };
  // Taken back, and answered with other words under Make.
  const q = await ask('Day');
  await post('five/answer', { id: (await get('five')).questions[0].id, text: 'Friday' });
  await post('question/undo', { id: q.id });
  assert.match(await became(), /does not have it yet/);
  await post('question/answer', { id: q.id, answers: { a: 'Tuesday' } });
  assert.match(await became(), /another answer/);
  await (p.hub as any).sendAnswer(q.id);
  assert.match(await became(), /another answer/);
  p.db.run('DELETE FROM five');
  // T3 Code did not say whether it arrived, and closed the question. Closed is not answered.
  for (const [arrived, what] of [[false, /did not get it/], [true, /has your answer/]] as const) {
    const x = await ask(`Later ${arrived}`);
    await post('five/answer', { id: (await get('five')).questions[0].id, text: 'On Monday morning' });
    t3.wait = (n: string, a: any) => {
      if (n === 't3_pending_request' && a.action === 'respond') throw Object.assign(new Error('gone'), {});
    };
    p.db.run(`UPDATE questions SET state = 'unsure' WHERE id = ?`, x.id);
    t3.wait = () => undefined;
    t3.requests.delete(x.rid);
    if (arrived) {
      t3.push(x.th, 'you', 'When?\nOn Monday morning', undefined, 'mcp');
      x.th.items.at(-1)!.messageId = `async-answer:${x.rid}`;
    } else {
      t3.push(x.th, 'you', 'When?\nOn Sunday', undefined, 'mcp');
      x.th.items.at(-1)!.messageId = `async-answer:${x.rid}`;
    }
    Object.assign(x.th, { status: 'running', waitingForInput: false, updatedAt: new Date(Date.now() + 1000).toISOString() });
    await p.hub.sync();
    assert.match(await became(), what);
    clearTimeout((p.hub as any).timers.get(x.id));
    p.db.run('DELETE FROM five');
  }
});

test('guesses are about one post: after a rewrite nobody has guessed until they say so again', async (t) => {
  const { p, t3, work, post } = await shop(t);
  await work();
  t3.reply = () => one();
  const id = await p.share.make('post'), guesses = () => p.share.get(id).call.guesses.map((g: any) => [g.who, g.value, g.stale]);
  await p.hub.sync();
  await post('share/guess', { id, views: 20 });
  p.learn.guess(`piece:${id}`, { actor: 'conn:b', name: 'Bot' }, 30, 'Quiet launch');
  p.share.edit(id, { text: '14 old cases checked!' });
  assert.equal(guesses().length, 3, 'a comma is not another post');
  p.share.edit(id, { text: '14 old cases. A very different story now, told from the other end.' });
  assert.deepEqual(guesses(), [['You', 20, true]]);
  p.share.vouch(id);
  p.share.pick(id);
  p.learn.guess(`piece:${id}`, { actor: 'conn:b', name: 'Bot' }, 9, 'Read it again');
  p.share.posted(id, '');
  assert.deepEqual(guesses(), [['Bot', 9, false]], 'a guess nobody confirmed does not lock');
  assert.ok(rewritten('We have 14 users now.', 'We have 15 users now.') && !rewritten('We have 14 users now, thanks to you.', 'We have 14 users now. Thanks to you!'));
});

test('a reply that could not start says so and can be asked for again', async (t) => {
  const { p, t3, get, post } = await shop(t), h = await post('hear/add', { kind: 'request', topic: 'Charts', handle: 'someone', text: 'More charts' });
  const gate = hold(t3, 't3_thread_launch'), start = post('hear/reply', { id: h.id });
  await until(() => gate.seen.length);
  assert.deepEqual((await get('hear')).heard[0].reply, { making: true });
  await post('t3/disconnect', { id: t3.environmentId });
  gate.go();
  assert.notEqual((await start).status, 200);
  assert.match((await get('hear')).heard[0].reply.error, /disconnected/);
});

test('one wrong press never blocks the next: a request, and the winner of a vote', async (t) => {
  const { p, t3, post } = await shop(t), h = await post('hear/add', { kind: 'request', topic: 'Charts', handle: 'someone', text: 'More charts' });
  assert.equal((await post('hear/task', { id: h.id, machine: t3.environmentId, t3Project: '' })).status, 400);
  assert.equal((await post('hear/task', { id: h.id, machine: t3.environmentId, t3Project: 'p1' })).status, 200);
  const ep = p.night.blank();
  p.db.run(`UPDATE episodes SET status = 'posted', winner = 0 WHERE id = ?`, ep);
  assert.equal((await post('night/start', { id: ep, machine: t3.environmentId, t3Project: '' })).status, 400);
  assert.equal((await post('night/start', { id: ep, machine: t3.environmentId, t3Project: 'p1' })).status, 200);
});

test('the newest reading of a plan is the only one, also after its week is over', async (t) => {
  const { p, post } = await shop(t), now = Date.now(), H = 3_600_000;
  p.settings.set({ leftovers: true });
  p.leftovers.wish('Write a test summary.');
  p.leftovers.put({ plan: 'Codex', window_min: 10_080, used: 20, resets_at: now + 3 * H, at: now - 1000, source: 'Codex on this machine' });
  await post('plan/type', { plan: 'Codex', used: 100, hoursLeft: 1 });
  assert.deepEqual(p.leftovers.state().now.map((r) => r.left), [0]);
  const real = Date.now;
  try {
    Date.now = () => now + 2 * H;
    assert.deepEqual(p.leftovers.state().now, []);
    assert.equal(await p.leftovers.tick(), false);
  } finally {
    Date.now = real;
  }
});

test('every wish that can still run is listed, however many', async (t) => {
  const { p } = await shop(t);
  for (let i = 0; i < 70; i++) p.leftovers.wish(`Wish ${i}`);
  for (let i = 0; i < 20; i++) p.db.run(`INSERT INTO wishes(id, text, approved, status, created_at) VALUES(?, 'Old', 1, 'done', ?)`, `w${i}`, i);
  const s = p.leftovers.state();
  assert.deepEqual([s.wishes.filter((w) => w.status === 'waiting').length, s.wishes.filter((w) => w.status === 'done').length, s.wishesTotal], [70, 10, 90]);
});

test('a draft that still says an old price is found behind any number of newer ones', async (t) => {
  const { p } = await shop(t);
  p.share.fromAgent('post', { title: 'Old price', text: 'It costs $175.', material: [], sources: [] }, AGENT, KEY);
  p.db.tx(() => {
    for (let i = 0; i < 400; i++) p.db.run(`INSERT INTO pieces(id, kind, title, status, body, created_at, updated_at) VALUES(?, 'post', 'N', 'ready', '{"text":"Nothing here."}', ?, ?)`, `piece_n${i}`, Date.now() + DAY, Date.now() + DAY);
  });
  assert.deepEqual(p.share.saying('$175').map((x) => x.title), ['Old price']);
});

test('what posts have in common is said as it was measured', async (t) => {
  const { p } = await shop(t), out = (text: string, views: number, i: number) => {
    p.db.run(`INSERT INTO pieces(id, kind, title, status, body, created_at, updated_at, posted_at) VALUES(?, 'post', 'N', 'posted', ?, 1, 1, 1)`, `piece_p${i}`, JSON.stringify({ text }));
    p.db.run(`INSERT INTO measures(piece, name, value, at, source) VALUES(?, 'views', ?, 1, 'You')`, `piece_p${i}`, views);
  };
  [100, 100, 100, 10, 10, 10].forEach((v, i) => out(i < 3 ? 'There are 12 tests.' : 'There are tests.', v, i));
  assert.deepEqual(p.learn.patterns(), [], 'a number further on is not an opening');
  p.db.run('DELETE FROM pieces');
  p.db.run('DELETE FROM measures');
  [100, 100, 100, 10, 10, 10].forEach((v, i) => out(i < 3 ? '12 tests.' : 'There are tests.', v, i));
  assert.deepEqual(p.learn.patterns().map((x) => x.text), ['Posts that open with a number got 10.0 times the views of the others']);
  p.db.run('UPDATE measures SET value = 0 WHERE value = 10');
  assert.deepEqual(p.learn.patterns().map((x) => x.text), ['Posts that open with a number got 100 views, the others none']);
});

test('the same name on two platforms is two people, and a request says which', async (t) => {
  const { p, post } = await shop(t), yt = await post('hear/add', { kind: 'request', platform: 'youtube', handle: 'kim', text: 'Dark mode' }), x = await post('hear/add', { kind: 'request', platform: 'x', handle: 'kim', text: 'Light mode' });
  assert.equal((await post('blocks/add', { handle: 'kim', platform: 'x', why: 'Asked for dark mode', consent: 'Said yes', heard: yt.id })).platform, 'youtube');
  assert.equal((await post('blocks/add', { handle: 'Kim', why: 'Asked for light mode', consent: 'Said yes', heard: x.id })).platform, 'x');
  assert.equal((await post('blocks/add', { handle: 'KIM', why: 'Again', consent: 'Said yes', heard: x.id })).status, 409);
  // A vote was held on X, so it lights the block of the person there.
  const ep = p.night.blank();
  p.db.run(`UPDATE episodes SET status = 'posted', winner = 0, posted_url = 'https://x.com/me/status/123456789', votes = '{"a":1,"b":0,"names_a":["kim"]}' WHERE id = ?`, ep);
  await p.night.startWinner(ep, { machine: 'demo-laptop', t3Project: 'p1' });
  assert.deepEqual(p.db.all('SELECT platform FROM blocks WHERE thread_id IS NOT NULL').map((b) => b.platform), ['x']);
});

test('the door for bots is said to be open when it is, and why not when it is not', async (t) => {
  const busy = http.createServer(), dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'square-test-'));
  await new Promise<void>((ok) => busy.listen(0, '127.0.0.1', ok));
  const botPort = (busy.address() as any).port as number, s = await serve({ dataDir, port: 0, botPort });
  t.after(async () => {
    await s.stop();
    busy.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${s.port}`, r = await fetch(`${base}/api/pair`, { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ code: createPairingCode(s.parts.db).code, name: 'Test' }) }), cookie = r.headers.get('set-cookie')!.split(';')[0]!;
  const door = async () => ((await (await fetch(`${base}/api/settings`, { headers: { cookie } })).json()) as any).door, set = (on: boolean) => fetch(`${base}/api/settings/set`, { method: 'POST', headers: { origin: base, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ patch: { botDoor: on } }) });
  assert.deepEqual(await door(), { on: false, error: null });
  await set(true);
  assert.deepEqual([(await door()).on, /Another program uses port/.test((await door()).error)], [false, true]);
  await new Promise((ok) => busy.close(ok));
  await set(true);
  assert.deepEqual(await door(), { on: true, error: null }, 'the same switch tries again');
  assert.equal((await fetch(`http://127.0.0.1:${botPort}/nothing`)).status, 404);
  await set(false);
  assert.deepEqual(await door(), { on: false, error: null });
  await assert.rejects(fetch(`http://127.0.0.1:${botPort}/mcp`));
});

test('the sign draws every digit the check lets through', async () => {
  const story = await import('../web/story.js' as string);
  assert.equal(story.COUNT_MAX, COUNT_MAX);
});
