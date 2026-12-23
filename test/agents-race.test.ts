// Between a question and its answer things go on: rights are taken away, somebody else presses, what the line said is not so any more. And an answer that was only sent off has not arrived.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from '../src/main.ts';
import { ScreenBus } from '../src/app.ts';
import { door } from './agents-parts.ts';
import { DAY, KEY, nap, until } from './square-parts.ts';

const NIGHTS = { patch: { nights: true } }, rows = (p: any) => p.db.all('SELECT state, word, why, undo FROM agent_acts ORDER BY rowid');
/** Holds the next look at what the owner answered until it is let go. */
const hold = (t3: any) => {
  let go = () => {}, there = () => {};
  const gate = new Promise<void>((ok) => (go = ok)), reached = new Promise<void>((ok) => (there = ok));
  t3.wait = (name: string, a: any) => { if (name !== 't3_thread_read' || a.limit !== 60) return; t3.wait = () => undefined; there(); return gate; };
  return { go, reached };
};

test('What the owner changed while T3 Code was asked holds for the yes that comes back', async (t) => {
  const d = await door(t), { p, t3, post } = d;
  const during = async (name: string, change: (a: any, id: string) => unknown, why: RegExp, state: string) => {
    const a = await d.begin(name), r = await a.do('settings/set', NIGHTS), id = d.ticketOf(r);
    d.answers(a.th, r, 'yes');
    const h = hold(t3), pending = a.ticket(id);
    await h.reached;
    await change(a, id);
    h.go();
    const x = await pending;
    assert.match(x.text, why, name);
    assert.deepEqual([p.settings.get('nights'), p.db.get('SELECT state FROM agent_acts WHERE id = ?', id)!.state], [false, state], name);
    await d.rights({});
  };
  await during('look only', () => post('rights/set', { patch: { all: 'look' } }), /Not allowed any more.*look only/, 'failed');
  await during('this one never', () => post('rights/set', { patch: { acts: { 'settings/set': 'none' } } }), /Not allowed any more.*switched this one off/, 'failed');
  await during('kept out', (a) => post('rights/set', { patch: { conns: { [a.id]: 'none' } } }), /did not let this connection/, 'asks');
  await during('removed', (a) => p.connections.revoke(a.id), /was removed/, 'asks');
  await during('too late', (_, id) => p.db.run('UPDATE agent_acts SET until = 1 WHERE id = ?', id), /too old/, 'asks');
  await during('refused here', (_, id) => post('rights/answer', { id, yes: false }), /The owner said no/, 'no');
  // The same after any other wait: a first call that has to look into T3 Code, and something that is only read.
  const a = await d.begin('first call'), h = hold(t3), first = a.do('settings/set', NIGHTS);
  await h.reached;
  await post('rights/set', { patch: { areas: { settings: 'none' } } });
  h.go();
  assert.match((await first).text, /Not allowed/);
  await d.rights({});
  const g = Promise.withResolvers<void>(), b = await d.begin('reads');
  t3.wait = (name: string) => (name === 't3_thread_read' ? g.promise : undefined);
  const read = b.look('talk', { with: { machine: t3.environmentId, thread: b.th.threadId } });
  await nap(30);
  await post('rights/set', { patch: { areas: { tasks: 'none' } } });
  g.resolve();
  assert.match((await read).text, /Not allowed/);
});

