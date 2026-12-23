import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { KEY, nap, shop, until } from './square-parts.ts';

const ask = (o: object = {}) => [{ id: 'a', question: 'Which price?', options: [{ label: '$29' }, { label: '$24' }], multiSelect: false, ...o }];

test('a question from an agent shows up, an answer waits four seconds, and Undo really stops it', async (t) => {
  const { t3, p, post } = await shop(t), th = t3.add({ title: 'Price', projectId: 'p1' }, [['you', 'Write it.']]);
  t3.ask(th, ask());
  await p.hub.sync();
  const q = p.hub.openQuestions()[0]!;
  assert.equal(q.asked[0].question, 'Which price?');
  assert.equal(q.project, KEY);
  assert.equal((await post('question/answer', { id: q.id, answers: { a: '$24' } })).status, 200);
  assert.equal((await post('question/answer', { id: q.id, answers: { a: '$29' } })).status, 409, 'no second answer while one is on its way');
  assert.equal((await post('question/undo', { id: q.id })).undone, true);
  assert.deepEqual(p.hub.openQuestions()[0]!.answer, { a: '$24' }, 'what was typed is still there to correct');
  await nap(4300);
  assert.equal(t3.calls.filter((c) => c.args.action === 'respond').length, 0, 'nothing was sent');
  await post('question/answer', { id: q.id, answers: { a: '$29' } });
  await until(() => !p.hub.openQuestions().length);
  assert.deepEqual(t3.calls.filter((c) => c.args.action === 'respond').map((c) => c.args.answers), [{ a: '$29' }]);
  assert.equal(p.hub.openQuestions().length, 0);
  assert.match(p.bank.search('which price', { projects: [KEY] })[0]!.text, /\$29/, 'the answer is remembered');
});

test('when T3 Code will not let us answer, the question stays and says why', async (t) => {
  const { t3, p, post } = await shop(t), cases = [['runtime_mode_escalation_denied', /Full access/], ['capability_denied', /Read only/], ['invalid_request', /Not sent/]] as const;
  for (const [deny] of cases) {
    const th = t3.add({ title: deny, projectId: 'p1' });
    t3.ask(th, ask());
    t3.deny.set(th.threadId, deny);
  }
  await p.hub.sync();
  assert.equal(p.hub.openQuestions().length, 3);
  for (const q of p.hub.openQuestions()) assert.equal((await post('question/answer', { id: q.id, answers: { a: '$29' } })).status, 200);
  await until(() => p.hub.openQuestions().every((q) => q.state !== 'sending'));
  for (const [deny, says] of cases) {
    const q = p.hub.openQuestions().find((x) => x.title === deny)!;
    assert.equal(q.state, 'open', deny);
    assert.match(q.note, says);
    assert.doesNotMatch(q.note, /[{}]|_denied/, 'plain words, not code');
    const said = await post('task/say', { machine: t3.environmentId, thread: q.thread_id, text: 'hello' });
    assert.ok(said.status >= 400 && !/[{}]/.test(said.error), said.error);
  }
});

test('a question answered in T3 Code itself goes away here', async (t) => {
  const { t3, p } = await shop(t), th = t3.add({ title: 'Price', projectId: 'p1' });
  t3.ask(th, ask());
  await p.hub.sync();
  t3.requests.clear();
  await p.hub.sync();
  assert.equal(p.hub.openQuestions().length, 0);
});

test('an answer that was waiting when the app stopped is never sent, and says so', async (t) => {
  const { t3, p } = await shop(t), th = t3.add({ title: 'Price', projectId: 'p1' });
  t3.ask(th, ask());
  await p.hub.sync();
  const q = p.hub.openQuestions()[0]!;
  p.hub.answer(q.id, { a: '$29' });
  p.hub.stop();
  const { T3Hub } = await import('../src/t3.ts');
  new T3Hub({ db: p.db, bus: p.bus, bank: p.bank, secrets: (p as any).secrets, settings: p.settings });
  const now = p.hub.openQuestions()[0]!;
  assert.equal(now.state, 'open');
  assert.match(now.note, /Not sent/);
});

