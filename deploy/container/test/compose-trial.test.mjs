// Consult 3 T4, T5, T6, T8 (the owner's answer Q6): the Compose trial is one process, `compose-trial.sh run`, owning
// what it makes by its token alone; `down <token>` sweeps after a kill. A model of the engine with planted neighbours,
// among them the product's own names; a stand-in for the release's deploy.sh (committed in the stand-in release), ss
// and curl. Section 5's TS properties: nothing written before the port, name and provider checks; no write names
// anything without the token; killed at any engine call (by a signal that skips the trap, or one that doesn't), `down`
// leaves exactly the neighbours and exits 0 only when a listing of the token is empty.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SCRIPT = path.join(ROOT, 'deploy/test/compose-trial.sh');
const made = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const TOK = 'ct0a1b2c3d';
const C = `tsq-${TOK}`;
const V = `${C}-data`;
// The engine: objects.json = { container: {name: {...}}, pod: {}, volume: {}, network: {} }.
const MODEL = `
const fs = require('fs');
const S = process.argv[2];
const a = process.argv.slice(3);
const p = (f) => S + '/' + f;
const read = (f, d = null) => { try { return fs.readFileSync(p(f), 'utf8'); } catch { return d; } };
const has = (f) => fs.existsSync(p(f));
const n = Number(read('calls', '0')) + 1; fs.writeFileSync(p('calls'), String(n));
fs.appendFileSync(p('log'), 'podman ' + a.join(' ') + '\\n');
if (String(n) === (read('kill-at', '') || '').trim()) { const pid = Number(read('trial-pid', '0')); if (pid) process.kill(pid, read('kill-sig', 'SIGKILL').trim()); }
const o = JSON.parse(read('objects.json', '{"container":{},"pod":{},"volume":{},"network":{}}'));
const save = () => fs.writeFileSync(p('objects.json'), JSON.stringify(o));
const out = (t) => process.stdout.write(t);
const fail = (c, m) => { if (m) process.stderr.write(m + '\\n'); process.exit(c); };
const last = a[a.length - 1];
const listing = (kind) => { if (has('list-fail')) fail(125, 'Error: listing failed'); out(Object.keys(o[kind]).map((k) => k + '\\n').join('')); };
const removable = () => !has('stuck');
const [x, y] = a;
if (x === 'info') out('cgroupfs file\\n');
else if (x === 'compose' && y === 'version') out(has('provider-docker') ? 'Docker Compose version v5.5.1\\n' : 'podman-compose version 1.0.6\\n');
else if (x === 'compose' && a.includes('config')) out(['image: localhost/tensorsquare:' + process.env.TS_COMMIT, 'container_name: ' + process.env.TS_CONTAINER, 'name: ' + process.env.TS_VOLUME, 'external: true', has('docker-quotes') ? 'TS_TIMESTAMPS: "off"' : "TS_TIMESTAMPS: 'off'", 'no-new-privileges:true', 'stop_grace_period: 30s'].join('\\n') + '\\n');
else if (x === 'ps') listing('container');
else if (x === 'pod' && y === 'ps') listing('pod');
else if (x === 'volume' && y === 'ls') listing('volume');
else if (x === 'network' && y === 'ls') listing('network');
else if (x === 'stop') { if (o.container[last]) o.container[last].status = 'exited'; save(); }
else if (x === 'start') { if (o.container[last]) o.container[last].status = 'running'; save(); }
else if (x === 'rm') { if (removable()) delete o.container[last]; save(); if (!removable()) fail(2, 'stuck'); }
else if (x === 'pod' && y === 'rm' && o.pod[last] && o.pod[last].running && !a.includes('-f')) fail(125, 'Error: pod has a running infra container');
else if ((x === 'pod' || x === 'volume' || x === 'network') && y === 'rm') { if (removable()) delete o[x][last]; save(); if (!removable()) fail(2, 'stuck'); }
else if (x === 'inspect') {
  const f = a[a.indexOf('--format') + 1];
  if (f.includes('CapDrop')) out('[ALL] [CHOWN DAC_OVERRIDE FOWNER SETUID SETGID KILL] [no-new-privileges] 30 always\\n');
  else if (f.includes('Config.Env')) out('PATH=/usr/bin\\nTS_TIMESTAMPS=off\\n');
  else if (f.includes('ExitCode')) out('0\\n');
}
else if (x === 'top') out('USER COMMAND\\nroot node supervisor.mjs\\ntsq node main.js\\ntsb node main.js\\n');
else if (x === 'logs') out('{"level":"info"}\\n');
else if (x === 'exec') {
  if (a.includes('owner:invite')) out('the link is in /data/keys/owner-invite-20261124T0100-ab12.txt\\n');
}
`;
const DEPLOY = `#!/bin/sh
# The stand-in release's deploy.sh: makes what Compose would, under the settings file's names.
S=$STATE
echo "deploy $*" >> "$S/log"
echo "locks $DEPLOY_LOCKS" >> "$S/log"
sf=$3
c=$(sed -n 's/^TS_CONTAINER=//p' "$sf"); v=$(sed -n 's/^TS_VOLUME=//p' "$sf")
node -e "
const fs=require('fs');const f='$S/objects.json';const o=JSON.parse(fs.existsSync(f)?fs.readFileSync(f,'utf8'):'{\\"container\\":{},\\"pod\\":{},\\"volume\\":{},\\"network\\":{}}');
o.volume['$v']={};o.pod['pod_$c']={running:true};o.network['$c'+'_default']={};if(!process.env.DEPLOY_FAIL)o.container['$c']={status:'running'};fs.writeFileSync(f,JSON.stringify(o));"
[ -z "\${DEPLOY_FAIL:-}" ] || exit 1
: > "$S/listening"
`;
const SS = `#!/bin/sh
[ -f "$STATE/ss-fail" ] && exit 1
[ -f "$STATE/listening" ] && echo "LISTEN 0 4096 127.0.0.1:7730 0.0.0.0:*"
exit 0
`;
const CURL = `#!/bin/sh
echo '{"ok":true}'
`;
const git = (cwd, ...a) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const NEIGHBOURS = { container: { tensorsquare: { status: 'running' }, other: { status: 'running' } }, pod: {}, volume: { 'tensorsquare-data': {}, 'other-data': {} }, network: { tensorsquare_default: {} } };

