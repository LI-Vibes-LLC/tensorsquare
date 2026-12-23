// Where a data folder may be (F27), and what the installer may remove (F28). One list of cases, held against the Node
// check (src/backup.ts dataFolderProblem: the service, the cli) and the shell check (install.sh, uninstall.sh and
// bin/tensorsquare share one copy). The shell side needs bash: on Linux it runs; on a Windows desk set TS_BASH to a
// Git Bash bash.exe to run it there too (links are skipped there, as Git Bash copies instead of linking).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as backup from '../src/backup.ts';

const root = path.resolve(import.meta.dirname, '..');
const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8');
const MARK = '# Made by the TensorSquare installer.';

/** Each case, with home /r/home/o and TensorSquare in /r/home/o/.tensorsquare: what exists, and what the check says. */
interface Case {
  data: string;
  why: RegExp | null;
  files?: string[];
  links?: Record<string, string>;
  mine?: string[];
}
const H = '/r/home/o', T = `${H}/.tensorsquare`;
const CASES: Case[] = [
  { data: `${T}/data`, why: null },
  { data: `${H}/mydata`, why: null },
  { data: 'relative/data', why: /only letters/ },
  { data: `${H}/my data`, why: /only letters/ },
  { data: `${H}/a$b`, why: /only letters/ },
  { data: `${H}/it's`, why: /only letters/ },
  { data: `${H}/x#y`, why: /only letters/ },
  { data: `${H}/ok/../x`, why: /only letters/ },
  { data: `${T}/releases/x`, why: /inside TensorSquare's own folder/ },
  { data: `${T}/downloads`, why: /inside TensorSquare's own folder/ },
  { data: `${T}/node`, why: /inside TensorSquare's own folder/ },
  { data: `${T}/app`, why: /inside TensorSquare's own folder/ },
  { data: T, why: /it is TensorSquare's own folder/ },
  { data: H, why: /holds TensorSquare's own folder/ },
  { data: `${H}/.local`, why: /it holds .*\.local\/bin/ },
  { data: `${H}/.config/systemd/user/d`, why: /it is inside .*systemd\/user/ },
  { data: `${H}/sneaky/d`, why: /inside TensorSquare's own folder/, links: { [`${H}/sneaky`]: `${T}/releases` } },
  { data: `${H}/away/d`, why: /inside TensorSquare's own folder/, links: { [`${H}/away`]: `${T}` } },
  { data: `${H}/other/data`, why: /belongs to another TensorSquare/, mine: [`${H}/other/config.env`] },
  { data: `${H}/olddata/backups/x`, why: /belongs to another TensorSquare/, files: [`${H}/olddata/square.db`] },
];

/** The same file system for the Node check, without touching the disk. */
function virtual(c: Case): backup.PlaceIo {
  const files = new Set([...(c.files ?? []), ...(c.mine ?? [])]);
  return {
    readlink: (p) => c.links?.[p] ?? null,
    exists: (p) => files.has(p) || Object.keys(c.links ?? {}).includes(p),
    read: (p) => (c.mine?.includes(p) ? `${MARK}\nTS_PORT=7777\n` : null),
  };
}

test('F27: the Node check says what the shell check says, for every case', () => {
  for (const c of CASES) {
    const got = backup.dataFolderProblem(c.data, T, { home: H, unitDir: `${H}/.config/systemd/user`, io: virtual(c) });
    if (c.why) assert.match(got ?? '(no problem)', c.why, c.data);
    else assert.equal(got, null, c.data);
  }
});

const BASH = process.platform === 'win32' ? process.env.TS_BASH : 'bash';
/** A Windows path as Git Bash names it. */
const posix = (p: string) => (process.platform === 'win32' ? p.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`).split('\\').join('/') : p);

test('F27: the shell check gives the same answers, from the copy the command uses', { skip: !BASH }, () => {
  const fn = (f: string, name: string) => read(f).match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'))?.[0];
  const lib = ['plain_path', 'data_folder_problem'].map((n) => fn('bin/tensorsquare', n)).join('\n');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-places-'));
  try {
    for (const [i, c] of CASES.entries()) {
      if (c.links && process.platform === 'win32') continue;
      const r = path.join(base, String(i));
      const real = (p: string) => path.join(r, ...p.replace(/^\/r\//, '').split('/'));
      for (const f of c.files ?? []) fs.mkdirSync(path.dirname(real(f)), { recursive: true }), fs.writeFileSync(real(f), 'x');
      for (const f of c.mine ?? []) fs.mkdirSync(path.dirname(real(f)), { recursive: true }), fs.writeFileSync(real(f), `${MARK}\n`);
      for (const [from, to] of Object.entries(c.links ?? {})) fs.mkdirSync(real(to), { recursive: true }), fs.mkdirSync(path.dirname(real(from)), { recursive: true }), fs.symlinkSync(real(to), real(from));
      fs.mkdirSync(real(T), { recursive: true });
      // As written, so a . or .. in a case reaches the check (path.join would fold it away).
      const at = (p: string) => (p.startsWith('/r/') ? posix(r) + p.slice(2) : p);
      const script = `MARK='${MARK}'; HOME='${at(H)}'; UNIT_DIR="$HOME/.config/systemd/user"\n${lib}\ndata_folder_problem "$1" "$2"`;
      const out = spawnSync(BASH!, ['-c', script, 'x', at(c.data), at(T)], { encoding: 'utf8' });
      assert.equal(out.status, 0, out.stderr);
      if (c.why) assert.match(out.stdout, c.why, c.data);
      else assert.equal(out.stdout, '', c.data);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('F27: the command keeps one copy of the checks, the same as the installer and uninstaller', () => {
  const fn = (f: string, name: string) => read(f).match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'))?.[0];
  for (const n of ['plain_path', 'data_folder_problem', 'bad_config_line']) {
    assert.ok(fn('install.sh', n), n);
    assert.equal(fn('bin/tensorsquare', n), fn('install.sh', n), n);
  }
});

test('F27: the command refuses such a data folder before start, backup, restore, verify and pair', { skip: !BASH }, () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-cmd-'));
  try {
    const home = path.join(base, 'home'), ts = path.join(home, '.tensorsquare');
    fs.mkdirSync(path.join(ts, 'releases', 'x'), { recursive: true });
    fs.writeFileSync(path.join(ts, 'config.env'), `${MARK}\nTS_DATA=${posix(path.join(ts, 'releases', 'x'))}\n`);
    for (const cmd of ['start', 'backup', 'restore /x.tsbk --yes', 'verify /x.tsbk', 'pair']) {
      const r = spawnSync(BASH!, [posix(path.join(root, 'bin', 'tensorsquare')), ...cmd.split(' ')], { env: { ...process.env, HOME: posix(home), TS_HOME: posix(ts) }, encoding: 'utf8' });
      assert.equal(r.status, 1, cmd);
      assert.match(r.stderr, /cannot be used: it is inside TensorSquare's own folder/, cmd);
    }
    assert.deepEqual(fs.readdirSync(path.join(ts, 'releases', 'x')), [], 'nothing was written there');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('F27: the service entry and the cli refuse it too, before anything is opened', { skip: process.platform === 'win32' }, () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-entry-'));
  try {
    const home = path.join(base, 'home'), ts = path.join(home, '.tensorsquare'), bad = path.join(ts, 'releases', 'x');
    fs.mkdirSync(bad, { recursive: true });
    const env = { ...process.env, HOME: home, TS_HOME: ts, TS_DATA: bad, TS_PORT: '0' };
    const main = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'src', 'main.ts')], { env, encoding: 'utf8', timeout: 20_000 });
    assert.equal(main.status, 1, main.stdout);
    assert.match(main.stderr, /cannot be used/);
    for (const cmd of [['backup'], ['verify', '/x.tsbk'], ['restore', '/x.tsbk']]) {
      const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'bin', 'cli.ts'), ...cmd], { env, encoding: 'utf8' });
      assert.equal(r.status, 1, cmd[0]);
      assert.match(r.stderr, /cannot be used/, cmd[0]);
    }
    assert.deepEqual(fs.readdirSync(bad), [], 'nothing was made there');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('F27: the service entry and the cli call the one check', () => {
  assert.match(read('src/main.ts'), /dataFolderProblem\(dataDir/);
  assert.match(read('bin/cli.ts'), /dataFolderProblem\(dataDir/);
});

// --- F28 ------------------------------------------------------------------------------------------------------------

test('F28: every folder the installer removes goes through the one check for owner data', () => {
  const lines = read('install.sh').split('\n');
  const inside = (name: string) => {
    const a = lines.findIndex((l) => l.startsWith(`${name}() {`));
    const b = lines.findIndex((l, i) => i > a && l === '}');
    return [a, b];
  };
  const allowed = [inside('rm_owned'), inside('rm_named')];
  const bare = lines.map((l, i) => (/\brm -rf\b/.test(l) && !l.trim().startsWith('#') && !allowed.some(([a, b]) => i > a! && i < b!) ? `install.sh:${i + 1}: ${l.trim()}` : '')).filter(Boolean);
  assert.deepEqual(bare, []);
});

test('F28: a working folder or failed copy that holds owner data, or the data folder, is left and named', { skip: !BASH }, () => {
  const fn = (name: string) => read('install.sh').match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'))?.[0];
  const lib = ['holds_data', 'rm_owned'].map(fn).join('\n');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-owned-'));
  try {
    const put = (p: string) => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, 'x'));
    put(path.join(base, 'releases', '.copy.notes1', 'square.db'));
    put(path.join(base, 'runtime', '.unpack.saved', 'keys', 'backup.key'));
    put(path.join(base, 'releases', '.copy.Ab12Cd', 'package.json'));
    fs.mkdirSync(path.join(base, 'releases', '0.2.0-abcdef012345', 'here'), { recursive: true });
    const data = path.join(base, 'releases', '0.2.0-abcdef012345', 'here');
    const script = `warn() { printf 'Note: %s\\n' "$*"; }\nDATA='${posix(data)}'\n${lib}\nfor d in "$@"; do rm_owned "$d" || true; done`;
    const dirs = ['releases/.copy.notes1', 'runtime/.unpack.saved', 'releases/.copy.Ab12Cd', 'releases/0.2.0-abcdef012345'].map((d) => posix(path.join(base, ...d.split('/'))));
    const r = spawnSync(BASH!, ['-c', script, 'x', ...dirs], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.existsSync(path.join(base, 'releases', '.copy.notes1', 'square.db')));
    assert.ok(fs.existsSync(path.join(base, 'runtime', '.unpack.saved', 'keys', 'backup.key')));
    assert.ok(fs.existsSync(data), 'the data folder is never under what is removed');
    assert.ok(!fs.existsSync(path.join(base, 'releases', '.copy.Ab12Cd')), 'an empty working copy goes');
    for (const d of [dirs[0], dirs[1], dirs[3]]) assert.ok(r.stdout.includes(d!), d);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('the installer says of the private address only what the app says about it, and never takes a port or an address that is somebody else’s', { skip: !BASH }, () => {
  const all = fs.readFileSync(path.join(root, 'install.sh'), 'utf8').replace(/\r/g, ''), part = all.slice(all.indexOf('# --- 7. The private address'), all.indexOf('# Someone who came in over SSH')), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'address-')), config = path.join(dir, 'config.env');
  try {
    /** What `cli.ts address` answers (test/square-keeps.test.ts), and the address the app was told before. */
    const run = (about: string[], was = '') => {
      fs.writeFileSync(config, `TS_PORT=7777\n${was && `TS_PUBLIC_ORIGIN=${was}\n`}`);
      const r = spawnSync(BASH!, ['-c', `set -euo pipefail\ntailscale() { :; }; newcli() { printf '%s\\n' ${about.map((a) => `'${a}'`).join(' ')}; }; CONFIG='${posix(config)}' TS_PORT=7777 TAILNET_NAME=""\n${part}\nprintf '%s\\n' "\${ADDRESS_LINES[@]}"`], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return { says: r.stdout, told: /^TS_PUBLIC_ORIGIN=(.*)$/m.exec(fs.readFileSync(config, 'utf8'))?.[1] ?? null };
    };
    const N = 'name=box.example.ts.net', at = 'https://box.example.ts.net';
    const mine = run([N, 'mine=8444', 'is=private', 'free=443'], `${at}:8444`), open = run([N, 'mine=443', 'is=public', 'free=8444']), off = run([N, 'mine=443', 'is=off', 'free=8444'], at);
    assert.deepEqual([/already reach it/.test(mine.says), /stays private/.test(mine.says), mine.told], [true, true, `${at}:8444`]);
    assert.deepEqual([/Everybody on the internet/.test(open.says), /private/.test(open.says), /funnel --https=443 off/.test(open.says)], [true, false, true]);
    assert.ok(/switched off or not signed in/.test(off.says) && !/private/.test(off.says));
    // The port it had leads to another program now: another one is found, and that is written down.
    const taken = run([N, 'free=8445'], `${at}:8444`);
    assert.deepEqual([/serve --bg --https=8445 /.test(taken.says), taken.told], [true, `${at}:8445`]);
    for (const quiet of [[N, 'unread=yes'], ['']]) { const r = run(quiet, `${at}:8444`); assert.deepEqual([/no command is suggested/.test(r.says), /serve --bg/.test(r.says), r.told], [true, false, `${at}:8444`]); }
    for (const own of ['https://square.example.com', 'https://older.example.ts.net']) { const r = run([N, 'mine=443', 'is=private', 'free=8444'], own); assert.deepEqual([/cannot be checked from here/.test(r.says), /serve --|private/.test(r.says), r.told], [true, false, own]); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
