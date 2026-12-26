// One plan, one go: what is left, said once, with the lines as they will be run. The installer says the same sentences before anything is here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { after, asPlan, FOR_AGENT, HEADS, SAY } from '../src/setup-plan.ts';
import { account, Setup, type SetupState, type StepName } from '../src/setup.ts';
import { shop } from './square-parts.ts';

const root = path.resolve(import.meta.dirname, '..'), read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r/g, '');
const UP = '{"BackendState":"Running","Self":{"DNSName":"box.example.ts.net."}}', ORIGIN = 'https://box.example.ts.net';
const serving = (to: Record<number, number>) => JSON.stringify({ TCP: Object.fromEntries(Object.keys(to).map((p) => [p, { HTTPS: true }])), Web: Object.fromEntries(Object.entries(to).map(([p, at]) => [`box.example.ts.net:${p}`, { Handlers: { '/': { Proxy: `http://127.0.0.1:${at}` } } }])) });
async function ready(t: TestContext) {
  const x = await shop(t, { demo: false, connect: false }) as any, machine: Record<string, string> = { 'systemctl --user': 'active', 'loginctl show-user': 'no' }, near: { here: string | null; private: string | null } = { here: null, private: null };
  const run = async (cmd: string, args: string[]) => { const k = `${cmd} ${args[0]}${args[1] === 'status' ? ' status' : ''}`, serve = k === 'tailscale serve status'; return { there: k in machine || (serve && 'tailscale status' in machine), out: machine[k] ?? (serve && 'tailscale status' in machine ? '{}' : '') }; };
  const make = (over: object = {}) => new Setup({ db: x.p.db, marks: x.p.marks, settings: x.p.settings, connections: x.p.connections, version: '9.9.9', demo: false, proven: () => false, systemd: () => false, machines: () => [], memory: () => [], projects: () => [], home: '/home/you/.tensorsquare', publicOrigin: null, port: () => 7777, run, t3: async () => near, ...over } as any);
  return { ...x, machine, near, make };
}
const of = (s: SetupState, n: StepName) => s.steps.find((x) => x.step === n)?.plan;
/** Every line that would be run, in the order of the plan. */
const lines = (s: SetupState) => s.steps.flatMap((x) => x.plan ?? []).flatMap((p) => p.lines ?? []);

test('The installer and the app say the plan in the same sentences', () => {
  const sh = read('install.sh');
  for (const [k, say] of Object.entries(SAY)) assert.ok(sh.includes(`"${say}"`) || sh.includes(`" - ${say}"`) || sh.includes(`say " - ${say}"`), `${k}: change it in install.sh too`);
  for (const h of Object.values(HEADS)) assert.ok(sh.includes(`say "${h}"`), h);
  // It ends before the first thing is written.
  assert.ok(sh.indexOf('if [ "$MODE" = plan ]; then the_plan; exit 0; fi') < sh.indexOf('mkdir -p "$TS_HOME"') && sh.includes('if [ "$MODE" = plan ]; then the_plan; exit 0; fi'));
  assert.ok(!/\u2014/.test(JSON.stringify(SAY)));
  assert.ok(sh.includes(`(${FOR_AGENT} $off)`));
  // An account whose name a shell, or the check of the name, would take for another one goes by its number. In all three places the same way.
  for (const f of ['install.sh', 'bin/tensorsquare']) assert.match(read(f), /account\(\) \{ local n; n="\$\(id -un\)"; \[\[ "\$n" =~ \^\[A-Za-z0-9_\]\[A-Za-z0-9_\.-\]\*\$ \]\] && printf '%s' "\$n" \|\| id -u; \}/, f);
  assert.deepEqual([account('dana', 1000), account('amber@lab', 5001), account('LAB\\amber', 5002), account('x y', 7), account('-rf', 8)], ['dana', '5001', '5002', '7', '8']);
  for (const f of ['install.sh', 'bin/tensorsquare']) assert.ok(!/enable-linger \$\(id -un\)/.test(read(f)), f);
});

