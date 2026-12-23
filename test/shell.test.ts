// The shell scripts can only really be tried on Linux (test/install-container.sh). These look for kinds of mistake in every
// script. The first: an apostrophe inside "${name:-...}" pairs up with the next apostrophe, and bash silently skips what lies between.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const odd = /\$\{[A-Za-z_][A-Za-z0-9_]*:?[-=+?][^}"]*'/;

test('no apostrophe inside a default value in any script', () => {
  assert.ok(odd.test(`say "https://\${NAME:-<this machine's name>}"`), 'the check itself works');
  const files = ['install.sh', 'uninstall.sh', 'bin/tensorsquare', 'bin/recover.sh', 'test/install-container.sh'];
  const found = files.flatMap((f) => fs.readFileSync(path.join(root, f), 'utf8').split('\n').map((l, i) => (odd.test(l) ? `${f}:${i + 1}` : '')).filter(Boolean));
  assert.deepEqual(found, []);
});

const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8');
const lines = (f: string) => read(f).split('\n');

test('the installer works out the data folder once, before anything is written, and nothing later uses the default instead', () => {
  const l = lines('install.sh');
  const sets = l.map((x, i) => (/^\s*DATA=/.test(x) ? i : -1)).filter((i) => i >= 0);
  const first = l.findIndex((x) => x.startsWith('mkdir -p "$TS_HOME"'));
  assert.ok(sets.length > 0 && sets.every((i) => i < first), 'DATA is set only in the checks before the first folder is made');
  const checked = l.findIndex((x) => x.includes('problem="$(data_folder_problem "$DATA" "$TS_HOME")"'));
  assert.ok(checked > Math.max(...sets) && checked < first, 'and checked before that');
  const at = Math.max(...sets);
  const later = l.slice(at + 1).map((x, i) => (/\$TS_HOME\/data\b|TS_DATA="\$DATA" cli/.test(x) && !x.trim().startsWith('#') && !x.includes('[ "$DATA" = "$TS_HOME/data" ]') ? `install.sh:${at + i + 2}` : '')).filter(Boolean);
  assert.deepEqual(later, []);
  for (const f of ['bin/tensorsquare', 'uninstall.sh']) assert.equal(lines(f).filter((x) => x.includes('$TS_HOME/data') && !x.trim().startsWith('#')).length, 1, `${f}: only the one fallback`);
});

test('every start during an upgrade or a journal recovery is one tested condition with the health check', () => {
  const bare = lines('install.sh').map((x, i) => (/\bstart_app\b/.test(x) && !/^start_app\(\)|^start_ok\(\) \{ start_app && wait_ready "\$1" 60; \}|^if \[ "\$rc" != 0 \]; then .*return 1; fi$/.test(x.trim()) ? `install.sh:${i + 1}: ${x.trim()}` : '')).filter(Boolean);
  assert.deepEqual(bare, []);
});

