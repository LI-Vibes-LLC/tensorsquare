import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { test } from 'node:test';
// @ts-ignore: plain JavaScript, on purpose
import { createConnector } from '../connector/tensorbank.mjs';
import { shop } from './square-parts.ts';

/** Is the Square switched off, as the connector sees it? */
let away = false;
/** An agent in a folder, with the connector as it is started by its app. Returns one answer. */
async function agent(folder: string, env: Record<string, string>, method: string, params: object) {
  const out: any[] = [], c = createConnector({ env: { TENSORBANK_CONFIG: path.join(path.dirname(folder), 'none.json'), ...env }, folder, write: (s: string) => out.push(JSON.parse(s)), log: () => 0, ...(away ? { fetchImpl: async () => { throw new Error('off'); } } : {}) } as any);
  await c.handle({ jsonrpc: '2.0', id: 1, method, params });
  return out[0].result;
}
const start = async (t: any) => {
  const s = await shop(t, { demo: false }) as any, folder = fs.mkdtempSync(path.join(os.tmpdir(), 'no-remote-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  s.p.db.run('UPDATE machines SET base = ?', s.t3.base);
  // A project as a beginner has it: a folder, no repository anywhere else.
  s.t3.projects.push({ id: 'p9', title: 'Garden', workspaceRoot: folder, env: s.t3.environmentId });
  s.p.hub.projectsAt = 0;
  await s.p.hub.sync();
  const key = s.p.bank.projects().find((x: any) => x.name === 'Garden').key;
  s.p.bank.settle({ project: key, kind: 'decision', subject: 'Opening day', statement: 'The garden opens on 3 May.', value: '3 May' });
  return { ...s, folder, key };
};
const search = { name: 'memory_search', arguments: { query: 'opening day' } };

test('A folder without a repository: what is settled in the Square reaches the agent that got the memory by one press', async (t) => {
  const { t3, folder, get, post } = await start(t);
  assert.equal((await post('t3/memory', { machine: (await get('make')).memory[0].machine })).status, 200);
  const r = await agent(folder, t3.servers[''].tensorbank.env, 'tools/call', { ...search });
  assert.match(r.content[0].text, /3 May/);
  assert.match((await agent(folder, t3.servers[''].tensorbank.env, 'initialize', { protocolVersion: '2025-06-18' })).instructions, /opens on 3 May/);
});
test('The same folder with a connector set up by hand: the task that asks says which project it is', async (t) => {
  const { t3, folder, p, post, base, key } = await start(t), { threadId } = t3.add({ title: 'Plant', projectId: 'p9' }, [['you', 'Go.']]);
  await p.hub.sync();
  const { token } = await post('connections/add', { name: 'Laptop', kind: 'agent', projects: [key] });
  const r = await agent(folder, { TENSORBANK_URL: base, TENSORBANK_TOKEN: token, T3CODE_THREAD_ID: threadId }, 'tools/call', { ...search });
  assert.match(r.content[0].text, /3 May/);
});
test('With the Square off an agent still starts with the rules it had last, and says how old they are; not after its key was taken away', async (t) => {
  const { t3, p, s, folder, get, post } = await start(t), machine = (await get('make')).memory[0].machine;
  await post('t3/memory', { machine });
  // As T3 Code starts it: with the name of the task. One without a name is not known offline (test/offline.test.ts).
  const { threadId } = t3.add({ title: 'Plant', projectId: 'p9' }, [['you', 'Go.']]);
  await p.hub.sync();
  const env = { ...t3.servers[''].tensorbank.env, T3CODE_THREAD_ID: threadId }, hello = () => agent(folder, env, 'initialize', { protocolVersion: '2025-06-18' });
  assert.match((await hello()).instructions, /3 May/);
  away = true;
  t.after(() => { away = false; });
  const off = (await hello()).instructions;
  assert.match(off, /The garden opens on 3 May/);
  assert.match(off, /not reachable.*what stood on \d{4}-\d{2}-\d{2}, and nothing can be looked up now/s);
  away = false;
  for (const c of p.connections.list()) if (!c.revoked) p.connections.revoke(c.id);
  assert.doesNotMatch((await hello()).instructions, /3 May/);
  away = true;
  assert.doesNotMatch((await hello()).instructions, /3 May/, 'nothing stayed behind');
});
test('The very first task in a new folder has the rules for every project, by the connector and by lookup', async (t) => {
  const { t3, p, get, post } = await start(t), fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'brand-new-'));
  t.after(() => fs.rmSync(fresh, { recursive: true, force: true }));
  p.bank.settle({ project: 'everywhere', kind: 'rule', subject: 'Tests', statement: 'Every bug fix comes with a test.' });
  await post('t3/memory', { machine: (await get('make')).memory[0].machine });
  const env = t3.servers[''].tensorbank.env;
  assert.match((await agent(fresh, env, 'initialize', { protocolVersion: '2025-06-18' })).instructions, /Every bug fix comes with a test/);
  assert.match((await agent(fresh, env, 'tools/call', { name: 'memory_search', arguments: { query: 'bug fix test' } })).content[0].text, /Every bug fix comes with a test/);
});
test('The connector works when it is started through a link, as the installed app and many settings folders do', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-')), real = path.join(import.meta.dirname, '..', 'connector');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.symlinkSync(real, path.join(dir, 'connector'), 'junction');
  const r = spawnSync(process.execPath, [path.join(dir, 'connector', 'tensorbank.mjs')], { cwd: dir, encoding: 'utf8', timeout: 15_000, env: { ...process.env, TENSORBANK_CONFIG: path.join(dir, 'none.json') }, input: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}\n' });
  assert.match(r.stdout, /"id":1/, 'it answers');
});
test('What was forgotten here goes from the last words on other computers, as soon as an agent starts there', async (t) => {
  const { p, base } = await shop(t, { demo: false }) as any, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'last-words-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { token } = p.connections.create({ name: 'Laptop', kind: 'agent', projects: 'all' }), last = path.join(dir, 'connector-offline');
  const kept = () => fs.readdirSync(last).map((f) => fs.readFileSync(path.join(last, f), 'utf8')).join(' ');
  const hello = async (name: string) => {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    return (await agent(path.join(dir, name), { TENSORBANK_URL: base, TENSORBANK_TOKEN: token, TENSORBANK_CONFIG: path.join(dir, 'connector.json') }, 'initialize', { protocolVersion: '2025-06-18' })).instructions;
  };
  const f = p.bank.settle({ project: 'everywhere', kind: 'rule', subject: 'Names', statement: 'Never mention Hallam Bakery.' });
  p.bank.settle({ project: 'everywhere', kind: 'rule', subject: 'Tests', statement: 'Every bug fix comes with a test.' });
  assert.match(await hello('garden'), /Hallam/);
  assert.match(kept(), /Hallam/);
  p.bank.forget({ factId: f.id });
  await hello('kitchen'); // another project, so the file of the first one is not written again
  assert.doesNotMatch(kept(), /Hallam/);
  // And nothing more is thrown away than that.
  await hello('garden');
  await hello('kitchen');
  assert.equal(kept().split('Every bug fix').length, 3, 'both projects keep theirs');
});
test('A helper that Claude Code starts is told the rules by the hook, one that only looks around is not', async (t) => {
  const { p, base } = await shop(t, { demo: false }) as any, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helper-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { token } = p.connections.create({ name: 'Laptop', kind: 'agent', projects: 'all' });
  fs.writeFileSync(path.join(dir, 'connector.json'), JSON.stringify({ address: base, token }));
  // Not in this process: the server that answers runs in it.
  const ask = (agent_type: string) => new Promise<string>((ok) => {
    const c = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'connector', 'tensorbank.mjs'), '--helper'], { env: { ...process.env, TENSORBANK_CONFIG: path.join(dir, 'connector.json') } });
    let out = '';
    c.stdout.on('data', (d) => (out += d)).on('end', () => ok(out));
    c.stdin.end(JSON.stringify({ hook_event_name: 'SubagentStart', agent_type, cwd: dir }));
  });
  assert.equal(await ask('general-purpose'), '', 'nothing settled, nothing said');
  p.bank.settle({ project: 'everywhere', kind: 'rule', subject: 'Tests', statement: 'Every bug fix comes with a test.' });
  const r = JSON.parse(await ask('general-purpose')).hookSpecificOutput;
  assert.equal(r.hookEventName, 'SubagentStart');
  assert.match(r.additionalContext, /keep to the rules[\s\S]*Every bug fix comes with a test/);
  assert.equal(await ask('Explore'), '');
});
test('A connector file that knows what T3 Code calls this computer names a folder without a repository as T3 Code does', async (t) => {
  const { p, folder, key, base, t3 } = await start(t), { token } = p.connections.create({ name: 'Line', kind: 'agent', projects: 'all' }), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conf-')), file = path.join(dir, 'connector.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hello = async (extra: object) => { fs.writeFileSync(file, JSON.stringify({ address: base, token, ...extra })); return (await agent(folder, { TENSORBANK_CONFIG: file }, 'initialize', { protocolVersion: '2025-06-18' })).instructions; };
  assert.doesNotMatch(await hello({}), /3 May/);
  assert.match(await hello({ machine: t3.environmentId }), /3 May/);
  assert.ok(key);
});
