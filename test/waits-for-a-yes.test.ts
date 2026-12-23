import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shop } from './square-parts.ts';

test('A task that waits for a permission is named, one with a question is not named twice', async (t) => {
  const { t3, p, get, post } = await shop(t, { demo: false }) as any;
  t3.add({ title: 'Clean up', projectId: 'p1', status: 'running', waitingForInput: true }, [['you', 'Clean up.']]);
  const asks = t3.add({ title: 'Choose', projectId: 'p1' }, [['you', 'Go.']]);
  t3.ask(asks, [{ id: 'q', header: 'Pick', question: 'Red or blue?', options: [{ label: 'Red' }, { label: 'Blue' }], multiSelect: false }]);
  await p.hub.sync();
  const permits = async () => (await get('make')).tasks.filter((x: any) => x.permit).map((x: any) => x.title);
  assert.deepEqual(await permits(), ['Clean up']);
  // Put off until later, or answered a moment ago: still not a permission.
  const [q] = (await get('make')).questions;
  await post('question/later', { id: q.id, hours: 2 });
  assert.deepEqual(await permits(), ['Clean up']);
  await post('question/answer', { id: q.id, answers: { q: 'Red' } });
  assert.deepEqual(await permits(), ['Clean up']);
  // T3 Code is looked at every half minute only. Answered long before the next look, or cut off by a restart of T3 Code: no permission either.
  p.db.run(`UPDATE questions SET state = 'answered', send_at = ?, answered_at = ?`, Date.now() - 80_000, Date.now() - 75_000);
  assert.deepEqual(await permits(), ['Clean up']);
  p.db.run(`UPDATE questions SET answered_at = 1`);
  p.db.run(`UPDATE tasks SET status = 'cancelled' WHERE title = 'Choose'`);
  assert.deepEqual(await permits(), ['Clean up']);
});
test('A permission asked for right after an answer comes up by itself when the quiet time is over', async (t) => {
  const { t3, p, get, post } = await shop(t, { demo: false }) as any, asks = t3.add({ title: 'Choose', projectId: 'p1' }, [['you', 'Go.']]);
  t3.ask(asks, [{ id: 'q', header: 'Pick', question: 'Red or blue?', options: [{ label: 'Red' }, { label: 'Blue' }], multiSelect: false }]);
  await p.hub.sync();
  p.hub.hush = 1500;
  const [q] = (await get('make')).questions, permits = async () => (await get('make')).tasks.filter((x: any) => x.permit).length;
  await post('question/answer', { id: q.id, answers: { q: 'Red' } });
  for (let n = 0; n < 100 && p.db.get('SELECT state FROM questions WHERE id = ?', q.id).state !== 'answered'; n++) await new Promise((r) => setTimeout(r, 100));
  p.db.run("UPDATE tasks SET waiting = 1, status = 'running' WHERE title = 'Choose'");
  assert.equal(await permits(), 0, 'not yet');
  // Nothing happens from here on, and still the screens are told.
  let told = 0;
  const emit = p.bus.emit.bind(p.bus);
  p.bus.emit = (x: string, ...more: any[]) => { if (x === 'make') told++; return emit(x, ...more); };
  await new Promise((r) => setTimeout(r, 1900));
  assert.ok(told > 0);
  assert.equal(await permits(), 1);
});