test('One yes or no wins, and whoever comes second hears what really happened', async (t) => {
  const d = await door(t), { p, t3, post, get } = d, both = async (chat: string, press: boolean) => {
    p.settings.set({ nights: false });
    const a = await d.begin(`${chat} ${press}`), r = await a.do('settings/set', NIGHTS), id = d.ticketOf(r);
    d.answers(a.th, r, chat);
    const h = hold(t3), pending = a.ticket(id);
    await h.reached;
    const x = await post('rights/answer', { id, yes: press });
    h.go();
    return { said: (await pending).text, x, row: p.db.get('SELECT state, word, undo FROM agent_acts WHERE id = ?', id)! };
  };
  const no = await both('no', true);
  assert.match(no.said, /^It is done: Change settings: nights on/);
  assert.deepEqual([no.x.state, p.settings.get('nights'), no.row.state, no.row.word], ['done', true, 'done', 'You pressed Yes']);
  assert.ok(no.row.undo, 'and it can still be taken back');
  const yes = await both('yes', false);
  assert.match(yes.said, /The owner said no/);
  assert.deepEqual([p.settings.get('nights'), yes.row.state, yes.row.word], [false, 'no', 'You pressed No']);
  // Two looks at the same yes at once do it once. So do two presses.
  p.settings.set({ nights: false });
  const a = await d.begin('twice'), r = await a.do('bank/settle', { project: KEY, subject: 'X', statement: 'Something holds' }), id = d.ticketOf(r);
  d.answers(a.th, r, 'yes');
  const two = await Promise.all([a.ticket(id), a.ticket(id)]);
  assert.ok(two.every((x) => /^(?:Done|It is (?:done|still under way))/.test(x.text)), two.map((x) => x.text).join('\n'));
  assert.equal(p.bank.facts({ project: KEY }).length, 1);
  const w = d.ticketOf(await a.do('settings/set', NIGHTS)), pressed = await Promise.all([post('rights/answer', { id: w, yes: true }), post('rights/answer', { id: w, yes: true }), post('rights/answer', { id: w, yes: false })]);
  assert.deepEqual(pressed.map((x) => x.status).sort(), [200, 409, 409]);
  // An Undo pressed twice takes one thing back.
  const did = (await get('rights')).did.find((x: any) => x.id === w);
  assert.deepEqual((await Promise.all([post('rights/undo', { id: did.id }), post('rights/undo', { id: did.id })])).map((x) => x.status).sort(), [200, 409]);
});

test('A press here is held to the same: rights, a connection that is gone, and what the line said', async (t) => {
  const d = await door(t), { p, post, get } = d, a = await d.begin('One'), b = await d.begin('Two');
  const one = d.ticketOf(await a.do('settings/set', NIGHTS));
  await d.rights({ all: 'look' });
  const x = await post('rights/answer', { id: one, yes: true });
  assert.ok(x.status === 403 && /You set “Settings” to look only/.test(x.error), JSON.stringify(x));
  assert.equal((await get('make')).wants.length, 0, 'it does not stay on the card');
  await d.rights({});
  const two = d.ticketOf(await b.do('settings/set', NIGHTS));
  p.connections.revoke(b.id);
  assert.match((await post('rights/answer', { id: two, yes: true })).error, /was removed/);
  const three = d.ticketOf(await a.do('bank/settle', { project: KEY, kind: 'rule', subject: 'Shipping', statement: 'We ship on Mondays' }));
  p.bank.settle({ project: KEY, kind: 'rule', subject: 'Shipping', statement: 'We ship on Fridays', exception: 'before holidays' });
  assert.match((await post('rights/answer', { id: three, yes: true })).error, /changed since it was asked for/);
  assert.deepEqual([p.settings.get('nights'), p.bank.standing(KEY, 'Shipping')!.statement], [false, 'We ship on Fridays']);
  assert.deepEqual(rows(p).map((r: any) => r.state), ['failed', 'failed', 'failed']);
});