const LIB = fs.readFileSync(path.join(ROOT, 'deploy/test/drill-lib.sh'), 'utf8');
function setup(script = fs.readFileSync(SCRIPT, 'utf8'), lib = LIB) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-trial-'));
  made.push(base);
  const repo = path.join(base, 'repo');
  for (const [f, t, mode] of [['deploy/container/compose.yaml', 'services: {}\n'], ['deploy/test/compose-trial.sh', script], ['deploy/test/drill-lib.sh', lib], ['deploy/container/deploy.sh', DEPLOY, 0o755]]) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), t, { mode: mode ?? 0o644 });
  }
  git(repo, 'init', '-q');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'release');
  const commit = git(repo, 'rev-parse', 'HEAD');
  const rel = path.join(base, 'release.env');
  fs.writeFileSync(rel, `RELEASE_COMMIT=${commit}\r\n`);
  const state = path.join(base, 'state');
  const bin = path.join(base, 'bin');
  const work = path.join(base, 'work');
  for (const d of [state, bin, work]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(bin, 'model.cjs'), MODEL);
  fs.writeFileSync(path.join(bin, 'podman'), `#!/bin/sh\nexec node ${path.join(bin, 'model.cjs')} ${state} "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'ss'), SS, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'curl'), CURL, { mode: 0o755 });
  fs.writeFileSync(path.join(state, 'objects.json'), JSON.stringify(NEIGHBOURS));
  return {
    base, commit, rel, state, work, T: path.join(work, `compose-trial-${TOK}`),
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, STATE: state, TRIAL_PODMAN: path.join(bin, 'podman'), TRIAL_FROM: repo, TRIAL_ROOT: work, TRIAL_TOKEN: TOK },
  };
}
const run = (s, args, extra = {}) => spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', env: { ...s.env, ...extra }, timeout: 120_000 });
const log = (s) => (fs.existsSync(path.join(s.state, 'log')) ? fs.readFileSync(path.join(s.state, 'log'), 'utf8').split('\n').filter(Boolean) : []);
const objects = (s) => JSON.parse(fs.readFileSync(path.join(s.state, 'objects.json'), 'utf8'));
const names = (o) => Object.entries(o).flatMap(([k, v]) => Object.keys(v).map((n) => `${k} ${n}`)).sort();
const WRITES = /^podman (stop|start|rm|pod rm|volume rm|network rm|exec \S+ rm)\b/;
/** No write names anything without the token. */
function writesOwnOnly(s) {
  for (const l of log(s)) if (WRITES.test(l)) assert.ok(l.includes(TOK), `a write without the token: ${l}`);
}

test('run: the checks before anything, the record first, deploy.sh compose --first under the token’s names, C2 to C9, then list, act, list: only the neighbours left, the image left alone', () => {
  const s = setup();
  const r = run(s, ['run', s.rel]);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  for (const c of ['c2.renders', 'c3.deploys', 'c4.loopback-only', 'c5.hardening', 'c6.two-users', 'c7.timestamps-off', 'c8.link-out-of-log', 'c9.stop-start-keeps-the-volume']) assert.match(r.stdout, new RegExp(`^ok {4}compose\\.${c.replace('.', '\\.')}$`, 'm'), c);
  assert.match(r.stdout, new RegExp(`compose trial ${TOK} removed \\(the release's image stays\\)`));
  const dep = log(s).find((l) => l.startsWith('deploy '));
  assert.equal(dep, `deploy compose ${s.T}/release.env ${s.T}/square.env --first --points ${s.T}/points`, 'the run’s own copy of the release file (QC-j1-r6-29)');
  assert.ok(log(s).includes(`locks ${s.T}/locks`), 'deploy.sh’s locks inside the record (QC-j1-r6-20 = o4)');
  assert.equal(fs.existsSync(`${s.T}.lock`), false, 'the run’s lock goes with it');
  assert.deepEqual(names(objects(s)), names(NEIGHBOURS), 'only the neighbours, the product’s own names among them');
  assert.equal(fs.existsSync(s.T), false, 'the folder goes once nothing carries the token');
  writesOwnOnly(s);
  assert.ok(!log(s).some((l) => /rmi|image/.test(l)), 'the release’s image is never refused on, recorded or removed');
  // The trial's settings file named the token's names (the product's defaults are never reached).
  assert.match(fs.readFileSync(path.join(s.work, `compose-trial-${TOK}.checks.log`), 'utf8'), /--- compose\.c9/);
});

