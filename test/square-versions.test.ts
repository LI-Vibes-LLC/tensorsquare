// One version, one limit, one owner at a time: what happens when two things happen at once. Made-up data only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Nightly } from '../src/nightly.ts';
import { squareTools } from '../src/tools.ts';
import { AGENT, DAY, KEY, nap, shop, until } from './square-parts.ts';

const QUOTE = '14 old cases were checked and all of them send one receipt.';
const beats = [{ act: 'say', line: 'It was wrong', small: '', text: '', secs: 3 }, { act: 'happy', line: 'Now it works', small: '', text: '', secs: 3 }];
const one = (o: object = {}) => ({ pieces: [{ title: 'Receipts', text: '14 old cases checked.', sources: [{ claim: '14 old cases checked', ref: 'task-1', quote: QUOTE }], guessed: [], guess: { views: 300, because: 'Short.' }, ...o }] });
/** Holds back the calls named, until let go. */
const hold = (t3: any, name: string) => {
  let go = () => undefined as void;
  const gate = new Promise<void>((ok) => (go = ok)), seen: string[] = [];
  t3.wait = (n: string, a: any) => {
    if (n !== name) return;
    seen.push(a.title ?? n);
    return gate;
  };
  return { go: () => { t3.wait = () => undefined; go(); }, seen };
};

test('every press on a draft names the version it was made on', async (t) => {
  const { p, t3, work, post, base, cookie } = await shop(t);
  await work();
  t3.reply = () => one();
  const id = await p.share.make('post');
  await p.hub.sync();
  const old = p.share.get(id).rev, now = (await post('share/edit', { id, patch: { text: '14 old cases, my words.' }, rev: old })).rev;
  assert.ok(old !== now);
  for (const [path, more] of [['edit', { patch: { text: 'Lost?' } }], ['vouch', {}], ['pick', {}], ['revise', { change: 'x' }], ['keepvoice', {}]] as const) {
    const r = await post(`share/${path}`, { id, ...more, rev: old });
    assert.equal(r.status, 409, path);
    assert.match(r.error, /changed since you opened it/);
  }
  assert.equal(p.share.get(id).body.text, '14 old cases, my words.');
  assert.equal((await post('share/pick', { id, rev: now })).status, 200);
  assert.equal((await post('share/posted', { id, url: '', rev: old })).status, 409);
  assert.equal((await fetch(`${base}/api/upload?for=${id}&role=voice&rev=${old}`, { method: 'POST', headers: { origin: base, cookie, 'content-type': 'audio/webm' }, body: Buffer.from('x') })).status, 409);
  assert.equal(p.db.get('SELECT COUNT(*) n FROM files')!.n, 0, 'a refused recording leaves no file');
  assert.equal((await post('share/posted', { id, url: '', rev: now })).status, 200);
});

test('words typed while a change is only starting are never overwritten', async (t) => {
  const { p, t3, work, post } = await shop(t);
  await work();
  t3.reply = () => one();
  const id = await p.share.make('post');
  await p.hub.sync();
  t3.reply = () => one({ text: '14 old cases, by the agent.' });
  const h = hold(t3, 't3_thread_launch'), change = post('share/revise', { id, change: 'Livelier' });
  await until(() => h.seen.length);
  assert.equal(p.share.get(id).origin.changing, 'Livelier', 'it shows from the first moment');
  await post('share/edit', { id, patch: { text: '14 old cases, by me.' } });
  h.go();
  assert.equal((await change).status, 200);
  await p.hub.sync();
  assert.equal(p.share.get(id).body.text, '14 old cases, by me.');
  assert.ok(p.share.list().some((x) => x.body.text === '14 old cases, by the agent.'));
});