test('A yes goes for what the line said. When that is not so any more, it is asked anew', async (t) => {
  const d = await door(t), { p } = d, a = await d.begin('Lines'), S = { project: KEY, kind: 'rule' as const, subject: 'Shipping', statement: 'We ship on Mondays' };
  const after = async (k: string, b: object, change: () => unknown) => {
    const r = await a.do(k, b), id = d.ticketOf(r);
    assert.ok(id, r.text);
    d.answers(a.th, r, 'yes');
    await change();
    const x = await a.ticket(id);
    assert.match(x.text, /changed since it was asked for/, `${k}: ${x.text}`);
    assert.ok(!x.ok);
    assert.match((await a.ticket(id)).text, /did not work/, 'and it stays so');
  };
  // Nothing stood there, then something. Something stood there, then something else, and then nothing.
  await after('bank/settle', S, () => p.bank.settle({ ...S, statement: 'We ship on Fridays', exception: 'before holidays' }));
  assert.equal(p.bank.standing(KEY, 'Shipping')!.statement, 'We ship on Fridays');
  await after('bank/settle', S, () => p.bank.settle({ ...S, statement: 'We ship on Fridays', exception: 'before Easter' }));
  await after('bank/settle', S, () => p.bank.retire(p.bank.standing(KEY, 'Shipping')!.id, 'over'));
  assert.equal(p.bank.standing(KEY, 'Shipping'), null);
  const f = p.bank.settle({ project: KEY, kind: 'rule', subject: 'Tests', statement: 'Tests run at night' });
  await after('bank/retire', { id: f.id, why: 'x' }, () => p.bank.settle({ project: KEY, kind: 'rule', subject: 'Night', statement: 'x', replaces: f.id }) && p.db.run("UPDATE bank_facts SET statement = 'Tests run at noon' WHERE id = ?", f.id));
  const piece = p.share.fromAgent('post', { title: 'T', text: 'It works.', material: [], sources: [] }, { actor: 'conn:x', name: 'Agent' }, KEY), v = p.share.get(piece.id);
  await after('share/bin', { id: piece.id, rev: v.rev, takes: v.takes }, () => p.share.edit(piece.id, { text: 'It works well.' }, v.rev));
  assert.ok(p.share.get(piece.id));
  await after('settings/set', { patch: { neverSay: 'Acme Ltd' } }, () => p.settings.set({ neverSay: 'Initech' }));
  assert.equal(p.settings.get('neverSay'), 'Initech');
  // Asked for once more, the line says how it stands now, and the old one is no ticket any more.
  const old = await a.do('bank/settle', S), one = d.ticketOf(old);
  p.bank.settle({ ...S, statement: 'We ship on Sundays' });
  const r = await a.do('bank/settle', S);
  assert.notEqual(d.ticketOf(r), one);
  assert.match(d.lineOf(r), /It replaces: “We ship on Sundays”/);
  assert.match((await a.ticket(one)).text, /changed since it was asked for/);
  d.answers(a.th, r, 'yes');
  assert.equal((await a.ticket(d.ticketOf(r))).text.split('\n')[0], `Done: ${d.lineOf(r)}`, 'the line that was approved, and not one that says it replaced itself');
  assert.doesNotMatch(d.lineOf(r), /It replaces: “We ship on Mondays”/);
  assert.match((await a.ticket(d.ticketOf(r))).text, /It replaces: “We ship on Sundays”/);
});