test('T6: nothing is written before the port, the names and the provider are checked', () => {
  const cases = {
    'the port in use': (s) => fs.writeFileSync(path.join(s.state, 'listening'), ''),
    'the port can’t be checked': (s) => fs.writeFileSync(path.join(s.state, 'ss-fail'), ''),
    'a container carries the token': (s) => { const o = objects(s); o.container[C] = {}; fs.writeFileSync(path.join(s.state, 'objects.json'), JSON.stringify(o)); },
    'a volume carries the token': (s) => { const o = objects(s); o.volume[V] = {}; fs.writeFileSync(path.join(s.state, 'objects.json'), JSON.stringify(o)); },
    'a listing fails': (s) => fs.writeFileSync(path.join(s.state, 'list-fail'), ''),
    'another Compose provider': (s) => fs.writeFileSync(path.join(s.state, 'provider-docker'), ''),
    'the folder exists': (s) => fs.mkdirSync(s.T),
    'not the release’s own copy': () => {},
    'drill-lib.sh not the release’s own (QC-j1-r5-36)': () => {},
    'a scratch folder of the token exists': (s) => fs.mkdirSync(`${s.T}.provider`),
  };
  for (const [name, plant] of Object.entries(cases)) {
    const s = name === 'not the release’s own copy' ? setup('#!/usr/bin/env bash\necho another\n') : name.startsWith('drill-lib.sh') ? setup(undefined, `${LIB}\n# another revision\n`) : setup();
    const before = JSON.stringify(objects(s));
    plant(s);
    const r = run(s, ['run', s.rel]);
    assert.notEqual(r.status, 0, name);
    if (name !== 'the folder exists') assert.equal(fs.existsSync(s.T), false, `${name}: nothing made`);
    if (name !== 'a scratch folder of the token exists') assert.equal(fs.existsSync(`${s.T}.provider`), false, `${name}: no scratch left`);
    assert.ok(!log(s).some((l) => WRITES.test(l) || l.startsWith('deploy ')), `${name}: nothing written`);
    if (!/carries the token/.test(name)) assert.equal(JSON.stringify(objects(s)), before, name);
  }
});

