import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { starts } from '../src/t3memory.ts';
import { shop } from './square-parts.ts';

test('One press gives the agents of T3 Code the memory, and one takes it back', async (t) => {
  const s = await shop(t, { demo: false }), { t3, get, post, p } = s as any;
  p.db.run('UPDATE machines SET base = ?', t3.base); // as the sign-in writes it
  t3.projects[0].workspaceRoot = path.join(os.homedir(), 'shop'); // T3 Code under this very user
  const [m] = (await get('make')).memory;
  assert.equal(m.on, false);
  assert.equal((await post('t3/memory', { machine: m.machine })).status, 200);
  const set = t3.servers[''].tensorbank, cfg = JSON.parse(fs.readFileSync(set.env.TENSORBANK_CONFIG, 'utf8'));
  assert.ok(fs.existsSync(set.args[0]), 'the connector is there');
  assert.ok(!JSON.stringify(set).includes(cfg.token), 'T3 Code is not given the key itself');
  const ask = () => fetch(`${cfg.address}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal((await ask()).status, 200);
  assert.equal((await get('make')).memory[0].on, true);
  assert.deepEqual((await get('make')).memory[0].line, []);
  // Again: the old key is off and there is one entry.
  assert.equal((await post('t3/memory', { machine: m.machine })).status, 200);
  assert.equal((await ask()).status, 401);
  assert.equal(p.connections?.list?.().filter((c: any) => !c.revoked).length ?? 1, 1);
  assert.equal((await post('t3/memory', { machine: m.machine, on: false })).status, 200);
  assert.deepEqual(t3.servers[''], {});
  assert.ok(!fs.existsSync(set.env.TENSORBANK_CONFIG));
});
test('One that was set up by hand stays as it is', async (t) => {
  const { t3, p, get, post } = await shop(t, { demo: false }) as any;
  p.db.run('UPDATE machines SET base = ?', t3.base);
  t3.servers[''] = { tensorbank: { url: 'https://mine.example/mcp' } };
  const r = await post('t3/memory', { machine: (await get('make')).memory[0].machine });
  assert.equal(r.status, 409);
  assert.equal(t3.servers[''].tensorbank.url, 'https://mine.example/mcp');
});
test('T3 Code opened by its private name, a linked laptop, and a project that comes later', async (t) => {
  const { t3, p, get, post } = await shop(t, { demo: false }) as any;
  // The Square is https://square.example. T3 Code runs on the same machine under another user, and has a laptop linked.
  p.db.run(`UPDATE machines SET base = 'https://square.example:8443'`);
  t3.links = [{ environmentId: 'far', label: 'Far laptop', status: 'reachable' }];
  t3.projects.push({ id: 'p7', title: 'Garden', workspaceRoot: '/home/far/garden', repositoryIdentity: { canonicalKey: 'example.com/garden' }, env: 'far' });
  p.hub.projectsAt = 0;
  await p.hub.sync();
  const r = await post('t3/memory', { machine: (await get('make')).memory[0].machine });
  assert.equal(r.status, 200, JSON.stringify(r));
  assert.deepEqual([r.projects, r.missed], [2, []]);
  assert.match(t3.servers.p1.tensorbank.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/, 'the same machine is reached without its private name');
  assert.equal(t3.servers.p7.tensorbank.url, 'https://square.example/mcp');
  assert.deepEqual((await get('settings')).memory[0].line, ['Laptop', 'Far laptop'], 'one line is left on both: their settings are out of reach');
  await post('trouble/hide', { id: `line:${(await get('settings')).memory[0].machine}` });
  assert.deepEqual((await get('settings')).memory[0].line, []);
  assert.equal(t3.servers.p7.tensorbank.headers['x-tensorbank-project'], 'example.com/garden');
  t3.projects.push({ id: 'p8', title: 'Later', workspaceRoot: '/home/example/later', repositoryIdentity: { canonicalKey: 'example.com/later' }, env: t3.environmentId });
  p.hub.projectsAt = 0;
  await p.hub.sync();
  assert.equal(t3.servers.p8?.tensorbank.headers['x-tensorbank-project'], 'example.com/later', 'a new project has it by itself');
  await post('t3/memory', { machine: (await get('make')).memory[0].machine, on: false });
  assert.deepEqual([t3.servers.p1, t3.servers.p7, t3.servers.p8], [{}, {}, {}]);
});
test('After a restore this copy has forgotten its own entry in T3 Code, and still knows it as its own', async (t) => {
  const { t3, p, get, post } = await shop(t, { demo: false }) as any;
  p.db.run('UPDATE machines SET base = ?', t3.base);
  t3.projects[0].workspaceRoot = path.join(os.homedir(), 'shop');
  const machine = (await get('make')).memory[0].machine;
  await post('t3/memory', { machine });
  p.secrets.set('t3memory', {}); // the sign-ins and keys are never in a backup
  assert.equal((await get('make')).memory[0].on, false);
  assert.equal((await post('t3/memory', { machine })).status, 200);
  assert.equal((await get('make')).memory[0].on, true);
});
test('T3 Code is given the names that stay when a new version comes', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-home-')), put = (...p: string[]) => { const f = path.join(home, ...p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, ''); return f; };
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.deepEqual(starts(home, '/releases/1/connector/tensorbank.mjs'), { command: process.execPath, args: ['/releases/1/connector/tensorbank.mjs'] });
  const node = put('node', 'bin', 'node'), same = put('app', 'connector', 'tensorbank.mjs');
  assert.deepEqual(starts(home, '/releases/1/connector/tensorbank.mjs'), { command: node, args: [same] });
});
test('Before it is removed it takes itself out of T3 Code, and names one that does not answer', async (t) => {
  const { t3, p, s, get, post } = await shop(t, { demo: false }) as any;
  p.db.run('UPDATE machines SET base = ?', t3.base);
  t3.projects[0].workspaceRoot = path.join(os.homedir(), 'shop');
  const machine = (await get('make')).memory[0].machine;
  await post('t3/memory', { machine });
  assert.deepEqual(await s.leave(), { out: ['Laptop'], left: [] });
  assert.deepEqual(t3.servers[''], {});
  await post('t3/memory', { machine });
  t3.stop();
  assert.deepEqual(await s.leave(), { out: [], left: ['Laptop'] });
});
/** Is this key of ours still taken? */
const works = async (cfg: { address: string; token: string }) => (await fetch(`${cfg.address}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).status === 200;
test('The machine got another name in between: taking it out still shuts the key', async (t) => {
  const { t3, p, get, post } = await shop(t, { demo: false }) as any;
  p.db.run('UPDATE machines SET base = ?', t3.base);
  t3.projects[0].workspaceRoot = path.join(os.homedir(), 'shop');
  const { machine } = (await get('make')).memory[0];
  await post('t3/memory', { machine });
  const cfg = JSON.parse(fs.readFileSync(t3.servers[''].tensorbank.env.TENSORBANK_CONFIG, 'utf8'));
  p.db.run(`UPDATE machines SET label = 'Renamed'`);
  assert.equal((await get('make')).memory[0].on, true, 'and it still says that it is on');
  await post('t3/memory', { machine, on: false });
  assert.equal(await works(cfg), false);
});
test('A second press that T3 Code refuses leaves the first one working', async (t) => {
  const { t3, p, get, post } = await shop(t, { demo: false }) as any;
  p.db.run('UPDATE machines SET base = ?', t3.base);
  t3.projects[0].workspaceRoot = path.join(os.homedir(), 'shop');
  const { machine } = (await get('make')).memory[0];
  await post('t3/memory', { machine });
  const at = t3.servers[''].tensorbank.env.TENSORBANK_CONFIG, ask = p.hub.ask.bind(p.hub);
  p.hub.ask = async (m: string, tool: string, a: object) => { if (tool === 't3_mcp_server_update') throw new Error('T3 Code is away.'); return ask(m, tool, a); };
  assert.ok((await post('t3/memory', { machine })).status >= 400);
  p.hub.ask = ask;
  assert.equal(await works(JSON.parse(fs.readFileSync(at, 'utf8'))), true);
  assert.equal((await get('make')).memory[0].on, true);
});
test('Taken out while a new project is just being told: nothing of it stays', async (t) => {
  const { t3, p, get, post } = await shop(t, { demo: false }) as any;
  p.db.run(`UPDATE machines SET base = 'https://square.example:8443'`);
  const { machine } = (await get('make')).memory[0];
  await post('t3/memory', { machine });
  const ask = p.hub.ask.bind(p.hub);
  let go = () => {}, there = () => {};
  const wait = new Promise<void>((ok) => { go = ok; }), began = new Promise<void>((ok) => { there = ok; });
  p.hub.ask = async (m: string, tool: string, a: any) => { if (a.projectId === 'p8' && a.server) { there(); await wait; } return ask(m, tool, a); };
  t3.projects.push({ id: 'p8', title: 'Later', workspaceRoot: '/home/example/later', repositoryIdentity: { canonicalKey: 'example.com/later' }, env: t3.environmentId });
  p.hub.projectsAt = 0;
  const look = p.hub.sync();
  await began;
  const out = post('t3/memory', { machine, on: false });
  setTimeout(go, 200);
  await out;
  await look;
  await p.hub.sync();
  assert.deepEqual([t3.servers.p1, t3.servers.p8], [{}, {}]);
  assert.equal((await get('make')).memory[0].on, false);
});
test('A linked machine that lets nobody change its list is named, and has it once it lets us', async (t) => {
  const { t3, p, get, post } = await shop(t, { demo: false }) as any;
  p.db.run("UPDATE machines SET base = 'https://square.example:8443'");
  t3.links = [{ environmentId: 'far', label: 'Far laptop', status: 'reachable' }];
  t3.projects.push({ id: 'p7', title: 'Garden', workspaceRoot: '/home/far/garden', repositoryIdentity: { canonicalKey: 'example.com/garden' }, env: 'far' });
  p.hub.projectsAt = 0;
  await p.hub.sync();
  const { machine } = (await get('make')).memory[0], ask = p.hub.ask.bind(p.hub);
  // As the real one does when the link was made with less than Full access.
  p.hub.ask = async (m: string, tool: string, a: object) => { if (m === 'far' && tool === 't3_mcp_server_update') throw new Error('Runs in full-access, above this link.'); return ask(m, tool, a); };
  const r = await post('t3/memory', { machine });
  assert.deepEqual([r.status, r.projects, r.missed], [200, 1, ['Garden']]);
  assert.deepEqual((await get('settings')).memory[0].without, ['Garden']);
  p.hub.ask = ask;
  await post('t3/memory', { machine });
  assert.deepEqual((await get('settings')).memory[0].without, []);
});
test('Where the one line was run the entries by address go out again, new projects do not bring them back, and they come back when its key is removed', async (t) => {
  const { t3, p, get, post, base } = await shop(t, { demo: false }) as any;
  p.db.run("UPDATE machines SET base = 'https://square.example:8443'");
  const { machine } = (await get('make')).memory[0];
  await post('t3/memory', { machine });
  assert.ok(t3.servers.p1.tensorbank);
  const { id, token } = p.connections.create({ name: 'This computer', kind: 'agent', projects: 'all' }), done = (key: string) => fetch(`${base}/connect/done`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'x-tensorbank-machine': machine } });
  assert.equal((await done('tsak_wrongwrongwrongwrongwrong')).status, 401);
  assert.equal((await done(token)).status, 204);
  assert.deepEqual(t3.servers.p1, {});
  let [m] = (await get('settings')).memory;
  assert.deepEqual([m.on, m.lined, m.line, m.without], [true, true, [], []]);
  t3.projects.push({ id: 'p8', title: 'Later', workspaceRoot: '/home/example/later', repositoryIdentity: { canonicalKey: 'example.com/later' }, env: t3.environmentId });
  p.hub.projectsAt = 0;
  await p.hub.sync();
  assert.equal(t3.servers.p8, undefined);
  p.connections.revoke(id);
  await p.hub.sync();
  assert.ok(t3.servers.p1.tensorbank && t3.servers.p8.tensorbank);
  [m] = (await get('settings')).memory;
  assert.deepEqual([m.on, m.lined], [true, false]);
});
