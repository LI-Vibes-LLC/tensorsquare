// The way from just installed to seen to work: each step says what is so, and only that. No real program is asked: the test answers for Tailscale and the service manager.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { startControl } from '../src/control.ts';
import { Setup, type SetupState, type StepName } from '../src/setup.ts';
import { DAY, shop } from './square-parts.ts';

const ORIGIN = 'https://box.example.ts.net:8444';
/** The answers of the machine. What is not there answers like a program that is not installed. */
const says = (a: Record<string, string>) => async (cmd: string, args: string[]) => { const k = `${cmd} ${args[0]}${args[1] === 'status' ? ' status' : ''}`; return { there: k in a || (k === 'tailscale serve status' && 'tailscale status' in a), out: a[k] ?? (k === 'tailscale serve status' && 'tailscale status' in a ? 'null' : '') }; };
const UP = '{"BackendState":"Running","Self":{"DNSName":"box.example.ts.net."}}';
const serving = (port: number, at = 8444) => JSON.stringify({ TCP: { [at]: { HTTPS: true } }, Web: { [`box.example.ts.net:${at}`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } } });
async function ready(t: TestContext, o: { connect?: boolean } = {}) {
  const x = await shop(t, { demo: false, connect: o.connect ?? false }) as any, machine: Record<string, string> = {}, near: { here: string | null; private: string | null } = { here: null, private: null };
  const make = (over: object = {}) => new Setup({ db: x.p.db, marks: x.p.marks, settings: x.p.settings, connections: x.p.connections, version: '9.9.9', demo: false, proven: () => x.p.bank.proven(), systemd: () => false, machines: () => x.p.hub.machines(), memory: () => [], home: '/home/you/.tensorsquare', publicOrigin: ORIGIN, port: () => 7777, run: (c, a) => says(machine)(c, a), t3: async () => near, ...over });
  return { ...x, machine, near, make };
}
const at = (s: SetupState, n: StepName) => s.steps.find((x) => x.step === n)!;
/** An agent in a task of the owner's was given this when it began, over a connection of its own. */
const told = (x: any, fact: string, o: { machine?: string; thread?: string; name?: string } = {}) => {
  const { id } = x.p.connections.create({ name: o.name ?? 'Desk', kind: 'agent', projects: 'all' }), m = o.machine ?? 'm1', th = o.thread ?? 't1';
  x.p.db.run("INSERT OR IGNORE INTO tasks(machine, thread_id, project, title, status, updated_at) VALUES(?, ?, 'general', 'Mine', 'completed', 1)", m, th);
  x.p.db.run("INSERT OR REPLACE INTO bank_receipts(item, machine, thread, connection, op, at) VALUES(?, ?, ?, ?, 'brief', 1)", fact, m, th, id);
  return id as string;
};

test('A fresh machine: what is there is done, and the next step is one line with sudo, said and asked for', async (t) => {
  const x = await ready(t), s = x.make();
  Object.assign(x.machine, { 'systemctl --user': 'active', 'loginctl show-user': 'no' });
  let r = await s.state();
  assert.deepEqual(r.steps.map((y: any) => y.step), ['runs', 'stays', 'address', 'browser', 't3', 'memory', 'rules', 'key', 'nights', 'proof']);
  assert.equal(r.next, 'stays');
  assert.match(at(r, 'stays').run!.command, /^sudo loginctl enable-linger [\w.-]+$/);
  assert.equal(at(r, 'stays').run!.sudo, true);
  assert.ok(at(r, 'stays').ask, 'nothing with sudo without a question');
  x.machine['loginctl show-user'] = 'yes';
  r = await s.state();
  assert.deepEqual([at(r, 'stays').done, r.next, at(r, 'address').open], [true, 'address', 'https://tailscale.com/download']);
  for (const y of r.steps) { assert.ok(y.say && y.why && y.title, y.step); assert.ok(!/\u2014/.test(JSON.stringify(y)), y.step); if (y.run?.sudo) assert.ok(y.ask, y.step); }
  // No service manager for this user.
  delete x.machine['systemctl --user'];
  r = await s.state();
  assert.equal(at(r, 'stays').done, false);
  assert.match(at(r, 'stays').say, /no background service/);
  assert.equal(at(r, 'stays').run, undefined, 'and no line that would not help');
  // Linux has one, and this user has no services yet: an account that was made just now, and reached with su or sudo.
  delete x.machine['loginctl show-user'];
  const su = x.make({ systemd: () => true });
  assert.match(at(await su.state(), 'stays').run!.command, /^sudo loginctl enable-linger /);
  assert.ok(at(await su.state(), 'stays').ask);
  x.machine['loginctl show-user'] = 'yes';
  assert.deepEqual(at(await su.state(), 'stays').run, { command: 'tensorsquare stop; bash /home/you/.tensorsquare/app/install.sh', sudo: false });
});