test('a recording from other words is never offered as ready, and never thrown away without asking', async (t) => {
  const { p, t3, work, post, base, cookie } = await shop(t);
  await work();
  t3.reply = () => one({ script: 'Hello there.', beats });
  const id = await p.share.make('video');
  await p.hub.sync();
  const up = (role: string, type: string) => fetch(`${base}/api/upload?for=${id}&role=${role}&takes=${encodeURIComponent(p.share.get(id).takes)}`, { method: 'POST', headers: { origin: base, cookie, 'content-type': type }, body: Buffer.from('made up') });
  await up('voice', 'audio/webm');
  await up('video', 'video/mp4');
  assert.equal(p.share.get(id).status, 'ready');
  p.share.pick(id);
  const voice = p.share.get(id).body.voice;
  await post('share/edit', { id, patch: { script: 'Other words.' } });
  const x = p.share.get(id);
  assert.deepEqual([x.status, x.body.voice, x.body.video, x.body.voiceStale], ['voice', voice, undefined, true]);
  assert.equal((await post('share/pick', { id })).status, 409);
  assert.equal((await up('video', 'video/mp4')).status, 409, 'no film with the old voice');
  await post('share/keepvoice', { id, rev: x.rev });
  assert.equal((await up('video', 'video/mp4')).status, 200);
  assert.equal(p.share.get(id).status, 'ready');
  // A new recording makes the film before it old.
  await up('voice', 'audio/webm');
  assert.deepEqual([p.share.get(id).status, p.share.get(id).body.video], ['voice', undefined]);
});

