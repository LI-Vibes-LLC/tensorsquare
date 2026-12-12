// QC-j1-r6-31, QC-j1-r7-1 = o4, -o5 (T1): the systemd trial qualifies the release its release.env names and nothing else:
// the commit's own files from its archive (refs/replace refused, git with --no-replace-objects), built in the trial's own
// copy; nothing of TRIAL_FROM's work tree or its build is used. Its checks run before anything is made (and before it
// asks for root): a commit the repository doesn't hold, a replaced object, no release line are refused; the release
// itself passes them (then, as a non-root user, the trial stops at its root check, 77).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SCRIPT = path.join(ROOT, 'deploy/test/systemd-trial.sh');
const made = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const git = (cwd, ...a) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'systemd-trial-'));
  made.push(base);
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), 'one\n');
  fs.writeFileSync(path.join(repo, 'v.txt'), 'version $Format:%H$\n');
  git(repo, 'init', '-q');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'one');
  const first = git(repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'README.md'), 'two\n');
  git(repo, 'commit', '-q', '-am', 'two');
  const commit = git(repo, 'rev-parse', 'HEAD');
  const rel = (c) => { const f = path.join(base, `release-${c.slice(0, 7)}.env`); fs.writeFileSync(f, `RELEASE_COMMIT=${c}\r\n`); return f; };
  return { base, repo, first, commit, rel };
}
const run = (s, rel) => {
  // The run's temporary folder, of the test's own, which must be empty after every refusal.
  s.tmp = path.join(s.base, 'tmp');
  fs.mkdirSync(s.tmp, { recursive: true });
  return spawnSync('bash', [SCRIPT, rel], { encoding: 'utf8', env: { ...process.env, TRIAL_FROM: s.repo, TMPDIR: s.tmp }, timeout: 60_000 });
};

test('QC-j1-r7-1 = o4, -o5: a commit the repository doesn’t hold, a replaced object, no release line: refused before anything; the release passes', { skip: process.getuid?.() === 0 ? 'runs as a non-root user' : false }, () => {
  let s = setup();
  let r = run(s, s.rel('9'.repeat(40)));
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /doesn't hold the release/);
  s = setup();
  git(s.repo, 'replace', s.commit, s.first);
  r = run(s, s.rel(s.commit));
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /holds replaced objects \(refs\/replace\)/);
  s = setup();
  const empty = path.join(s.base, 'empty.env');
  fs.writeFileSync(empty, 'NOTHING=1\n');
  r = run(s, empty);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /names no release/);
  // Any commit the repository holds, whatever its work tree (dirty, at another commit, built or not): the trial builds
  // that commit's own files. As a non-root user it then stops at its root check.
  s = setup();
  fs.writeFileSync(path.join(s.repo, 'README.md'), 'changed, not committed\n');
  r = run(s, s.rel(s.first));
  assert.equal(r.status, 77, r.stderr);
  assert.match(r.stderr, /run as root/);
  assert.deepEqual(fs.readdirSync(s.tmp), [], 'nothing made before the root check');
});

