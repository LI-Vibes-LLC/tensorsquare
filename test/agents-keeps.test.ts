// What stays behind of what agents did: nothing that was forgotten, no rights that were taken away, and the same rights at the machine itself.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ScreenBus } from '../src/app.ts';
import { keyPath, restoreBackup, runBackup } from '../src/backup.ts';
import { startControl } from '../src/control.ts';
import { build } from '../src/main.ts';
import { bankMigrations } from '../src/bank/bank.ts';
import { connectionMigrations } from '../src/connections.ts';
import { squareMigrations } from '../src/square/schema.ts';
import { door } from './agents-parts.ts';
import { KEY } from './square-parts.ts';

test('What the owner forgets is gone from the list of what agents did, and from what still waits', async (t) => {
  const d = await door(t), { p, get, post } = d, a = await d.begin('Plans', 'Remember: the launch party is in the old lighthouse on the fourth of June.');
  assert.match((await a.do('bank/settle', { project: KEY, subject: 'Launch', statement: 'The launch party is in the old lighthouse on the fourth of June' })).text, /^Done/);
  const waits = d.ticketOf(await a.do('bank/settle', { project: 'everywhere', subject: 'Launch', statement: 'The launch party is in the old lighthouse on the fourth of June' }));
  assert.ok(waits);
  // One that is too long for a line keeps all of it beside the line while it waits.
  const long = d.ticketOf(await a.do('bank/settle', { project: 'everywhere', subject: 'Plan', statement: `${'Everybody brings a lamp and a warm coat. '.repeat(22)}The launch party is in the old lighthouse on the fourth of June` }));
  assert.match(p.db.get('SELECT full FROM agent_acts WHERE id = ?', long)!.full, /lighthouse/);
  await a.do('settings/set', { patch: { mode: 'dark' } });
  const [f] = p.bank.facts({ project: KEY });
  assert.equal((await post('bank/forget', { fact: f!.id })).status, 200);
  const all = JSON.stringify(p.db.all('SELECT * FROM agent_acts'));
  assert.doesNotMatch(all, /lighthouse|fourth/);
  assert.match(all, /mode/, 'the rest stays');
  assert.match((await a.ticket(waits)).text, /too old/);
  assert.equal((await get('make')).wants.length, 0);
  assert.ok(!fs.readFileSync(p.db.file).includes('lighthouse'));
});

test('An agent that forgets something for the owner does not write down what it was', async (t) => {
  const d = await door(t), { p, get } = d, a = await d.begin('Clean up'), f = p.bank.settle({ project: KEY, kind: 'decision', subject: 'Party', statement: 'The launch party is in the old lighthouse on the fourth of June' });
  const { seen } = await get(`forgets?fact=${f.id}`), r = await a.do('bank/forget', { fact: f.id, seen });
  assert.match(r.text, /it cannot be taken back/);
  assert.match(r.text, /lighthouse/, 'the owner is told what goes');
  d.answers(a.th, r, 'yes');
  // Its turn was over, so what it said is in the memory by now, with the words in it.
  p.bank.addEvidence({ project: KEY, source: 'thread', ref: `${d.t3.environmentId}/${a.th.threadId}#1`, author: 'Agent', role: 'agent', text: `Here is what I would do:\n\n> ${d.lineOf(r)}\n\nMay I?` });
  assert.match((await a.ticket(d.ticketOf(r))).text, /^Done/);
  const all = JSON.stringify(p.db.all('SELECT * FROM agent_acts'));
  assert.doesNotMatch(all, /lighthouse/);
  assert.match(all, /"done"/);
  assert.equal(p.bank.facts({ project: KEY }).length, 0);
});

