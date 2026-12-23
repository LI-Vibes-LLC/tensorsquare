import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shop } from './square-parts.ts';

test('How freely a task works is the owner\'s choice, stays for the next one, and never goes up to Full access from here', async (t) => {
  const { t3, p, get, post } = await shop(t, { demo: false }) as any, [{ machine, id }] = (await get('make')).projects, last = () => t3.calls.filter((c: any) => c.name === 't3_thread_launch').at(-1).args.runtimeMode;
  await post('task/start', { machine, t3Project: id, message: 'One.' });
  assert.equal(last(), 'approval-required', 'unchanged when nothing was chosen');
  await post('task/start', { machine, t3Project: id, message: 'Two.', mode: 'auto' });
  assert.equal(last(), 'auto');
  assert.equal(p.settings.get('startMode'), 'auto');
  assert.equal((await post('task/start', { machine, t3Project: id, message: 'Three.', mode: 'full-access' })).status, 400);
  assert.equal(p.settings.get('startMode'), 'auto');
});