test('The private address, from no Tailscale to an address that leads here', async (t) => {
  const x = await ready(t), step = async (over: object = {}) => at(await x.make(over).state(), 'address');
  assert.match((await step({ publicOrigin: null })).say, /Only this machine can open it now/);
  // It was told an address, and the program that would lead there is not here: nobody can say more than that.
  assert.deepEqual([/told the address .* not found on this machine/.test((await step()).say), (await step()).done], [true, false]);
  assert.deepEqual((await x.make().link()).links.map((l: any) => l.where), ['not checked', 'this machine']);
  x.machine['tailscale status'] = '{"BackendState":"Stopped"}';
  const alone = await x.make().link();
  assert.deepEqual(alone.links.map((l: any) => l.where), ['this machine']);
  assert.match(alone.note, /ssh -L 7777:127\.0\.0\.1:7777 [\w.-]+@/, 'and it says how another computer gets there');
  x.near.here = 'http://127.0.0.1:3773';
  assert.match((await x.make().link()).note, /ssh -L 7777:127\.0\.0\.1:7777 -L 3773:127\.0\.0\.1:3773 .*press Connect on the first screen/, 'and T3 Code comes the same way');
  assert.match(at(await x.make().state(), 't3').why, /through ssh -L presses Connect .* -L 3773:127\.0\.0\.1:3773/);
  x.near.here = null;
  assert.deepEqual((await x.make().doors()).map((d: any) => d.where), ['this machine']);
  x.machine['tailscale status'] = '{"BackendState":"NeedsLogin"}';
  assert.deepEqual((await step()).run, { command: 'sudo tailscale up', sudo: true, waits: true }, 'whoever runs it has to know that it stands still until somebody signs in');
  x.machine['tailscale status'] = UP;
  assert.deepEqual((await step()).run, { command: 'sudo tailscale serve --bg --https=8444 http://127.0.0.1:7777', sudo: true, waits: true });
  // The four ports that the installer looks at all serve something else: it could set no address, and running it again changes nothing.
  x.machine['tailscale serve status'] = JSON.stringify({ TCP: { 443: {}, 8444: {}, 8445: {}, 8446: {} }, Web: {} });
  const full = await step({ publicOrigin: null });
  assert.deepEqual([full.run, /443, 8444, 8445 and 8446 all serve something else/.test(full.say), !!full.ask], [undefined, true, true]);
  delete x.machine['tailscale serve status'];
  // Tailscale came after TensorSquare: the installer has to say the address first.
  assert.deepEqual((await step({ publicOrigin: null })).run, { command: 'bash /home/you/.tensorsquare/app/install.sh', sudo: false });
  x.machine['tailscale serve status'] = serving(3773);
  // Somebody else has that port now. It is not taken from them: the installer finds another one.
  const taken = await step();
  assert.deepEqual([taken.done, taken.run, /leads to another program/.test(taken.say)], [false, { command: 'bash /home/you/.tensorsquare/app/install.sh', sudo: false }, true]);
  x.machine['tailscale serve status'] = JSON.stringify({ TCP: { 443: {}, 8444: {}, 8445: {}, 8446: {} }, Web: {} });
  assert.deepEqual([(await step()).run, !!(await step()).ask], [undefined, true], 'and when all four are taken, the owner says which one may go');
  x.machine['tailscale serve status'] = serving(7777, 443);
  assert.match((await step()).run!.command, /install\.sh$/, 'it leads here under another name than the app was told');
  x.machine['tailscale serve status'] = serving(7777);
  const done = await step();
  assert.deepEqual([done.done, done.run], [true, undefined]);
  assert.equal((await x.make().state()).address, ORIGIN);
  const both = await x.make().link();
  assert.deepEqual([both.links[0].where, both.links[0].url.startsWith(`${ORIGIN}/#pair=`), both.note], ['own devices', true, null]);
  assert.deepEqual((await x.make().doors())[0], { where: 'own devices', base: ORIGIN });
  // It leads here, but nobody can come that way while Tailscale is off.
  x.machine['tailscale status'] = '{"BackendState":"Stopped"}';
  assert.deepEqual([(await step()).done, (await x.make().doors()).length], [false, 1]);
  x.machine['tailscale status'] = UP;
  // Funnel puts the same address on the open internet. Then nobody says that only the owner reaches it.
  x.machine['tailscale serve status'] = JSON.stringify({ ...JSON.parse(serving(7777)), AllowFunnel: { 'box.example.ts.net:8444': true } });
  const wide = await step();
  assert.deepEqual([wide.done, wide.run], [false, { command: 'sudo tailscale funnel --https=8444 off', sudo: true }]);
  assert.match(wide.say, /Everybody on the internet/);
  const open = await x.make().link();
  assert.deepEqual([open.links.map((l: any) => l.where), /Everybody on the internet can reach/.test(open.note)], [['this machine'], true], 'and no link is made for it');
  x.machine['tailscale serve status'] = JSON.stringify({ ...JSON.parse(serving(7777)), AllowFunnel: { 'box.example.ts.net:443': true, 'box.example.ts.net:8444': false } });
  assert.equal((await step()).done, true, 'another program that is open there is not ours');
  // Somebody with a web server of their own in front: it is theirs to know who gets there.
  const own = await step({ publicOrigin: 'https://square.example.com' }), theirs = await x.make({ publicOrigin: 'https://square.example.com' }).link();
  assert.deepEqual([own.done, own.title, /Nobody on this machine can check/.test(own.say), /Nobody else/.test(own.say)], [true, 'It has an address of your own', true, false]);
  assert.deepEqual([theirs.links[0].where, theirs.links[0].url.startsWith('https://square.example.com/#pair='), /can check who reaches/.test(theirs.note)], ['not checked', true, true]);
});

