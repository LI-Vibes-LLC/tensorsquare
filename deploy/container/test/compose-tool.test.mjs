// QC-j1-r3-21 (T3), round j1-r4 (QC-j1-r4-22, -23): the Compose trial's packages are put on the host and taken off by
// deploy/test/compose-tool.sh only. install refuses a package in any dpkg state and records before apt runs; remove
// takes off only what the record names (in any state), and only when apt's own simulation of that removal removes
// nothing else; every query runs in the C locale and a failing one changes nothing. Stand-in dpkg-query and apt-get.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SCRIPT = path.join(ROOT, 'deploy/test/compose-tool.sh');
const made = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

// A package is a file pkg.<name> holding its dpkg status ("install ok installed", "install ok half-installed", ...).
const DQ = `#!/bin/sh
echo "dpkg-query LC_ALL=$LC_ALL $*" >> "$STATE/log"
for a; do p=$a; done
[ -z "\${DQ_BROKEN:-}" ] || exit 2
[ -f "$STATE/pkg.$p" ] || exit 1
cat "$STATE/pkg.$p"
`;
const APT = `#!/bin/sh
echo "apt-get LC_ALL=$LC_ALL $*" >> "$STATE/log"
if [ "$1" = download ]; then [ -z "\${DOWNLOAD_FAIL:-}" ] || { echo "E: Failed to fetch" >&2; exit 100; }; [ -z "\${APPEAR_DURING_DOWNLOAD:-}" ] || printf 'install ok installed' > "$STATE/pkg.\${APPEAR_DURING_DOWNLOAD}"; shift; for p; do : > "\${p}_1.0_all.deb"; done; [ -z "\${DOWNLOAD_EXTRA:-}" ] || : > "\${DOWNLOAD_EXTRA}_1.0_all.deb"; exit 0; fi
if [ "$1" = -s ]; then
  [ -z "\${SIM_FAIL:-}" ] || exit 100
  v=$2; shift 2
  if [ "$v" = install ]; then
    for p; do case "$p" in -*) ;; *) echo "Inst $p (1.0 Ubuntu:24.04/noble [all])" ;; esac; done
    for p in \${SIM_EXTRA_INSTALL:-}; do echo "Inst $p [1.0] (1.1 Ubuntu:24.04/noble-updates [all])"; done
    for p in \${SIM_REMV_ON_INSTALL:-}; do echo "Remv $p [3.0]"; done
    for p in \${SIM_CONF_ON_INSTALL:-}; do echo "Conf $p (1.0 Ubuntu:24.04/noble [all])"; done
    for p in \${SIM_OWN_CONF:-}; do echo "Conf $p (1.0 Ubuntu:24.04/noble [all])"; done
    for p in \${SIM_BARE_CONF:-}; do echo "Conf $p"; done
    [ -z "\${SIM_EMPTY_CONF:-}" ] || echo "Conf"
    exit 0
  fi
  for p; do echo "Remv $p [1.0]"; done
  for p in \${SIM_EXTRA:-}; do echo "Remv $p [2.0]"; done
  for p in \${SIM_INST_ON_REMOVE:-}; do echo "Inst $p (1.0 Ubuntu:24.04/noble [all])"; done
  for p in \${SIM_PURG_ON_REMOVE:-}; do echo "Purg $p [2.0]"; done
  for p in \${SIM_OWN_PURG:-}; do echo "Purg $p [1.0]"; done
  exit 0
fi
v=$1; shift; shift
for p; do case "$p" in -*) continue ;; esac; case "$v" in install) printf 'install ok installed' > "$STATE/pkg.$p" ;; remove) [ -n "\${REMOVE_STUCK:-}" ] || rm -f "$STATE/pkg.$p" ;; esac; done
`;
// dpkg -r (QC-j1-r8-21, -27): removes the packages named, unless DPKG_DEPENDENT names one something now depends on.
const DPKG = `#!/bin/sh
echo "dpkg LC_ALL=$LC_ALL $*" >> "$STATE/log"
[ -z "\${DPKG_LOCKED:-}" ] || { echo "dpkg: error: dpkg frontend lock was locked by another process" >&2; exit 2; }
if [ "$1" = -i ]; then
  # QC-j1-r9-25: exactly the files named; DPKG_MISSING_DEP leaves them unpacked, unconfigured, and refuses.
  shift; rc=0
  for f; do p=$(basename "$f"); p=\${p%%_*}
    if [ -n "\${DPKG_MISSING_DEP:-}" ]; then printf 'install ok unpacked' > "$STATE/pkg.$p"; echo "dpkg: dependency problems prevent configuration of $p" >&2; rc=1
    else printf 'install ok installed' > "$STATE/pkg.$p"; fi
  done
  exit $rc
fi
[ "$1" = -r ] || exit 2
shift
rc=0
# QC-j1-r10-18: both removed, then another package's trigger fails.
[ -z "\${DPKG_TRIGGER_FAIL:-}" ] || { for p; do rm -f "$STATE/pkg.$p"; done; echo "dpkg: error processing package other-thing (--remove): triggers looping" >&2; exit 1; }
for p; do
  if [ "$p" = "\${DPKG_DEPENDENT:-}" ]; then echo "dpkg: dependency problems prevent removal of $p" >&2; rc=1; continue; fi
  [ -n "\${REMOVE_STUCK:-}" ] || rm -f "$STATE/pkg.$p"
done
exit $rc
`;
function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-tool-'));
  made.push(base);
  const state = path.join(base, 'state');
  const bin = path.join(base, 'bin');
  fs.mkdirSync(state);
  fs.mkdirSync(bin);
  for (const [n, t] of [['dq', DQ], ['apt', APT], ['dpkg', DPKG]]) fs.writeFileSync(path.join(bin, n), t, { mode: 0o755 });
  return { base, state, rec: path.join(base, 'compose-tool.record'), env: { ...process.env, LC_ALL: 'de_DE.UTF-8', STATE: state, TOOL_DPKG_QUERY: path.join(bin, 'dq'), TOOL_APT_GET: path.join(bin, 'apt'), TOOL_DPKG: path.join(bin, 'dpkg') } };
}
const run = (s, args, extra = {}) => spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', env: { ...s.env, ...extra }, timeout: 30_000 });
const log = (s) => (fs.existsSync(path.join(s.state, 'log')) ? fs.readFileSync(path.join(s.state, 'log'), 'utf8').split('\n').filter(Boolean) : []);
const pkgs = (s) => fs.readdirSync(s.state).filter((n) => n.startsWith('pkg.')).sort();
const pkg = (s, p, status = 'install ok installed') => fs.writeFileSync(path.join(s.state, `pkg.${p}`), status);
const removed = (s) => log(s).some((l) => /^dpkg .* -r |^apt-get .* remove -y /.test(l));

