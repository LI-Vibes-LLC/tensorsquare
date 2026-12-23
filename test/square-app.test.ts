import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createPairingCode } from '../src/pairing.ts';
import { AGENT, KEY, shop } from './square-parts.ts';

const raw = (base: string, o: http.RequestOptions, body?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> => new Promise((ok, no) => {
  const u = new URL(base), r = http.request({ host: u.hostname, port: u.port, ...o }, (res) => {
    let text = '';
    res.on('data', (c) => (text += c)).on('end', () => ok({ status: res.statusCode!, headers: res.headers, text }));
  });
  r.on('error', no);
  r.end(body);
});

test('the first browser says where its owner lives, and no later one moves them', async (t) => {
  const { p, base } = await shop(t), pair = (zone: unknown) => fetch(`${base}/api/pair`, { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ code: createPairingCode(p.db).code, name: 'X', zone }) }).then((r) => r.status);
  p.db.run("DELETE FROM settings WHERE key = 'timeZone'");
  assert.equal(await pair('Not/AZone'), 200, 'a zone nobody knows is no reason to stay out');
  assert.equal(p.settings.chosen('timeZone'), false);
  await pair('America/New_York');
  assert.equal(p.settings.get('timeZone'), 'America/New_York');
  await pair('Asia/Tokyo');
  assert.equal(p.settings.get('timeZone'), 'America/New_York');
});

