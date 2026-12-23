import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
// @ts-ignore: plain JavaScript, on purpose
import { createConnector } from '../connector/tensorbank.mjs';
import { mustNotKnow } from '../src/main.ts';
import { shop } from './square-parts.ts';

test('The Stranger, a model in a test and one that guesses are told nothing, even when all agents have the memory', async (t) => {
  const { p, post, base } = await shop(t, { demo: false }) as any, { token } = await post('connections/add', { name: 'T3', kind: 'agent', projects: 'all' });
  p.bank.settle({ project: 'everywhere', kind: 'rule', subject: 'Price', statement: 'Say that the price is $29.' });
  const ask = async (thread: string, method: string, params: object = {}) => (await (await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-t3-thread-id': thread, 'x-tensorbank-machine': 'm' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json() as any).result, now = Date.now();
  assert.match((await ask('usual', 'initialize')).instructions, /\$29/);
  p.db.run(`INSERT INTO helpers(id, purpose, machine, thread_id, status, started_at) VALUES('h1', 'stranger', 'm', 'str', 'running', ?), ('h2', 'drafts', 'm', 'dra', 'running', ?)`, now, now);
  p.db.run(`INSERT INTO model_goes(id, machine, thread, at) VALUES('g1', 'm', 'con', ?)`, now);
  for (const x of ['str', 'con']) {
    assert.equal((await ask(x, 'initialize')).instructions, '');
    assert.deepEqual((await ask(x, 'tools/list')).tools, []);
  }
  // The connector adds which project it uses to what it passes on. To these not even that: the name of a project says a lot.
  const said = async (thread: string) => { const out: any[] = []; await createConnector({ env: { TENSORBANK_URL: base, TENSORBANK_TOKEN: token, T3CODE_THREAD_ID: thread, TENSORBANK_MACHINE: 'm', TENSORBANK_CONFIG: path.join(path.dirname(p.db.file), 'none.json') }, write: (s: string) => out.push(JSON.parse(s)), log: () => 0 } as any).handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }); return out[0].result.instructions; };
  assert.equal(await said('str'), '');
  assert.match(await said('usual'), /\$29[\s\S]*uses the TensorBank project/);
  assert.match((await ask('dra', 'initialize')).instructions, /\$29/, 'a helper that writes for the owner keeps the rules');
  // Asked for, and T3 Code has not said yet which task it is.
  p.db.run(`INSERT INTO model_goes(id, machine, thread, at) VALUES('g2', 'm', NULL, ?)`, now);
  assert.equal(mustNotKnow(p.db, { task: { machine: 'm', threadId: 'unknown' } } as any), true);
  p.db.run(`UPDATE model_goes SET at = ? WHERE id = 'g2'`, now - 300_000);
  assert.equal(mustNotKnow(p.db, { task: { machine: 'm', threadId: 'unknown' } } as any), false);
  // The hook of Codex does not know its task. While the Stranger is out, nobody outside a project is told anything; in a project the work goes on.
  p.db.run(`DELETE FROM model_goes`);
  assert.equal(mustNotKnow(p.db, { project: null } as any), true);
  assert.equal(mustNotKnow(p.db, { project: 'example.com/shop' } as any), false);
  p.db.run(`UPDATE helpers SET status = 'done'`);
  assert.equal(mustNotKnow(p.db, { project: null } as any), false);
});