test('A machine with Tailscale and T3 Code: three lines with sudo, all of them named before anything is changed', async (t) => {
  const x = await ready(t);
  Object.assign(x.machine, { 'tailscale status': UP });
  x.near.here = 'http://127.0.0.1:3773';
  // The installer told the Square its address, and nothing leads there yet.
  const s: SetupState = await x.make({ publicOrigin: ORIGIN }).state(), user = /enable-linger (\S+)/.exec(s.plan!)![1];
  assert.deepEqual(lines(s), [`sudo loginctl enable-linger ${user}`, 'sudo tailscale serve --bg --https=443 http://127.0.0.1:7777', 'sudo tailscale serve --bg --https=8443 http://127.0.0.1:3773']);
  // What a step runs now is what stood in the plan, word for word.
  for (const n of ['stays', 'address'] as const) assert.ok(lines(s).includes(s.steps.find((y) => y.step === n)!.run!.command), n);
  // And the one for T3 Code comes out the same once the address leads here. It is the next step, before the one link: a browser that is not in yet could not go on to T3 Code otherwise.
  x.machine['tailscale serve status'] = serving({ 443: 7777 });
  x.p.db.run('DELETE FROM sessions');
  x.machine['loginctl show-user'] = 'yes';
  let then: SetupState = await x.make({ publicOrigin: ORIGIN }).state();
  assert.deepEqual([then.next, then.steps.find((y) => y.step === 't3')!.run!.command], ['t3', lines(s)[2]]);
  assert.deepEqual(lines(then), [lines(s)[2]]);
  x.near.private = 'https://box.example.ts.net:8443';
  x.machine['tailscale serve status'] = serving({ 443: 7777, 8443: 3773 });
  then = await x.make({ publicOrigin: ORIGIN }).state();
  assert.deepEqual([then.next, lines(then)], ['browser', []]);
  assert.match(s.plan!, /^Your agent\n 1\. Keeps it running after you log out:\n {6}sudo loginctl/);
  assert.match(s.plan!, /\n\nYou\n - Open one link\./);
  assert.match(s.plan!, /\n\nStays off, or as it is\n - Nothing works by itself at night/);
  assert.ok(s.plan!.endsWith(`${SAY.go}\n\n(${FOR_AGENT} nights)`));
  assert.equal(s.plan!.split(SAY.link).length, 2, 'the one link is said once');
});