test('T3 Code: not found, here and out of reach, here, asked to sign in again, only to look, and connected', async (t) => {
  const x = await ready(t), step = async () => at(await x.make().state(), 't3');
  Object.assign(x.machine, { 'tailscale status': UP, 'tailscale serve status': serving(7777) });
  assert.match((await step()).say, /No T3 Code was found/);
  x.near.here = 'http://127.0.0.1:3773';
  assert.deepEqual((await step()).run, { command: 'sudo tailscale serve --bg --https=8443 http://127.0.0.1:3773', sudo: true, waits: true });
  x.near.private = 'https://box.example.ts.net:8443';
  assert.equal((await step()).open, `${ORIGIN}/#t3=1`, 'a browser is signed in already');
  x.p.db.run('DELETE FROM sessions');
  assert.equal((await step()).run!.command, 'tensorsquare setup link');
  assert.equal(at(await x.make().state(), 'browser').done, false);
  const conn = (c: object) => x.p.secrets.set('t3', [{ id: 'm1', base: 'https://t3.example', token: 't', expiresAt: Date.now() + DAY, ...c }]);
  x.p.db.run(`INSERT INTO machines(id, label, status, last_ok) VALUES('m1', 'Laptop', 'signin', ?)`, Date.now());
  assert.match((await step()).say, /Laptop wants you to sign in again/);
  x.p.db.run(`UPDATE machines SET status = 'ok'`);
  conn({ canAct: false });
  assert.match((await step()).say, /lets the Square look, and nothing more/);
  assert.equal((await step()).done, false);
  conn({ canAct: true });
  assert.equal((await step()).done, true);
  conn({});
  assert.equal((await step()).done, true, 'one from before that was kept');
  x.p.db.run(`UPDATE machines SET status = 'offline'`);
  assert.match((await step()).say, /does not answer now/);
  assert.ok((await step()).ask, 'and there is something to do about it');
});

