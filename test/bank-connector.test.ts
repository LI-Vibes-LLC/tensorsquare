// The desktop connector: project choice, forwarding with the T3 task, and quick plain answers when TensorBank is away.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { hostname, homedir, tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { projectKey as serverKey } from '../src/core/project.ts';
// @ts-expect-error: plain JavaScript with no type declarations, on purpose.
import { projectKey as connectorKey, chooseProject, createConnector, WAIT_MS } from '../connector/tensorbank.mjs';
import { Db } from '../src/core/db.ts';
import { Bank, bankMigrations, PROJECT_KEY } from '../src/bank/bank.ts';
import { Connections, connectionMigrations } from '../src/connections.ts';
import { bankTools, createMcpHandler } from '../src/mcp.ts';

/** One list for both implementations of the project key rule. */
export const PROJECT_KEY_EXAMPLES: [{ remote?: string | null; folder?: string | null; machine?: string | null }, string][] = [
  [{ remote: 'https://github.com/Owner/Name.git' }, 'github.com/owner/name'],
  [{ remote: 'git@github.com:Owner/Name.git' }, 'github.com/owner/name'],
  [{ remote: 'ssh://git@github.com:22/Owner/Name' }, 'github.com/owner/name'],
  [{ remote: 'https://user:pa55@gitlab.example.com:8443/group/sub/name/' }, 'gitlab.example.com:8443/group/sub/name'],
  [{ remote: 'git://code.example.org/tools/thing.git/' }, 'code.example.org/tools/thing'],
  [{ remote: 'https://github.com/owner/name', folder: '/home/me/other' }, 'github.com/owner/name'],
  [{ remote: '', folder: '/home/me/My Client Site!' }, 'my-client-site~641b2a'],
  [{ folder: 'C:\\Users\\me\\Projects\\Bakery_App.v2\\' }, 'bakery_app.v2~90a4a1'],
  [{ folder: 'c:/users/ME/projects/bakery_app.v2' }, 'bakery_app.v2~90a4a1'],
  [{ folder: '/srv/work/acme' }, 'acme~abf109'],
  [{ folder: '/srv/other/acme' }, 'acme~d22a52'], // the same name somewhere else is another project
  // Only no path at all is General (F3): every other path, whatever its letters, is its own project.
  [{ folder: '/' }, 'folder~8a5eda'],
  [{ folder: '!!!' }, 'folder~e84c53'],
  [{ folder: '/opt/東京' }, 'folder~43a637'],
  [{ folder: '/opt/大阪' }, 'folder~54eb29'],
  [{ folder: '/opt/same' }, 'same~edcc8c'],
  [{ folder: '/opt/b/same' }, 'same~56f1fc'],
  [{ remote: 'https://例え.jp/Team/App.git', folder: '/home/me/one' }, 'app~f84807'],
  [{ remote: 'https://例え.jp/Team/App.git', folder: '/home/me/two' }, 'app~f84807'],
  [{ remote: '/srv/git/tools/thing.git' }, 'thing~2bd5e3'],
  [{ remote: 'https://git.example.org/東京/repo.git' }, 'git.example.org/東京/repo'],
  [{ folder: '   ' }, 'general'],
  [{ remote: '  ', folder: '' }, 'general'],
  [{}, 'general'],
  [{ folder: `/x/${'a'.repeat(200)}` }, `${'a'.repeat(100)}~e50e4f`],
  // F5: a shortened key keeps a digest of the whole remote, so two long ones that start alike stay two projects.
  [{ remote: `https://git.example.org/${'deep/'.repeat(24)}one` }, `git.example.org/${'deep/'.repeat(19)}de~70fbb1`],
  [{ remote: `https://git.example.org/${'deep/'.repeat(24)}two` }, `git.example.org/${'deep/'.repeat(19)}de~9cc030`],
  // Case is the same repository only on hosts known to ignore it. Elsewhere capitals keep a digest.
  [{ remote: 'https://GitHub.com/Owner/Name' }, 'github.com/owner/name'],
  [{ remote: 'https://bitbucket.org/Team/Repo' }, 'bitbucket.org/team/repo'],
  [{ remote: 'https://gitlab.example.com/group/name' }, 'gitlab.example.com/group/name'],
  [{ remote: 'https://Gitlab.Example.com/Group/Name' }, 'gitlab.example.com/group/name~7ed808'],
  [{ remote: 'git@h.example.org:Team/Repo.git' }, 'h.example.org/team/repo~8ca677'],
  // Only the usual port of each way in is dropped.
  [{ remote: 'https://h.example.org:443/a/b' }, 'h.example.org/a/b'],
  [{ remote: 'http://h.example.org:80/a/b' }, 'h.example.org/a/b'],
  [{ remote: 'git://h.example.org:9418/a/b' }, 'h.example.org/a/b'],
  [{ remote: 'https://h.example.org:8443/a/b' }, 'h.example.org:8443/a/b'],
  [{ remote: 'ssh://git@h.example.org:2222/a/b' }, 'h.example.org:2222/a/b'],
  [{ remote: 'http://h.example.org:443/a/b' }, 'h.example.org:443/a/b'],
  // F3 (round 3): without a repository the same path on two machines is two projects. The machine name is trimmed and
  // compared without case. A repository is one project wherever it is checked out.
  [{ folder: '/srv/site', machine: 'laptop' }, 'site~7dbe21'],
  [{ folder: '/srv/site/', machine: '  Laptop ' }, 'site~7dbe21'],
  [{ folder: '/srv/site', machine: 'desk' }, 'site~50d54e'],
  [{ folder: 'C:\\Work\\Site', machine: 'DESK' }, 'site~a37ca1'],
  [{ folder: '', machine: 'desk' }, 'general'],
  [{ machine: 'desk' }, 'general'],
  [{ folder: '/srv/site', machine: '' }, 'site~3cd320'],
  [{ remote: 'https://github.com/owner/name', folder: '/srv/site', machine: 'desk' }, 'github.com/owner/name'],
  [{ remote: '/srv/git/tools/thing.git', machine: 'laptop' }, 'thing~970a69'],
  // A bare canonical key with a port (digits, then a slash) is that host and port, the same as the address with it.
  [{ remote: 'git.example:8443/team/app' }, 'git.example:8443/team/app'],
  [{ remote: 'https://git.example:8443/team/app' }, 'git.example:8443/team/app'],
  [{ remote: 'git@git.example:8443/team/app.git' }, 'git.example:8443/team/app'],
  [{ remote: 'git.example:team/app' }, 'git.example/team/app'],
  [{ remote: 'git@git.example:8443team/app' }, 'git.example/8443team/app'],
];

