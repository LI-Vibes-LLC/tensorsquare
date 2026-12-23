// Forgetting follows the words, not only the place they came from; and an agent this app started is known as such for good. Made-up data only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { scrub } from '../src/square/scrub.ts';
import { AGENT, KEY, nap, shop, until } from './square-parts.ts';

const TABLES = ['pieces', 'episodes', 'five', 'questions', 'tasks', 'calls', 'guesses', 'wishes', 'heard', 'settings', 'bank_evidence', 'bank_facts', 'bank_changes', 'bank_gone'];
const everywhere = (p: any) => JSON.stringify(TABLES.map((x) => p.db.all(`SELECT * FROM ${x}`)));
const find = (p: any, words: string) => p.db.get('SELECT id FROM bank_evidence WHERE text LIKE ? ORDER BY rowid', `%${words}%`)?.id as string;
const last = (t3: any) => String(t3.calls.filter((c: any) => c.name === 't3_thread_launch').at(-1)?.args.message);

test('the name of a task made from forgotten words goes, everywhere it was repeated, and does not come back', async (t) => {
  const { p, t3, get, post } = await shop(t), first = 'Move ChartreuseHarbor to the new warehouse before Easter.';
  const th = t3.add({ title: 'Move ChartreuseHarbor to the new warehouse', projectId: 'p1', status: 'completed' }, [['you', first], ['agent', 'Done, all of it is there.']]);
  await p.hub.sync();
  await get('five'); // makes a question with the name of the task in it
  assert.ok(JSON.stringify(p.db.all('SELECT text FROM five')).includes('ChartreuseHarbor'));
  const ev = find(p, first), list = await get(`forgets?evidence=${ev}`);
  assert.deepEqual(list.other, ['the name of a task', 'a question from your five minutes', 'the label on another message']);
  await post('bank/forget', { evidence: ev, seen: list.seen });
  assert.ok(!everywhere(p).includes('ChartreuseHarbor'));
  assert.ok(!JSON.stringify(await get('find?q=ChartreuseHarbor')).includes('ChartreuseHarbor'));
  assert.ok(find(p, 'all of it is there'), 'what the agent said is not theirs to lose');
  // T3 Code still has the old name, and says so at every look.
  Object.assign(th, { updatedAt: new Date(Date.now() + 5000).toISOString(), status: 'running' });
  await p.hub.sync();
  assert.deepEqual(p.db.all('SELECT title, status FROM tasks').map((x) => [x.title, x.status]), [['A task', 'running']]);
  await get('five');
  assert.ok(!everywhere(p).includes('ChartreuseHarbor'));
});

test('a question put together from two facts goes when either is forgotten, and the owner’s answer stays', async (t) => {
  const { p, get, post } = await shop(t), old = 'MagentaHarbor old project name';
  const f = await post('bank/settle', { project: KEY, kind: 'decision', subject: 'Brand name', statement: old, value: old });
  await nap(10);
  p.bank.suggest({ project: KEY, kind: 'decision', subject: 'Brand name', statement: 'New identity', value: 'New identity', level: 'agent' } as any);
  const q = (await get('five')).questions.find((x: any) => x.kind === 'conflict');
  await post('five/answer', { id: q.id, text: 'The new one please.' });
  await post('bank/retire', { id: f.id, why: 'Outdated' });
  await post('bank/forget', { fact: f.id });
  assert.ok(!everywhere(p).includes('MagentaHarbor'), everywhere(p));
  assert.ok(find(p, 'The new one please.'), 'the answer is the owner’s own');
  assert.equal(p.db.get('SELECT answer FROM five WHERE id = ?', q.id)!.answer, 'The new one please.');
  assert.deepEqual((await get('find?q=MagentaHarbor')).memory, []);
});

test('what an agent asked goes with the words in it: answered ones keep the answer, waiting ones are left to T3 Code', async (t) => {
  const { p, t3, get, post } = await shop(t), said = 'The launch code for CobaltHarbor is written on the door.';
  const src = t3.add({ title: 'Door', projectId: 'p1', status: 'completed' }, [['you', said]]);
  void src;
  for (const x of ['One', 'Two']) t3.ask(t3.add({ title: x, projectId: 'p1' }), [{ id: 'a', question: `Is it right that the launch code for CobaltHarbor is written on the door? (${x})`, options: [{ label: 'Yes' }] }]);
  await p.hub.sync();
  const [a, b] = p.hub.openQuestions();
  await post('question/answer', { id: a!.id, answers: { a: 'Paint over it.' } });
  await (p.hub as any).sendAnswer(a!.id);
  const ev = find(p, said), list = await get(`forgets?evidence=${ev}`);
  await post('bank/forget', { evidence: ev, seen: list.seen });
  assert.ok(!everywhere(p).includes('CobaltHarbor'));
  assert.ok(find(p, 'Paint over it.'));
  const row = p.db.get('SELECT state, note FROM questions WHERE id = ?', b!.id)!;
  assert.deepEqual([row.state, row.note], ['gone', 'You forgot words in it. Answer it in T3 Code.']);
  await p.hub.sync();
  assert.equal(p.hub.openQuestions().length, 0, 'it is not read in again');
  assert.ok(!everywhere(p).includes('CobaltHarbor'));
});