test('from another device, the address that only opens on the machine itself is turned down with the reason', async (t) => {
  const { base, cookie } = await shop(t, { connect: false, demo: false });
  const r = await raw(base, { method: 'POST', path: '/api/t3/connect', headers: { cookie, host: 'square.example', origin: 'https://square.example', 'content-type': 'application/json' } }, JSON.stringify({ address: 'http://127.0.0.1:3773' }));
  assert.equal(r.status, 400, r.text);
  assert.match(r.text, /https:\/\//);
});

test('nothing is readable without pairing, and a code works once', async (t) => {
  const { base, p } = await shop(t);
  for (const x of ['make', 'share', 'hear', 'learn', 'bank', 'five', 'settings', 'events']) assert.equal((await fetch(`${base}/api/${x}`)).status, 401, x);
  for (const x of ['blocks-page', 'tensorbank.mjs', 'files/abc']) assert.equal((await fetch(`${base}/${x}`)).status, 401, x);
  assert.deepEqual(await (await fetch(`${base}/api/me`)).json(), { paired: false, demo: true });
  const code = createPairingCode(p.db).code, pair = (c: string) => fetch(`${base}/api/pair`, { method: 'POST', headers: { origin: base }, body: JSON.stringify({ code: c }) });
  assert.equal((await pair('AAAAA-AAAAA')).status, 401);
  const first = await pair(code.toLowerCase());
  assert.equal(first.status, 200);
  assert.match(first.headers.get('set-cookie')!, /HttpOnly; SameSite=Strict/);
  assert.equal((await pair(code)).status, 401);
  const c2 = createPairingCode(p.db).code;
  for (let i = 0; i < 10; i++) await pair('BBBBB-BBBBB');
  assert.equal((await pair(c2)).status, 401, 'ten wrong tries spend the code');
});

test('other sites and other names for this machine are turned away', async (t) => {
  const { base, cookie } = await shop(t), port = new URL(base).port, body = JSON.stringify({ patch: { mode: 'light' } });
  const go = (headers: Record<string, string>) => raw(base, { method: 'POST', path: '/api/settings/set', headers: { cookie, 'content-type': 'application/json', ...headers } }, body);
  assert.equal((await go({ host: `127.0.0.1:${port}`, origin: base })).status, 200);
  assert.equal((await go({ host: `127.0.0.1:${port}`, origin: 'https://evil.example' })).status, 403);
  assert.equal((await go({ host: `127.0.0.1:${port}` })).status, 403, 'no origin at all');
  assert.equal((await go({ host: `127.0.0.1:${port}`, origin: 'null' })).status, 403);
  assert.equal((await go({ host: `127.0.0.1:${port}`, origin: 'https://square.example' })).status, 403, 'the public name on the local door');
  assert.equal((await go({ host: `127.0.0.1:${port}`, origin: base, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await go({ host: 'evil.example', origin: 'http://evil.example' })).status, 421);
  assert.equal((await go({ host: 'square.example', origin: 'https://square.example' })).status, 200, 'the private https address');
  assert.equal((await raw(base, { method: 'PUT', path: '/api/settings/set', headers: { cookie, host: `127.0.0.1:${port}`, origin: base } })).status, 405);
});

test('pages carry a strict policy, and only real files are served', async (t) => {
  const { base, cookie } = await shop(t), home = await fetch(base);
  const csp = home.headers.get('content-security-policy')!;
  assert.ok(/script-src 'self'/.test(csp) && !/unsafe/.test(csp) && /frame-ancestors 'none'/.test(csp), csp);
  assert.ok(!/ style=|<script>|onclick=/.test(await home.text()));
  for (const x of ['../package.json', '..%2fpackage.json', 'src/main.ts', '.git', 'app.js/', '%00', 'constructor']) assert.equal((await raw(base, { path: `/${x}`, headers: { host: new URL(base).host, cookie } })).status, 404, x);
  for (const x of ['constructor', '__proto__', 'toString']) assert.equal((await fetch(`${base}/api/${x}`, { headers: { cookie } })).status, 404, x);
});

test('recordings: right kind, right place, readable in parts, never as a page', async (t) => {
  const { base, cookie, p, post } = await shop(t);
  const pid = p.share.fromAgent('video', { title: 'V', text: 'Post', script: 'Words', beats: [{ act: 'say', line: 'Hi', secs: 3 }, { act: 'happy', line: 'Yes', secs: 3 }], material: [], sources: [] }, AGENT, KEY).id;
  const up = (o: { for?: string; role?: string; type?: string; body?: Buffer }) => fetch(`${base}/api/upload?for=${o.for ?? pid}&role=${o.role ?? 'voice'}`, { method: 'POST', headers: { origin: base, cookie, 'content-type': o.type ?? 'audio/webm' }, body: o.body ?? Buffer.from('0123456789') });
  assert.equal((await up({ type: 'text/html' })).status, 415);
  assert.equal((await up({ for: 'piece_none' })).status, 404);
  assert.equal((await up({ role: 'video' })).status, 415);
  const v = await (await up({})).json() as any, f = `${base}/files/${v.body.voice}`;
  const part = await fetch(f, { headers: { cookie, range: 'bytes=2-4' } });
  assert.deepEqual([part.status, await part.text(), part.headers.get('content-range')], [206, '234', 'bytes 2-4/10']);
  assert.equal((await fetch(f, { headers: { cookie, range: 'bytes=99-' } })).status, 416);
  assert.match((await fetch(f, { headers: { cookie } })).headers.get('content-security-policy')!, /sandbox/);
  assert.equal((await fetch(f)).status, 401);
  assert.equal((await fetch(`${base}/files/..%2f..%2fsquare.db`, { headers: { cookie } })).status, 404);
  await post('share/bin', { id: pid });
  assert.equal((await fetch(f, { headers: { cookie } })).status, 404, 'binning removes the recording');
});

test('bad input is refused in plain words and never as a crash', async (t) => {
  const { base, cookie, post } = await shop(t);
  for (const b of ['', '[]', 'null', '{', '"x"']) assert.equal((await fetch(`${base}/api/wish/add`, { method: 'POST', headers: { origin: base, cookie, 'content-type': 'application/json' }, body: b })).status, 400, b);
  assert.equal((await fetch(`${base}/api/wish/add`, { method: 'POST', headers: { origin: base, cookie, 'content-type': 'text/plain' }, body: '{}' })).status, 415);
  const acts = ['question/answer', 'question/later', 'task/start', 'task/say', 'wish/add', 'wish/drop', 'plan/type', 't3/connect', 't3/finish', 'share/make', 'share/edit', 'share/vouch', 'share/revise', 'share/pick', 'share/posted', 'share/bin', 'share/guess', 'share/number', 'hear/add', 'hear/task', 'hear/shipped', 'hear/reply', 'hear/done', 'hear/old', 'hear/back', 'stranger/visit', 'learn/call', 'learn/guess', 'learn/close', 'learn/account', 'ripple/tell', 'five/answer', 'five/skip', 'five/words', 'night/edit', 'night/approve', 'night/votes', 'night/close', 'night/start', 'night/bin', 'blocks/add', 'blocks/remove', 'bank/ask', 'bank/settle', 'bank/retire', 'bank/undo', 'bank/forget', 'bank/project', 'bank/link', 'connections/add', 'connections/revoke'];
  for (const a of acts) for (const b of [{}, { id: 5, text: {}, patch: 7, kind: 'x', q: [], key: 1 }, { id: 'nope', text: 'x', kind: 'post', handle: 'a', value: 'NaN' }]) {
    const r = await post(a, b);
    assert.ok(r.status < 500, `${a} ${JSON.stringify(b)} gave ${r.status} ${r.error}`);
  }
});

test('settings refuse what would break the app', async (t) => {
  const { post, get } = await shop(t);
  for (const patch of [{ timeZone: 'Mars/Base' }, { nightHour: 25 }, { nightlyCap: -1 }, { nightlyCap: 1.5 }, { leftoverHours: 2.5 }, { followerGoal: 10.1 }, { look: 'x' }, { nope: 1 }, { strangerAddress: 'http://10.0.0.1/' }, { blockSize: 7 }]) assert.equal((await post('settings/set', { patch })).status, 400, JSON.stringify(patch));
  assert.equal((await post('settings/set', { patch: { timeZone: 'Europe/Oslo', look: 'rain' } })).status, 200);
  assert.equal((await get('settings')).settings.look, 'rain');
});

test('an agent can draft and ask but not post, settle or reach the bot’s tools; a bot the other way round', async (t) => {
  const { base, p } = await shop(t), c = (p as any).connections;
  const call = async (token: string, method: string, params: object = {}) => (await (await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-tensorbank-project': KEY }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as any;
  const agent = c.create({ name: 'Agent', kind: 'agent', projects: 'all' }).token, bot = c.create({ name: 'Bot', kind: 'bot', projects: [KEY] }).token;
  const names = (await call(agent, 'tools/list')).result.tools.map((x: any) => x.name) as string[];
  assert.ok(names.includes('square_draft') && !names.some((n) => n.startsWith('reach_')));
  assert.ok(!names.some((n) => /post(ed)?$|settle|forget|publish|start/.test(n)), names.join());
  const draft = await call(agent, 'tools/call', { name: 'square_draft', arguments: { kind: 'post', title: 'T', text: 'It took 9 tries.', material: [{ ref: 'm', text: 'It took a while.' }], sources: [] } });
  assert.match(JSON.stringify(draft), /numbersWithoutASource.*9/);
  assert.equal(p.share.list()[0]!.status, 'check');
  const viaAgentDoor = await call(bot, 'tools/call', { name: 'reach_list', arguments: {} });
  assert.ok(viaAgentDoor.error || viaAgentDoor.result?.isError, 'the bot door is a separate door');
});

test('a bot brings things in: numbers, votes and guesses land, and strangers’ posts do not', async (t) => {
  const { p } = await shop(t), { squareTools } = await import('../src/tools.ts');
  const tool = (n: string) => squareTools(p).find((x) => x.name === n)!, who = { kind: 'bot', name: 'Bot', connectionId: 'c', projects: [KEY] } as any;
  const pid = p.share.fromAgent('post', { title: 'P', text: 'Hello', material: [], sources: [] }, AGENT, KEY).id;
  await assert.rejects(async () => tool('reach_guess').run({ post: pid, views: 5, because: 'x' }, who), /not open/);
  p.share.pick(pid);
  await assert.rejects(async () => tool('reach_guess').run({ post: pid, views: 5, because: 'x' }, who), /not open/, 'picking it is not showing it');
  assert.deepEqual((tool('reach_list').run({}, who) as any).guessOn, []);
  p.share.openToBots(pid, true);
  tool('reach_guess').run({ post: pid, views: 500, because: 'Short' }, who);
  assert.equal((tool('reach_list').run({}, who) as any).guessOn[0].id, pid);
  p.share.posted(pid, 'https://x.com/me/status/1234567890');
  tool('reach_numbers').run({ numbers: [{ post: 'https://twitter.com/me/status/1234567890?s=20', name: 'views', value: 120 }, { name: 'verified_followers', value: 300 }] }, who);
  assert.equal(p.share.get(pid).numbers[0].value, 120);
  await assert.rejects(async () => tool('reach_numbers').run({ numbers: [{ post: 'https://x.com/other/status/999', name: 'views', value: 9 }, { name: 'followers', value: 1 }] }, who), /not known/);
  assert.equal(p.db.get(`SELECT COUNT(*) n FROM measures WHERE name = 'followers'`)!.n, 0, 'all or nothing');
  const r = tool('reach_heard').run({ items: [{ kind: 'reply', text: 'Nice', handle: 'ann' }, { kind: 'bogus', text: 'x' }, { kind: 'reply', text: 'Nice', handle: 'ann' }] }, who) as any;
  assert.deepEqual([r.added, r.alreadyHere, r.errors.length], [1, 1, 1]);
});