test('the connector and the server turn remotes and folders into the same project key', () => {
  for (const [input, want] of PROJECT_KEY_EXAMPLES) {
    assert.equal(serverKey(input), want, `server: ${JSON.stringify(input)}`);
    assert.equal(connectorKey(input), want, `connector: ${JSON.stringify(input)}`);
    assert.match(want, PROJECT_KEY, `a valid key: ${want}`);
  }
  // Many shapes, made up: both copies always agree, every key is valid, and different remotes never meet.
  const seen = new Map<string, string>();
  for (const host of ['github.com', 'GitHub.com', 'git.example.org', 'Git.Example.org:8443', 'h.example.org:22', '例え.jp'])
    for (const scheme of ['https://', 'ssh://git@', 'git://', 'http://'])
      for (const path of ['a/b', 'A/b', 'a/B.git', `${'x'.repeat(130)}/end1`, `${'x'.repeat(130)}/end2`, 'café/repo', '東京/repo']) {
        const remote = `${scheme}${host}/${path}`, k = serverKey({ remote });
        assert.equal(connectorKey({ remote }), k, remote);
        assert.match(k, PROJECT_KEY, remote);
        const same = /^(GitHub|github)\.com/.test(host) ? remote.toLowerCase().replace(/\.git$/, '').replace(/^[a-z]+:\/\/(git@)?/, '').replace(/:(22|443|80|9418)\//, '/') : null;
        const id = same ?? remote.replace(/\.git$/, '').replace(/^[a-z]+:\/\/(git@)?/, '').replace(/^([^/]+)/, (h) => h.toLowerCase());
        if (seen.has(k) && seen.get(k) !== id) assert.fail(`${remote} and ${seen.get(k)} share ${k}`);
        seen.set(k, id);
      }
});

let tmp: string;
before(() => (tmp = mkdtempSync(join(tmpdir(), 'tb-connector-'))));
after(() => rmSync(tmp, { recursive: true, force: true }));

test('project choice: git remote origin, else the first remote, else the folder, else general', () => {
  const repo = join(tmp, 'Bakery Site');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(join(repo, 'src', 'deep'), { recursive: true });
  writeFileSync(join(repo, '.git', 'config'), '[core]\n\tbare = false\n[remote "upstream"]\n\turl = https://github.com/Up/Bakery.git\n[remote "origin"]\n\turl = git@github.com:Me/Bakery.git\n');
  assert.deepEqual(chooseProject(join(repo, 'src', 'deep')), { key: 'github.com/me/bakery', why: 'from the git remote origin' });
  writeFileSync(join(repo, '.git', 'config'), '[remote "fork"]\n\turl = https://gitlab.com/me/bakery-fork\n');
  assert.equal(chooseProject(repo).key, 'gitlab.com/me/bakery-fork');
  writeFileSync(join(repo, '.git', 'config'), '[core]\n\tbare = false\n');
  assert.deepEqual(chooseProject(repo), { key: serverKey({ folder: repo, machine: hostname() }), why: 'from the repository folder' });
  assert.match(chooseProject(repo).key, /^bakery-site~[0-9a-f]{6}$/);
  assert.equal(chooseProject(join(repo, 'src')).key, chooseProject(repo).key, 'any folder inside it is the same project');
  // A worktree: .git is a file pointing at the main repository.
  const main = join(tmp, 'main-repo');
  mkdirSync(join(main, '.git', 'worktrees', 'wt'), { recursive: true });
  writeFileSync(join(main, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/me/main-repo\n');
  writeFileSync(join(main, '.git', 'worktrees', 'wt', 'commondir'), '../..\n');
  const wt = join(tmp, 'wt');
  mkdirSync(wt);
  writeFileSync(join(wt, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'wt')}\n`);
  assert.equal(chooseProject(wt).key, 'github.com/me/main-repo');
  writeFileSync(join(main, '.git', 'config'), '[core]\n\tbare = false\n');
  assert.equal(chooseProject(wt).key, chooseProject(main).key, 'without a remote, a worktree still belongs to its repository');
  const plain = join(tmp, 'Client Notes');
  mkdirSync(plain);
  assert.match(chooseProject(plain).key, /^client-notes~/);
  // F3 (round 3): the connector names its machine, so the same path on another computer is another project.
  assert.equal(chooseProject(plain).key, serverKey({ folder: plain, machine: hostname() }));
  assert.notEqual(chooseProject(plain).key, serverKey({ folder: plain, machine: 'another-computer' }));
  const twin = join(tmp, 'elsewhere', 'Client Notes');
  mkdirSync(twin, { recursive: true });
  assert.notEqual(chooseProject(twin).key, chooseProject(plain).key, 'two folders with one name stay apart');
  assert.deepEqual(chooseProject(homedir()), { key: 'general', why: 'no project folder is open' });
});

let srv: Server;
let base: string;
let bank: Bank;
let token: string;
let NOTES: string;
before(async () => {
  NOTES = serverKey({ folder: join(tmp, 'Client Notes'), machine: hostname() });
  const db = new Db(':memory:', [...bankMigrations, ...connectionMigrations]);
  bank = new Bank(db, { emit() {} });
  const conns = new Connections(db);
  token = conns.create({ name: 'Codex on the laptop', kind: 'agent', projects: 'all' }).token;
  bank.ensureProject({ key: NOTES, name: 'Client notes' });
  bank.settle({ project: NOTES, kind: 'rule', subject: 'invoice day', statement: 'Invoices go out on the 1st', value: '1st' });
  const handler = createMcpHandler({ db, connections: conns, tools: bankTools(bank), scopes: ['memory'], serverName: 'tensorbank' });
  srv = createServer((req, res) => void handler(req, res));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
});
after(() => srv.close());

function run(env: Record<string, string>, opts: { waitMs?: number; folder?: string } = {}) {
  const out: any[] = [];
  const logs: string[] = [];
  const c = createConnector({ env, folder: join(tmp, 'Client Notes'), write: (s: string) => out.push(JSON.parse(s)), log: (s: string) => logs.push(s), ...opts });
  return { c, out, logs };
}

test('forwards to TensorBank with the project and the T3 task, and says which project it chose', async () => {
  const { c, out, logs } = run({ TENSORBANK_URL: `${base}/mcp`, TENSORBANK_TOKEN: token, T3CODE_THREAD_ID: 'thread-7', TENSORBANK_CONFIG: join(tmp, 'none.json') });
  assert.match(logs[0]!, /project client-notes~[0-9a-f]{6} \(from the folder\)/);
  await c.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.match(out[0].result.instructions, /uses the TensorBank project "client-notes~/);
  await c.handle({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(out.length, 1, 'no answer to a notification');
  await c.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { _meta: { record: true }, name: 'memory_search', arguments: { query: 'When do invoices go out?' } } });
  const r = out[1].result.structuredContent;
  assert.equal(r.project, NOTES);
  assert.match(r.answer.sentence, /1st/);
  assert.deepEqual(bank.given(r.answer.factId).map((g) => [g.machine, g.threadId]), [[hostname().slice(0, 120), 'thread-7']]);
});

test('F33: a repository with any letters in its path reaches its own project, and so does a task id in any letters', async () => {
  for (const [dir, remote, key] of [['tokyo', 'https://git.example.org/東京/repo.git', 'git.example.org/東京/repo'], ['cafe', 'https://git.example.org/café/menu.git', 'git.example.org/café/menu']] as const) {
    const repo = join(tmp, 'f33', dir);
    mkdirSync(join(repo, '.git'), { recursive: true });
    writeFileSync(join(repo, '.git', 'config'), `[remote "origin"]\n\turl = ${remote}\n`);
    const { c, out } = run({ TENSORBANK_URL: base, TENSORBANK_TOKEN: token, T3CODE_THREAD_ID: `タスク-${dir}`, TENSORBANK_CONFIG: join(tmp, 'none.json') }, { folder: repo });
    await c.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { _meta: { record: true }, name: 'memory_save', arguments: { text: `The ${dir} build runs on Fridays, every week, in the late afternoon.` } } });
    assert.equal(out[0].result.isError, false, JSON.stringify(out[0]));
    assert.equal(bank.db.get('SELECT project FROM bank_evidence WHERE id = ?', out[0].result.structuredContent.id)!.project, key);
    await c.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { _meta: { record: true }, name: 'memory_search', arguments: { query: `${dir} build Fridays` } } });
    const hit = out[1].result.structuredContent.results[0];
    assert.equal(hit.project, key);
    assert.deepEqual(bank.given(hit.id).map((g) => g.threadId), [`タスク-${dir}`]);
  }
  // A client that sends the key as it is still works, whether plain or as raw UTF-8 bytes.
  const raw = (key: string) => fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-tensorbank-project': Buffer.from(key, 'utf8').toString('latin1') }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { _meta: { record: true }, name: 'memory_search', arguments: { query: 'anything' } } }) }).then((r) => r.json() as Promise<any>);
  for (const key of [NOTES, 'git.example.org/東京/repo']) assert.equal((await raw(key)).result.structuredContent.project, key);
});

test('a token from a file works; a wrong token gets plain words', async () => {
  const file = join(tmp, 'connector.json');
  writeFileSync(file, JSON.stringify({ address: base, token }));
  const ok = run({ TENSORBANK_CONFIG: file });
  await ok.c.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { _meta: { record: true }, name: 'memory_brief', arguments: {} } });
  assert.match(ok.out[0].result.content[0].text, /Invoices go out on the 1st/);
  const bad = run({ TENSORBANK_URL: base, TENSORBANK_TOKEN: 'tsak_not-a-real-token-at-all-000', TENSORBANK_CONFIG: join(tmp, 'none.json') });
  await bad.c.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { _meta: { record: true }, name: 'memory_brief', arguments: {} } });
  assert.equal(bad.out[0].result.isError, true);
  assert.match(bad.out[0].result.content[0].text, /refused the token/);
});

test('not set up, unreachable, or hanging: answers quickly in plain words and never blocks for 8 seconds', async () => {
  assert.ok(WAIT_MS < 8000);
  const none = run({ TENSORBANK_CONFIG: join(tmp, 'none.json') });
  await none.c.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(none.out[0].result.tools.length, 4, 'the tools still show, so the agent can see why they fail');
  await none.c.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { _meta: { record: true }, name: 'memory_search', arguments: { query: 'x' } } });
  assert.match(none.out[1].result.content[0].text, /not set up on this computer/);

  const closed = createServer();
  await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
  const port = (closed.address() as { port: number }).port;
  closed.close();
  const away = run({ TENSORBANK_URL: `http://127.0.0.1:${port}`, TENSORBANK_TOKEN: token, TENSORBANK_CONFIG: join(tmp, 'none.json') });
  const t0 = Date.now();
  await away.c.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  await away.c.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { _meta: { record: true }, name: 'memory_search', arguments: { query: 'x' } } });
  assert.ok(Date.now() - t0 < 3000);
  assert.equal(away.out[0].result.protocolVersion, '2025-06-18');
  assert.match(away.out[1].result.content[0].text, /not reachable .*Tailscale/);

  const hang = createServer(() => {}); // takes the request and never answers
  await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r));
  const stuck = run({ TENSORBANK_URL: `http://127.0.0.1:${(hang.address() as { port: number }).port}`, TENSORBANK_TOKEN: token, TENSORBANK_CONFIG: join(tmp, 'none.json') }, { waitMs: 300 });
  const t1 = Date.now();
  await stuck.c.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { _meta: { record: true }, name: 'memory_search', arguments: { query: 'x' } } });
  assert.ok(Date.now() - t1 < 2000);
  assert.match(stuck.out[0].result.content[0].text, /did not answer in time/);
  const t2 = Date.now();
  await stuck.c.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { _meta: { record: true }, name: 'memory_search', arguments: { query: 'x' } } });
  assert.ok(Date.now() - t2 < 50, 'right after a failure it answers at once');
  hang.closeAllConnections();
  hang.close();
});