test('T7, T5: a deploy that fails: the checks after it are "not run", the run fails, and the cleanup still leaves only the neighbours', () => {
  const s = setup();
  const r = run(s, ['run', s.rel], { DEPLOY_FAIL: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /^FAIL {2}compose\.c3\.deploys$/m);
  assert.match(r.stdout, /^FAIL {2}compose\.c4\.loopback-only \(not run: compose\.c3\.deploys didn't pass\)$/m);
  assert.deepEqual(names(objects(s)), names(NEIGHBOURS));
  assert.equal(fs.existsSync(s.T), false);
  writesOwnOnly(s);
});

test('T5: a remove that fails: the run fails, the folder stays; `down <token>` again leaves only the neighbours', () => {
  // The stand-in's removes fail ("stuck") throughout the run's sweep.
  const t = setup();
  fs.writeFileSync(path.join(t.state, 'stuck'), '');
  const r1 = run(t, ['run', t.rel]);
  assert.notEqual(r1.status, 0, 'removed never said while something is left');
  assert.ok(fs.existsSync(t.T), 'the folder stays');
  const d1 = run(t, ['down', TOK]);
  assert.notEqual(d1.status, 0, 'still stuck: down fails too');
  fs.rmSync(path.join(t.state, 'stuck'));
  const d2 = run(t, ['down', TOK]);
  assert.equal(d2.status, 0, d2.stderr);
  assert.deepEqual(names(objects(t)), names(NEIGHBOURS));
  assert.equal(fs.existsSync(t.T), false);
  writesOwnOnly(t);
});

/** Starts `run`, records its pid for the stand-in, and resolves when it ends. */
function runKilled(s, k, sig) {
  return new Promise((resolve) => {
    fs.writeFileSync(path.join(s.state, 'kill-at'), String(k));
    fs.writeFileSync(path.join(s.state, 'kill-sig'), sig);
    const c = spawn('bash', [SCRIPT, 'run', s.rel], { env: s.env, stdio: ['ignore', 'pipe', 'pipe'] });
    fs.writeFileSync(path.join(s.state, 'trial-pid'), String(c.pid));
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { out += d; });
    const t = setTimeout(() => c.kill('SIGKILL'), 120_000);
    c.on('close', (status, signal) => { clearTimeout(t); resolve({ status, signal, out }); });
  });
}

test('killed at each engine call, half by a signal that skips the trap: `down <token>` leaves exactly the neighbours and exits 0 only when nothing carries the token', async () => {
  const probe = setup();
  assert.equal(run(probe, ['run', probe.rel]).status, 0);
  const calls = Number(fs.readFileSync(path.join(probe.state, 'calls'), 'utf8'));
  assert.ok(calls > 10, `${calls} engine calls`);
  for (let k = 1; k <= calls; k++) {
    const s = setup();
    const sig = k % 2 ? 'SIGKILL' : 'SIGTERM';
    const r = await runKilled(s, k, sig);
    assert.ok(r.status !== 0 || r.signal, `killed at ${k} (${sig}): not a success`);
    // A trap that ran may have swept already; down sweeps the rest, and says "removed" only when nothing is left. With
    // no record (killed before its folder, or swept by its trap) down refuses, and nothing of the token is there.
    const record = fs.existsSync(s.T);
    const d = run(s, ['down', TOK]);
    try {
      if (record) assert.equal(d.status, 0, d.stderr);
      else assert.notEqual(d.status, 0, 'down without the record refuses');
      assert.deepEqual(names(objects(s)), names(NEIGHBOURS));
      assert.equal(fs.existsSync(s.T), false);
      assert.deepEqual(fs.readdirSync(s.work).filter((f) => f.includes(TOK) && !f.endsWith('.checks.log')), [], 'no scratch of the token left (QC-j1-r5-22)');
      writesOwnOnly(s);
    } catch (e) {
      e.message = `killed at call ${k} by ${sig}\n${e.message}\n--- run\n${r.out}\n--- down\n${d.stdout}${d.stderr}\n--- log\n${log(s).join('\n')}`;
      throw e;
    }
  }
});

test('QC-j1-r5-1 = o8: `down` takes only a run’s own token with its record, and removes only the trial’s exact names', () => {
  for (const tok of ['square', 'tensorsquare', 'data', 'other', 'ct0a1b2c3e']) {
    const s = setup();
    const r = run(s, ['down', tok]);
    assert.notEqual(r.status, 0, `down ${tok}`);
    assert.deepEqual(names(objects(s)), names(NEIGHBOURS), `down ${tok}: every neighbour kept`);
    assert.ok(!log(s).some((l) => WRITES.test(l)), `down ${tok}: nothing written`);
  }
  // A record, and something else carrying the token that isn't one of the trial's names: never touched, never "removed".
  const s = setup();
  fs.mkdirSync(s.T);
  const o = objects(s); o.container[`keep-${TOK}`] = { status: 'running' }; o.volume[V] = {}; o.pod[`pod_${C}`] = { running: true };
  fs.writeFileSync(path.join(s.state, 'objects.json'), JSON.stringify(o));
  const r = run(s, ['down', TOK]);
  assert.notEqual(r.status, 0, 'removed is not said while something carries the token');
  const after = objects(s);
  assert.ok(after.container[`keep-${TOK}`], 'a name the trial doesn’t make is never removed');
  assert.equal(after.volume[V], undefined, 'the trial’s own volume removed');
  assert.equal(after.pod[`pod_${C}`], undefined, 'the trial’s own pod removed, its infra container running (QC-j1-r5-41)');
  assert.ok(fs.existsSync(s.T), 'the record stays');
});

test('QC-j1-r5-24: `down` refuses while the run still holds its lock (a child of a killed run may still make things)', async () => {
  const s = setup();
  fs.mkdirSync(s.T);
  fs.writeFileSync(`${s.T}.lock`, '');
  const o = objects(s); o.volume[V] = {};
  fs.writeFileSync(path.join(s.state, 'objects.json'), JSON.stringify(o));
  const holder = spawn('flock', [`${s.T}.lock`, 'sleep', '60'], { stdio: 'ignore', detached: true });
  await new Promise((res) => setTimeout(res, 300));
  try {
    const r = run(s, ['down', TOK]);
    assert.notEqual(r.status, 0, 'down refused while the lock is held');
    assert.ok(objects(s).volume[V], 'nothing removed');
    assert.ok(fs.existsSync(s.T));
  } finally { process.kill(-holder.pid, 'SIGKILL'); }
  await new Promise((res) => holder.on('close', res));
  const r2 = run(s, ['down', TOK]);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(fs.existsSync(s.T), false);
  assert.equal(fs.existsSync(`${s.T}.lock`), false, 'the lock goes with the sweep');
});

test('QC-j1-r5-25: a folder that can’t be removed is never "removed"', () => {
  const s = setup();
  fs.mkdirSync(path.join(s.T, 'held'), { recursive: true });
  fs.writeFileSync(path.join(s.T, 'held', 'f'), 'x');
  fs.chmodSync(path.join(s.T, 'held'), 0o555);
  try {
    const r = run(s, ['down', TOK]);
    assert.notEqual(r.status, 0, 'not removed');
    assert.doesNotMatch(r.stdout, /removed \(the release/);
  } finally { fs.chmodSync(path.join(s.T, 'held'), 0o755); }
});

test('QC-j1-r5-23: the clone failing after the checks: the run fails (the trap keeps the incoming status)', () => {
  const s = setup();
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const bin2 = path.join(s.base, 'bin2');
  fs.mkdirSync(bin2);
  fs.writeFileSync(path.join(bin2, 'git'), `#!/bin/sh\n[ "$1" = clone ] && exit 1\nexec ${real} "$@"\n`, { mode: 0o755 });
  const r = run(s, ['run', s.rel], { PATH: `${bin2}:${s.env.PATH}` });
  assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.doesNotMatch(r.stdout, /checks: passed/);
  assert.deepEqual(names(objects(s)), names(NEIGHBOURS));
  assert.equal(fs.existsSync(s.T), false);
});

test('QC-j1-r5-33: C2 takes the provider’s own quoting of TS_TIMESTAMPS (PyYAML’s single, Docker’s double)', () => {
  for (const quotes of ['single', 'double']) {
    const s = setup();
    if (quotes === 'double') fs.writeFileSync(path.join(s.state, 'docker-quotes'), '');
    const r = run(s, ['run', s.rel]);
    assert.equal(r.status, 0, `${quotes}: ${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /^ok {4}compose\.c2\.renders$/m);
  }
});

test("the script is on the drills' lint list (drill-lib.selftest.sh), so the drills' rules hold for it too", () => {
  const lint = fs.readFileSync(path.join(ROOT, 'deploy/test/drill-lib.selftest.sh'), 'utf8');
  assert.match(lint, /for f in [^\n]*deploy\/test\/compose-trial\.sh/);
});