test('QC-j1-r8-14 = o1, QC-j1-r9-18, -19: the copy is the commit\u2019s own build.sh\u2019s export, in a token-named folder made after the journal; checked again once root\u2019s, before the build', () => {
  const t = fs.readFileSync(SCRIPT, 'utf8');
  const at = (x) => { const i = t.indexOf(x); assert.ok(i >= 0, x); return i; };
  // The export's own refusals (export-ignore, export-subst, a changed byte or file) are build.sh's: build.test.mjs.
  assert.match(t, /og show "\$commit:deploy\/container\/build\.sh" > "\$W\/build\.sh"/);
  assert.doesNotMatch(t, /\$here\/\.\.\/container\/build\.sh/, 'never the harness\u2019s own build.sh');
  assert.match(t, /^X="\$TS\/trial-\$TOK-x"$/m);
  assert.ok(at('X="$TS/trial-$TOK-x"') > at('trap \'rc0=$?; journal; cleanup_token'), 'the export folder after the journal and its trap');
  const mv = at('mv "$X/src" "$C"');
  const own = at('chown -R root:root "$C" && chmod -R a+rX,go-w "$C"');
  const check = at('--check "$commit" "$C" < "$W/build.sh"');
  const build = at('build_copy >&2 ||');
  assert.ok(mv < own && own < check && check < build, 'moved, made root\u2019s, checked where it landed, then built');
  // QC-j1-r10-8: build.sh is never a file in the owner's folder: root's copy, read from stdin, for both calls.
  assert.doesNotMatch(t, /\$X\/build\.sh/);
  // QC-j1-r10-6: the release file resolved and read once; the preflight and the export take that one copy.
  assert.match(t, /^REL=\$\(readlink -f -- /m);
  assert.equal(t.split('< "$REL"').length - 1, 1, 'read once');
  assert.match(t, /commit=\$\(printf '%s\\n' "\$rel_text" \| sed/);
  assert.ok(at('printf \'%s\\n\' "$rel_text" > "$RELC"') < at('sh deploy/preflight.sh "$2"\' sh "$H" "$RELC"'), 'the preflight on the copy');
  assert.ok(at('sh deploy/preflight.sh "$2"\' sh "$H" "$RELC"') < at('X="$TS/trial-$TOK-x"'), 'before the export');
  // QC-j1-r10-17: a failed journal append ends the run.
  assert.doesNotMatch(t, /journal \|\| true|^journal$/m);
});

test('QC-j1-r7-1 = o4, -25, -26, -24, -23: the copy is built from the commit; timestamps off before any start; one root; needs; the journal checked', () => {
  const t = fs.readFileSync(SCRIPT, 'utf8');
  assert.match(t, /as_owner env TMPDIR="\$X\/tmp" sh -c 'cd "\$1" && shift && exec sh -s -- "\$@"' sh "\$FROM" --export "\$commit" "\$X\/src" < "\$W\/build\.sh"/);
  assert.match(t, /mv "\$X\/src" "\$C"/);
  assert.doesNotMatch(t, /og archive/, 'QC-j1-r8-14: no archive of its own');
  assert.match(t, /pnpm install --frozen-lockfile --store-dir "\$W\/store" && pnpm build/);
  assert.doesNotMatch(t, /rsync[^\n]*dist/, 'no build outputs taken from TRIAL_FROM');
  assert.match(t, /og\(\) \{ as_owner git --no-replace-objects -C "\$FROM" "\$@"; \}/);
  assert.doesNotMatch(t, /TRIAL_TS/);
  assert.match(t, /^TS=\/srv\/tensorsquare$/m);
  assert.match(t, /s#\^TS_TIMESTAMPS=\.\*#TS_TIMESTAMPS=off#/);
  assert.match(t, /grep -qx 'TS_TIMESTAMPS=off' "\$TS\/config\/\$1\.env" \|\| \{ echo "STOP/);
  assert.ok(t.indexOf('settings_for "$A"') < t.indexOf('check trial.a.installed-healthy'), 'settings before the first install');
  assert.match(t, /check trial\.b\.key-placed needs trial\.b\.installed-healthy/);
  assert.match(t, /check trial\.b\.restore needs trial\.b\.install-no-start/);
  assert.match(t, /\(umask 077 && : > "\$JOURNAL"\) \|\| \{ echo "couldn't make the journal/);
  assert.match(t, /\/var\/lib\/systemd\/timers\)/);
  assert.match(t, /W="\$TS\/cutover\/state\/trial-\$TOK\.work"/);
});

test('QC-j1-r8-16 = o2, -30: every A step after the first needs the one before; every check after the restore needs it; the run and --cleanup share one lock', () => {
  const t = fs.readFileSync(SCRIPT, 'utf8');
  const checks = [...t.matchAll(/^check (\S+)(?: needs (\S+))? /gm)].map((m) => ({ name: m[1], needs: m[2] }));
  const a = checks.filter((c) => c.name.startsWith('trial.a.'));
  assert.equal(a[0].name, 'trial.a.installed-healthy');
  for (let i = 1; i < a.length; i++) assert.equal(a[i].needs, a[i - 1].name, `${a[i].name} needs ${a[i - 1].name}`);
  const r = checks.findIndex((c) => c.name === 'trial.b.restore');
  assert.ok(r > 0 && r < checks.length - 1);
  // QC-j1-r9-20: after the restore, B's checks in a line, each needing the one before (the restore first).
  for (let i = r + 1; i < checks.length; i++) assert.equal(checks[i].needs, checks[i - 1].name, `${checks[i].name} needs ${checks[i - 1].name}`);
  // QC-j1-r9-21: the key copy is a check of its own, and the changed-key step needs it.
  assert.equal(checks.find((c) => c.name === 'trial.a.changed-key-refused').needs, 'trial.a.key-copied');
  assert.match(t, /key_copied\(\) \{ cp -a "\$TS\/keys\/\$A\/offsite\.key" "\$W\/offsite\.key" && cmp -s /);
  assert.equal(checks.find((c) => c.name === 'trial.b.installed-healthy').needs, a[a.length - 1].name, 'B after A (its point)');
  // 30: the run takes its lock before it makes anything; --cleanup takes the same lock before it removes anything.
  assert.match(t, /lock_of\(\) \{ echo "\/run\/lock\/tensorsquare-trial-\$1\.lock"; \}/);
  const cleanup = t.slice(t.indexOf('if [ "${1:-}" = --cleanup ]'), t.indexOf('\nfi\n', t.indexOf('if [ "${1:-}" = --cleanup ]')));
  assert.ok(cleanup.indexOf('flock -n 200') >= 0 && cleanup.indexOf('flock -n 200') < cleanup.indexOf('cleanup_token "$tok"'), 'the lock before the cleanup');
  const runLock = t.indexOf('exec 200> "$(lock_of "$TOK")" && flock -n 200');
  assert.ok(runLock > 0 && runLock < t.indexOf('JOURNAL="$TS/cutover/state/trial-$TOK.journal"'), 'the run locks before its journal');
});

test('QC-j1-r9-16: the trial\u2019s lock is on fd 200, which no script a trial runs opens; a child that re-opens fd 9 keeps it held after the parent is killed', () => {
  const t = fs.readFileSync(SCRIPT, 'utf8');
  assert.doesNotMatch(t, /exec 9[<>]|flock -n 9\b/, 'no fd 9 lock left in the trial');
  for (const f of ['deploy/recovery.sh', 'deploy/promote.sh', 'deploy/install.sh']) {
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, f), 'utf8'), /\b200\s*[<>]|[<>]&\s*200\b|flock[^\n]*\b200\b/, `${f} never opens fd 200`);
  }
  // The mechanism itself: a parent holds fd 200, its child re-opens fd 9 on another lock (as recovery.sh does), the
  // parent is killed: while the child runs, the lock is still held.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'trial-lock-'));
  made.push(base);
  const lock = path.join(base, 'trial.lock');
  const script = `exec 200> "$1"; flock -n 200 || exit 3; ( exec 9> "$2"; flock -n 9; sleep 5 ) < /dev/null > /dev/null 2>&1 & echo $! > "$3"; kill -9 $$`;
  spawnSync('bash', ['-c', script, 'x', lock, path.join(base, 'other.lock'), path.join(base, 'child')], { encoding: 'utf8' });
  const held = spawnSync('bash', ['-c', 'exec 200> "$1"; flock -n 200', 'x', lock], { encoding: 'utf8' });
  assert.notEqual(held.status, 0, 'refused while the child runs');
  spawnSync('bash', ['-c', 'kill "$(cat "$1")" 2>/dev/null; sleep 0.3', 'x', path.join(base, 'child')]);
  assert.equal(spawnSync('bash', ['-c', 'exec 200> "$1"; flock -n 200', 'x', lock], { encoding: 'utf8' }).status, 0, 'free once it ends');
});

test('QC-j1-r10-o2: a SIGTERM waits for the step under way; the run never removes its lock file', () => {
  const t = fs.readFileSync(SCRIPT, 'utf8');
  const lockAt = t.indexOf('exec 200> "$(lock_of "$TOK")" && flock -n 200');
  assert.ok(t.indexOf("trap 'DRILL_FAILED=1; exit 143' INT TERM HUP") > lockAt, 'the signal trap from the lock on');
  const exitTrap = t.slice(t.indexOf("trap 'rc0=$?; journal; cleanup_token"), t.indexOf("' EXIT", t.indexOf("trap 'rc0=$?; journal; cleanup_token")));
  assert.doesNotMatch(exitTrap, /lock_of/, 'the run\u2019s trap leaves the lock file');
  // The mechanism: a parent with the same traps, TERMed while a child step holding fd 200 runs: its sweep waits.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'trial-term-'));
  made.push(base);
  const lock = path.join(base, 'trial.lock');
  const swept = path.join(base, 'swept');
  const script = `exec 200> "$1"; flock -n 200 || exit 3; trap 'exit 143' INT TERM HUP; trap 'date +%s%N > "$2"' EXIT; ( sleep 1.5 ) < /dev/null; true`;
  const p = spawn('bash', ['-c', script, 'x', lock, swept], { stdio: 'ignore' });
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      p.kill('SIGTERM');
      setTimeout(() => {
        try {
          assert.ok(!fs.existsSync(swept), 'no sweep while the step runs');
          assert.notEqual(spawnSync('bash', ['-c', 'exec 200> "$1"; flock -n 200', 'x', lock]).status, 0, 'the lock still held');
        } catch (e) { reject(e); }
      }, 400);
    }, 300);
    p.on('exit', (code, sig) => {
      try {
        assert.ok(fs.existsSync(swept), 'swept once the step ended');
        assert.ok(fs.existsSync(lock), 'the lock file kept');
        resolve();
      } catch (e) { reject(e); }
    });
  });
});

test('QC-j1-r9-14 = o2: the scratch root is watched; made before the first listing and marked as the trial\u2019s; removed only empty', () => {
  const t = fs.readFileSync(SCRIPT, 'utf8');
  assert.match(t, /^SCR="\$TS\/cutover\/state\/scratch"$/m);
  assert.match(t, /"\$TS\/cutover\/state" "\$SCR"/, 'in WATCH');
  // QC-j1-r10-15 = o3: made after the lock and the journal, marked first.
  const madeAt = t.indexOf('install -d -o root -g root -m 0700 "$SCR"');
  assert.ok(madeAt > t.indexOf('(umask 077 && : > "$JOURNAL")') && madeAt > t.indexOf('exec 200> "$(lock_of "$TOK")"'), 'after the lock and the journal');
  assert.ok(t.indexOf('(umask 077 && : > "$(scratch_made "$TOK")") && install -d -o root -g root -m 0700 "$SCR"') > 0, 'marked first');
  assert.match(t, /scratch_gone\(\) \{ if \[ -n "\$1" \]; then rmdir "\$SCR" 2> \/dev\/null \|\| true; fi; \}/, 'rmdir: only when empty');
});