test('Memory, rules, key, nights and proof follow what is so, and a step that is not needed is not asked for anywhere', async (t) => {
  const x = await ready(t), mem = [{ machine: 'm1', label: 'Laptop', on: false, without: [], codex: false, line: [], lined: false }], s = x.make({ memory: () => mem }), state = () => s.state();
  assert.deepEqual(at(await state(), 'memory').run, { command: `tensorsquare agent do t3/memory '{"machine":"m1"}'`, sudo: false });
  mem[0]!.machine = `m1'; reboot '`;
  assert.equal(at(await state(), 'memory').run, undefined, 'a name that is not plain never goes into a line');
  mem[0]!.on = true;
  assert.equal(at(await state(), 'memory').done, true);
  assert.equal(at(await state(), 'rules').done, false);
  const rule = x.p.bank.settle({ project: 'everywhere', kind: 'rule', subject: 'Tests', statement: 'Every fix has a test.' });
  assert.equal(at(await state(), 'rules').done, true);
  // The key: that it was given out proves nothing. The owner says that it is put away, and it has to be the one that lies here now.
  assert.equal(at(await state(), 'key').done, false);
  await x.post('copy/make');
  const key = await x.post('copy/key');
  assert.deepEqual([key.key.length, at(await state(), 'key').done, (await x.get('settings')).keyKept], [64, false, false]);
  assert.equal((await x.post('copy/key', { seen: 'another' })).status, 409);
  assert.equal((await x.post('copy/key', { seen: key.seen })).status, 200);
  assert.deepEqual([at(await state(), 'key').done, (await x.get('settings')).keyKept], [true, true]);
  const file = path.join(x.dataDir, 'keys', 'backup.key'), was = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, 'a'.repeat(64));
  assert.equal(at(await state(), 'key').done, false, 'another key was put away');
  fs.writeFileSync(file, was);
  assert.equal(at(await state(), 'nights').done, false);
  await x.post('settings/set', { patch: { nights: false } });
  assert.equal(at(await state(), 'nights').done, true, 'saying no is a decision too');
  assert.equal(at(await state(), 'proof').done, false);
  s.skip('proof');
  assert.equal(at(await state(), 'proof').skipped, true);
  assert.equal((await x.get('make')).proven, true, 'the card on Make is quiet as well');
  s.again();
  assert.deepEqual([at(await state(), 'proof').skipped, (await x.get('make')).proven], [false, false]);
  // A note that a search happened to find is no proof that what the owner settled reaches an agent.
  const note = x.p.bank.addEvidence({ project: 'general', source: 'thread', author: 'Agent', role: 'agent', ref: 'm/x', text: 'The blue kettle is in the cellar.' });
  x.p.db.run("INSERT INTO bank_receipts(item, machine, thread, connection, op, at) VALUES(?, 'm1', 't0', 'cn', 'search', 1)", note.id);
  assert.deepEqual([at(await state(), 'proof').done, (await x.get('make')).proven], [false, false]);
  x.p.bank.told(rule.id, 'm1', 't1');
  assert.equal(at(await state(), 'proof').done, false, 'neither is a message that the Square sent there');
  told(x, rule.id);
  assert.equal(at(await state(), 'proof').done, true);
  assert.throws(() => s.skip('browser'), /Step/);
  assert.throws(() => s.skip('nonsense'), /Step/);
  const before = (await state()).left;
  s.skip('stays'); s.skip('address');
  assert.equal((await state()).left, before - 2);
});