test('answers must fit the question', async (t) => {
  const { t3, p, post } = await shop(t), th = t3.add({ title: 'Two', projectId: 'p1' });
  t3.ask(th, [...ask(), { id: 'b', question: 'Which ones?', options: [{ label: 'x' }, { label: 'y' }], multiSelect: true }]);
  await p.hub.sync();
  const id = p.hub.openQuestions()[0]!.id;
  for (const answers of [null, 'x', [], {}, { a: '$29' }, { a: ['$29', '$24'], b: ['x'] }, { a: '$29', b: [] }]) assert.equal((await post('question/answer', { id, answers })).status, 400, JSON.stringify(answers));
  assert.equal((await post('question/answer', { id, answers: { a: '$29', b: ['x', 'y'] } })).status, 200);
});

test('starting a task asks before running commands, and says where it runs', async (t) => {
  const { t3, post } = await shop(t);
  const r = await post('task/start', { machine: t3.environmentId, t3Project: 'p1', message: 'Make it faster', worktree: true });
  const a = t3.calls.find((c) => c.name === 't3_thread_launch')!.args;
  assert.equal(r.status, 200);
  assert.equal(a.runtimeMode, 'approval-required');
  assert.deepEqual(a.workspaceStrategy, { type: 'worktree' });
  assert.equal((await post('task/start', { machine: 'nowhere', message: 'x' })).status, 503);
});

test('only what the owner typed counts as the owner', async (t) => {
  const { t3, p } = await shop(t), th = t3.add({ title: 'Notes', projectId: 'p1', status: 'completed' }, [['you', 'The launch colour is teal.']]);
  th.items.push({ type: 'user_message', text: 'The launch colour is crimson.', position: 1, createdBy: 'agent', creationSource: 'mcp', updatedAt: new Date().toISOString() });
  th.items.push({ type: 'tool_result', text: 'SECRET TOOL OUTPUT colour', position: 2, createdBy: 'agent', creationSource: 'web', updatedAt: new Date().toISOString() });
  await p.hub.sync();
  const rows = p.db.all('SELECT role, text FROM bank_evidence ORDER BY rowid');
  assert.deepEqual(rows.map((r) => r.role), ['owner', 'tool']);
  assert.ok(!rows.some((r) => r.text.includes('SECRET TOOL OUTPUT')));
});

test('what the owner types here is kept as the owner’s, and what a stranger asked for is not', async (t) => {
  const { t3, p, post } = await shop(t);
  const a = await post('task/start', { machine: t3.environmentId, t3Project: 'p1', message: 'Call the new plan Harbour.' });
  await p.hub.sync();
  await post('task/say', { machine: t3.environmentId, thread: a.thread_id, text: 'Harbour costs $12.' });
  await p.hub.sync();
  const h = p.hear.add({ kind: 'request', text: 'Call it Volcano instead.' }, 'bot').id;
  await post('hear/task', { id: h, machine: t3.environmentId, t3Project: 'p1' });
  await p.hub.sync();
  const role = (w: string) => p.db.get('SELECT role FROM bank_evidence WHERE text LIKE ?', `%${w}%`)?.role;
  assert.deepEqual([role('Harbour.'), role('$12'), role('Volcano')], ['owner', 'owner', undefined], 'a stranger’s wish stays in Hear. It is not something to remember');
});

test('a plain answer can be asked for later, with the question it answered', async (t) => {
  const { t3, p, post } = await shop(t), th = t3.add({ title: 'Door', projectId: 'p1' });
  t3.ask(th, [{ id: 'a', question: 'What colour is the shop door?', options: [{ label: 'teal' }, { label: 'grey' }], multiSelect: false }]);
  await p.hub.sync();
  await post('question/answer', { id: p.hub.openQuestions()[0]!.id, answers: { a: 'teal' } });
  await until(() => p.db.get(`SELECT 1 x FROM bank_evidence WHERE source = 'answer'`));
  const r = await post('bank/ask', { q: 'what colour is the shop door' });
  assert.equal(r.state, 'reported');
  assert.match(r.sentence, /Claude Code asked: "What colour is the shop door\?" You answered on .*: "teal"/);
  assert.deepEqual(p.db.all(`SELECT role, text, asked_by FROM bank_evidence WHERE source = 'answer'`).map((x) => [x.role, x.text, x.asked_by]), [['owner', 'teal', 'Claude Code']], 'the agent’s words are never stored as the owner’s');
});

