// Things that must hold when the day goes wrong: double presses, restarts, late numbers, old backups, wrong doors. Made-up data only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { keyPath, restoreBackup, runBackup } from '../src/backup.ts';
import { build, serve } from '../src/main.ts';
import { ScreenBus } from '../src/app.ts';
import { agentFor } from '../src/square/leftovers.ts';
import { AGENT, DAY, KEY, nap, shop } from './square-parts.ts';

const H = 3_600_000;
const freePort = () => new Promise<number>((ok) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address() as net.AddressInfo;
    s.close(() => ok(port));
  });
});

test('the same press twice is one press, and a task that is starting cannot be started again', async (t) => {
  const { p, t3, work, post } = await shop(t), launches = () => t3.calls.filter((c) => c.name === 't3_thread_launch').length;
  await work();
  const [a, b] = await Promise.all([post('share/make', { kind: 'post' }), post('share/make', { kind: 'post' })]);
  assert.equal(a.id, b.id);
  assert.equal(launches(), 1);
  const h = p.hear.add({ kind: 'request', text: 'Dark mode', topic: 'dark' }, 'bot').id, where = { machine: t3.environmentId, t3Project: 'p1' };
  const r = await Promise.all([post('hear/task', { id: h, ...where }), post('hear/task', { id: h, ...where, note: 'Second window' })]);
  assert.deepEqual(r.map((x) => x.status).sort(), [200, 409]);
  assert.equal(launches(), 2);
});

test('what was cut off by a stop says so after the restart, and does not block the next one', async (t) => {
  const { p, work, dataDir } = await shop(t);
  await work();
  const pid = await p.share.make('post'), ep = await p.night.make();
  p.db.run(`INSERT INTO visits(id, address, goal, status, at) VALUES('v1', 'https://x.example', 'g', 'visiting', 1)`);
  // The app died before it wrote down which agent it had started.
  p.db.run(`DELETE FROM helpers`);
  const again = build(dataDir, new ScreenBus());
  try {
    assert.match(again.share.get(pid).origin.error, /stopped before this was finished/);
    assert.equal(again.share.get(pid).status, 'check');
    assert.equal(again.night.get(ep).status, 'none');
    assert.equal(again.db.get('SELECT status FROM visits')!.status, 'failed');
  } finally {
    again.db.close();
  }
});

test('two days means two days: a number from last week settles nothing, and only a due call can be let go', async (t) => {
  const { p } = await shop(t), c = (id: string) => p.db.get('SELECT * FROM calls WHERE id = ?', id)!;
  const posted = (ago: number) => {
    const pid = p.share.fromAgent('post', { title: `P${ago}`, text: 'Hello', material: [], sources: [] }, AGENT, KEY).id;
    p.share.pick(pid);
    p.share.posted(pid, '');
    p.db.run('UPDATE calls SET closes_at = ? WHERE ref = ?', Date.now() - ago, `piece:${pid}`);
    return { pid, call: p.learn.callFor(pid)!.id };
  };
  const old = posted(8 * DAY), fresh = posted(2 * H);
  for (const x of [old, fresh]) p.learn.measure({ piece: x.pid, name: 'views', value: 500, source: 'You' });
  assert.deepEqual([c(old.call).status, c(fresh.call).status, c(fresh.call).result], ['due', 'closed', 500]);
  assert.throws(() => p.learn.letGo(fresh.call), /past its day/);
  p.learn.letGo(old.call);
  assert.equal(c(old.call).status, 'void');
  assert.equal(p.learn.scores().length, 0);
});

test('a post that went up without its link gets it later, once', async (t) => {
  const { p, post } = await shop(t), pid = p.share.fromAgent('post', { title: 'P', text: 'Hello', material: [], sources: [] }, AGENT, KEY).id, link = (url: string) => post('share/link', { id: pid, url });
  assert.equal((await link('https://x.com/me/status/1234567890')).status, 409);
  p.share.pick(pid);
  p.share.posted(pid, '');
  assert.equal((await link('https://evil.example/x')).status, 400);
  assert.equal((await link('https://x.com/me/status/1234567890')).posted_url, 'https://x.com/me/status/1234567890');
  assert.equal((await link('https://x.com/me/status/999')).status, 409);
});

test('the ripple finds every task told an older value, not only the last one', async (t) => {
  const { p, t3, post, get } = await shop(t), price = (v: string, replaces?: string) => p.bank.settle({ project: KEY, kind: 'decision', subject: 'Pro price', statement: `Pro costs ${v}.`, value: v, replaces }).id;
  const told = (fact: string, title: string) => {
    const th = t3.add({ title, projectId: 'p1' });
    p.bank.told(fact, t3.environmentId, th.threadId);
    return th.threadId;
  };
  const one = price('$19'), a = told(one, 'First'), both = told(one, 'Knows both'), two = price('$24', one), b = told(two, 'Second'), three = price('$29', two);
  p.bank.told(three, t3.environmentId, both);
  await p.hub.sync();
  const [r] = (await get('learn')).ripple;
  assert.deepEqual(r.tasks.map((x: any) => [x.thread_id, x.told]).sort(), [[a, '$19'], [b, '$24']].sort());
  assert.deepEqual([(await post('ripple/tell', { id: three })).told, (await get('learn')).ripple.length], [2, 0]);
  const sent = t3.calls.filter((c) => c.name === 't3_thread_send').map((c) => String(c.args.message));
  assert.ok(sent.some((x) => x.includes('from $19 to $29')) && sent.some((x) => x.includes('from $24 to $29')));
});