test('ready means this version answers for this data folder: every start names the version it waits for', () => {
  const l = lines('install.sh');
  assert.ok(l.some((x) => /^wait_ready\(\)/.test(x)) && l.some((x) => x.includes('newcli ready "$1" "$TS_PORT"')));
  for (const x of l) if (/\bstart_ok\b/.test(x) && !/^start_ok\(\)/.test(x.trim())) assert.match(x, /start_ok ("\$VERSION"|"\$prev_version"|"\$\(version_of "\$\(readlink "\$TS_HOME\/app"\)"\)")/, x);
  assert.ok(!/wait_healthy|\/healthz'\)/.test(read('install.sh')), 'no check that any copy at all answers on the port');
});

test('everything is written before the one start, and the upgrade journal goes only after the new copy answers', () => {
  const l = lines('install.sh');
  const idx = (re: RegExp, from = 0) => l.findIndex((x, i) => i >= from && re.test(x));
  const starting = idx(/^step "Starting"/);
  assert.ok(idx(/printf '%s\\n' "\$want"; \} > "\$CONFIG.new"/) < starting, 'the address is in config.env before the start');
  assert.ok(idx(/write_unit tensorsquare-backup.timer/) < starting, 'the service files too');
  assert.equal(l.filter((x) => /systemctl --user restart/.test(x)).length, 1, 'one restart, inside start_app');
  assert.ok(/^\s*if \[ "\$SERVICE" = yes \]; then systemctl --user restart tensorsquare.service 9>&-; return \$\?; fi/.test(l[idx(/systemctl --user restart/)]!));
  // How to go back is on the disk before anything stops, and each step of the switch before it is taken.
  const sw = idx(/^switch_to_new\(\)/), at = [/begin_switch \|\|/, /SWITCHING=yes/, /make_idle \|\|/, /cli backup --pin --path/, /recover put "backup=\$backup" step=linking \|\| fail/, /link_to .*link_to .*\|\| fail/, /recover put step=starting \|\| fail/, /if start_ok "\$VERSION" &&/, /^\s*finish_service$/, /SWITCHING=no/, /^\s*recover keep$/].map((re) => idx(re, sw));
  assert.match(l[at[0]!]!, /^\s*begin_switch \|\| \{ .*die /);
  assert.ok(sw > 0 && at.every((x, i) => x > (at[i - 1] ?? sw)), at.join());
  assert.ok(at.at(-1)! < idx(/^}/, sw), 'all of them in the switch');
  const begin = read('install.sh').match(/^begin_switch\(\) \{[\s\S]*?^\}/m)![0];
  assert.ok(/sync -f "\$TS_HOME"/.test(begin) && /"step=stopping" > "\$JOURNAL.tmp" \\\n\s*&& sync "\$JOURNAL.tmp" && mv "\$JOURNAL.tmp" "\$JOURNAL" && sync "\$TS_HOME"/.test(begin), 'flushed before it counts');
});

