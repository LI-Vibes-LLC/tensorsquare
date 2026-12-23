// Keys, copies and restores: a new key is never more than the one before and takes its place only once it works, whoever is shut out stays out also on a new disk, what was closed since a backup stays closed,
// and nothing is called safe before the owner said where it is. Made-up data only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { backupsErasedPath, keepGone, keyPath, listBackups, restoreBackup, runBackup } from '../src/backup.ts';
import { createPairingCode, redeem, sessionOf } from '../src/pairing.ts';
import { ScreenBus } from '../src/app.ts';
import { build } from '../src/main.ts';
import { shop } from './square-parts.ts';

const folder = (t: TestContext) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'keys-')); t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 })); return d; };
/** What a program that is let in by this key hears. */
const enter = (base: string, token: string) => fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) }).then((r) => r.status);
async function look<T>(dir: string, f: (p: ReturnType<typeof build>) => T): Promise<T> { const b = new ScreenBus(), p = build(dir, b); try { return f(p); } finally { b.close(); p.db.close(); } }

test('A new key for the same computer keeps its projects and limits, and takes the place of the old one only when it works', async (t) => {
  const { p, post, base, dataDir } = await shop(t, { demo: false }) as any, c = p.connections, live = (n: string) => c.list().filter((x: any) => x.name === n && !x.revoked).map((x: any) => x.projects);
  const line = async (name: string) => { const r = await post('connections/line', { name }), text = await (await fetch(/https?:\/\/[^ ]+/.exec(r.unix)![0].replace(/^https?:\/\/[^/]+/, base))).text(); return { ...r, token: /"token":"([^"]+)"/.exec(text)![1]! }; };
  const old = c.create({ name: 'Desk', kind: 'agent', projects: ['general'] });
  assert.equal(await enter(base, old.token), 200);
  p.settings.set({ agentRights: { conns: { [old.id]: 'none' } } });
  const one = await line('Desk');
  assert.deepEqual([one.renews, live('Desk')], [['general'], [['general'], ['general']]], 'not wider than it was, and said before');
  assert.equal(await enter(base, old.token), 200, 'whoever stopped half way has lost nothing');
  // It was never used, so the next line takes its place as well.
  const two = await line('Desk');
  assert.equal(await enter(base, two.token), 200);
  assert.deepEqual([live('Desk'), await enter(base, old.token), await enter(base, one.token), await enter(base, two.token)], [[['general']], 401, 401, 200]);
  assert.equal(p.settings.get('agentRights').conns[c.named('Desk')[0].id], 'none', 'and what was set for it holds');
  const wide = await line('Tower');
  assert.deepEqual([wide.renews, await enter(base, wide.token), live('Tower')], [null, 200, ['all']], 'a new computer has every project, as before');
  assert.equal((await post('connections/line', { name: 'T3 Code on Laptop' })).status, 400, 'that name belongs to what one press makes, which has its own way of changing keys');
  // Every key that stopped is on the list a restore reads, however it was taken away.
  const list = fs.readFileSync(path.join(dataDir, 'erased.list'), 'utf8').split('\n').filter((l) => l.startsWith('c:'));
  assert.equal(list.length, 2);
});

test('Whoever was shut out stays out on a new disk, with the list beside the backup; a phone that was not is still in', async (t) => {
  const { p, base, dataDir } = await shop(t, { demo: false }) as any, key = keyPath(dataDir), old = p.connections.create({ name: 'Computer', kind: 'agent', projects: 'all' }), stays = p.connections.create({ name: 'Tablet', kind: 'agent', projects: 'all' }), t3 = p.connections.create({ name: 'T3 Code on Laptop', kind: 'agent', projects: 'all', twice: true });
  const phone = redeem(p.db, createPairingCode(p.db).code, 'Phone'), before = await runBackup(p.db, dataDir, key);
  assert.equal(await enter(base, p.connections.renew('Computer').token), 200);
  (p as any).connections.revoke(t3.id);
  const to = folder(t), r = await restoreBackup(before.file, to, key);
  assert.equal(r.clean, false);
  await look(to, (q) => {
    assert.deepEqual(q.connections.list().filter((c) => !c.revoked).map((c) => c.id), [stays.id]);
    assert.ok(!q.connections.list().some((c) => c.id === old.id && !c.revoked));
    assert.ok(sessionOf(q.db, phone.token), 'so not everybody has to pair again');
  });
  // One that an older version took away and wrote down nowhere: the next list has it, and there is one at every start.
  p.db.run('UPDATE connections SET revoked = 1 WHERE id = ?', stays.id);
  keepGone(p.db);
  const again = folder(t);
  await restoreBackup(before.file, again, key);
  await look(again, (q) => assert.deepEqual(q.connections.list().filter((c) => !c.revoked), []));
  assert.ok(fs.existsSync(backupsErasedPath(dataDir)));
});

