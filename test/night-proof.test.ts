import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KEY, shop } from './square-parts.ts';

test('After the first rule the Square offers a proof, once, and not to somebody whose agents had something already', async (t) => {
  const { p, get, post, base } = await shop(t, { demo: false }) as any;
  assert.equal((await get('make')).proven, false);
  const rule = p.bank.settle({ project: 'everywhere', kind: 'rule', subject: 'Tests', statement: 'Every fix has a test.' });
  p.bank.told(rule.id, 'm', 't1');
  assert.equal((await get('make')).proven, false, 'a message that the Square sent there is no proof that the memory reaches anybody');
  // An agent that read it when its task began, in a task that T3 Code knows.
  const { token } = p.connections.create({ name: 'Desk', kind: 'agent', projects: 'all' }), begin = (thread: string) => fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-t3-thread-id': thread, 'x-tensorbank-machine': 'm' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) });
  p.db.run("INSERT INTO tasks(machine, thread_id, project, title, status, helper, updated_at) VALUES('m', 't2', 'general', 'A night draft', 'completed', 1, 1), ('m', 't3', 'general', 'Mine', 'completed', 0, 1)");
  await begin('t2');
  assert.equal((await get('make')).proven, false, 'neither is a helper of the Square itself');
  await begin('t3');
  assert.equal((await get('make')).proven, true);
  p.db.run('DELETE FROM bank_receipts');
  assert.equal((await get('make')).proven, false);
  await post('trouble/hide', { id: 'proof' });
  assert.equal((await get('make')).proven, true, 'and Not now is heard');
  assert.ok(KEY);
});
test('The offer to give agents the memory goes away when it is declined, or when tasks on that machine reached it over another connection. Some other app that uses it says nothing about them', async (t) => {
  const { p, get, post, base, t3 } = await shop(t, { demo: false }) as any, other = async () => (await get('make')).memory[0].other;
  assert.equal((await get('make')).offered, false);
  const { token } = p.connections.create({ name: 'Laptop', kind: 'agent', projects: 'all' });
  const begin = (more: object = {}) => fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...more }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) });
  p.bank.settle({ project: 'everywhere', kind: 'rule', subject: 'Tests', statement: 'Every fix has a test.' });
  await begin();
  assert.deepEqual([(await get('make')).offered, await other()], [false, null], 'an app outside T3 Code uses it');
  p.db.run("INSERT INTO tasks(machine, thread_id, project, title, status, updated_at) VALUES(?, 't9', 'general', 'Mine', 'completed', 1)", t3.environmentId);
  await begin({ 'x-t3-thread-id': 't9', 'x-tensorbank-machine': t3.environmentId });
  assert.equal(await other(), 'Laptop');
  p.db.run('DELETE FROM connections');
  assert.equal(await other(), null);
  await post('trouble/hide', { id: 'memory' });
  assert.equal((await get('make')).offered, true);
});