test('an agent’s background that nothing is quoted from is not kept, and a draft that repeats forgotten words goes', async (t) => {
  const { p, get, post, work } = await shop(t), said = 'We sold 14 memberships in Portland.';
  await work('Sales', said);
  const draft = (text: string, sources: object[] = []) => p.share.fromAgent('post', { title: 'Club news', text, material: [{ ref: 'board', text: said, title: 'Portland' }], sources }, AGENT, KEY).id;
  const quiet = draft('A good week for the club.'), loud = draft('Guess what: we sold 14 memberships in Portland!'), cited = draft('14 memberships.', [{ claim: '14 memberships.', ref: 'board', quote: 'sold 14 memberships' }]);
  assert.ok(!JSON.stringify(p.db.get('SELECT origin FROM pieces WHERE id = ?', quiet)).includes('memberships'), 'nobody could say later where it came from');
  p.leftovers.wish('Write to everyone. We sold 14 memberships in Portland, so thank them.');
  const ev = find(p, said), list = await get(`forgets?evidence=${ev}`);
  assert.deepEqual([list.drafts.length, list.other.filter((x: string) => x.includes('wish'))], [2, ['a wish']]);
  await post('bank/forget', { evidence: ev, seen: list.seen });
  for (const id of [loud, cited]) assert.throws(() => p.share.get(id), /not here/);
  assert.equal(p.share.get(quiet).body.text, 'A good week for the club.');
  assert.ok(!everywhere(p).includes('Portland'));
});

test('every copy of the same words goes, and other work that only sounds alike stays', async (t) => {
  const { p, get, post, work } = await shop(t), said = 'The harbour crane must be greased with walnut oil every second Tuesday.';
  await work('One', said);
  await work('Two', said);
  await work('Three', 'I greased the harbour crane yesterday and it is quiet now.');
  const ev = find(p, said), list = await get(`forgets?evidence=${ev}`);
  assert.deepEqual([list.copies, list.projects], [2, [KEY]]);
  await post('bank/forget', { evidence: ev, seen: list.seen });
  assert.ok(!everywhere(p).includes('walnut'));
  assert.ok(find(p, 'it is quiet now'));
});

test('a database from before the Forget loses the same things again at its next start', async (t) => {
  const { p, t3, get, post } = await shop(t), said = 'Put VermilionHarbor on the front page of the shop.';
  t3.add({ title: 'Put VermilionHarbor on the front page', projectId: 'p1', status: 'completed' }, [['you', said], ['agent', 'It is there now.']]);
  await p.hub.sync();
  await get('five');
  const piece = p.share.fromAgent('post', { title: 'Front page', text: 'I put VermilionHarbor on the front page of the shop today.', material: [], sources: [] }, AGENT, KEY).id;
  const old = Object.fromEntries(['tasks', 'five', 'pieces'].map((x) => [x, p.db.all(`SELECT * FROM ${x}`)]));
  await post('bank/forget', { evidence: find(p, said) });
  assert.ok(!everywhere(p).includes('VermilionHarbor'));
  // The rows as an older backup holds them, with the list of what was erased beside it. The words themselves are not on that list.
  for (const [x, rows] of Object.entries(old)) {
    p.db.run(`DELETE FROM ${x}`);
    for (const r of rows) p.db.run(`INSERT INTO ${x}(${Object.keys(r)}) VALUES(${Object.keys(r).map(() => '?')})`, ...Object.values(r));
  }
  assert.ok(everywhere(p).includes('VermilionHarbor'));
  scrub(p.db, p.files, p.bank);
  assert.ok(!everywhere(p).includes('VermilionHarbor'));
  assert.throws(() => p.share.get(piece), /not here/);
});