test('Ports that serve something else are not taken, and what Tailscale does not say is not guessed', async (t) => {
  const x = await ready(t), at = async (over: object = {}) => x.make(over).state();
  Object.assign(x.machine, { 'tailscale status': UP, 'tailscale serve status': serving({ 443: 9000, 8443: 9001 }) });
  x.near.here = 'http://127.0.0.1:3773';
  let s: SetupState = await at();
  assert.deepEqual(of(s, 'address'), [{ who: 'agent', say: SAY.open, lines: ['bash /home/you/.tensorsquare/app/install.sh', 'sudo tailscale serve --bg --https=8444 http://127.0.0.1:7777'] }]);
  assert.deepEqual(of(s, 't3')![0]!.lines, ['sudo tailscale serve --bg --https=8445 http://127.0.0.1:3773']);
  // All four are taken.
  x.machine['tailscale serve status'] = serving({ 443: 1, 8444: 2, 8445: 3, 8446: 4 });
  s = await at();
  assert.equal(of(s, 'address')![0]!.who, 'off');
  assert.deepEqual(lines(s).filter((l) => l.includes('serve')), []);
  // It is there and does not say: nothing is guessed, and the installer is not run again for nothing.
  x.machine['tailscale serve status'] = 'who knows';
  s = await at({ publicOrigin: null });
  assert.deepEqual(of(s, 'address'), [{ who: 'off', say: SAY.silent }]);
  assert.deepEqual(lines(s).filter((l) => /serve|install/.test(l)), []);
  assert.equal(s.steps.find((y) => y.step === 'address')!.run, undefined);
  // The Square works on 443 and 8443 is taken: the plan and the step name the same one for T3 Code.
  x.machine['tailscale serve status'] = serving({ 443: 7777, 8443: 9001 });
  s = await at({ publicOrigin: ORIGIN });
  assert.deepEqual([of(s, 't3')![0]!.lines, s.steps.find((y) => y.step === 't3')!.run!.command], [['sudo tailscale serve --bg --https=8444 http://127.0.0.1:3773'], 'sudo tailscale serve --bg --https=8444 http://127.0.0.1:3773']);
  // An address from before comes first.
  x.machine['tailscale serve status'] = '{}';
  s = await at({ publicOrigin: `${ORIGIN}:8445` });
  assert.deepEqual([of(s, 'address')![0]!.lines, of(s, 't3')![0]!.lines], [['sudo tailscale serve --bg --https=8445 http://127.0.0.1:7777'], ['sudo tailscale serve --bg --https=8443 http://127.0.0.1:3773']]);
  // An address of another kind, and no Tailscale: nobody can run its line.
  const was = { ...x.machine };
  delete x.machine['tailscale status'], delete x.machine['tailscale serve status'];
  s = await at({ publicOrigin: 'https://square.example.org' });
  assert.ok(!JSON.stringify(s).includes('tailscale serve'));
  Object.assign(x.machine, was);
  // Switched off: the line that switches it on, and the one after it when the port is known.
  Object.assign(x.machine, { 'tailscale status': '{"BackendState":"Stopped"}', 'tailscale serve status': '{}' });
  assert.deepEqual(of(await at(), 'address'), [{ who: 'agent', say: SAY.up, lines: ['sudo tailscale up', 'sudo tailscale serve --bg --https=443 http://127.0.0.1:7777'] }]);
  // Open to the whole internet: closed again, and nothing else is opened in the same breath.
  Object.assign(x.machine, { 'tailscale status': UP, 'tailscale serve status': JSON.stringify({ ...JSON.parse(serving({ 443: 7777 })), AllowFunnel: { 'box.example.ts.net:443': true } }) });
  s = await at({ publicOrigin: ORIGIN });
  assert.deepEqual(of(s, 'address')![0]!.lines, ['sudo tailscale funnel --https=443 off']);
});

test('What stays off is named in the plan, step by step, and only that is put away after the go', async (t) => {
  const x = await ready(t), s = x.make();
  delete x.machine['systemctl --user'];
  let r = await s.state();
  assert.deepEqual(['stays', 'address', 't3', 'memory', 'nights', 'proof'].map((n) => of(r, n as StepName)!.map((p) => p.who)), [['off'], ['off'], ['off'], ['off'], ['off'], ['off']]);
  assert.match(r.plan!, /With Tailscale here and on your phone/);
  assert.deepEqual(lines(r), []);
  const names = new RegExp(`\\(${FOR_AGENT} (\\S+)\\)$`).exec(r.plan!)![1]!;
  assert.equal(names, 'stays,address,t3,memory,nights,proof');
  // Between the plan and the go T3 Code comes up. What was read is what counts, and nothing is worked out anew.
  s.skip(names);
  r = await s.state();
  assert.deepEqual([r.next, r.steps.filter((y: any) => !y.done && !y.skipped).map((y: any) => y.step)], ['rules', ['rules', 'key']]);
  assert.ok(!r.plan!.includes('Stays off') && !r.plan!.includes(FOR_AGENT));
  s.again();
  assert.equal((await s.state()).next, 'stays');
  // Several at once, or none of them.
  assert.throws(() => s.skip('nights,nothing'), /Step/);
  assert.equal((await s.state()).steps.find((y: any) => y.step === 'nights')!.skipped, false);
  s.skip('nights, key');
  assert.deepEqual((await s.state()).steps.filter((y: any) => y.skipped).map((y: any) => y.step), ['key', 'nights']);
  assert.throws(() => s.skip('browser'), /Step/);
});