test('a question from an agent leaves the list once it is answered or skipped, or after two weeks', async (t) => {
  const { p, get, post } = await shop(t), { squareTools } = await import('../src/tools.ts'), who = { kind: 'agent', name: 'Agent', connectionId: 'c', projects: 'all' } as any;
  const ask = (question: string) => squareTools(p).find((x) => x.name === 'square_ask_owner')!.run({ question }, who);
  for (const q of ['One?', 'Two?', 'Three?']) ask(q);
  assert.equal((ask('one?') as any).note, 'It was already on the list.');
  const day = (await get('five')).questions;
  await post('five/answer', { id: day[0].id, text: 'Yes' });
  await post('five/skip', { id: day[1].id });
  assert.equal(p.five.asks().length, 1);
  p.db.run(`UPDATE settings SET value = replace(value, ?, ?) WHERE key LIKE 'mark:ask:%'`, String(p.five.asks()[0]!.at), String(Date.now() - 15 * DAY));
  assert.equal(p.five.asks().length, 0);
});

test('a plan is matched to the agent that uses it, or to none', () => {
  const agents = [{ agent: 'claudeAgent', name: 'Claude Code' }, { agent: 'codex', name: 'Codex' }, { agent: 'cursor', name: 'Grok Build' }];
  for (const [plan, want] of [['Codex', 'codex'], ['ChatGPT Pro', 'codex'], ['Claude Max', 'claudeAgent'], ['anthropic', 'claudeAgent'], ['SuperGrok', 'cursor'], ['Netflix', null]] as const) assert.equal(agentFor(plan, agents), want, plan);
});

test('the Square cannot shrink under a block somebody already has', async (t) => {
  const { p } = await shop(t);
  p.settings.set({ blockSize: 225 });
  p.db.run(`INSERT INTO blocks(n, id, handle, platform, why, consent, state, created_at) VALUES(120, 'blk_a', 'ann', 'x', 'w', 'yes', 'open', 1)`);
  assert.throws(() => p.settings.set({ blockSize: 100 }), /Block 120 is taken/);
  p.settings.set({ blockSize: 400 });
});

test('a flood of replies never pushes a request or work under way off the list', async (t) => {
  const { p, get } = await shop(t);
  p.hear.add({ kind: 'request', text: 'Old wish', at: Date.now() - 60 * DAY }, 'bot');
  for (let i = 0; i < 130; i++) p.hear.add({ kind: 'reply', text: `Nice ${i}`, handle: `u${i}` }, 'bot');
  const h = await get('hear');
  assert.ok(h.heard.some((x: any) => x.text === 'Old wish'));
  assert.equal(h.hidden, 30);
});

test('each door takes only its own kind of token, and says so', async (t) => {
  const botPort = await freePort(), { p, base } = await shop(t, { botPort }), c = (p as any).connections;
  p.settings.set({ botDoor: true });
  p.bus.emit('settings');
  const agent = c.create({ name: 'Agent', kind: 'agent', projects: 'all' }).token, bot = c.create({ name: 'Bot', kind: 'bot', projects: [KEY] }).token;
  const list = async (url: string, token: string) => {
    const r = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    return { status: r.status, text: await r.text() };
  };
  assert.equal((await list(`${base}/mcp`, agent)).status, 200);
  const wrong = await list(`${base}/mcp`, bot);
  assert.equal(wrong.status, 403);
  assert.match(wrong.text, /bot door/);
  await assert.rejects(list(`http://127.0.0.1:${botPort}/mcp`, bot), 'the demo never opens it');
});

