// What the connector keeps for a time without a connection: for one key, one address and one project, never for a task that was told nothing, and never at the cost of somebody else's files. Made-up words only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
// @ts-ignore: plain JavaScript, on purpose
import { createConnector, dropOffline } from '../connector/tensorbank.mjs';
import { shop } from './square-parts.ts';

const RULE = 'Orders go to Warehouse A only.';
type Says = { said?: string; project?: string | null; forgot?: number; status?: number } | 'off';
/** One agent that starts, with what the Square would answer. Gives back what the agent is told, and its tools. */
function place(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offline-')), keys = path.join(dir, 'keys'), folder = path.join(dir, 'garden');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(folder);
  const ask = async (says: Says, o: { config?: string; token?: string; url?: string; task?: string; folder?: string; env?: Record<string, string>; hook?: boolean } = {}) => {
    const out: any[] = [], config = o.config ?? 'connector', env = { TENSORBANK_CONFIG: path.join(keys, `${config}.json`), TENSORBANK_URL: o.url ?? 'https://square.example', TENSORBANK_TOKEN: o.token ?? 'key-one', ...(o.task ? { T3CODE_THREAD_ID: o.task } : {}), ...o.env };
    const c = createConnector({ env, hook: o.hook, folder: o.folder ?? folder, log: () => 0, write: (s: string) => out.push(JSON.parse(s)), fetchImpl: async (_: string, r: { headers: Record<string, string>; body: string }) => {
      if (says === 'off') throw new Error('off');
      const m = JSON.parse(r.body), body = says.status ? { error: 'No.' } : { jsonrpc: '2.0', id: m.id, result: m.method === 'initialize' ? { instructions: says.said ?? '', _meta: { forgot: says.forgot ?? 0, ...(says.project === null ? {} : { project: says.project ?? decodeURIComponent(r.headers['x-tensorbank-project']!) }) } } : { tools: says.said ? [{ name: 'memory_search' }] : [] } };
      return new Response(JSON.stringify(body), { status: says.status ?? 200, headers: { 'content-type': 'application/json' } });
    } } as any);
    await c.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await c.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    return { told: out[0].result.instructions as string, meta: out[0].result._meta, tools: out[1].result.tools.length as number, call: async () => { await c.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memory_search', arguments: { query: 'x' } } }); return out[2]; } };
  };
  return { dir, keys, ask, kept: (config = 'connector') => { try { return fs.readdirSync(path.join(keys, `${config}-offline`)); } catch { return []; } }, words: () => { const all = (d: string): string => fs.readdirSync(d, { withFileTypes: true }).map((e) => (e.isDirectory() ? all(path.join(d, e.name)) : fs.readFileSync(path.join(d, e.name), 'utf8'))).join('\n'); return fs.existsSync(keys) ? all(keys) : ''; } };
}

test('A session of the owner and a task that was told the rules have them offline, with the day', async (t) => {
  const { ask } = place(t);
  const on = await ask({ said: RULE });
  assert.match(on.told, /Warehouse A.*uses the TensorBank project "garden~/s);
  assert.equal(on.meta, undefined, 'what is for the connector goes no further');
  assert.match((await ask('off')).told, /Warehouse A[\s\S]*what stood on \d{4}-\d\d-\d\d, and nothing can be looked up now/);
  await ask({ said: RULE }, { task: 'one' });
  assert.match((await ask('off', { task: 'one' })).told, /Warehouse A/);
  // A machine that answers for a Square that is off says the same as none.
  assert.match((await ask({ status: 502 }, { task: 'one' })).told, /Warehouse A/);
});
test('A task that was told nothing is told nothing offline, not even that there is a memory', async (t) => {
  const { ask, words } = place(t);
  await ask({ said: RULE }, { task: 'usual' });
  const blind = await ask({ said: '' }, { task: 'blind' });
  assert.deepEqual([blind.told, blind.tools], ['', 0]);
  const off = await ask('off', { task: 'blind' });
  assert.deepEqual([off.told, off.tools], ['', 0]);
  assert.equal((await off.call()).error?.code, -32602);
  // What was kept for that project is gone for everybody, until the Square says it again.
  assert.doesNotMatch(words(), /Warehouse/);
  assert.doesNotMatch((await ask('off', { task: 'usual' })).told, /Warehouse/);
  await ask({ said: RULE }, { task: 'usual' });
  assert.match((await ask('off', { task: 'usual' })).told, /Warehouse/);
  assert.equal((await ask('off', { task: 'blind' })).told, '');
  // Without a task: while a model test runs in that folder, nobody there is told anything.
  await ask({ said: '' });
  assert.deepEqual([(await ask('off')).told, (await ask('off')).tools], ['', 0]);
  // An older Square does not say which project a silence was for. Then it is for all.
  await ask({ said: RULE });
  await ask({ said: '', project: null }, { task: 'blind' });
  assert.doesNotMatch(words(), /Warehouse/);
});
test('A task nobody knows, and one that does not say which it is, hear only that the memory cannot be reached', async (t) => {
  const { ask } = place(t);
  await ask({ said: RULE });
  for (const o of [{ task: 'new' }, { env: { TENSORBANK_MACHINE: 'laptop' } }, { hook: true }, { task: 'x'.repeat(201) }]) {
    const { told, tools } = await ask('off', o);
    assert.match(told, /^TensorBank is not reachable/);
    assert.doesNotMatch(told, /Warehouse|garden/, JSON.stringify(o));
    assert.equal(tools, 4);
  }
});
test('Another key, another address, another folder and another connector file get none of it', async (t) => {
  const { ask, words } = place(t), other = fs.mkdtempSync(path.join(os.tmpdir(), 'kitchen-'));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  await ask({ said: RULE });
  for (const o of [{ config: 'second' }, { folder: other }, { token: 'key-two' }, { url: 'https://other.example' }]) assert.doesNotMatch((await ask('off', o)).told, /Warehouse/, JSON.stringify(o));
  assert.match((await ask('off')).told, /Warehouse/, 'asking with another key took nothing away');
  // The same computer gets a new key: what came with the old one goes with the first word under the new one.
  await ask({ said: 'Something else.' }, { token: 'key-two', folder: other });
  assert.doesNotMatch(words(), /Warehouse/);
});
test('Kept under the project the Square named, which is not always the one of the folder', async (t) => {
  const { ask } = place(t);
  assert.match((await ask({ said: RULE, project: 'example.com/shop' }, { task: 'one' })).told, /project "example\.com\/shop" \(T3 Code says so\)/);
  assert.match((await ask('off', { task: 'one' })).told, /Warehouse A[\s\S]*"example\.com\/shop"/);
  assert.doesNotMatch((await ask('off')).told, /Warehouse/, 'the folder is another project');
  // An older Square does not say it, so nothing is kept.
  const old = place(t);
  await old.ask({ said: RULE, project: null });
  assert.doesNotMatch(old.words(), /Warehouse/);
});
test('A refused key, something forgotten and thirty days take it away', async (t) => {
  const { ask, words, kept, keys } = place(t);
  for (const status of [401, 403]) {
    await ask({ said: RULE });
    assert.match(words(), /Warehouse/);
    await ask({ status });
    assert.deepEqual(kept(), [], String(status));
  }
  await ask({ said: '' }, { task: 'blind' });
  assert.equal((await ask({ status: 401 }, { task: 'blind' })).told, '', 'and one that is to know nothing does not hear of it by a refusal');
  await ask({ said: RULE });
  await ask({ said: 'Something else.', forgot: 1 }, { folder: os.tmpdir() });
  assert.doesNotMatch(words(), /Warehouse/);
  await ask({ said: RULE, forgot: 1 });
  for (const f of kept()) if (f.startsWith('project-')) {
    const at = path.join(keys, 'connector-offline', f), old = Date.now() - 31 * 86_400_000;
    fs.writeFileSync(at, JSON.stringify({ ...JSON.parse(fs.readFileSync(at, 'utf8')), at: old }));
    fs.utimesSync(at, old / 1000, old / 1000);
  }
  assert.doesNotMatch((await ask('off')).told, /Warehouse/);
  assert.doesNotMatch(words(), /Warehouse/, 'also from the disk, without another word from the Square');
});
test('Files that are not its own stay, whatever the folder is called', async (t) => {
  const { ask, kept, keys } = place(t), last = path.join(keys, 'last', 'owner-notes.txt');
  fs.mkdirSync(path.dirname(last), { recursive: true });
  fs.writeFileSync(last, 'mine');
  // A folder of that very name that somebody else made: nothing is written there and nothing goes.
  const taken = path.join(keys, 'second-offline', 'project-000000000000000000000000.json');
  fs.mkdirSync(path.dirname(taken));
  fs.writeFileSync(taken, 'mine too');
  await ask({ said: RULE }, { config: 'second' });
  await ask({ status: 401 }, { config: 'second' });
  assert.deepEqual(fs.readdirSync(path.dirname(taken)), [path.basename(taken)]);
  assert.doesNotMatch((await ask('off', { config: 'second' })).told, /Warehouse/);
  // And beside its own files.
  await ask({ said: RULE });
  const beside = path.join(keys, 'connector-offline', 'notes.txt');
  fs.writeFileSync(beside, 'mine');
  await ask({ said: 'Something else.', forgot: 5 });
  await ask({ status: 401 });
  assert.deepEqual(kept(), ['notes.txt']);
  await ask({ said: RULE });
  assert.deepEqual(kept(), ['notes.txt'], 'the mark went with the rest, so the folder is not used again');
  dropOffline(path.join(keys, 'connector.json'));
  for (const f of [last, beside, taken]) assert.ok(fs.existsSync(f), f);
});
test('The real Square says which project it was, and what the connector passes on holds nothing of that', async (t) => {
  const { p, base, t3 } = await shop(t, { demo: false }) as any, { token } = p.connections.create({ name: 'Laptop', kind: 'agent', projects: 'all' }), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offline-real-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  p.bank.settle({ project: 'example.com/shop', kind: 'rule', subject: 'Orders', statement: RULE });
  const { threadId } = t3.add({ title: 'Pack', projectId: 'p1' }, [['you', 'Go.']]);
  await p.hub.sync();
  const hello = async (task: string, off = false) => { const out: any[] = []; await createConnector({ env: { TENSORBANK_URL: base, TENSORBANK_TOKEN: token, TENSORBANK_CONFIG: path.join(dir, 'connector.json'), T3CODE_THREAD_ID: task }, folder: dir, log: () => 0, write: (s: string) => out.push(JSON.parse(s)), ...(off ? { fetchImpl: async () => { throw new Error('off'); } } : {}) } as any).handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }); return out[0].result; };
  const on = await hello(threadId);
  assert.match(on.instructions, /Warehouse A[\s\S]*project "example\.com\/shop" \(T3 Code says so\)/);
  assert.equal(on._meta, undefined);
  assert.match((await hello(threadId, true)).instructions, /Warehouse A/);
  // A model in a test, in the same project: silent on the line, silent without it.
  p.db.run(`INSERT INTO model_goes(id, machine, thread, at) VALUES('g1', 'm', 'con', ?)`, Date.now());
  assert.equal((await hello('con')).instructions, '');
  assert.equal((await hello('con', true)).instructions, '');
});
