import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DAY, shop } from './square-parts.ts';

test('Everything older than a month is done with in one press, and comes back in one', async (t) => {
  const { p, get, post } = await shop(t, { demo: false }) as any, add = (text: string, days: number, more = {}) => p.hear.add({ kind: 'question', platform: 'x', handle: 'ada', text, at: new Date(Date.now() - days * DAY).toISOString(), ...more }, 'Bot').id;
  const old = ['One?', 'Two?', 'Three?'].map((x, i) => add(x, 40 + i)), work = add('Under way?', 50), young = add('New?', 3);
  p.db.run("UPDATE heard SET status = 'task' WHERE id = ?", work);
  const loop = add('In the Loop?', 60), refs = p.loop.refs.bind(p.loop);
  p.loop.refs = () => new Map([...refs(), [`heard:${loop}`, { id: 'i', state: 'building' }]]);
  assert.equal((await get('hear')).old, 3);
  const { were } = await post('hear/old', {}), here = async () => (await get('hear')).heard.map((x: any) => x.id).sort();
  assert.deepEqual(were.map((x: any) => x[0]).sort(), [...old].sort());
  assert.deepEqual(await here(), [work, young, loop].sort());
  await post('hear/back', { were });
  assert.deepEqual(await here(), [work, young, loop, ...old].sort());
  // One that was work is work again, and not new.
  const one = await post('hear/done', { id: work });
  await post('hear/back', one);
  assert.equal(p.db.get('SELECT status FROM heard WHERE id = ?', work).status, 'task');
  assert.equal((await post('hear/back', { were: [[work, 'nonsense']] })).status, 400);
});
