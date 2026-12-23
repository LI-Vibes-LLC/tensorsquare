// Nothing starts, stays or counts on yesterday's knowledge: permission, forgetting, the day's limit, a reset, a recording and a sign-in are looked at when they matter. Made-up data only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { serve } from '../src/main.ts';
import { squareTools } from '../src/tools.ts';
import { AGENT, DAY, KEY, shop, until } from './square-parts.ts';

const SECRET = 'Cedar partner discounts expire next Thursday before the spring release.';
const launches = (t3: any) => t3.calls.filter((c: any) => c.name === 't3_thread_launch');
/** Holds one kind of call up until told to go on. */
const hold = (t3: any, name: string) => {
  const seen: any[] = [];
  let go = () => {};
  const gate = new Promise<void>((r) => (go = r));
  t3.wait = (n: string, a: any) => (n === name ? (seen.push(a), gate) : undefined);
  return { seen, go: () => (go(), (t3.wait = () => undefined)) };
};
const evidence = (p: any, text: string) => p.db.get('SELECT id FROM bank_evidence WHERE text = ?', text).id as string;
const upload = async (s: { base: string; cookie: string }, id: string, role: string, how: Record<string, string> = {}) => {
  const r = await fetch(`${s.base}/api/upload?${new URLSearchParams({ for: id, role, ...how })}`, { method: 'POST', headers: { origin: s.base, cookie: s.cookie, 'content-type': `${role === 'voice' ? 'audio' : 'video'}/webm` }, body: Buffer.from(`a ${role} ${Math.random()}`) });
  return { status: r.status, ...(await r.json() as any) };
};

test('an answer forgotten while a writer is being prepared is never sent, also not on a second try', async (t) => {
  const { p, t3, get, post, work } = await shop(t);
  await work('Discount calculator', 'I added a discount calculator for checkout.');
  const q = (await get('five')).questions[0], h = hold(t3, 't3_thread_read'), sent = post('five/answer', { id: q.id, text: SECRET, draft: true });
  await until(() => h.seen.length);
  assert.equal((await post('bank/forget', { evidence: evidence(p, SECRET) })).status, 200);
  h.go();
  await sent;
  assert.deepEqual([launches(t3).length, p.share.list().length], [0, 0]);
  assert.ok(!JSON.stringify([p.db.all('SELECT * FROM five'), p.db.all('SELECT * FROM pieces')]).includes('Cedar'));
});

test('a wish forgotten or taken back while an agent is looked for does not run', async (t) => {
  const { p, t3, post } = await shop(t);
  for (const how of ['forget', 'drop'] as const) {
    p.bank.addEvidence({ text: SECRET + how, project: KEY, author: 'You', role: 'owner', source: 'note' });
    p.settings.set({ leftovers: true });
    const w = p.leftovers.wish(SECRET + how);
    p.leftovers.type({ plan: 'Codex', used: 65, hoursLeft: 2 });
    const h = hold(t3, 'orchestrator_capabilities'), go = p.leftovers.tick();
    await until(() => h.seen.length);
    if (how === 'forget') await post('bank/forget', { evidence: evidence(p, SECRET + how) });
    else p.db.run('DELETE FROM wishes WHERE id = ?', w.id);
    h.go();
    await assert.rejects(go, /wish is gone/);
    assert.deepEqual([launches(t3).length, p.leftovers.state().wishes.length], [0, 0]);
  }
});

test('once General is closed, only words typed for this very draft may go to a writer again', async (t) => {
  const { p, t3, get, post } = await shop(t);
  t3.reply = () => ({ pieces: [{ title: 'New', text: 'We shipped something.', sources: [], guessed: [] }] });
  p.bank.updateProject('general', { shareable: true });
  await post('hear/add', { kind: 'question', text: 'What is new?', platform: 'x' });
  const q = (await get('five')).questions[0];
  await post('five/answer', { id: q.id, text: SECRET, draft: true });
  const typed = await p.share.make('post', { about: 'Our new filter is out.' });
  await p.hub.sync();
  p.bank.updateProject('general', { shareable: false });
  const id = p.share.list().find((x) => x.id !== typed)!.id, r = await post('share/revise', { id, change: 'Shorter.' });
  assert.deepEqual([r.status, launches(t3).length], [409, 2]);
  assert.match(r.error, /closed to drafts/);
  // The typed one has the answer among its material too, so it is asked for afresh, from nothing but what is typed.
  p.db.run(`UPDATE five SET share = 0`);
  p.bank.updateProject('general', { shareable: true });
  const only = await p.share.make('post', { about: 'Our new filter is out.' });
  await p.hub.sync();
  p.bank.updateProject('general', { shareable: false });
  assert.equal((await post('share/revise', { id: only, change: 'Shorter.' })).status, 200);
});

