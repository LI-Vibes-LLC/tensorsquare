import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KEY, shop, until } from './square-parts.ts';

const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));
test('An answer that holds from now on is settled once it arrived, and the next agent that asks is shown it', async (t) => {
  const s = await shop(t), { t3, p, get, post } = s as any;
  const ask = (title: string, question: string) => { const x = t3.add({ title, projectId: 'p1' }, [['you', 'Go.']]); t3.ask(x, [{ id: 'q', header: 'Limit', question, options: [{ label: '100' }, { label: '500' }], multiSelect: false }]); return x; };
  ask('First', 'How many requests a minute should one key get?');
  await p.hub.sync();
  const q = (await get('make')).questions[0];
  assert.equal(q.asked[0].settled, null);
  assert.equal((await post('question/answer', { id: q.id, answers: { q: '100' }, holds: true })).status, 200);
  assert.equal(p.bank.facts({ project: KEY }).length, 0, 'not before it arrived');
  for (let i = 0; i < 60 && !p.bank.facts({ project: KEY }).length; i++) await nap(150);
  const [f] = p.bank.facts({ project: KEY });
  assert.equal(f.statement, 'How many requests a minute should one key get? 100.');
  assert.equal(f.level, 'settled');
  assert.equal(p.bank.ask('requests a minute for one key', { projects: [KEY] }).state, 'current');
  ask('Second', 'How many requests a minute do I allow for one key?');
  await p.hub.sync();
  const again = (await get('make')).questions.find((x: any) => x.title === 'Second');
  assert.match(again.asked[0].settled ?? '', /100\./);
});
test('Without the switch an answer stays an answer', async (t) => {
  const { t3, p, get, post } = await shop(t) as any;
  const x = t3.add({ title: 'First', projectId: 'p1' }, [['you', 'Go.']]); t3.ask(x, [{ id: 'q', header: 'Pick', question: 'Red or blue?', options: [{ label: 'Red' }, { label: 'Blue' }], multiSelect: false }]);
  await p.hub.sync();
  const q = (await get('make')).questions[0];
  await post('question/answer', { id: q.id, answers: { q: 'Red' } });
  for (let i = 0; i < 60 && p.db.get('SELECT state FROM questions WHERE id = ?', q.id).state !== 'answered'; i++) await nap(150);
  assert.equal(p.db.get('SELECT state FROM questions WHERE id = ?', q.id).state, 'answered');
  assert.equal(p.bank.facts({ project: KEY }).length, 0);
});

test('An answer that is too long to hold as it is goes out whole, and nothing is settled before the owner says it shorter', async (t) => {
  const { t3, p, get, post } = await shop(t), ask = async (title: string, question: string) => {
    const th = t3.add({ title, projectId: 'p1' }, [['you', 'Go.']]);
    t3.ask(th, [{ id: 'q', question, options: [] }]);
    await p.hub.sync();
    return p.db.get('SELECT id FROM questions WHERE thread_id = ?', th.threadId)!.id as string;
  };
  const long = `We may ship on Fridays. ${'Review all invoices. '.repeat(60)}Except next Friday, when we must not ship.`, id = await ask('Ship', 'When do we ship?');
  await post('question/answer', { id, answers: { q: long }, holds: true });
  await until(() => p.db.get("SELECT 1 x FROM questions WHERE id = ? AND state = 'answered'", id));
  assert.ok([...t3.threads.values()].some((x) => x.items.some((i) => i.text?.includes('Except next Friday, when we must not ship.'))), 'the agent has all of it');
  assert.equal(p.bank.facts({ project: KEY }).length, 0, 'half a rule is no rule');
  const [x] = (await get('make')).shorter;
  assert.deepEqual([x.question, x.said, x.project, x.title, x.standing], ['When do we ship?', long, KEY, 'Ship', null]);
  // In one sentence, resting on the answer. Then the card has nothing left to ask.
  assert.equal((await post('bank/settle', { project: x.project, kind: 'decision', subject: x.subject, statement: 'We ship on Fridays, but not next Friday', evidenceId: x.evidence, standing: null })).status, 200);
  assert.equal((await post('trouble/hide', { id: x.id })).status, 200);
  assert.deepEqual((await get('make')).shorter, []);
  // The longest that fits is settled whole, to its last word. A long question counts as well.
  for (const [question, said] of [['Which day?', `${'Very long words about days. '.repeat(34)}Except never on Sunday`], [`${'A long story comes first. '.repeat(30)}Which day?`, 'Friday']] as const) {
    const q = await ask(question.slice(0, 20), question);
    await post('question/answer', { id: q, answers: { q: said }, holds: true });
    await until(() => p.db.get("SELECT 1 x FROM questions WHERE id = ? AND state = 'answered'", q));
    assert.ok(p.bank.facts({ project: KEY }).some((f: any) => f.statement === `${question} ${said}.`), question.slice(0, 30));
  }
  assert.deepEqual((await get('make')).shorter, []);
});