test('An answer to an agent is on its way until T3 Code took it, and failed when it did not', async (t) => {
  const d = await door(t), { p, t3, get, post } = d, a = await d.begin('One');
  const ask = async (title: string) => { const th = t3.add({ title, projectId: 'p1' }, [['you', 'Go.']]); t3.ask(th, [{ id: 'q', question: 'Which day?', options: [] }]); await p.hub.sync(); return { th, qid: p.db.get('SELECT id FROM questions WHERE thread_id = ?', th.threadId)!.id as string }; };
  const say = async (qid: string) => { const r = await a.do('question/answer', { id: qid, answers: { q: 'Friday' } }), id = d.ticketOf(r); d.answers(a.th, r, 'yes'); const x = await a.ticket(id); assert.match(x.text, /^It is on its way, and not there yet/); return id; };
  const state = (id: string) => p.db.get('SELECT state, why FROM agent_acts WHERE id = ?', id)!, listed = async (id: string) => (await get('rights')).did.find((x: any) => x.id === id);
  // It arrives.
  const one = await ask('Arrives'), good = await say(one.qid);
  assert.equal((await listed(good)).state, 'doing');
  assert.match((await a.ticket(good)).text, /on its way: T3 Code did not say yet/);
  await until(() => state(good).state !== 'doing');
  assert.equal(state(good).state, 'done');
  assert.match((await a.ticket(good)).text, /^It is done/);
  // A moment later T3 Code says that it still waits. Then it was not.
  p.db.run("UPDATE questions SET state = 'open', note = 'T3 Code still shows this as unanswered. Send it again.' WHERE id = ?", one.qid);
  assert.deepEqual((({ state, why }) => [state, why])(await listed(good)), ['failed', 'T3 Code still shows this as unanswered. Send it again.']);
  // T3 Code says no.
  const two = await ask('Refused');
  t3.deny.set(two.th.threadId, 'not_permitted');
  const bad = await say(two.qid);
  await until(() => state(bad).state !== 'doing');
  assert.equal(state(bad).state, 'failed');
  assert.match(state(bad).why, /^Not sent/);
  assert.match((await a.ticket(bad)).text, /It did not work: Not sent/);
  // The owner takes it back in time. Then it was not done, also when they answer it themselves after that.
  const three = await ask('Undone'), back = await say(three.qid);
  assert.equal((await post('question/undo', { id: three.qid })).undone, true);
  assert.deepEqual([state(back).state, state(back).why], ['failed', 'It was taken back before it went out.']);
  await post('question/answer', { id: three.qid, answers: { q: 'Monday' } });
  await until(() => p.db.get("SELECT 1 x FROM questions WHERE id = ? AND state = 'answered'", three.qid));
  assert.equal((await listed(back)).state, 'failed');
  // Nobody knows for a while. Then it turns out.
  const four = await ask('Lost');
  t3.lose = (name: string, x: any) => name === 't3_pending_request' && x.action === 'respond';
  const lost = await say(four.qid);
  await until(() => p.db.get("SELECT 1 x FROM questions WHERE id = ? AND state = 'unsure'", four.qid));
  t3.lose = () => false;
  assert.equal(state(lost).state, 'doing');
  await p.hub.sync();
  await until(() => state(lost).state !== 'doing');
  assert.equal(state(lost).state, 'done');
});

test('When the app stops under it, what was on its way is not called done', async (t) => {
  const d = await door(t), { p, t3, dataDir } = d, a = await d.begin('One'), th = t3.add({ title: 'Asks', projectId: 'p1' }, [['you', 'Go.']]);
  t3.ask(th, [{ id: 'q', question: 'Which day?', options: [] }]);
  await p.hub.sync();
  const r = await a.do('question/answer', { id: p.db.get('SELECT id FROM questions')!.id, answers: { q: 'Friday' } }), id = d.ticketOf(r);
  d.answers(a.th, r, 'yes');
  await a.ticket(id);
  p.db.run("INSERT INTO agent_acts(id, at, conn, who, action, line, state, until) VALUES('act_cut', ?, 'here', 'X', 'share/make', 'x', 'doing', ?)", Date.now(), Date.now() + DAY);
  // The same data, opened anew.
  const fs = await import('node:fs'), path = await import('node:path'), dir = path.join(dataDir, 'again');
  fs.mkdirSync(dir);
  p.db.raw.exec(`VACUUM INTO '${path.join(dir, 'square.db').replaceAll("'", "''").replaceAll('\\', '/')}'`);
  const x = build(dir, new ScreenBus()), { Agents } = await import('../src/agents.ts'), ag = new Agents({ parts: x, connections: x.connections } as any), did = ag.view().did;
  assert.deepEqual(['act_cut', id].map((i) => did.find((y: any) => y.id === i)!).map((y: any) => [y.state, /stopped while|restarted/.test(y.why)]), [['failed', true], ['failed', true]]);
  x.hub.stop();
  x.db.close();
});