test('forgotten words do not come back through an agent: in a draft, an episode, a reply, a question or a reason', async (t) => {
  const { p, t3, post, work } = await shop(t);
  await work('Check the account', SECRET);
  await post('bank/forget', { evidence: evidence(p, SECRET) });
  await work('Another task', '14 old cases were checked and all of them send one receipt.');
  for (const m of [{ title: 'Update', text: SECRET }, { title: 'Update', text: `Good news. ${SECRET} See you there.` }, { title: SECRET, text: 'Hello there.' }]) assert.throws(() => p.share.fromAgent('post', { ...m, material: [], sources: [] }, AGENT, KEY), /had these words forgotten.*Cedar/);
  assert.equal(p.share.fromAgent('post', { title: 'Update', text: 'Good news. See you there.', material: [], sources: [] }, AGENT, KEY).title, 'Update');
  const ask = squareTools(p).find((x) => x.name === 'square_ask_owner')!, caller = { connectionId: 'c1', name: 'Agent', project: KEY } as any;
  assert.throws(() => ask.run({ question: SECRET }, caller), /had these words forgotten/);
  // A writer's result is refused too, and where the reason is kept it does not say the words.
  t3.reply = () => ({ pieces: [{ title: 'Update', text: SECRET, sources: [], guessed: [] }] });
  const id = await p.share.make('post');
  await p.hub.sync();
  assert.match(p.share.get(id).origin.error, /repeated words you asked to forget/);
  assert.ok(!JSON.stringify([p.db.all('SELECT * FROM pieces'), p.db.all('SELECT * FROM helpers'), p.db.all('SELECT * FROM settings')]).includes('Cedar'));
});

test('Forget takes what was privately claimed from the words, and the name of a draft in the bin', async (t) => {
  const { p, post, work, get } = await shop(t), said = 'Paying customers increased by 99 this week.';
  await work('Numbers', said);
  const { id } = p.share.fromAgent('post', { title: 'Site', text: 'The site is live.', material: [{ ref: 'n', text: said }], sources: [{ claim: said, ref: 'n', quote: said }] }, AGENT, KEY);
  await post('share/pick', { id });
  await post('share/posted', { id, url: 'https://x.com/a/status/1' });
  assert.equal(p.share.get(id).sources.length, 1);
  const bin = p.share.fromAgent('post', { title: said, text: 'Hello.', material: [], sources: [] }, AGENT, KEY).id;
  await post('share/bin', { id: bin });
  await post('bank/forget', { evidence: evidence(p, said) });
  assert.deepEqual([p.share.get(id).body.text, p.share.get(id).sources], ['The site is live.', []]);
  assert.ok(!JSON.stringify([p.db.all('SELECT * FROM pieces'), p.db.all('SELECT * FROM calls'), await get('learn')]).includes('99 this week'));
});

test('what a helper asks is answered in T3 Code, and is no question or memory here', async (t) => {
  const { p, t3, get, post } = await shop(t);
  t3.projects.push({ id: 'scratch', title: 'No project', workspaceRoot: '/t3/scratch', env: t3.environmentId });
  const { id } = await post('share/make', { about: 'A private subject', kind: 'post' }), th = [...t3.threads.values()].at(-1)!;
  th.until = undefined;
  t3.ask(th, [{ id: 'one', question: SECRET, options: [] }]);
  await p.hub.sync();
  assert.deepEqual([(await get('make')).questions, (await get('five')).questions.filter((q: any) => q.kind === 'question')], [[], []]);
  assert.ok(!JSON.stringify([p.db.all('SELECT * FROM bank_evidence'), p.db.all('SELECT * FROM questions')]).includes('Cedar'));
  const v = await get(`piece?id=${id}`);
  assert.match(v.origin.error, /stopped to ask something/);
  assert.equal(v.helper, th.link, 'with a way to it');
  // One whose title was changed is known by its first line, also before anyone looked.
  const other = t3.add({ title: 'A better title', projectId: 'scratch' });
  t3.push(other, 'you', `[TensorSquare helper help_abcdef]\n\n${SECRET}`, undefined, 'mcp');
  t3.ask(other, [{ id: 'two', question: SECRET, options: [] }]);
  await p.hub.sync();
  assert.deepEqual([p.hub.openQuestions().length, p.hub.helpersToday()], [0, 2]);
});

