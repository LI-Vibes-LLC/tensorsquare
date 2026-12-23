import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KEY, shop } from './square-parts.ts';

test('What is settled for the owner alone reaches no agent, no bot and no draft, by any door', async (t) => {
  const { p, get, post, base, t3 } = await shop(t, { demo: false }) as any;
  assert.equal((await post('bank/settle', { project: 'only-me', kind: 'decision', subject: 'Runway', statement: 'The money lasts until the end of May.', standing: null })).status, 200);
  p.bank.settle({ project: 'everywhere', kind: 'rule', subject: 'Tests', statement: 'Every fix has a test.' });
  const f = p.bank.facts({}).find((x: any) => x.subject === 'Runway');
  // The owner finds it.
  assert.match((await post('bank/ask', { q: 'What is our runway?' })).sentence, /end of May/);
  assert.ok((await get('bank')).projects.some((x: any) => x.key === 'only-me' && x.name === 'Only me'));
  const all = p.connections.create({ name: 'All', kind: 'agent', projects: 'all' }).token;
  const call = async (token: string, project: string, method: string, params: object, thread?: string) => {
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-tensorbank-project': project, ...(thread ? { 'x-t3-thread-id': thread, 'x-tensorbank-machine': t3.environmentId } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return JSON.stringify(await r.json());
  };
  for (const project of ['only-me', 'everywhere', 'general', KEY]) for (const [method, params] of [['initialize', {}], ['tools/call', { name: 'memory_brief', arguments: {} }], ['tools/call', { name: 'memory_search', arguments: { query: 'how long does the money last, runway, May' } }], ['tools/call', { name: 'memory_get', arguments: { id: f.id } }]] as [string, object][])
    assert.doesNotMatch(await call(all, project, method, params), /end of May|Runway/, `${project} ${method} ${JSON.stringify(params)}`);
  assert.match(await call(all, KEY, 'initialize', {}), /Every fix has a test/, 'the others still work');
  // Nobody can tick it, link it or share it.
  assert.equal((await post('connections/add', { name: 'Bot', kind: 'bot', projects: ['only-me'] })).status, 400);
  assert.equal((await post('bank/link', { a: KEY, b: 'only-me', on: true })).status, 400);
  assert.equal((await post('bank/project', { key: 'only-me', shareable: true })).status, 400);
  assert.ok(p.share.closed('only-me'), 'no draft may be made from an answer kept there');
  // And an agent cannot write there.
  await call(all, 'only-me', 'tools/call', { name: 'memory_save', arguments: { text: 'The owner said so.', subject: 'Runway', statement: 'The money is gone.' } });
  assert.equal(p.db.get(`SELECT COUNT(*) n FROM bank_evidence WHERE project = 'only-me' AND role != 'owner'`).n, 0);
  assert.equal(p.bank.facts({}).filter((x: any) => x.project === 'only-me').length, 1);
});