test('install records both packages before apt runs; remove simulates, then takes off exactly those; every query in the C locale', () => {
  const s = setup();
  pkg(s, 'python3-yaml');
  const r = run(s, ['install', s.rec]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(s.rec, 'utf8'), 'podman-compose\npython3-dotenv\n');
  assert.deepEqual(pkgs(s), ['pkg.podman-compose', 'pkg.python3-dotenv', 'pkg.python3-yaml']);
  const d = run(s, ['remove', s.rec]);
  assert.equal(d.status, 0, d.stderr);
  assert.deepEqual(pkgs(s), ['pkg.python3-yaml'], 'what was there before stays');
  const sim = log(s).findIndex((l) => / -s remove podman-compose python3-dotenv$/.test(l));
  const rm = log(s).findIndex((l) => /^dpkg LC_ALL=C -r podman-compose python3-dotenv$/.test(l));
  assert.ok(!log(s).some((l) => / remove -y /.test(l)), 'QC-j1-r8-21, -27: dpkg removes, not apt');
  assert.ok(sim >= 0 && sim < rm, 'the simulation before the removal');
  assert.equal(fs.existsSync(s.rec), false);
  assert.ok(log(s).every((l) => / LC_ALL=C /.test(l)), 'the C locale, whatever the caller’s');
});