test('an empty draft can be tried again or binned, and nothing else', async (t) => {
  const { p, t3, work, post } = await shop(t);
  await work();
  t3.reply = () => ({ pieces: [] });
  const id = await p.share.make('graphic', { about: 'receipts' });
  await p.hub.sync();
  assert.deepEqual([p.share.get(id).origin.retry, (await post('share/edit', { id, patch: { text: 'x' } })).status], [true, 409]);
  t3.reply = () => one({ svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>', alt: 'A square.' });
  const r = await post('share/retry', { id });
  assert.equal(r.status, 200);
  await p.hub.sync();
  assert.ok(p.share.list().some((x) => x.status === 'ready' && x.kind === 'graphic'));
});

test('small numbers, vague ones and a borrowed one all need a source', async (t) => {
  const { p } = await shop(t), said = 'We processed 1400 requests.';
  p.bank.addEvidence({ project: KEY, source: 'thread', ref: 'm/t#1', author: 'Agent', role: 'agent', text: said });
  const draft = (text: string, claim = text, quote = said) => p.share.fromAgent('post', { title: 'T', text, material: [{ ref: 'n', text: said }], sources: [{ claim, ref: 'n', quote }] }, AGENT, KEY);
  for (const text of ['The price is five dollars.', 'We now have five customers.', 'Sales doubled.', 'Thousands of people use it.']) assert.equal(draft(text).status, 'check', text);
  assert.equal(draft('Subscribers grew 14.', 'Subscribers grew 14.', '14').status, 'check');
  assert.equal(draft('We gained 1400 paying customers.', 'We gained 1400 paying customers.', '1400').status, 'check');
  assert.equal(draft('We gained 1400 paying customers.', '1400 requests from paying customers').status, 'check');
  assert.equal(draft('1400 requests went through.').status, 'ready');
});

test('one helper a day means one, however many start at once', async (t) => {
  const { p, t3, work, post } = await shop(t);
  await work();
  p.settings.set({ nightlyCap: 1, leftovers: true });
  p.leftovers.wish('A note');
  p.leftovers.type({ plan: 'Codex', used: 12, hoursLeft: 3 });
  const h = hold(t3, 'orchestrator_capabilities'), a = p.leftovers.tick(), b = post('share/make', { kind: 'post' }), c = post('share/make', { kind: 'post' });
  await until(() => h.seen.length);
  h.go();
  await Promise.allSettled([a, b, c]);
  assert.equal(p.hub.helpersToday(), 1);
  assert.equal(t3.calls.filter((x) => x.name === 't3_thread_launch').length, 1);
});

test('what the owner typed last about a plan is what counts', async (t) => {
  const { p } = await shop(t);
  p.settings.set({ leftovers: true });
  p.leftovers.wish('A note');
  p.leftovers.type({ plan: 'Codex', used: 12, hoursLeft: 3 });
  p.leftovers.type({ plan: 'Codex', used: 100, hoursLeft: 4 });
  assert.deepEqual(p.leftovers.state().now.map((x) => x.left), [0]);
  assert.equal(await p.leftovers.tick(), false);
});

test('two presses for an episode, or for a visit, start one', async (t) => {
  const { p, t3, work } = await shop(t);
  await work();
  p.settings.set({ strangerAddress: 'https://example.com' });
  const h = hold(t3, 't3_thread_read'), a = [p.night.make(), p.night.make()];
  await nap(50);
  h.go();
  const done = await Promise.allSettled([...a, p.stranger.visit(), p.stranger.visit()]);
  assert.deepEqual(done.map((x) => x.status).sort(), ['fulfilled', 'fulfilled', 'rejected', 'rejected']);
  assert.equal(t3.calls.filter((x) => x.name === 't3_thread_launch').length, 2);
});

test('switching off in the middle of the night stops the next job', async (t) => {
  const { p, t3, work, post } = await shop(t);
  await work();
  p.settings.set({ nights: true, drafts: true, night: true });
  const h = hold(t3, 't3_thread_launch'), at = new Date();
  at.setHours(p.settings.get('nightHour') as number, 5, 0, 0);
  const run = new Nightly(p).tick(at.getTime());
  await until(() => h.seen.length);
  await post('settings/set', { patch: { nights: false } });
  h.go();
  await run;
  assert.equal(t3.calls.filter((x) => x.name === 't3_thread_launch').length, 1);
  assert.equal(p.db.get('SELECT COUNT(*) n FROM episodes')!.n, 0);
});

test('a machine that is disconnected leaves nothing running or on its way', async (t) => {
  const { p, t3, work } = await shop(t);
  await work();
  t3.work = 60;
  const id = await p.share.make('post'), th = t3.add({ title: 'Colour', projectId: 'p1' });
  t3.ask(th, [{ id: 'a', question: 'Which colour?', options: [] }]);
  await p.hub.sync();
  const q = p.hub.openQuestions()[0]!.id;
  p.hub.answer(q, { a: 'Blue' });
  p.hub.disconnect(t3.environmentId);
  assert.equal(p.db.get(`SELECT COUNT(*) n FROM helpers WHERE status = 'running'`)!.n, 0);
  assert.match(p.share.get(id).origin.error, /disconnected/);
  assert.deepEqual(p.hub.openQuestions(), []);
  await nap(50);
  assert.equal(t3.calls.filter((c) => c.name === 't3_pending_request' && c.args.action === 'respond').length, 0);
});

test('an answer forgotten while it waits to go is not sent', async (t) => {
  const { p, t3, get, post } = await shop(t), th = t3.add({ title: 'Colour', projectId: 'p1' });
  t3.ask(th, [{ id: 'a', question: 'Which colour?', options: [] }]);
  await p.hub.sync();
  await post('five/answer', { id: (await get('five')).questions[0].id, text: 'Private blue' });
  await post('bank/forget', { evidence: p.db.get(`SELECT id FROM bank_evidence WHERE source = 'answer'`)!.id });
  const q = p.hub.openQuestions()[0]!;
  assert.deepEqual([q.state, q.answer], ['open', null]);
  assert.match(q.note, /forgot/);
  await nap(4300);
  assert.equal(t3.calls.filter((c) => c.args.action === 'respond').length, 0);
});

test('after a long time away every finished task is read, not the newest forty', async (t) => {
  const { p, t3 } = await shop(t);
  for (let i = 0; i < 95; i++) t3.add({ title: `Task ${i}`, projectId: 'p1', status: 'completed', updatedAt: new Date(Date.now() - i * 1000).toISOString() }, [['you', `Please do number ${i}.`], ['agent', `Number ${i} is done.`]]);
  for (let i = 0; i < 30 && (i < 2 || p.hub.unread()); i++) await p.hub.sync();
  assert.deepEqual([p.db.get('SELECT COUNT(*) n FROM tasks')!.n, p.db.get(`SELECT COUNT(*) n FROM bank_evidence WHERE text LIKE 'Number % is done.'`)!.n, p.hub.unread()], [95, 95, 0]);
  // A task from long before the first look stays where it is.
  t3.add({ title: 'Long ago', projectId: 'p1', status: 'completed', updatedAt: new Date(Date.now() - 30 * DAY).toISOString() }, [['agent', 'Ancient.']]);
  await p.hub.sync();
  assert.equal(p.db.get(`SELECT COUNT(*) n FROM bank_evidence WHERE text = 'Ancient.'`)!.n, 0);
});

test('telling the tasks leaves the drafts on the list, until they are changed', async (t) => {
  const { p, t3, post, work } = await shop(t);
  const was = p.bank.settle({ project: KEY, kind: 'decision', subject: 'Launch price', value: '$45', statement: 'The launch price is $45.' } as any);
  await work('Price page', 'The page says $45 now.');
  const th = t3.add({ title: 'Checkout', projectId: 'p1', status: 'running' }, [['you', 'Go on.']]);
  await p.hub.sync();
  p.bank.told(was.id, t3.environmentId, th.threadId);
  const pid = p.share.fromAgent('post', { title: 'P', text: 'It costs $45.', material: [], sources: [] }, AGENT, KEY).id;
  p.bank.settle({ project: KEY, kind: 'decision', subject: 'Launch price', value: '$60', statement: 'The launch price is $60.', supersedes: was.id } as any);
  const r = p.learn.ripple()[0]!;
  assert.deepEqual([r.tasks.length > 0, r.pieces.map((x: any) => x.id)], [true, [pid]]);
  await post('ripple/tell', { id: r.fact });
  assert.deepEqual([p.learn.ripple()[0]?.tasks.length, p.learn.ripple()[0]?.pieces.length], [0, 1]);
  await post('share/edit', { id: pid, patch: { text: 'It costs $60.' } });
  assert.equal(p.learn.ripple().length, 0);
});

test('two tasks for the same wish are two rows, and one shipping does not ship the other', async (t) => {
  const { p, t3, post } = await shop(t), wish = (handle: string) => p.hear.add({ kind: 'request', handle, text: `${handle} wants billing`, topic: 'billing' }, 'bot').id;
  const go = (id: string) => post('hear/task', { id, machine: t3.environmentId, t3Project: 'p1', note: '' });
  const sam = wish('sam');
  assert.equal(wish('sam2') && p.hear.list().length, 1, 'while they are new they are one row');
  await go(sam);
  const pat = wish('pat');
  await go(pat);
  assert.equal(p.hear.list().length, 2);
  await post('hear/shipped', { id: sam, what: 'Billing' });
  assert.deepEqual(p.db.all('SELECT handle, status FROM heard ORDER BY handle').map((x) => [x.handle, x.status]), [['pat', 'task'], ['sam', 'shipped'], ['sam2', 'shipped']]);
});

test('numbers go to the post they are about, never to one that looks like it', async (t) => {
  const { p } = await shop(t), tool = squareTools(p).find((x) => x.name === 'reach_numbers')!, who = { kind: 'bot', name: 'B', connectionId: 'b', projects: [KEY] } as any;
  const pid = p.share.fromAgent('post', { title: 'P', text: 'Hello', material: [], sources: [] }, AGENT, KEY).id;
  p.share.pick(pid);
  p.share.posted(pid, 'https://x.com/ann/status/123456789');
  for (const url of ['https://x.com/ben/status/123456', '123456', 'https://x.com/ann/status/1234567890', 'https://www.youtube.com/watch?v=123456789']) await assert.rejects(async () => tool.run({ numbers: [{ post: url, name: 'views', value: 909 }] }, who), url);
  assert.equal(p.db.get('SELECT COUNT(*) n FROM measures')!.n, 0);
  tool.run({ numbers: [{ post: 'https://mobile.twitter.com/ann/status/123456789?s=20', name: 'views', value: 9 }] }, who);
  assert.equal(p.share.get(pid).numbers[0].value, 9);
});

test('a call is kept whole or not at all, and closes on its day', async (t) => {
  const { p } = await shop(t);
  assert.throws(() => p.learn.create({ what: 'Sales', unit: 'other', closesAt: Date.now() + DAY, mine: -1 }));
  assert.equal(p.learn.calls().length, 0);
  const c = p.learn.create({ what: 'Sales', unit: 'other', closesAt: Date.now() + DAY });
  p.db.run('UPDATE calls SET closes_at = ? WHERE id = ?', Date.now() - 4000, c.id);
  assert.throws(() => p.learn.guess(c.id, AGENT, 5, 'x'), /settled/);
});

test('nothing on a list goes missing without a count', async (t) => {
  const { p, get } = await shop(t), n = 45;
  for (let i = 0; i < n; i++) {
    p.db.run(`INSERT INTO pieces(id, kind, title, status, body, sources, guessed, origin, created_at, updated_at, posted_at) VALUES(?, 'post', ?, 'posted', '{"text":"x"}', '[]', '[]', '{}', ?, ?, ?)`, `old${i}`, `Old ${i}`, i, i, i);
    p.db.run(`INSERT INTO pieces(id, kind, title, status, body, sources, guessed, origin, created_at, updated_at) VALUES(?, 'post', ?, 'check', '{"text":"x"}', '[]', '[]', '{}', ?, ?)`, `live${i}`, `Live ${i}`, i, i);
  }
  const a = await get('share');
  assert.equal(a.error, undefined);
  const b = await get('share?older=45');
  assert.deepEqual([a.pieces.filter((x: any) => x.status === 'check').length, a.pieces.filter((x: any) => x.status === 'posted').length, a.postedTotal, b.pieces.length], [n, 30, n, 2 * n]);
  assert.equal((await get('piece?id=old0')).title, 'Old 0', 'one that is not on the list opens by itself');
  for (let i = 0; i < 250; i++) p.hear.add({ kind: i % 2 ? 'reply' : 'question', handle: `h${i}`, text: `Text ${i}` }, 'bot');
  const h = await get('hear');
  assert.deepEqual([h.heard.filter((x: any) => x.kind === 'question').length, h.heard.filter((x: any) => x.kind === 'reply').length, h.hidden], [125, 100, 25]);
  assert.equal((await get('make')).tasksTotal, 0);
});

test('each copy of the app has its own sign-in, and one that ends is told at once', async (t) => {
  const a = await shop(t), b = await shop(t, { connect: false });
  assert.notEqual(a.cookie.split('=')[0], b.cookie.split('=')[0], 'two on one machine do not sign each other out');
  const s = await a.get('settings');
  assert.equal(s.sessions.filter((x: any) => x.here).length, 1);
  assert.equal(typeof s.doors.app, 'number');
  const es = await fetch(`${a.base}/api/events`, { headers: { cookie: a.cookie } }), r = es.body!.getReader();
  await a.post('sessions/end', { id: s.sessions[0].id });
  let got = '';
  for (let x = await r.read(); !x.done; x = await r.read()) got += new TextDecoder().decode(x.value);
  assert.match(got, /settings/);
  assert.equal((await fetch(`${a.base}/api/share`, { headers: { cookie: a.cookie } })).status, 401);
});