test('every helper of today counts, whatever its title says now, and none starts before that is known', async (t) => {
  const { p, t3, post } = await shop(t);
  t3.projects.push({ id: 'scratch', title: 'No project', workspaceRoot: '/t3/scratch', env: t3.environmentId });
  const mark = (code: string, projectId: string) => t3.push(t3.add({ title: 'A better title', projectId, status: 'completed' }), 'you', `[TensorSquare helper help_${code}]\n\nWork.`, undefined, 'mcp');
  mark('abcdef', 'p1');
  mark('ghijkl', 'scratch');
  await p.hub.sync();
  await p.hub.sync();
  assert.equal(p.hub.helpersToday(), 2, 'each once');
  await post('settings/set', { patch: { nightlyCap: 2 } });
  assert.equal((await post('share/make', { about: 'Hello again', kind: 'post' })).status, 429);
});

test('a long day in T3 Code is read to its end before a helper may start', async (t) => {
  const { p, t3, post } = await shop(t);
  t3.projects.push({ id: 'scratch', title: 'No project', workspaceRoot: '/t3/scratch', env: t3.environmentId });
  const at = (n: number) => new Date(Date.now() - n * 1000).toISOString();
  t3.push(t3.add({ title: 'Renamed', projectId: 'scratch', status: 'completed', updatedAt: at(5000), createdAt: at(5000) } as any), 'you', '[TensorSquare helper help_abcdef]\n\nWork.', undefined, 'mcp');
  for (let i = 0; i < 1055; i++) t3.add({ title: `Task ${i}`, projectId: 'p1', status: 'completed', updatedAt: at(i), createdAt: at(i) } as any);
  p.db.run('DELETE FROM tasks');
  p.db.run(`DELETE FROM settings WHERE key LIKE 'mark:t3seen:%'`);
  (p.hub as any).looked.clear();
  await post('settings/set', { patch: { nightlyCap: 1 } });
  const first = await post('share/make', { about: 'Hello', kind: 'post' });
  assert.ok([503, 429].includes(first.status), `${first.status}`);
  await p.hub.sync();
  await p.hub.sync();
  assert.equal((await post('share/make', { about: 'Hello', kind: 'post' })).status, 429);
  assert.equal(launches(t3).length, 0);
});

test('Leftovers stop at the real minute a week ends, and leave room before it', async (t) => {
  const { p, t3 } = await shop(t), real = Date.now;
  t.after(() => (Date.now = real));
  const start = Math.floor(real() / 3_600_000) * 3_600_000 + 40 * 60_000;
  Date.now = () => start;
  p.settings.set({ leftovers: true });
  p.leftovers.wish('Write a glossary.');
  p.leftovers.type({ plan: 'Codex', used: 50, hoursLeft: 1 });
  assert.equal(p.leftovers.state().now[0]!.resets_at, start + 3_600_000);
  for (const min of [50, 65]) {
    Date.now = () => start + min * 60_000;
    assert.equal(await p.leftovers.tick(), false, `${min} minutes later`);
  }
  assert.equal(launches(t3).length, 0);
  // Two readings that name the end a little differently are one week, and the newer one counts.
  Date.now = () => start;
  p.db.run('DELETE FROM plan_readings');
  p.leftovers.put({ plan: 'Codex', window_min: 10_080, used: 40, resets_at: start + 50 * 60_000, at: start - 1000, source: 'a' });
  p.leftovers.put({ plan: 'Codex', window_min: 10_080, used: 41, resets_at: start + 52 * 60_000, at: start, source: 'a' });
  p.leftovers.put({ plan: 'Codex', window_min: 10_080, used: 39, resets_at: start + 49 * 60_000, at: start - 2000, source: 'a' });
  assert.deepEqual(p.db.all('SELECT used, resets_at FROM plan_readings').map((r) => ({ ...r })), [{ used: 41, resets_at: start + 52 * 60_000 }]);
  assert.equal(await p.leftovers.tick(), true);
});