test('install refuses a package in any state, a record already there, or a dpkg that can’t answer: apt never runs', () => {
  for (const [name, plant, extra] of [
    ['podman-compose installed', (s) => pkg(s, 'podman-compose'), {}],
    ['python3-dotenv half-installed (QC-j1-r4-23)', (s) => pkg(s, 'python3-dotenv', 'install ok half-installed'), {}],
    ['podman-compose unpacked', (s) => pkg(s, 'podman-compose', 'install ok unpacked'), {}],
    ['a record there', (s) => fs.writeFileSync(s.rec, 'podman-compose\n'), {}],
    ['dpkg broken', () => {}, { DQ_BROKEN: '1' }],
  ]) {
    const s = setup();
    plant(s);
    assert.notEqual(run(s, ['install', s.rec], extra).status, 0, name);
    assert.ok(!log(s).some((l) => l.startsWith('apt-get')), `${name}: apt ran`);
  }
  // Removed with only its configuration left counts as absent.
  const s = setup();
  pkg(s, 'python3-dotenv', 'deinstall ok config-files');
  assert.equal(run(s, ['install', s.rec]).status, 0);
});

test('QC-j1-r5-30: install refuses when apt’s simulation would install or upgrade anything else; no record, apt never installs', () => {
  const s = setup();
  const r = run(s, ['install', s.rec], { SIM_EXTRA_INSTALL: 'python3-yaml' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /apt would also Inst python3-yaml/);
  assert.equal(fs.existsSync(s.rec), false, 'no record');
  assert.ok(!log(s).some((l) => / install -y /.test(l)), 'apt never installs');
  assert.deepEqual(pkgs(s), []);
  const ok = setup();
  assert.equal(run(ok, ['install', ok.rec]).status, 0);
  const sim = log(ok).findIndex((l) => / -s install --no-install-recommends podman-compose python3-dotenv$/.test(l));
  const inst = log(ok).findIndex((l) => /^dpkg LC_ALL=C -i \S+\/podman-compose_1\.0_all\.deb \S+\/python3-dotenv_1\.0_all\.deb$/.test(l));
  assert.ok(sim >= 0 && sim < inst, 'the simulation before the install, no recommended extras');
  assert.ok(!log(ok).some((l) => / install -y /.test(l)), 'QC-j1-r9-25: the install is dpkg\u2019s, never apt\u2019s');
});

test('QC-j1-r6-15 = o6: the tool changes only its two packages: an install that would remove one, a removal that would install one, refused', () => {
  const s = setup();
  pkg(s, 'docker-compose-v2');
  const r = run(s, ['install', s.rec], { SIM_REMV_ON_INSTALL: 'docker-compose-v2' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /apt would also Remv docker-compose-v2/);
  assert.equal(fs.existsSync(s.rec), false, 'no record');
  assert.ok(!log(s).some((l) => / install -y /.test(l)), 'apt never installs');
  assert.deepEqual(pkgs(s), ['pkg.docker-compose-v2'], 'the host package stays');
  const t = setup();
  assert.equal(run(t, ['install', t.rec]).status, 0);
  const d = run(t, ['remove', t.rec], { SIM_INST_ON_REMOVE: 'python3-other' });
  assert.notEqual(d.status, 0);
  assert.match(d.stderr, /apt would also Inst python3-other/);
  assert.ok(!removed(t), 'nothing removed');
  assert.ok(fs.existsSync(t.rec), 'the record stays');
});

test('QC-j1-r7-18: every action line counts: a Purg of another package on remove, a Conf of another on install, refused; their own Conf and Purg pass', () => {
  const s = setup();
  const r = run(s, ['install', s.rec], { SIM_CONF_ON_INSTALL: 'python3-other' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /apt would also Conf python3-other/);
  assert.equal(fs.existsSync(s.rec), false);
  assert.ok(!log(s).some((l) => / install -y /.test(l)));
  const t = setup();
  assert.equal(run(t, ['install', t.rec], { SIM_OWN_CONF: 'podman-compose' }).status, 0, 'its own Conf passes');
  const d = run(t, ['remove', t.rec], { SIM_PURG_ON_REMOVE: 'python3-dependent' });
  assert.notEqual(d.status, 0);
  assert.match(d.stderr, /apt would also Purg python3-dependent, which isn't one of/);
  assert.ok(!removed(t), 'nothing removed');
  assert.ok(fs.existsSync(t.rec));
  assert.equal(run(t, ['remove', t.rec], { SIM_OWN_PURG: 'python3-dotenv' }).status, 0, 'a purge of its own package passes');
});

test('QC-j1-r8-21, -27: a dependent that appears after the simulation: dpkg refuses, nothing else removed, the record stays; an action line with no version or no package is still an action', () => {
  const s = setup();
  assert.equal(run(s, ['install', s.rec]).status, 0);
  const r = run(s, ['remove', s.rec], { DPKG_DEPENDENT: 'python3-dotenv' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /python3-dotenv is still on this host \(installed; dpkg refused, its message is above\): the record stays/);
  assert.ok(fs.existsSync(s.rec), 'the record stays');
  assert.ok(pkgs(s).includes('pkg.python3-dotenv'), 'the depended-on package stays');
  assert.equal(run(s, ['remove', s.rec]).status, 0, 'once nothing depends on it, remove finishes');
  assert.equal(fs.existsSync(s.rec), false);
  for (const [extra, re] of [[{ SIM_BARE_CONF: 'python3-other' }, /apt would also Conf python3-other, which isn't one of/], [{ SIM_EMPTY_CONF: '1' }, /a Conf line naming no package/]]) {
    const t = setup();
    const i = run(t, ['install', t.rec], extra);
    assert.notEqual(i.status, 0, JSON.stringify(extra));
    assert.match(i.stderr, re);
    assert.equal(fs.existsSync(t.rec), false, 'no record');
    assert.ok(!log(t).some((l) => / install -y /.test(l)), 'apt never installs');
  }
});

test('QC-j1-r9-25, -o5: a dependency gone since the simulation: dpkg refuses, nothing else installed, the record kept; dpkg\u2019s lock held: no cause guessed', () => {
  let s = setup();
  let r = run(s, ['install', s.rec], { DPKG_MISSING_DEP: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /podman-compose didn't install \(partial; dpkg refused, its message is above; the record stays for remove\)/);
  assert.ok(fs.existsSync(s.rec), 'the record kept');
  assert.deepEqual(pkgs(s), ['pkg.podman-compose', 'pkg.python3-dotenv'], 'only its two, left part way');
  assert.ok(!log(s).some((l) => / install -y /.test(l)), 'apt never installs');
  assert.equal(run(s, ['remove', s.rec]).status, 0, 'remove takes them off');
  s = setup();
  r = run(s, ['install', s.rec], { DOWNLOAD_EXTRA: 'python3-other' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /apt downloaded more than podman-compose python3-dotenv/);
  assert.ok(!log(s).some((l) => /^dpkg .* -i /.test(l)), 'nothing installed');
  // dpkg's lock held by another job: refused, the message names no cause of its own.
  s = setup();
  r = run(s, ['install', s.rec], { DPKG_LOCKED: '1' });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.stderr, /depends/);
  assert.match(r.stderr, /dpkg refused, its message is above/);
  s = setup();
  assert.equal(run(s, ['install', s.rec]).status, 0);
  r = run(s, ['remove', s.rec], { DPKG_LOCKED: '1' });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.stderr, /something depends/);
  assert.match(r.stderr, /dpkg refused, its message is above/);
  assert.ok(fs.existsSync(s.rec));
});

test('QC-j1-r10-19, -16, -18: no record before the download is checked; the download folder goes; dpkg\u2019s failure is the run\u2019s', () => {
  // A download that fails: no record and no folder; a package another job installs afterwards is kept by remove.
  let s = setup();
  let r = run(s, ['install', s.rec], { DOWNLOAD_FAIL: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /apt couldn't download podman-compose python3-dotenv: nothing installed, no record/);
  assert.equal(fs.existsSync(s.rec), false, 'no record');
  assert.equal(fs.existsSync(s.rec + '.d'), false, 'no download folder');
  pkg(s, 'podman-compose');
  r = run(s, ['remove', s.rec]);
  assert.notEqual(r.status, 0);
  assert.ok(pkgs(s).includes('pkg.podman-compose'), 'another job\u2019s install kept');
  assert.ok(!removed(s), 'nothing removed');
  // The record is written after the download, right before dpkg; the folder is gone after the install.
  s = setup();
  assert.equal(run(s, ['install', s.rec]).status, 0);
  const l = log(s);
  assert.ok(l.findIndex((x) => / download /.test(x)) < l.findIndex((x) => /^dpkg .* -i /.test(x)));
  assert.equal(fs.existsSync(s.rec + '.d'), false, 'the download folder removed');
  // dpkg -r fails (a trigger of another package) after both are gone: exit 1, dpkg named.
  r = run(s, ['remove', s.rec], { DPKG_TRIGGER_FAIL: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /but dpkg refused something \(its message is above\)/);
  assert.deepEqual(pkgs(s), []);
  // A download folder left by a killed install (no record, its mark): remove clears it.
  s = setup();
  fs.mkdirSync(s.rec + '.d');
  fs.writeFileSync(path.join(s.rec + '.d', '.made-by'), s.rec + '\n');
  fs.writeFileSync(path.join(s.rec + '.d', 'podman-compose_1.0_all.deb'), '');
  run(s, ['remove', s.rec]);
  assert.equal(fs.existsSync(s.rec + '.d'), false, 'remove clears it');
});

test('QC-j1-r11-25, -17: a package another job installs during the download is never recorded; remove clears only a folder this tool marked', () => {
  let s = setup();
  let r = run(s, ['install', s.rec], { APPEAR_DURING_DOWNLOAD: 'podman-compose' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /podman-compose came onto this host since the check \(installed; it is kept\): nothing installed, no record/);
  assert.equal(fs.existsSync(s.rec), false, 'no record');
  assert.ok(!log(s).some((l) => /^dpkg .* -i /.test(l)), 'dpkg never ran');
  r = run(s, ['remove', s.rec]);
  assert.ok(pkgs(s).includes('pkg.podman-compose'), 'the other job\u2019s package kept');
  // A folder at <record>.d with no mark: kept, and said.
  s = setup();
  fs.mkdirSync(s.rec + '.d');
  fs.writeFileSync(path.join(s.rec + '.d', 'someone-else.txt'), 'x');
  r = run(s, ['remove', s.rec]);
  assert.ok(fs.existsSync(path.join(s.rec + '.d', 'someone-else.txt')), 'kept');
  assert.match(r.stderr, /isn't this tool's \(no mark naming/);
  // A marked one (an install killed during its download): cleared.
  s = setup();
  fs.mkdirSync(s.rec + '.d');
  fs.writeFileSync(path.join(s.rec + '.d', '.made-by'), s.rec + '\n');
  run(s, ['remove', s.rec]);
  assert.equal(fs.existsSync(s.rec + '.d'), false, 'cleared');
});

test('QC-j1-r4-22: remove refuses when apt’s simulation would remove anything else, or can’t simulate; the record stays', () => {
  for (const [name, extra, re] of [
    ['an outside dependent', { SIM_EXTRA: 'some-other-tool' }, /apt would also Remv some-other-tool/],
    ['a failing simulation', { SIM_FAIL: '1' }, /couldn't simulate/],
    ['a failing dpkg', { DQ_BROKEN: '1' }, /couldn't ask dpkg/],
  ]) {
    const s = setup();
    assert.equal(run(s, ['install', s.rec]).status, 0);
    const r = run(s, ['remove', s.rec], extra);
    assert.notEqual(r.status, 0, name);
    assert.match(r.stderr, re, name);
    assert.ok(!removed(s), `${name}: nothing removed`);
    assert.ok(fs.existsSync(s.rec), `${name}: the record stays`);
  }
});

test('QC-j1-r4-23: a package left part way is removed too; the record goes only once both are gone', () => {
  let s = setup();
  fs.writeFileSync(s.rec, 'podman-compose\npython3-dotenv\n');
  pkg(s, 'podman-compose', 'install ok half-installed');
  pkg(s, 'python3-dotenv');
  assert.equal(run(s, ['remove', s.rec]).status, 0);
  assert.deepEqual(pkgs(s), []);
  assert.equal(fs.existsSync(s.rec), false);
  s = setup();
  assert.equal(run(s, ['install', s.rec]).status, 0);
  const r = run(s, ['remove', s.rec], { REMOVE_STUCK: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /still on this host/);
  assert.ok(fs.existsSync(s.rec), 'the record stays, so remove runs again');
});

test('remove: a record naming another package, or no record, removes nothing', () => {
  let s = setup();
  fs.writeFileSync(s.rec, 'podman-compose\nopenssh-server\n');
  assert.notEqual(run(s, ['remove', s.rec]).status, 0);
  assert.ok(!log(s).some((l) => l.startsWith('apt-get')));
  s = setup();
  assert.notEqual(run(s, ['remove', s.rec]).status, 0);
  assert.deepEqual(log(s), []);
});

test("the script is on the drills' lint list", () => {
  assert.match(fs.readFileSync(path.join(ROOT, 'deploy/test/drill-lib.selftest.sh'), 'utf8'), /for f in [^\n]*deploy\/test\/compose-tool\.sh/);
});