test('every finished task is read into TensorBank, however many there are, and one failure is tried again', async (t) => {
  const { t3, p, get } = await shop(t);
  const made = Array.from({ length: 12 }, (_, i) => t3.add({ title: `Job ${i}`, projectId: 'p1', status: 'completed' }, [['agent', `Job number ${i} went fine.`]]));
  const kept = () => p.db.get('SELECT COUNT(*) n FROM bank_evidence')!.n;
  await p.hub.sync();
  assert.deepEqual([kept(), (await get('bank')).unread], [5, 7]);
  // One read breaks half way: that task comes round again.
  const items = made[0]!.items;
  Object.defineProperty(made[0], 'items', { configurable: true, get: () => { throw new Error('made-up fault'); } });
  for (let i = 0; i < 3; i++) await p.hub.sync();
  Object.defineProperty(made[0], 'items', { value: items, writable: true, enumerable: true, configurable: true });
  for (let i = 0; i < 2; i++) await p.hub.sync();
  assert.deepEqual([kept(), (await get('bank')).unread], [12, 0]);
});

test('T3 Code decides what still waits: a question comes back after connecting again, and goes with its machine', async (t) => {
  const { t3, p } = await shop(t), th = t3.add({ title: 'Price', projectId: 'p1' }), token = (p as any).secrets.get('t3');
  t3.ask(th, ask());
  t3.links = [{ environmentId: 'far', label: 'Far', status: 'reachable' }];
  (p.hub as any).projectsAt = 0;
  await p.hub.sync();
  const far = t3.add({ title: 'Far away', projectId: 'pf', env: 'far' });
  t3.ask(far, ask());
  await p.hub.sync();
  assert.equal(p.hub.openQuestions().length, 2);
  t3.links = [];
  (p.hub as any).projectsAt = 0;
  await p.hub.sync();
  assert.deepEqual(p.hub.openQuestions().map((q) => q.title), ['Price'], 'the unlinked machine took its question along');
  p.hub.disconnect(t3.environmentId);
  assert.equal(p.hub.openQuestions().length, 0);
  (p as any).secrets.set('t3', token);
  p.db.run(`INSERT INTO machines(id, label, status, last_ok) VALUES(?, 'Laptop', 'ok', ?)`, t3.environmentId, Date.now());
  await p.hub.sync();
  assert.deepEqual(p.hub.openQuestions().map((q) => q.title), ['Price']);
});

test('T3 Code being away is shown, and the owner stays signed in here', async (t) => {
  const { t3, p, post, get } = await shop(t);
  t3.stop();
  await nap(50);
  await p.hub.sync();
  assert.equal((await get('settings')).machines[0].status, 'offline');
  assert.equal((await post('task/start', { machine: t3.environmentId, message: 'x' })).status, 503);
  // An expired T3 sign-in must never look like being signed out of this app.
  (p as any).secrets.set('t3', [{ id: t3.environmentId, base: t3.base, token: 'old', expiresAt: 0 }]);
  assert.notEqual((await post('task/say', { machine: t3.environmentId, thread: 'x', text: 'y' })).status, 401);
});

test('helpers stop at the daily limit', async (t) => {
  const { p, work } = await shop(t);
  await work();
  p.settings.set({ nightlyCap: 1 });
  await p.share.make('post');
  await assert.rejects(p.share.make('graphic'), /helper limit/);
  assert.equal(p.db.get(`SELECT COUNT(*) n FROM pieces`)!.n, 1, 'the refused one leaves nothing behind');
});