test('Without T3 Code nothing is planned that only a task there could do, and where it lets us look only the owner is told their part', async (t) => {
  const x = await ready(t);
  let r = await x.make().state();
  assert.match(r.plan!, / - Open one link\. It signs your browser in\.\n|Seeing it work needs an agent/);
  assert.ok(!/new task in T3 Code/.test(r.steps.find((y: any) => y.step === 'proof')!.say));
  // Installed and not running: that is the owner's to start, and nothing is put away for it.
  r = await x.make({ t3here: () => true }).state();
  assert.deepEqual([of(r, 't3'), of(r, 'memory')![0]!.who, of(r, 'proof')![0]!.who], [[{ who: 'owner', say: SAY.asleep }], 'agent', 'owner']);
  const looks = { id: 'm1', label: 'Laptop', via: null, status: 'ok', signedIn: true, canAct: false, base: 'http://127.0.0.1:1' };
  r = await x.make({ machines: () => [looks], memory: () => [{ machine: 'm1', label: 'Laptop', on: false }] }).state();
  assert.deepEqual([of(r, 't3')![0]!.who, of(r, 'memory')![0]!.who], ['off', 'owner']);
  assert.match(of(r, 'memory')![0]!.say, /one line from Settings/);
});

test('What was left out for want of a T3 Code is asked for once there is one, and its own line can be left out by itself', async (t) => {
  const x = await ready(t), s = x.make();
  s.skip('t3,memory,nights,proof');
  s.connected();
  const left = async (y = s) => (await y.state()).steps.filter((z: any) => z.skipped).map((z: any) => z.step);
  assert.deepEqual(await left(), ['nights']);
  assert.deepEqual(['trouble:memory', 'trouble:proof'].map((k) => x.p.marks.get(k)), [null, null], 'and Make offers it again');
  // Said with a T3 Code there, it was meant.
  const m = x.make({ machines: () => [{ id: 'm1', label: 'Laptop', via: null, status: 'ok', signedIn: true, canAct: true, base: 'http://127.0.0.1:1' }], memory: () => [{ machine: 'm1', label: 'Laptop', on: false }] });
  m.skip('memory');
  m.connected();
  assert.deepEqual(await left(m), ['memory', 'nights']);
  // The owner opens T3 Code another way: its line goes, the link for the browser is next, and connecting it stays.
  Object.assign(x.machine, { 'tailscale status': UP, 'tailscale serve status': serving({ 443: 7777 }), 'loginctl show-user': 'yes' });
  x.near.here = 'http://127.0.0.1:3773';
  x.p.db.run('DELETE FROM sessions');
  const y = x.make({ publicOrigin: ORIGIN });
  y.again();
  assert.equal((await y.state()).next, 't3');
  y.skip('door,nights');
  const r = await y.state();
  assert.deepEqual([r.next, lines(r), of(r, 't3')!.map((z) => z.who)], ['browser', [], ['owner']]);
  y.again();
  assert.equal((await y.state()).next, 't3');
});

test('A plan with nothing to do is none, and the same thing said twice is one', () => {
  assert.equal(asPlan([]), null);
  assert.equal(after([]), '');
  assert.equal(asPlan([{ who: 'off', say: 'x' }]), 'Stays off, or as it is\n - x', 'it is said, and there is nothing to say go to');
  assert.equal(asPlan([{ who: 'agent', say: 'A:', lines: ['b', 'c'] }, { who: 'owner', say: 'D' }, { who: 'owner', say: 'D' }]), `Your agent\n 1. A:\n      b\n      c\n\nYou\n - D\n\n${SAY.go}`);
});