test('an agent this app started is known by its mark: never memory, always counted, in any copy of the database', async (t) => {
  const { p, t3, post, work } = await shop(t);
  t3.projects.push({ id: 'scratch', title: 'No project', workspaceRoot: '/home/example/.t3/scratch', env: t3.environmentId });
  (p.hub as any).projectsAt = 0;
  await work('Plan', 'The DianthusHarbor plan was checked and signed by all of us.');
  p.settings.set({ nightlyCap: 1 });
  // T3 Code has it already, and has not answered yet.
  let go = () => {};
  const gate = new Promise<void>((r) => (go = r)), real = (t3 as any).tool.bind(t3);
  (t3 as any).handled = true;
  (t3 as any).tool = (n: string, a: any) => real(n, a);
  t3.wait = () => undefined;
  const made = post('share/make', { kind: 'post' });
  await until(() => last(t3).includes('DianthusHarbor'));
  await made;
  void gate;
  go();
  const memory = () => p.db.all(`SELECT project FROM bank_evidence WHERE text LIKE '%You draft for a solo founder%'`).length;
  // As if the answer never came, or this is an older copy of the database that knows nothing of it.
  p.db.run('DELETE FROM helpers');
  p.db.run('DELETE FROM tasks');
  p.db.run(`DELETE FROM settings WHERE key LIKE 'mark:t3%'`);
  for (const x of t3.threads.values()) if (x.schema) x.status = 'completed';
  await p.hub.sync();
  await p.hub.sync();
  assert.equal(memory(), 0);
  assert.equal(p.db.get(`SELECT COUNT(*) n FROM tasks WHERE helper = 0`)!.n, 1);
  assert.deepEqual([p.hub.helpersToday(), p.hub.helpers().length], [1, 0], 'it counts, and is not shown as something being made');
  assert.equal((await post('share/make', { kind: 'post' })).status, 429);
  // Someone gave it another name in T3 Code. Its first line still says what it is.
  p.db.run('DELETE FROM tasks');
  p.db.run(`DELETE FROM settings WHERE key LIKE 'mark:t3%'`);
  for (const x of t3.threads.values()) if (x.schema) x.title = 'My notes';
  await p.hub.sync();
  await p.hub.sync();
  assert.equal(memory(), 0);
});

test('after a start, no agent is started before T3 Code said what ran today', async (t) => {
  const { p, t3, post, work } = await shop(t);
  await work();
  p.settings.set({ nightlyCap: 1 });
  t3.add({ title: 'Draft: post (TensorSquare helper ab_-9Z)', projectId: 'p1', status: 'completed' }, [['agent', 'x']]);
  (p.hub as any).looked.clear();
  assert.equal((await post('share/make', { kind: 'post' })).status, 429, 'one ran already, so the limit is used up');
  (p.hub as any).looked.clear();
  p.settings.set({ nightlyCap: 5 });
  t3.wait = (n) => {
    if (n === 't3_thread_list') throw new Error('Not now.');
  };
  assert.notEqual((await post('share/make', { kind: 'post' })).status, 200);
});

test('a real project called “No project” keeps its own place; only T3 Code’s scratch goes to General', async (t) => {
  const { p, t3 } = await shop(t), env = t3.environmentId;
  t3.projects.push({ id: 'a', title: 'No project', workspaceRoot: '/home/example/client', repositoryIdentity: { canonicalKey: 'example.com/green' }, env }, { id: 'b', title: 'No project', workspaceRoot: '/home/example/other', env }, { id: 'c', title: 'No project', workspaceRoot: '/home/example/.t3/scratch', env });
  for (const x of ['a', 'b', 'c']) t3.add({ title: `Task ${x}`, projectId: x, status: 'completed' }, [['you', `Confidential plan ${x} for the harbour.`]]);
  (p.hub as any).projectsAt = 0;
  await p.hub.sync();
  await p.hub.sync();
  const at = (x: string) => p.db.get('SELECT project FROM bank_evidence WHERE text LIKE ?', `Confidential plan ${x}%`)?.project;
  assert.equal(at('a'), 'example.com/green');
  assert.ok(at('b') && at('b') !== 'general', String(at('b')));
  assert.equal(at('c'), 'general');
  assert.deepEqual(p.hub.t3Projects().map((x) => x.id).sort(), ['a', 'b', 'p1'], 'scratch is not a place to choose');
});

test('a task named with nothing but the forgotten words loses its name, and no question is made from what is left', async (t) => {
  const { p, t3, get, post } = await shop(t), said = 'ChartreuseHarbor is the internal name.';
  t3.add({ title: said, projectId: 'p1', status: 'completed' }, [['you', said]]);
  await p.hub.sync();
  await post('bank/forget', { evidence: find(p, said) });
  assert.ok(!everywhere(p).includes('ChartreuseHarbor'));
  assert.deepEqual((await get('find?q=ChartreuseHarbor')).tasks, []);
  assert.deepEqual((await get('five')).questions, []);
});

test('Forget says what stays, and a yes to another list is no yes', async (t) => {
  const { p, base, cookie, get, post } = await shop(t), said = 'Our palette is called IndigoHarbor from now on.';
  p.bank.addEvidence({ project: KEY, source: 'answer', ref: 'five/x', author: 'You', role: 'owner', text: said });
  await post('bank/settle', { project: KEY, kind: 'lesson', subject: 'Palette', statement: said });
  const ev = find(p, said), list = await get(`forgets?evidence=${ev}`);
  assert.deepEqual([list.copies, list.stay], [1, 1], 'the lesson is the owner’s own, and they are told');
  const bare = await fetch(`${base}/api/bank/forget`, { method: 'POST', headers: { origin: base, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ evidence: ev }) });
  assert.equal(bare.status, 409);
  assert.equal((await post('bank/forget', { evidence: ev, seen: list.seen })).status, 200);
  assert.equal(p.db.get('SELECT statement FROM bank_facts')!.statement, said);
});