test('the bot door opens and shuts with its switch, and turns the owner’s own agents away', async (t) => {
  const fsp = await import('node:os'), dir = fs.mkdtempSync(path.join(fsp.tmpdir(), 'square-door-')), botPort = await freePort();
  const s = await serve({ dataDir: dir, port: 0, botPort });
  t.after(async () => {
    await s.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const p = s.parts, agent = p.connections.create({ name: 'Agent', kind: 'agent', projects: 'all' }).token, bot = p.connections.create({ name: 'Bot', kind: 'bot', projects: ['general'] }).token;
  const hit = (token: string, at = '/mcp') => fetch(`http://127.0.0.1:${botPort}${at}`, { method: 'POST', headers: { connection: 'close', authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  await assert.rejects(hit(bot), 'shut to begin with');
  p.settings.set({ botDoor: true });
  p.bus.emit('settings');
  await nap(100);
  assert.match(await (await hit(bot)).text(), /reach_heard/);
  assert.equal((await hit(agent)).status, 403);
  assert.equal((await hit(bot, '/api/me')).status, 404);
  p.settings.set({ botDoor: false });
  p.bus.emit('settings');
  await nap(100);
  await assert.rejects(hit(bot), 'and shut again');
});

test('an old backup brings back no door that was shut since, and switches nothing on', async (t) => {
  const { p, post, dataDir, cookie, base } = await shop(t), key = keyPath(dataDir);
  const stays = (await post('connections/add', { name: 'Stays', kind: 'agent', projects: 'all' })).id, lost = (await post('connections/add', { name: 'Lost laptop', kind: 'agent', projects: 'all' })).id;
  p.settings.set({ nights: true, leftovers: true, botDoor: true });
  const b = await runBackup(p.db, dataDir, key);
  assert.equal((await post('connections/revoke', { id: lost })).status, 200);
  const dir = path.join(dataDir, 'copy');
  fs.mkdirSync(path.join(dir, 'keys'), { recursive: true });
  fs.copyFileSync(key, keyPath(dir));
  // Signing this browser out is remembered too.
  assert.equal((await fetch(`${base}/api/logout`, { method: 'POST', headers: { origin: base, cookie } })).status, 200);
  fs.copyFileSync(path.join(dataDir, 'erased.list'), path.join(dir, 'erased.list'));
  const r = await restoreBackup(b.file, dir, keyPath(dir));
  assert.equal(r.doors, 2);
  assert.deepEqual([...r.switchedOff].sort(), ['Leftovers', 'The bot door', 'What your agents may do here (they can look)', 'Work at night']);
  const back = build(dir, new ScreenBus());
  try {
    assert.deepEqual(back.connections.list().map((c) => [c.id, !!c.revoked]).sort(), [[stays, false], [lost, true]].sort());
    assert.equal(back.db.get('SELECT COUNT(*) n FROM sessions')!.n, 0);
    assert.deepEqual([back.settings.get('nights'), back.settings.get('botDoor')], [false, false]);
  } finally {
    back.db.close();
  }
});

test('the installer can tell which https port already leads here, to whom, and which one is free', (t) => {
  // A stand-in for Tailscale, found before any real one.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailscale-')), win = process.platform === 'win32';
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // execFile starts no command files on Windows, so there the stand-in is Node itself, told what to say by its options.
  const stand = path.join(dir, win ? 'tailscale.exe' : 'tailscale');
  try { fs.linkSync(process.execPath, stand); } catch { fs.copyFileSync(process.execPath, stand); }
  fs.writeFileSync(path.join(dir, 'say.cjs'), "if (/tailscale/.test(process.execPath)) { process.stdout.write(process.argv.join(' ').includes('serve') ? process.env.SAY_SERVE : process.env.SAY_WHO); process.exit(0); }");
  const at = (serve: string, more: object = {}) => Object.fromEntries(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(import.meta.dirname, '..', 'bin', 'cli.ts'), 'address', '7777'], { env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, NODE_OPTIONS: `--require "${path.join(dir, 'say.cjs').replaceAll('\\', '/')}"`, SAY_WHO: '{"BackendState":"Running","Self":{"DNSName":"box.example.ts.net."}}', SAY_SERVE: serve, TS_PUBLIC_ORIGIN: '', ...more }, stdio: ['pipe', 'pipe', 'ignore'], encoding: 'utf8' }).trim().split('\n').map((l) => l.split('=')));
  const web = (host: string, proxy: string, more: object = {}) => JSON.stringify({ Web: { 'box.example.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3773' } } }, [host]: { Handlers: { '/': { Proxy: proxy } } } }, ...more });
  assert.deepEqual(at(web('box.example.ts.net:8444', 'http://127.0.0.1:7777')), { name: 'box.example.ts.net', mine: '8444', is: 'private', free: '8445' });
  assert.deepEqual(at(web('box.example.ts.net:8444', 'http://127.0.0.1:7777', { AllowFunnel: { 'box.example.ts.net:8444': true } })), { name: 'box.example.ts.net', mine: '8444', is: 'public', free: '8445' });
  assert.deepEqual(at(web('box.example.ts.net:8444', 'http://127.0.0.1:77770')), { name: 'box.example.ts.net', free: '8445' });
  assert.deepEqual(at('{}'), { name: 'box.example.ts.net', free: '443' });
  // The port it was told before stays its own, as long as nobody else has it.
  assert.deepEqual(at('{}', { TS_PUBLIC_ORIGIN: 'https://box.example.ts.net:8446' }), { name: 'box.example.ts.net', free: '8446' });
  assert.deepEqual(at('{"TCP":{"8446":{}}}', { TS_PUBLIC_ORIGIN: 'https://box.example.ts.net:8446' }), { name: 'box.example.ts.net', free: '443' });
  assert.deepEqual(at(''), { name: 'box.example.ts.net', unread: 'yes' }, 'it did not say what it serves, so no port is proposed');
});