test('an unfinished question comes along after midnight, with what was said and what was typed', async (t) => {
  const s = await shop(t), { p, get, post } = s, real = Date.now, start = Date.parse('2027-03-14T23:59:00-07:00');
  t.after(() => (Date.now = real));
  p.settings.set({ timeZone: 'America/Los_Angeles' });
  Date.now = () => start;
  for (const text of ['When will the new filter be ready?', 'Is there a free plan?', 'Does it work offline?']) await post('hear/add', { kind: 'question', text, platform: 'x' });
  const [a, b, c] = (await get('five')).questions, { file } = await upload(s, a.id, 'voice');
  Date.now = () => start + 120_000;
  const day2 = await get(`five?keep=${b.id}`);
  assert.deepEqual(day2.questions.slice(0, 2).map((q: any) => [q.id, q.recording]), [[a.id, file], [b.id, null]]);
  assert.ok(!day2.questions.some((q: any) => q.id === c.id) && day2.questions.length <= 3, 'an untouched one is not carried');
  assert.equal((await post('five/answer', { id: a.id, text: 'Next week', audio: file })).status, 200);
  // Thrown away only when the owner says so.
  const again = await upload(s, b.id, 'voice');
  assert.equal(again.status, 200);
  await post('five/unrecord', { id: b.id });
  assert.deepEqual([p.db.get('SELECT COUNT(*) n FROM files WHERE owner = ?', b.id)!.n, p.db.get('SELECT state FROM five WHERE id = ?', b.id)!.state], [0, 'open']);
});

test('a recording for an agent’s question stays when the agent has its answer from elsewhere', async (t) => {
  const s = await shop(t), { p, t3, get, post } = s, th = t3.add({ title: 'Ledger', projectId: 'p1' }), rid = t3.ask(th, [{ id: 'a', question: 'Which sea?', options: [] }]);
  await p.hub.sync();
  const q = (await get('five')).questions[0], { file } = await upload(s, q.id, 'voice');
  t3.requests.delete(rid);
  Object.assign(th, { status: 'running', waitingForInput: false });
  await p.hub.sync();
  const now = (await get('five')).questions.find((x: any) => x.id === q.id);
  assert.deepEqual([now.recording, now.waits], [file, false]);
  const r = await post('five/answer', { id: q.id, text: 'The North Sea', audio: file });
  assert.match(JSON.stringify(r.became), /Not sent to the agent/);
});

test('“I posted it”, “Pick this one” and “It still fits” are about the recording and film the owner saw', async (t) => {
  const s = await shop(t), { p, post } = s, eid = p.night.blank(), ep = () => p.night.get(eid);
  p.night.approve(eid);
  await upload(s, eid, 'voice', { rev: ep().rev, takes: ep().takes });
  await upload(s, eid, 'video', { rev: ep().rev, takes: ep().takes });
  const saw = { rev: ep().rev, takes: ep().takes };
  await upload(s, eid, 'voice', saw);
  await upload(s, eid, 'video', { rev: ep().rev, takes: ep().takes });
  assert.equal(ep().rev, saw.rev);
  assert.equal((await post('night/posted', { id: eid, url: 'https://x.com/a/status/9', ...saw })).status, 409);
  for (const x of ['night/posted', 'night/keepvoice', 'share/posted', 'share/pick', 'share/keepvoice']) assert.equal((await post(x, { id: eid, rev: saw.rev, takes: undefined })).status, 400, `${x} has to say which`);
  assert.equal((await post('night/posted', { id: eid, url: 'https://x.com/a/status/9' })).status, 200);
});