test('A restore over living data keeps what was closed since: the stricter of the two holds', async (t) => {
  const { p, dataDir } = await shop(t, { demo: false }) as any, key = keyPath(dataDir), { db, settings, bank } = p, a = p.connections.create({ name: 'A', kind: 'agent', projects: 'all' }).id, b = p.connections.create({ name: 'B', kind: 'agent', projects: 'all' }).id;
  for (const k of ['example.com/one', 'example.com/two', 'example.com/three']) { bank.ensureProject({ key: k, name: k }); bank.updateProject(k, { shareable: true }); }
  bank.link('example.com/one', 'example.com/two', true);
  bank.link('example.com/one', 'example.com/three', true);
  settings.set({ agentRights: { areas: { site: 'none', drafts: 'look' }, acts: { 'task/start': 'do', 'loop/look': 'ask' }, conns: { [a]: 'none' } }, neverSay: 'Plover' });
  db.run("INSERT INTO pieces(id, kind, title, status, open, body, created_at, updated_at) VALUES('p1', 'post', 'x', 'check', 1, '{}', 1, 1)");
  const before = await runBackup(db, dataDir, key);
  settings.set({ agentRights: { areas: { people: 'none' }, acts: { 'task/say': 'none' }, conns: { [b]: 'none', here: 'look' } }, neverSay: 'Walrus, plover club' });
  bank.updateProject('example.com/two', { shareable: false, savingPaused: true });
  bank.link('example.com/one', 'example.com/two', false);
  const live = folder(t);
  db.raw.exec(`VACUUM INTO '${path.join(live, 'square.db').replace(/'/g, "''")}'`);
  const r = await restoreBackup(before.file, live, key);
  await look(live, (q) => {
    assert.deepEqual(q.settings.get('agentRights'), { all: 'look', areas: { site: 'none', people: 'none' }, acts: { 'loop/look': 'none', 'task/say': 'none' }, conns: { [a]: 'none', [b]: 'none', here: 'look' }, word: true });
    assert.equal(q.settings.get('neverSay'), 'Plover, Walrus, plover club');
    const ps = Object.fromEntries(q.bank.projects().map((x) => [x.key, x]));
    assert.deepEqual([ps['example.com/two']!.shareable, ps['example.com/two']!.savingPaused, ps['example.com/three']!.shareable, ps['example.com/one']!.links], [false, true, true, ['example.com/three']]);
    assert.equal(q.db.get("SELECT open FROM pieces WHERE id = 'p1'")!.open, 0);
  });
  assert.ok(r.switchedOff.includes('Drafts that bots may read'));
  // Nothing at all since: that stays so, whatever the backup says.
  settings.set({ agentRights: { all: 'none', areas: { loop: 'do' } } });
  const none = folder(t);
  db.raw.exec(`VACUUM INTO '${path.join(none, 'square.db').replace(/'/g, "''")}'`);
  await restoreBackup(before.file, none, key);
  await look(none, (q) => assert.deepEqual([q.settings.get('agentRights').all, q.settings.get('agentRights').areas], ['none', { loop: 'look' }]));
});

test('A saved copy is the very backup that was just made, and counts when all of it was sent and the owner says that it is there', async (t) => {
  const { p, post, get, base, cookie, dataDir } = await shop(t, { demo: false }) as any, clock = Date.now;
  // The clock ran a day ahead when this one was made.
  Date.now = () => clock() + 86_400_000;
  const old = await runBackup(p.db, dataDir, keyPath(dataDir)).finally(() => { Date.now = clock; });
  p.bank.settle({ project: 'general', kind: 'rule', subject: 'Later', statement: 'Nothing goes out on Friday.' });
  const made = await post('copy/make'), copied = async () => (await get('settings')).copied, tar = (q: string) => fetch(`${base}/copy${q}`, { headers: { cookie } });
  assert.notEqual(made.file, path.basename(old.file));
  assert.equal(listBackups(dataDir)[0]!.at, made.at, 'also for whoever asks for the newest');
  assert.equal((await get('settings')).backup, made.at);
  assert.equal((await post('copy/key', { file: made.file })).status, 409, 'nothing was sent yet');
  const got = Buffer.from(await (await tar(`?file=${made.file}`)).arrayBuffer());
  assert.equal(got.subarray(0, 100).toString().split('\0')[0], `tensorsquare-copy/${made.file}`);
  assert.equal(await copied(), null, 'that it left this machine does not say that it arrived');
  assert.equal((await post('copy/key', { file: made.file })).status, 200);
  assert.equal(await copied(), made.at, 'from when it is, and not when it was saved');
  assert.equal((await tar('?file=square-20200101T000000000Z.tsbk')).status, 404);
  assert.equal((await tar('?file=../keys/backup.key')).status, 404);
});