test('A rule counts when a task can hear it, and the memory counts for the machine that has it', async (t) => {
  const x = await ready(t), mem = [{ machine: 'm1', label: 'Laptop', on: false }, { machine: 'm2', label: 'Box', on: true }], step = async (n: StepName, over: object = {}) => at(await x.make({ memory: () => mem, projects: () => ['example.com/shop'], ...over }).state(), n), { bank, db, connections } = x.p;
  for (const k of ['example.com/shop', 'example.com/old', 'example.com/friend']) bank.ensureProject({ key: k, name: k.split('/')[1] });
  // For the owner alone, in a project where nobody works, and one that begins later.
  bank.settle({ project: 'only-me', kind: 'promise', subject: 'Garden', statement: 'Water the tulips.' });
  bank.settle({ project: 'example.com/old', kind: 'rule', subject: 'Colour', statement: 'The gate is green.' });
  const r = await step('rules');
  assert.deepEqual([r.done, /reaches no task/.test(r.say), (await x.get('make')).settled], [false, true, 1], 'without T3 Code nobody says where tasks run, so every project counts there');
  assert.match((await step('proof')).say, /^Settle something first/);
  bank.settle({ project: 'example.com/friend', kind: 'rule', subject: 'Bell', statement: 'The bell rings twice.' });
  assert.equal((await step('rules')).done, false);
  bank.link('example.com/shop', 'example.com/friend', true);
  const linked = await step('rules');
  assert.deepEqual([linked.done, linked.say], [true, 'One thing is settled that your agents can hear: 1 in friend.'], 'one that is linked is heard');
  bank.settle({ project: 'example.com/shop', kind: 'rule', subject: 'Till', statement: 'Count the till at six.' });
  assert.match((await step('proof')).say, /^Start a new task in T3 Code, in “(shop|friend)”, and ask/, 'and it is tried where it holds');
  bank.settle({ project: 'everywhere', kind: 'rule', subject: 'Tests', statement: 'Every fix has a test.' });
  assert.match((await step('proof')).say, /^Start a new task in T3 Code and ask/);

  // Another app that uses the memory, for one project, is not T3 Code on the laptop.
  const other = connections.create({ name: 'Other app', kind: 'agent', projects: ['general'] }).id;
  db.run('UPDATE connections SET last_used = ? WHERE id = ?', Date.now(), other);
  let m = await step('memory');
  assert.deepEqual([m.done, m.run!.command, /“Other app” \(for one project only\) has it already\. The agents in Laptop do not\./.test(m.say)], [false, `tensorsquare agent do t3/memory '{"machine":"m1"}'`, true]);
  assert.equal((await step('memory', { memory: () => [] })).done, true, 'without T3 Code that app is all there is');
  assert.match((await step('memory', { memory: () => [] })).say, /^“Other app” \(for one project only\) uses it/);
  // Tasks on the laptop have it over a connection that somebody made by hand.
  told(x, db.get("SELECT id FROM bank_facts WHERE subject = 'Tests'").id, { name: 'By hand' });
  m = await step('memory');
  assert.deepEqual([m.done, m.say], [true, 'Agents you start from now on in Laptop (over “By hand”) and Box are told what you settled, and can look the rest up.']);
});

test('Every step that is open says something an agent can do or ask, in every state', async (t) => {
  const x = await ready(t), all = [{}, { systemd: () => true }, { publicOrigin: null }, { machines: () => [{ id: 'm', label: 'Box', signedIn: true, status: 'off', base: 'x' }] }];
  for (const serve of ['', serving(7777), JSON.stringify({ TCP: { 443: {}, 8444: {}, 8445: {}, 8446: {} } })]) for (const who of ['', UP, '{"BackendState":"NeedsLogin"}']) for (const near of [null, 'http://127.0.0.1:3773']) for (const o of all) {
    Object.assign(x.machine, { 'tailscale status': who, 'tailscale serve status': serve });
    x.near.here = near;
    for (const s of (await x.make(o).state()).steps) if (!s.done) { assert.ok(s.ask || s.run || s.open || /In Settings|start a new task/i.test(s.say), `${s.step}: ${s.say}`); assert.ok(!s.run?.sudo || s.ask, s.step); }
  }
});