test('A restored backup lets agents look only, and whoever was kept out stays out', async (t) => {
  const { p, dataDir, connections } = await door(t), kept = connections.create({ name: 'Out', kind: 'agent', projects: 'all' }).id, back = async (rights: object | null, name: string) => {
    if (rights) p.settings.set({ agentRights: rights });
    p.db.run(`INSERT OR REPLACE INTO agent_acts(id, at, conn, who, action, line, input, state, until) VALUES('act_x', ?, 'here', 'X', 'share/make', 'x', '{}', 'asks', ?)`, Date.now(), Date.now() + 1e8);
    const b = await runBackup(p.db, dataDir, keyPath(dataDir)), dir = path.join(dataDir, name);
    fs.mkdirSync(path.join(dir, 'keys'), { recursive: true });
    fs.copyFileSync(keyPath(dataDir), keyPath(dir));
    fs.copyFileSync(path.join(dataDir, 'erased.list'), path.join(dir, 'erased.list'));
    const r = await restoreBackup(b.file, dir, keyPath(dir)), x = build(dir, new ScreenBus()), out = { rights: x.settings.get('agentRights'), off: r.switchedOff.some((s) => /your agents may do/.test(s)), state: x.db.get(`SELECT state, input FROM agent_acts WHERE id = 'act_x'`) };
    x.db.close();
    return out;
  };
  const first = await back(null, 'one');
  assert.deepEqual([first.rights.all, first.off, first.state!.state, first.state!.input], ['look', true, 'old', null]);
  const second = await back({ all: 'do', areas: { site: 'none', drafts: 'do' }, acts: { 'site/publish': 'do' }, conns: { [kept]: 'none' }, word: false }, 'two');
  assert.deepEqual(second.rights, { all: 'look', areas: { site: 'none' }, acts: {}, conns: { [kept]: 'none' }, word: true });
});

test('At the machine itself the same three work, with the same rights', { timeout: 60_000 }, async (t) => {
  const d = await door(t), { p, s, dataDir, post, get } = d, server = await startControl(p.db, dataDir, null, undefined, undefined, (tool, args, thread) => s.agents.here(tool, args, thread));
  t.after(() => server.close());
  const cli = (args: string[], env: object = {}) => new Promise<{ code: number; out: string; err: string }>((ok) => execFile(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(import.meta.dirname, '..', 'bin', 'cli.ts'), 'agent', ...args], { env: { ...process.env, T3CODE_THREAD_ID: '', TS_DATA: dataDir, TS_HOME: path.join(dataDir, 'home'), ...env } }, (e, out, err) => ok({ code: e ? Number((e as any).code) : 0, out, err })));
  const how = await cli(['how', 'How do I start a task?']);
  assert.match(how.out, /square_do task\/start: Start a task in T3 Code/);
  assert.match((await cli(['look', 'settings', '--path', 'settings.mode'])).out, /^auto/);
  assert.match((await cli(['do', 'settings/set', '--with', '{"patch":{"mode":"dark"}}'])).out, /^Done/);
  assert.equal(p.settings.get('mode'), 'dark');
  assert.equal((await get('rights')).did[0].who, 'On this machine');
  assert.match((await cli(['do', 'bank/settle', '--with', JSON.stringify({ project: KEY, subject: 'S', statement: 'Something holds' })])).out, /Nothing was changed yet/);
  assert.match((await cli([])).err, /Write it like this/);
  assert.match((await cli(['do', 'settings/set', '--with', '{oops'])).err, /have to be JSON/);
  // The fields may stand right after the name.
  assert.match((await cli(['do', 'settings/set', '{"patch":{"mode":"light"}}'])).out, /^Done/);
  assert.equal(p.settings.get('mode'), 'light');
  // In a task of T3 Code it says which one, so the owner's yes there counts.
  const a = await d.begin('In a shell'), env = { T3CODE_THREAD_ID: a.th.threadId }, asked = { ok: true, text: (await cli(['do', 'bank/settle', '--with', JSON.stringify({ project: KEY, subject: 'S', statement: 'Another thing holds' })], env)).out }, id = d.ticketOf(asked);
  d.answers(a.th, asked, 'yes please');
  assert.match((await cli(['do', '--ticket', id])).err, /no such ticket/, 'not without saying which task it is');
  assert.match((await cli(['do', '--ticket', id], env)).out, /^Done/);
  await post('rights/set', { patch: { conns: { here: 'none' } } });
  const no = await cli(['look', 'make']);
  assert.ok(no.code === 1 && /did not let/.test(no.err), no.err);
});

test('The step can be undone for an older version, and what goes is said', () => {
  const db = new DatabaseSync(':memory:'), at = squareMigrations.findIndex(([n]) => n === 'square-006'), [, sql, back] = squareMigrations[at]!;
  for (const [, before] of [...bankMigrations, ...connectionMigrations, ...squareMigrations.slice(0, at)]) db.exec(before);
  const shape = () => JSON.stringify(db.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all()), was = shape();
  db.exec(sql);
  assert.deepEqual(back!.goes!(db), []);
  db.exec(`INSERT INTO agent_acts(id, at, conn, who, action, line, state, until) VALUES('a', 1, 'c', 'w', 'x', 'l', 'done', 2)`);
  assert.equal(back!.goes!(db).length, 1);
  (back!.run as (raw: typeof db) => void)(db);
  assert.equal(shape(), was, 'as it was before');
  db.exec(sql);
  db.close();
});