test('a second try gives the new draft, and the five minutes point at it', async (t) => {
  const { p, t3, get, post, work } = await shop(t);
  await work();
  t3.reply = () => ({ pieces: [] });
  const q = (await get('five')).questions[0];
  await post('five/answer', { id: q.id, text: 'It was the retry that did it.', draft: true });
  await p.hub.sync();
  const old = p.share.list()[0]!.id, r = await post('share/retry', { id: old });
  assert.ok(r.id && r.id !== old && p.share.get(r.id).status === 'making');
  assert.throws(() => p.share.get(old), /not here/);
  assert.match(JSON.stringify((await get('five')).questions[0].became), /being drafted from your words/);
});

test('the demo connects to no real T3 Code', async (t) => {
  const { post, get } = await shop(t);
  for (const [x, b] of [['t3/connect', { address: 'https://t3.example' }], ['t3/finish', { state: 's', code: 'c' }]] as const) {
    const r = await post(x, b);
    assert.deepEqual([r.status, /This is the demo/.test(r.error)], [409, true]);
  }
  assert.equal((await get('settings')).demo, true);
});

test('a machine this copy has no sign-in for does not say it works', async (t) => {
  const { p, dataDir, s } = await shop(t), id = p.hub.machines()[0]!.id, copy = fs.mkdtempSync(path.join(os.tmpdir(), 'square-test-'));
  assert.equal(p.hub.machines()[0]!.signedIn, true);
  p.db.run(`INSERT INTO machines(id, label, via, status) VALUES('linked', 'Server', ?, 'ok')`, id);
  p.db.raw.exec(`VACUUM INTO '${path.join(copy, 'square.db').replaceAll('\\', '/')}'`);
  void dataDir; void s;
  const again = await serve({ dataDir: copy, port: 0, botPort: 0, demo: true });
  t.after(async () => {
    await again.stop();
    fs.rmSync(copy, { recursive: true, force: true });
  });
  assert.deepEqual(again.parts.hub.machines().map((m) => [m.status, m.signedIn]), [['signin', false], ['signin', false]]);
  await assert.rejects(again.parts.share.make('post', { about: 'Hello' }), /Connect T3 Code first/);
});
void DAY;

test('a scene an agent left without its word is shown as plain words; the film is not lost, and the owner’s own editing still says what is missing', async (t) => {
  const { p, t3, work } = await shop(t);
  await work('Receipts', 'I fixed the receipt bug.');
  const say = (act: string, text: string, line = 'It fixed the bug.') => ({ act, line, small: '', text, secs: 3 });
  t3.reply = () => ({ worth: true, title: 'The fix', beats: [say('ask', ''), say('build', ''), say('build', 'MUCH TOO LONG'), say('build', 'FIX'), say('count', ''), say('happy', '')], facts: [], options: [{ label: 'One', task: 'Do one.' }, { label: 'Two', task: 'Do two.' }] });
  const id = await p.night.make();
  await p.hub.sync();
  const e = p.night.get(id);
  assert.deepEqual([e.status, e.beats.map((b: any) => [b.act, b.text])], ['draft', [['say', ''], ['say', ''], ['say', ''], ['build', 'FIX'], ['say', ''], ['happy', ''], ['vote', '']]]);
  assert.throws(() => p.night.edit(id, { beats: [say('build', ''), say('happy', '')] }), /What the scene shows is missing/);
});

test('a promise due today is due today on the owner’s calendar, whatever the hour, and late only the day after', async (t) => {
  const { p, get } = await shop(t);
  p.settings.set({ timeZone: 'Etc/UTC' });
  const midnight = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
  p.bank.settle({ project: KEY, kind: 'promise', subject: 'Import', statement: 'Import ships.', due: midnight });
  p.bank.settle({ project: KEY, kind: 'promise', subject: 'Export', statement: 'Export ships.', due: midnight - 1 });
  p.bank.settle({ project: KEY, kind: 'promise', subject: 'Print', statement: 'Print ships.', due: midnight + DAY });
  const why = Object.fromEntries((await get('five')).questions.map((q: any) => [q.text, q.why]));
  assert.deepEqual([why['You promised: Import ships. Where does it stand?'], why['You promised: Export ships. Where does it stand?'], why['You promised: Print ships. Where does it stand?']], ['It is due today', 'It was due', 'It is due within two days']);
});