test('The app hands out the same state, to a signed-in browser and on the machine itself, and the demo has none', async (t) => {
  const x = await shop(t, { demo: false, connect: false }) as any, r = await x.get('setup');
  // This copy runs from its source folder: no service, and no address of its own.
  assert.deepEqual(r.steps.map((y: any) => y.step), ['runs', 'browser', 't3', 'memory', 'rules', 'key', 'nights', 'proof']);
  assert.equal((await x.post('setup/skip', { step: 'nights' })).status, 200);
  assert.equal((await x.get('setup')).steps.find((y: any) => y.step === 'nights').skipped, true);
  assert.equal((await x.post('setup/skip', { step: 'runs' })).status, 400);
  assert.equal((await x.post('setup/again')).status, 200);
  assert.equal((await fetch(`${x.base}/api/setup`)).status, 401);
  assert.equal((await (await shop(t) as any).get('setup')).next, null);
});

test('The one link signs in once; the browser that used it goes on to T3 Code, also when it is opened again', async (t) => {
  const x = await shop(t, { demo: false, connect: false }) as any;
  const control = await startControl(x.p.db, x.dataDir, null, undefined, undefined, null, x.s.setup);
  t.after(() => control.close());
  const ask = (p: string) => new Promise<any>((ok, no) => http.request({ socketPath: control.address() as string, method: 'POST', path: p }, (r) => { let b = ''; r.on('data', (c) => (b += c)).on('end', () => ok(JSON.parse(b))); }).on('error', no).end());
  const { links } = await ask('/setup/link'), code = /#pair=([A-Z0-9-]+)&t3=1$/.exec(links.at(-1).url)![1], pair = () => fetch(`${x.base}/api/pair`, { method: 'POST', headers: { origin: x.base, 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'Test' }) });
  assert.equal((await pair()).status, 200);
  assert.equal((await pair()).status, 401, 'a second browser is not let in by it');
  assert.equal((await ask('/setup')).steps[0].done, true);
  assert.equal((await ask('/setup/skip?step=key')).steps.find((y: any) => y.step === 'key').skipped, true);
  assert.match((await ask('/setup/skip?step=browser')).error, /Step/);
  // What the page does next, without a browser: where is T3 Code, and off to its approval.
  const here = await x.get('t3here');
  assert.deepEqual(Object.keys(here).sort(), ['again', 'here', 'linux', 'private']);
  const approve = async () => { const go = await x.post('t3/connect', { address: x.t3.base }), back = new URL((await fetch(go.url, { redirect: 'manual' })).headers.get('location')!); return Object.fromEntries(back.searchParams); };
  assert.ok((await approve()).code);
  const yes = await approve();
  assert.deepEqual(await x.post('t3/finish', yes).then((r: any) => [r.canAct, r.status]), [true, 200]);
  assert.equal((await x.post('t3/finish', yes)).status, 400, 'an approval counts once');
  assert.equal((await x.get('setup')).steps.find((y: any) => y.step === 't3').done, true);
  x.t3.approves = 'orchestration:read';
  assert.equal((await x.post('t3/finish', await approve())).canAct, false);
  assert.match((await x.get('setup')).steps.find((y: any) => y.step === 't3').say, /nothing more/);
  assert.equal((await x.get('t3here')).again, x.t3.base, 'and the same link leads there once more, to choose again');
});

test('A T3 Code that wants a new sign-in is named, so the same link leads there', async (t) => {
  const x = await shop(t, { demo: false, connect: false }) as any;
  x.p.db.run(`INSERT INTO machines(id, label, base, status, last_ok) VALUES('m1', 'Laptop', 'https://t3.example', 'signin', ?)`, Date.now());
  assert.equal((await x.get('t3here')).again, 'https://t3.example');
});
