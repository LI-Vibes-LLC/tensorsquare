import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { shop } from './square-parts.ts';

test('The one line holds no key, works once, and gives the same computer a new key the next time', async (t) => {
  const { p, post, base } = await shop(t, { demo: false }) as any, keys = () => p.connections.list().filter((c: any) => !c.revoked);
  const a = await post('connections/line', { name: 'Desk', allow: false }), url = /curl -fsS (\S+) \|/.exec(a.unix)![1]!;
  assert.ok(!/tsak_/.test(JSON.stringify(a)));
  assert.equal(keys().length, 0, 'nothing is made before it is run');
  const first = await (await fetch(url)).text();
  assert.match(first, /"token":"tsak_/);
  assert.equal(keys().length, 1);
  assert.match(await (await fetch(url)).text(), /used already/);
  assert.match(await (await fetch(`${base}/connect/line/nope`)).text(), /used already/);
  const next = /"token":"([^"]+)"/.exec(await (await fetch(/curl -fsS (\S+) \|/.exec((await post('connections/line', { name: 'Desk', allow: false })).unix)![1]!)).text())![1]!;
  assert.equal(keys().length, 2, 'the old key goes on until the new one works');
  assert.equal((await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${next}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) })).status, 200);
  assert.equal(keys().length, 1, 'the old key of that computer stopped');
});
test('A computer with an older connector is named', async (t) => {
  const { p, post, get, base } = await shop(t, { demo: false }) as any, { token } = await post('connections/add', { name: 'Desk', kind: 'agent', projects: 'all' }), knock = (c?: string) => fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...(c ? { 'x-tensorbank-connector': c } : {}) }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' }), old = async () => (await get('settings')).connections[0].old;
  await knock();
  assert.equal(await old(), false, 'nothing is claimed about one that does not say');
  await knock('0123456789ab');
  assert.equal(await old(), true);
  const { createConnector } = await import('../connector/tensorbank.mjs' as string), out: any[] = [];
  await createConnector({ env: { TENSORBANK_URL: base, TENSORBANK_TOKEN: token, TENSORBANK_CONFIG: path.join(path.dirname(p.db.file), 'none.json') }, folder: process.cwd(), write: (s: string) => out.push(s), log: () => 0 }).handle({ jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(await old(), false);
});