test('an answer that breaks off is said as that, a redirect does not take the token along, and a check is over when it is over', async (t) => {
  let there = 0;
  const other = createServer((_req, res) => { there++; res.end('{}'); });
  const half = createServer((req, res) => {
    if (req.headers.authorization === 'Bearer moved') return void res.writeHead(307, { location: `http://127.0.0.1:${(other.address() as { port: number }).port}/mcp` }).end();
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': 500 });
    res.write('{"jsonrpc":"2.0",');
    setTimeout(() => res.destroy(), 20);
  });
  for (const s of [other, half]) { await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok)); t.after(() => { s.closeAllConnections(); s.close(); }); }
  const at = (tok: string) => ({ TENSORBANK_URL: `http://127.0.0.1:${(half.address() as { port: number }).port}`, TENSORBANK_TOKEN: tok, TENSORBANK_CONFIG: join(tmp, 'none.json') }), ask = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_brief', arguments: {} } };
  const a = run(at('x'));
  await a.c.handle(ask);
  assert.match(a.out[0].result.content[0].text, /stopped answering partway/);
  const b = run(at('moved'));
  await b.c.handle(ask);
  assert.match(b.out[0].result.content[0].text, /answered with an error \(307\)/);
  assert.equal(there, 0);
  const t0 = Date.now(), r = await new Promise<string>((ok) => execFile(process.execPath, [join(import.meta.dirname, '..', 'connector', 'tensorbank.mjs'), '--check'], { env: { ...process.env, ...at('moved') }, cwd: tmp }, (_e, out) => ok(out)));
  assert.match(r, /Not working: .*307/);
  assert.ok(Date.now() - t0 < 3000, 'it does not wait for a connection that is kept');
});