test('H5: a file to go back to is named by the one who made it, never found by its date', () => {
  for (const f of ['install.sh', 'bin/recover.sh', 'bin/tensorsquare']) for (const [i, x] of lines(f).entries()) if (/\blatest\b/.test(x) && !/^(#|RELEASE_URL=)/.test(x.trim())) assert.match(x, /local latest|if latest="\$\(cli latest|\$\{latest#/, `${f}:${i + 1}: only to say when the last one was made`);
});

test('H6: every way out of a switch that is under way goes back, and the service finishes one that was cut off', () => {
  const t = read('install.sh'), sw = t.match(/^switch_to_new\(\) \{[\s\S]*?^\}/m)![0], open = sw.slice(sw.indexOf('SWITCHING=yes'), sw.indexOf('if start_ok "$VERSION"'));
  assert.ok(/^trap leave EXIT$/m.test(t) && t.indexOf('trap leave EXIT') < t.indexOf('switch_to_new() {') && /trap 'exit 143' TERM HUP/.test(t));
  assert.ok(!/\bdie\b/.test(open), 'from the journal on it ends with fail, which undoes it');
  // On the way out through a trap a bare return gives the status from before the trap, so a good start would read as a bad one.
  const from = lines('install.sh').findIndex((x) => x.startsWith('# --- 9.')), to = lines('install.sh').findIndex((x) => x === 'step "Starting"');
  assert.ok(from > 0 && to > from);
  assert.deepEqual(lines('install.sh').slice(from, to).filter((x) => /\breturn\s*(;|\}|$)/.test(x)), []);
  const unit = t.match(/write_unit tensorsquare\.service <<EOU[\s\S]*?^EOU/m)![0];
  assert.match(unit, /^ExecStartPre=-\/bin\/sh -c "test ! -e \$JOURNAL \|\| exec \$RECOVER before"$/m);
  assert.match(unit, /^ExecStartPost=\/bin\/sh -c "test ! -e \$JOURNAL \|\| exec \$RECOVER after"$/m, 'and when it does not answer the service fails, so it starts again');
  assert.match(unit, /^Restart=on-failure$/m);
  assert.ok(/recover\.sh" before/.test(read('bin/tensorsquare').match(/^run_here\(\) \{[\s\S]*?^\}/m)![0]), 'started by hand as well');
  assert.match(read('uninstall.sh'), /recover\\\.sh/, 'it goes with the rest');
});

test('H7: an upgrade never downloads something in the place of the folder it was given, and knows a whole version when it sees one', () => {
  const t = read('install.sh'), up = t.indexOf('elif [ "$MODE" = upgrade ]; then'), url = t.indexOf('\n  signed_download\n');
  assert.ok(up > 0 && up < url && /^\s*die /m.test(t.slice(up, url).split('\nelse')[0]!));
  assert.match(t, /\[ "\$VERSION" = "\$TS_UPDATE_TO" \] \|\| die/);
  const whole = t.match(/^WHOLE="([^"]+)"$/m)![1]!.split(' ');
  for (const f of whole) assert.ok(fs.statSync(path.join(root, f)).size > 0, f);
  for (const f of ['bin/recover.sh', 'bin/cli.ts', 'src/main.ts', 'install.sh']) assert.ok(whole.includes(f), f);
});

test('H18: one lock, needed and not optional, for everything that changes the version or the data in place', () => {
  assert.match(read('install.sh'), /^for t in .*\bflock\b.*; do$/m);
  assert.match(read('install.sh'), /^flock -n 9 \|\| die/m);
  const cmd = read('bin/tensorsquare');
  for (const f of ['restore', 'upgrade', 'update', 'go_back']) assert.match(cmd.match(new RegExp(`^cmd_${f}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'))![0], /take_lock/, f);
  // What waits for an answer is asked without the lock, and looked at again under it.
  assert.ok(cmd.indexOf('read -r -p "Go back?') < cmd.lastIndexOf('take_lock || exit 1'));
  assert.match(cmd, /\[ "\$\(readlink -f "\$TS_HOME\/app"\)" = "\$APP" \] \|\|/);
  // Whatever is started and stays does not hold it.
  for (const x of lines('install.sh')) if (/systemctl --user (re)?start tensorsquare\.service|src\/main\.ts >>/.test(x)) assert.match(x, /9>&-/, x);
});

test('install.sh and uninstall.sh share one copy of the checks, and the command reads config.env the same way', () => {
  const block = (f: string) => read(f).match(/# --- Checks shared by install.sh and uninstall.sh[\s\S]*?# --- end of the shared checks/)?.[0];
  assert.ok(block('install.sh'));
  assert.equal(block('uninstall.sh'), block('install.sh'));
  const fn = (f: string) => read(f).match(/^bad_config_line\(\) \{[\s\S]*?^\}/m)?.[0];
  assert.ok(fn('bin/tensorsquare'));
  assert.equal(fn('bin/tensorsquare'), fn('install.sh'));
  assert.ok(lines('bin/tensorsquare').findIndex((x) => x.includes('bad_config_line "$TS_HOME/config.env"')) < lines('bin/tensorsquare').findIndex((x) => x.includes('. "$TS_HOME/config.env"')), 'checked before it is read');
  assert.ok(!/\. "\$TS_HOME\/config.env"|\. "\$CONFIG"/.test(read('uninstall.sh')), 'the uninstaller reads it, never runs it');
});

test('the uninstaller knows every kind of file the app keeps, by its exact name', () => {
  const types = [...read('src/square/files.ts').matchAll(/ext: '([a-z0-9]+)'/g)].map((m) => m[1]);
  const listed = read('uninstall.sh').match(/^FILE_ID='f_\[A-Za-z0-9_-\]\{12\}\\\.\(([a-z0-9|]+)\)'$/m)?.[1]?.split('|');
  assert.ok(listed, 'FILE_ID names 12-character ids and the types');
  assert.deepEqual([...new Set(listed)].sort(), [...new Set(types)].sort());
  assert.match(read('src/core/util.ts'), /randomBytes\(9\)\.toString\('base64url'\)/, '9 bytes are 12 characters');
});

test('every service file names the installation it belongs to', () => {
  assert.equal(lines('install.sh').filter((x) => x === '# Installation: $TS_HOME').length, 4);
});

test('no port is suggested before one is known to be free', () => {
  assert.ok(!/HTTPS_PORT=(443|8444)\b/.test(read('install.sh')));
});

test('"Stopped." is said only after checking that nothing answers any more', () => {
  for (const f of ['bin/tensorsquare']) for (const x of lines(f)) if (x.includes('"Stopped."')) assert.match(x, /if stop_all/, x);
});

test('nothing tells the owner to delete a whole folder, and the uninstaller never deletes the data folder whole', () => {
  const advice = /rm -rf\s+\\?"?(\$TS_HOME|\$DATA|~\/\.tensorsquare)\\?"?(\/data)?(?![\w\/."-])/;
  assert.ok(advice.test('If you already uninstalled: `rm -rf ~/.tensorsquare`.') && !advice.test('rm -rf "$TS_HOME/app"') && !advice.test('rm -rf "$TS_HOME"/releases/.copy.*') && advice.test('rm -rf "$TS_HOME"') && advice.test('To delete them as well: rm -rf \\"$TS_HOME\\""'), 'the check itself works');
  for (const f of ['uninstall.sh', 'install.sh', 'bin/tensorsquare', 'README.md', ...fs.readdirSync(path.join(root, 'docs')).filter((d) => d.endsWith('.md')).map((d) => `docs/${d}`)]) {
    lines(f).forEach((x, i) => assert.ok(!advice.test(x), `${f}:${i + 1}: ${x}`));
  }
  for (const x of lines('uninstall.sh')) if (/rm -rf/.test(x)) assert.ok(!/\$\{?DATA\b/.test(x), x);
});

test('uninstall --delete-data deletes only what TensorSquare made, keeps folders that hold anything else, and lists it', { skip: process.platform === 'win32' }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-uninstall-')), ts = path.join(home, '.tensorsquare'), data = path.join(home, 'mydata');
  try {
    const put = (p: string, body = 'x') => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, body);
    };
    put(path.join(ts, 'config.env'), `TS_DATA=${data}\n`);
    put(path.join(ts, 'releases', '0.2.0-abcdef012345', 'uninstall.sh'), read('uninstall.sh'));
    fs.symlinkSync('releases/0.2.0-abcdef012345', path.join(ts, 'app'));
    // Named like a release, but holding a database: someone's data, so it stays whatever its name.
    put(path.join(ts, 'releases', '0.1.0-0123456789ab', 'data', 'square.db'));
    for (const f of ['square.db', 'square.db-wal', 'erased.list', 'files/f_abcdefABCDEF.webm', 'keys/backup.key', 'keys/secrets.json', 'backups/square-20261222T055700123Z.tsbk', 'backups/erased.list', 'before-restore/square.db', 'before-restore/files/f_zzzzzzzzzzzz.mp4']) put(path.join(data, f));
    // The key of its connector for the agents, and what that kept for a time without a connection.
    const kept = `keys/t3-memory-m1-offline`, words = `project-${'0a'.repeat(12)}.json`;
    for (const f of ['keys/t3-memory-m1.json', `${kept}/made-by-tensorbank.json`, `${kept}/${words}`, `${kept}/task-${'1b'.repeat(12)}.json`]) put(path.join(data, f));
    const mine = [`keys/t3-memory-notes-offline/${words}`, 'my-notes.txt', 'backups/todo.txt', 'keys/my-ssh-key', 'files/mine/x', 'files/f_notes.txt', 'files/f_abc.png', 'files/f_abcdefABCDEF.webm.bak'];
    for (const f of mine) put(path.join(data, f), 'mine');
    const unit = path.join(home, 'cfg', 'systemd', 'user', 'tensorsquare.service');
    put(unit, `# Made by the TensorSquare installer.\n# Installation: ${ts}\n`);
    // Another copy's, and one made before units named their installation (it goes with the service beside it).
    const other = path.join(home, 'cfg', 'systemd', 'user', 'tensorsquare-backup.service');
    put(other, '# Made by the TensorSquare installer.\n# Installation: /home/someone/.tensorsquare\nEnvironment=TS_HOME=/home/someone/.tensorsquare\n');
    const timer = path.join(home, 'cfg', 'systemd', 'user', 'tensorsquare-backup.timer');
    put(timer, '# Made by the TensorSquare installer.\n[Timer]\n');
    // A service manager that cannot be reached, so this never touches the real one of whoever runs the tests.
    put(path.join(home, 'bin', 'systemctl'), '#!/bin/sh\nexit 1\n');
    fs.chmodSync(path.join(home, 'bin', 'systemctl'), 0o755);
    const r = spawnSync('bash', [path.join(root, 'uninstall.sh'), '--delete-data', '--yes'], { env: { PATH: `${path.join(home, 'bin')}:/usr/bin:/bin`, HOME: home, TS_HOME: ts, XDG_CONFIG_HOME: path.join(home, 'cfg') }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const left = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? left(path.join(d, e.name)).map((x) => `${e.name}/${x}`) : [e.name]));
    assert.deepEqual(left(data).sort(), mine.sort());
    assert.ok(fs.existsSync(path.join(ts, 'releases', '0.1.0-0123456789ab', 'data', 'square.db')), 'a folder holding a database stays');
    assert.deepEqual(fs.readdirSync(ts).sort(), ['releases']);
    assert.deepEqual(fs.readdirSync(path.join(ts, 'releases')), ['0.1.0-0123456789ab']);
    assert.ok(fs.existsSync(other) && fs.existsSync(timer), 'another copy\'s service files stay');
    assert.match(r.stdout, /belongs to the TensorSquare in \/home\/someone\/\.tensorsquare/);
    assert.ok(!fs.existsSync(unit), 'a marked unit file goes even with no service manager to tell');
    assert.match(r.stdout, /could not be reached/);
    assert.match(r.stdout, /nothing could be taken out of T3 Code, Claude Code and Codex[\s\S]*tensorbank\.mjs/, 'without Node it says where to look');
    assert.match(r.stdout, /Left in place/);
    for (const f of mine) assert.ok(r.stdout.includes(path.join(data, f)), f);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the uninstaller refuses a data folder that is, holds or lies inside what it manages, and removes nothing', { skip: process.platform === 'win32' }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-uninstall-')), ts = path.join(home, '.tensorsquare');
  try {
    const put = (p: string, body = 'x') => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, body);
    };
    put(path.join(home, 'bin', 'systemctl'), '#!/bin/sh\nexit 1\n');
    fs.chmodSync(path.join(home, 'bin', 'systemctl'), 0o755);
    put(path.join(ts, 'releases', '0.2.0-abcdef012345', 'x'));
    const run = () => spawnSync('bash', [path.join(root, 'uninstall.sh'), '--delete-data', '--yes'], { env: { PATH: `${path.join(home, 'bin')}:/usr/bin:/bin`, HOME: home, TS_HOME: ts, XDG_CONFIG_HOME: path.join(home, 'cfg') }, encoding: 'utf8' });
    for (const [data, why] of [[path.join(ts, 'releases', 'd'), /inside TensorSquare's own folder/], [ts, /own folder/], [home, /holds TensorSquare's own folder/], [path.join(ts, 'downloads'), /inside TensorSquare's own folder/], [path.join(home, 'my data'), /not in a form/], [`${home}/ok/../x`, /only letters/]] as const) {
      put(path.join(ts, 'config.env'), `TS_DATA=${data}\n`);
      const r = run();
      assert.equal(r.status, 1, data);
      assert.match(r.stderr, why, data);
      assert.match(r.stderr, /Nothing was removed/);
      assert.ok(fs.existsSync(path.join(ts, 'releases', '0.2.0-abcdef012345', 'x')));
    }
    put(path.join(ts, 'config.env'), 'TS_DATA=$(touch /tmp/x)\n');
    const r = run();
    assert.equal(r.status, 1);
    assert.match(r.stderr, /line 1: TS_DATA=\$\(touch/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
