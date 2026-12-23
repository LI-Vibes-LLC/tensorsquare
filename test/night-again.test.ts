import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shop } from './square-parts.ts';

test('An answer given while T3 Code restarts goes out again by itself, once, and then the owner is asked', async (t) => {
  const { t3, p, get, post } = await shop(t, { demo: false }) as any, port = Number(new URL(t3.base).port), nap = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const ask = async (question: string) => { t3.ask(t3.add({ title: question, projectId: 'p1' }, [['you', 'Go.']]), [{ id: 'q', header: 'Pick', question, options: [{ label: 'Red' }, { label: 'Blue' }], multiSelect: false }]); await p.hub.sync(); return (await get('make')).questions.find((q: any) => q.asked[0].question === question); };
  const state = (id: string) => p.db.get('SELECT state, note FROM questions WHERE id = ?', id);
  const q = await ask('Red or blue?');
  await post('question/answer', { id: q.id, answers: { q: 'Red' } });
  t3.stop();
  for (let i = 0; i < 60 && state(q.id).state !== 'unsure'; i++) await nap(150);
  assert.equal(state(q.id).state, 'unsure');
  await t3.start(port);
  await p.hub.sync();
  for (let i = 0; i < 40 && state(q.id).state !== 'answered'; i++) await nap(100);
  assert.equal(state(q.id).state, 'answered');
  assert.equal(t3.requests.size, 0, 'the agent has it');
  // Nothing gets through twice in a row: then it is the owner's turn.
  const z = await ask('And the next?');
  p.db.run(`UPDATE questions SET state = 'unsure', answer = ?, send_at = ? WHERE id = ?`, JSON.stringify({ q: 'Blue' }), Date.now(), z.id);
  p.hub.mark(`again:${z.id}`, 1);
  await p.hub.sync();
  assert.deepEqual([state(z.id).state, state(z.id).note], ['open', 'It did not arrive. Send it again.']);
});
