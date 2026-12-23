import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lastQuestion, yesDoes } from '../src/square/asks.ts';
import { shop } from './square-parts.ts';

test('The question at the end of a text, and whether a yes answers it', () => {
  for (const [text, q, yes] of [
    ['Done. All tests pass.\n\nWant me to apply the fix in `tournament.py`?', 'Want me to apply the fix in tournament.py?', true], ['It is built. **Should I open a pull request?**', 'Should I open a pull request?', true],
    ['Two ways. Which do you want?', 'Which do you want?', false], ['Shall I use red or blue?', 'Shall I use red or blue?', false], ['Is it fast? Yes, it is.', null, false], ['', null, false], ['What?', null, false],
  ] as [string, string | null, boolean][]) assert.deepEqual([lastQuestion(text), !!q && yesDoes(lastQuestion(text)!)], [q, yes], text);
});
test('A task that ends with a question says so, until it is answered or the words are forgotten', async (t) => {
  const { t3, p, get, post } = await shop(t, { demo: false }) as any, x = t3.add({ title: 'Speed', projectId: 'p1', status: 'completed' }, [['you', 'Make it fast.'], ['agent', 'I found the slow part. Want me to replace the index?']]);
  const y = t3.add({ title: 'Colour', projectId: 'p1', status: 'completed' }, [['you', 'Make it blue.'], ['agent', 'It is blue now.']]);
  await p.hub.sync();
  await p.hub.sync();
  const of = async (title: string) => (await get('make')).tasks.find((z: any) => z.title === title);
  assert.deepEqual([(await of('Speed')).asks, (await of('Speed')).yes, (await of('Colour')).asks], ['Want me to replace the index?', true, undefined]);
  assert.equal((await of('Speed')).words, undefined);
  await post('task/say', { machine: x.env ?? t3.environmentId, thread: x.threadId, text: 'Yes, go ahead.' });
  t3.push(x, 'agent', 'Replaced. Search takes 0.1 seconds.');
  Object.assign(x, { status: 'completed', updatedAt: new Date(Date.now() + 2000).toISOString() });
  await p.hub.sync();
  await p.hub.sync();
  assert.equal((await of('Speed')).asks, undefined);
  t3.push(y, 'agent', 'Should I make the rest blue for Hallam Bakery?');
  Object.assign(y, { updatedAt: new Date(Date.now() + 3000).toISOString() });
  await p.hub.sync();
  await p.hub.sync();
  assert.match((await of('Colour')).asks, /Hallam/);
  p.bank.forget({ evidenceId: p.db.get("SELECT id FROM bank_evidence WHERE text LIKE '%Hallam%'").id });
  assert.equal((await of('Colour')).asks, undefined);
});
test('A very long task is read in several looks; its question comes up with the last one', async (t) => {
  const { t3, p, get } = await shop(t, { demo: false }) as any, now = Date.now();
  t3.add({ title: 'Long', projectId: 'p1', status: 'completed' }, [['you', 'Go.'], ...Array.from({ length: 560 }, (_, i) => ['agent', `Step ${i} is done.`]), ['agent', 'All done. Want me to do the rest?']]);
  let told = 0;
  const emit = p.bus.emit.bind(p.bus), asks = async () => (await get('make')).tasks.find((z: any) => z.title === 'Long')?.asks;
  await p.hub.sync();
  assert.equal(await asks(), undefined, 'not read to the end yet');
  p.bus.emit = (x: string, ...more: any[]) => { if (x === 'make') told++; return emit(x, ...more); };
  for (let n = 0; n < 5 && !(await asks()); n++) told = 0, await p.hub.sync();
  assert.equal(await asks(), 'Want me to do the rest?');
  assert.ok(told > 0, 'and the screens were told');
});