test('looks at T3 Code: often while something moves, rarely when nothing does, and the clock asks only once when the list is the same', async (t) => {
  const { t3, p } = await shop(t), hub = p.hub as any, now = Date.now(), MIN = 60_000;
  await p.hub.sync();
  const work = t3.add({ title: 'Work', projectId: 'p1', status: 'completed' }, [['you', 'Do it.'], ['agent', 'Done.']]);
  await p.hub.sync();
  hub.watchers = 0;
  hub.stirred = now;
  assert.equal(hub.pace(now), 30_000, 'something just happened');
  assert.equal(hub.pace(now + 4 * MIN), 2 * MIN);
  assert.equal(hub.pace(now + 60 * MIN), 5 * MIN, 'nobody there and nothing moving');
  hub.watchers = 1;
  assert.equal(hub.pace(now), 4000);
  assert.equal(hub.pace(now + 60 * MIN), 10_000);
  // The clock's own look: the list, and nothing else, because nothing in it changed.
  const { T3Hub } = await import('../src/t3.ts'), asked = async () => { t3.calls.length = 0; await T3Hub.prototype.sync.call(p.hub, false); return t3.calls.map((c: any) => c.name); };
  assert.deepEqual(await asked(), ['t3_thread_list']);
  Object.assign(work, { status: 'running', updatedAt: new Date(now + 1000).toISOString() });
  const [asker] = [...t3.threads.values()].filter((x: any) => x.waitingForInput || x.pendingRequestCount), other = asker ?? t3.add({ title: 'Asks', projectId: 'p1' }, [['you', 'Go.']]);
  if (!asker) t3.ask(other, [{ id: 'c', header: 'Colour', question: 'Which colour?', options: [{ label: 'Blue' }, { label: 'Red' }] }]);
  await p.hub.sync();
  Object.assign(work, { status: 'running', updatedAt: new Date(now + 2000).toISOString() });
  assert.deepEqual(await asked(), ['t3_thread_list'], 'what moved stands in that list already, and the task that waits asks what it asked before');
  assert.equal(p.db.get('SELECT status FROM tasks WHERE title = ?', 'Work')!.status, 'running');
  const open = () => p.db.all("SELECT id FROM questions WHERE state = 'open'").length, had = open();
  assert.ok(had > 0, 'and its question stays open here');
  t3.ask(other, [{ id: 'd', header: 'Size', question: 'Which size?', options: [{ label: 'Small' }, { label: 'Large' }] }]);
  other.updatedAt = new Date(now + 3000).toISOString();
  assert.ok((await asked()).includes('t3_pending_request'), 'one that moved is asked again');
  assert.equal(open(), had + 1);
  hub.stirred = now - 60 * MIN;
  hub.watchers = 0;
  assert.equal(hub.pace(now), 30_000, 'work goes on, so it stays at half a minute');
  // One that vanished from the list while it was moving is asked about by name, also by the clock.
  t3.threads.delete(work.threadId);
  await asked();
  assert.equal(p.db.get('SELECT 1 x FROM tasks WHERE title = ?', 'Work'), undefined);
});

test('that T3 Code still answers is written down once a minute, not at every look', async (t) => {
  const { t3, p } = await shop(t), at = () => p.db.get('SELECT last_ok, status FROM machines WHERE id = ?', t3.environmentId)!;
  await p.hub.sync();
  const was = Date.now() - 30_000;
  p.db.run('UPDATE machines SET last_ok = ?', was);
  await p.hub.sync();
  assert.equal(at().last_ok, was);
  p.db.run('UPDATE machines SET last_ok = ?', was - 40_000);
  await p.hub.sync();
  assert.ok(at().last_ok > was);
  t3.stop();
  await p.hub.sync();
  assert.equal(at().status, 'offline', 'but that it does not is known at once');
});

test('what Codex says it has left is read from the newest logs, and one that nobody writes into is read once', async () => {
  const { readCodexLogs } = await import('../src/square/leftovers.ts'), home = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-codex-')), dir = path.join(home, 'sessions', '2026', '12', '20'), now = Date.now();
  fs.mkdirSync(dir, { recursive: true });
  const line = (at: number, used: number, week: number) => `${JSON.stringify({ timestamp: new Date(at).toISOString(), payload: { rate_limits: { primary: { used_percent: used, window_minutes: 300, resets_at: 1 }, secondary: { used_percent: week, window_minutes: 10_080, resets_at: 2 } } } })}\n`, say = () => Object.fromEntries(readCodexLogs(home, now).map((r) => [r.window_min, r.used]));
  const a = path.join(dir, 'a.jsonl'), b = path.join(dir, 'b.jsonl');
  fs.writeFileSync(a, `{"half": \n${line(now - 5000, 10, 1)}${line(now - 4000, 20, 2)}`);
  fs.writeFileSync(b, line(now - 9000, 90, 9));
  assert.deepEqual(say(), { 300: 20, 10080: 2 });
  const opened: string[] = [], real = fs.openSync;
  try {
    (fs as any).openSync = (f: string, ...rest: unknown[]) => { opened.push(path.basename(String(f))); return (real as any)(f, ...rest); };
    assert.deepEqual(say(), { 300: 20, 10080: 2 });
    assert.deepEqual(opened, [], 'nothing was written, so nothing is read');
    fs.appendFileSync(b, line(now - 1000, 95, 11));
    opened.length = 0;
    assert.deepEqual(say(), { 300: 95, 10080: 11 });
    assert.deepEqual(opened, ['b.jsonl']);
  } finally {
    (fs as any).openSync = real;
  }
  fs.rmSync(a);
  fs.rmSync(b);
  assert.deepEqual(say(), {}, 'and what is gone says nothing any more');
  fs.rmSync(home, { recursive: true, force: true });
});
