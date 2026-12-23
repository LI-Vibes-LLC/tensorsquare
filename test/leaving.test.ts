// Before it is removed: out of T3 Code, the settings of Claude Code and Codex, and its own keys and caches, with the app stopped too. What cannot be reached is named. Made-up data only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { shop } from './square-parts.ts';

const CLAUDE = { model: 'opus', permissions: { allow: ['mcp__tensorbank__memory_get', 'Bash(ls)'] } };
/** A Square whose agents have the memory, on a computer with a home of its own. `stop` ends the app and leaves the data. */
async function ready(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'leaving-')), claude = path.join(home, '.claude'), codex = path.join(home, '.codex');
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  for (const d of [claude, codex]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify(CLAUDE));
  const one = await shop(t, { demo: false, claude, codex } as any) as any, { p, s, t3, get, post, dataDir } = one;
  p.db.run('UPDATE machines SET base = ?', t3.base);
  t3.projects[0].workspaceRoot = path.join(os.homedir(), 'shop');
  const { machine } = (await get('make')).memory[0];
  assert.equal((await post('t3/memory', { machine })).status, 200);
  const stop = async () => { await s.stop(); s.stop = async () => undefined; };
  const { CODEX_HOME: _a, CLAUDE_CONFIG_DIR: _b, PATH: _c, Path: _d, ...rest } = process.env; // nor the real programs of whoever runs this
  const leave = (...args: string[]) => new Promise<string>((done) => { const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(import.meta.dirname, '..', 'bin', 'cli.ts'), 'leave', ...args], { env: { ...rest, PATH: path.dirname(process.execPath), HOME: home, USERPROFILE: home, TS_HOME: path.join(home, '.tensorsquare'), TS_DATA: dataDir, TS_PORT: String(s.port), TS_PUBLIC_ORIGIN: 'https://square.example' } }); let out = ''; for (const x of [c.stdout, c.stderr]) x.on('data', (d) => (out += d)); c.on('close', (code) => done(`${out}\nend ${code}`)); });
  const keys = path.join(dataDir, 'keys'), kept = path.join(keys, `t3-memory-${machine}-offline`);
  // As the connector leaves it there.
  fs.mkdirSync(kept);
  fs.writeFileSync(path.join(kept, 'made-by-tensorbank.json'), JSON.stringify({ made: 'TensorBank connector', of: 'x', forgot: 0 }));
  fs.writeFileSync(path.join(kept, `project-${'0'.repeat(24)}.json`), '{}');
  return { ...one, home, claude, codex, keys, stop, leave, machine, settings: () => JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8')) };
}

test('With the app stopped, nothing of it stays in T3 Code, Claude Code, Codex or its own keys', async (t) => {
  const { t3, keys, codex, stop, leave, settings, p } = await ready(t);
  assert.ok(t3.servers[''].tensorbank && settings().hooks && fs.existsSync(path.join(codex, 'hooks.json')));
  const { id } = p.connections.list().find((c: any) => !c.revoked);
  await stop();
  const out = await leave();
  assert.match(out, /Taken out of T3 Code on Laptop\.\s+end 0$/);
  assert.deepEqual(t3.servers[''], {});
  assert.deepEqual(settings(), CLAUDE, 'what was allowed before is still allowed');
  assert.equal(fs.existsSync(path.join(codex, 'hooks.json')), false);
  assert.deepEqual(fs.readdirSync(keys).filter((f) => /t3-memory/.test(f)), []);
  assert.ok(id);
});
test('A T3 Code that does not answer is named, and everything on this machine goes all the same', async (t) => {
  const { t3, keys, codex, stop, leave, settings } = await ready(t);
  await stop();
  t3.stop();
  assert.match(await leave(), /T3 Code on Laptop did not answer\. Remove “tensorbank” there yourself/);
  assert.deepEqual(settings(), CLAUDE);
  assert.equal(fs.existsSync(path.join(codex, 'hooks.json')), false);
  assert.deepEqual(fs.readdirSync(keys).filter((f) => /t3-memory/.test(f)), []);
});
test('Also when the database cannot be read, and settings that cannot be read are named', async (t) => {
  const { dataDir, claude, codex, keys, stop, leave } = await ready(t);
  await stop();
  fs.writeFileSync(path.join(dataDir, 'square.db'), 'not a database');
  fs.writeFileSync(path.join(claude, 'settings.json'), '{ // mine, with tensorbank.mjs\n}');
  const out = await leave('--all');
  assert.match(out, /T3 Code could not be asked/);
  assert.match(out, /settings\.json could not be read, so it stays as it is/);
  fs.writeFileSync(path.join(claude, 'settings.json'), '{ // nothing of ours\n}');
  assert.doesNotMatch(await leave(), /settings\.json/);
  assert.match(out, /Which other computers .* could not be read/);
  assert.match(out, /end 0$/);
  assert.equal(fs.existsSync(path.join(codex, 'hooks.json')), false);
  assert.deepEqual(fs.readdirSync(keys).filter((f) => /t3-memory/.test(f)), []);
});
test('With the data goes the connector of this Square on this machine, and the other computers are named', async (t) => {
  const { p, home, stop, leave } = await ready(t), dir = path.join(home, '.tensorbank'), here = p.connections.create({ name: 'This machine', kind: 'agent', projects: 'all' });
  p.connections.create({ name: 'Desk', kind: 'agent', projects: 'all' });
  p.connections.revoke(p.connections.create({ name: 'Old laptop', kind: 'agent', projects: 'all' }).id);
  p.connections.create({ name: 'A bot', kind: 'bot', projects: ['general'] });
  const put = (o: object) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'connector.json'), JSON.stringify(o)); fs.writeFileSync(path.join(dir, 'tensorbank.mjs'), '// the connector'); fs.writeFileSync(path.join(dir, 'added.json'), '{"programs":[]}'); };
  put({ address: 'https://square.example', token: here.token });
  await stop();
  // Keeping the data keeps the connector: installing again lets it in again.
  assert.doesNotMatch(await leave(), /connector|other computers/);
  assert.ok(fs.existsSync(path.join(dir, 'connector.json')));
  const out = await leave('--all');
  assert.match(out, /the connector and its key are gone/);
  assert.equal(fs.existsSync(dir), false);
  assert.match(out, /Still on other computers, and nothing answers there any more: Desk\.\n/);
  assert.match(out, /tensorbank\.mjs --remove/);
  // One for another Square is not ours.
  put({ address: 'https://another.example', token: 'tsak_another' });
  await leave('--all');
  assert.ok(fs.existsSync(path.join(dir, 'connector.json')));
});
