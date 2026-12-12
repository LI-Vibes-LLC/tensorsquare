// A2: the image's supervisor and its key rule, without a container (node --test deploy/container/test/supervisor.test.mjs).
// Run as an ordinary user: that user stands in for root, tsq and tsb (the drill checks the real owners in a container).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkBeforeFirstStart, checkComplete, checkFolders, DATABASES, holdsData, keyCheckOf, KEYS, layout, makeKeys, prepareFolders, volumeState, writeRecord } from '../keys.mjs';
import { askAnswerPath, askOutcome, askWants, BLOCKED_VERBS, cliMarkerProblem, environments, volumeProbe, publicPort, publicUrl, recoveryMinutes, recoveryNowArgs, releaseCommit, releaseOf, SECRET_VERBS, SettingError, versionText, VOLUME_RELEASE, writeVolumeRelease } from '../supervisor.mjs';

// QC-j1-r2-25: the interval between points, as the supervisor keeps it, is passed to the Square for its card.
test('recoveryMinutes: 5 to 1440, else 30; the Square is told the interval in force, never a host setting of its own', () => {
  assert.equal(recoveryMinutes({}), 30);
  assert.equal(recoveryMinutes({ TS_RECOVERY_MINUTES: '60' }), 60);
  for (const bad of ['4', '1441', 'x', '', '30.5']) assert.equal(recoveryMinutes({ TS_RECOVERY_MINUTES: bad }), 30, bad);
  const host = { TS_PUBLIC_URL: 'https://square.example.org' };
  assert.equal(environments({ ...host, TS_RECOVERY_MINUTES: '60' }, layout('/data'), '/dev/shm/r').square.TS_RECOVERY_EVERY, '60');
  assert.equal(environments({ ...host, TS_RECOVERY_EVERY: '5' }, layout('/data'), '/dev/shm/r').square.TS_RECOVERY_EVERY, '30');
});

// Consult 2 J1: /app/RELEASE is what build.sh wrote into the build folder: the commit, then the image's name.
test('releaseOf: the commit (a full id, else unknown) and the image name (else unnamed), from RELEASE', () => {
  const c = '0123456789abcdef0123456789abcdef01234567';
  assert.deepEqual(releaseOf(`${c}\nlocalhost/tensorsquare:${c}\n`), { commit: c, image: `localhost/tensorsquare:${c}` });
  assert.deepEqual(releaseOf(`${c}\nrailway\n`), { commit: c, image: 'railway' });
  assert.deepEqual(releaseOf('unknown\nunnamed\n'), { commit: 'unknown', image: 'unnamed' });
  assert.deepEqual(releaseOf(`${c}\n`), { commit: c, image: 'unnamed' });
  assert.deepEqual(releaseOf(`${c}\nBad Name; rm -rf /\n`), { commit: c, image: 'unnamed' });
  for (const bad of ['', 'main\nx', null, undefined]) assert.equal(releaseOf(bad).commit, 'unknown', String(bad));
});

// I3 (QC-j1-r1-3): an ask's file says what it wants ('pin' or nothing); anything else, or a read that failed, is
// unreadable, and an unreadable ask fails. `recovery:now --pin` exits 0 only on a point reported pinned.
test('askWants: pin, ordinary, or unreadable (null)', () => {
  assert.equal(askWants('pin'), true);
  assert.equal(askWants(''), false);
  for (const bad of ['pi', 'pin\n', 'PIN', 'x', null, undefined]) assert.equal(askWants(bad), null, String(bad));
});

// QC-j1-r2-11: each ask's answer is kept in a file of its own, named by its id, until its caller reads it: a later
// point never replaces an earlier ask's answer.
test('askAnswerPath: one answer file per ask id; anything but an ask id names none', () => {
  const id = '0123456789abcdef';
  assert.equal(askAnswerPath(id), `/dev/shm/tensorsquare-answer.${id}.json`);
  assert.notEqual(askAnswerPath(id), askAnswerPath('fedcba9876543210'));
  for (const bad of ['', '0123456789abcde', '0123456789abcdefa', '../../etc/x', '0123456789ABCDEF', null]) assert.equal(askAnswerPath(bad), null, String(bad));
});

test('askOutcome: --pin succeeds only on a pinned point; an unreadable ask or a failed point fails', () => {
  const id = 'a'.repeat(16);
  const r = (o) => ({ seq: 2, asks: [id], ok: true, point: '20261120T000000Z', pinned: false, unreadable: [], ...o });
  assert.equal(askOutcome(r({}), id, false).code, 0);
  assert.match(askOutcome(r({}), id, false).text, /20261120T000000Z\.tar\.gpg/);
  assert.equal(askOutcome(r({ pinned: true }), id, true).code, 0);
  assert.match(askOutcome(r({ pinned: true }), id, true).text, /20261120T000000Z\.pinned\.tar\.gpg/);
  assert.equal(askOutcome(r({ pinned: false }), id, true).code, 1, 'made but not pinned: --pin fails');
  assert.match(askOutcome(r({ pinned: false }), id, true).text, /not pinned/);
  assert.equal(askOutcome(r({ unreadable: [id] }), id, false).code, 1);
  assert.equal(askOutcome(r({ unreadable: [id], pinned: true }), id, true).code, 1);
  assert.equal(askOutcome(r({ ok: false, point: null, reason: 'x' }), id, false).code, 1);
});

// I2: one release identity. The image's commit is what its build wrote (/app/RELEASE): a full commit id, else unknown.
test('releaseCommit: a full commit id from the build, else unknown', () => {
  const c = '0123456789abcdef0123456789abcdef01234567';
  assert.equal(releaseCommit(`${c}\n`), c);
  assert.equal(releaseCommit(c.toUpperCase()), c);
  for (const bad of ['', 'unknown', c.slice(0, 7), `${c}0`, `${c}\n${c}`, 'main', undefined, null]) assert.equal(releaseCommit(bad), 'unknown', String(bad));
});

test('tensorsquare version prints the commit and the image, in the form preflight.sh --running reads', () => {
  const c = '0123456789abcdef0123456789abcdef01234567';
  assert.equal(versionText(c, 'localhost/tensorsquare:x'), `commit ${c}\nimage localhost/tensorsquare:x\n`);
  assert.equal(versionText('unknown', undefined), 'commit unknown\nimage unnamed\n');
  assert.ok(!BLOCKED_VERBS.has('version') && !SECRET_VERBS.has('version'));
});

const me = { uid: process.getuid(), gid: process.getgid() };
const OWNERS = { root: { ...me, name: 'root' }, square: { ...me, name: 'tsq' }, bank: { ...me, name: 'tsb' }, recovery: { ...me, name: 'root (group tsq)' } };
const volume = () => {
  const l = layout(fs.mkdtempSync(path.join(os.tmpdir(), 'ts-a2-volume-')));
  assert.deepEqual(prepareFolders(l, OWNERS), []);
  return l;
};
const at = (l, f) => path.join(l.root, f);
/** A stand-in database: an SQLite header whose schema cookie (bytes 40-43) says tables exist. */
const dbFile = (cookie = 1) => {
  const b = Buffer.alloc(4096);
  b.write('SQLite format 3\0', 0, 'latin1');
  b.writeUInt32BE(cookie, 40);
  return b;
};
/** A first start as the supervisor does it, with stand-in databases. */
const firstStart = (l) => {
  makeKeys(l, OWNERS);
  for (const d of DATABASES) fs.writeFileSync(at(l, d.file), dbFile());
  writeRecord(l, OWNERS);
};

test('an empty volume: keys made (all eight, 0400), databases, then the record; the volume is then complete', () => {
  const l = volume();
  assert.equal(volumeState(l), 'empty');
  assert.deepEqual(makeKeys(l, OWNERS), KEYS.map((k) => k.file));
  for (const k of KEYS) assert.equal(fs.statSync(at(l, k.file)).mode & 0o7777, 0o400, k.file);
  assert.match(fs.readFileSync(at(l, 'keys/bank.key'), 'utf8').trim(), /^[A-Za-z0-9_-]{43}$/);
  assert.match(fs.readFileSync(at(l, 'square/secrets/square-identity.pem'), 'utf8'), /^-----BEGIN PRIVATE KEY-----/);
  assert.equal(volumeState(l), 'empty', 'keys alone: still a first start');
  for (const d of DATABASES) fs.writeFileSync(at(l, d.file), dbFile());
  writeRecord(l, OWNERS);
  assert.equal(volumeState(l), 'complete');
  assert.deepEqual(checkComplete(l, OWNERS), []);
  assert.equal(fs.statSync(l.root).mode & 0o7777, 0o711);
});

test('a first start interrupted before its record and before any database: done again from scratch', () => {
  const l = volume();
  makeKeys(l, OWNERS);
  const old = fs.readFileSync(at(l, 'keys/vault.key'), 'utf8');
  fs.writeFileSync(at(l, 'keys/connectors.key.0123456789ab.tmp'), 'partial');
  assert.equal(volumeState(l), 'empty');
  makeKeys(l, OWNERS);
  assert.notEqual(fs.readFileSync(at(l, 'keys/vault.key'), 'utf8'), old);
  assert.deepEqual(fs.readdirSync(l.keys).sort(), ['bank-backup.key', 'bank.key', 'connectors.key', 'recovery.key', 'vault.key']);
});

test('no record and anything else on the volume: used, refused (a database, a backup, a stray file, a manifest leftover)', () => {
  for (const f of ['square/data/square.db', 'square/data/backups/b1.tar', 'bank/data/tensorbank.db', 'bank/models/m.onnx', 'stray.txt', 'keys/manifest.json.0123456789ab.tmp', 'keys/other.key']) {
    const l = volume();
    makeKeys(l, OWNERS);
    fs.mkdirSync(path.dirname(at(l, f)), { recursive: true });
    fs.writeFileSync(at(l, f), 'x');
    assert.equal(volumeState(l), 'used', f);
  }
  const e = volume();
  fs.mkdirSync(at(e, 'square/data/backups'), { recursive: true });
  assert.equal(holdsData(e), false, 'empty folders are not data');
});

test('a completed volume: a key or a database missing, a link, or the wrong mode is named', () => {
  const cases = [
    ['keys/vault.key', (f) => fs.rmSync(f), /keys\/vault\.key: missing/],
    ['square/secrets/seal.key', (f) => fs.rmSync(f), /square\/secrets\/seal\.key: missing/],
    ['square/data/square.db', (f) => fs.rmSync(f), /square\/data\/square\.db: missing/],
    ['bank/data/tensorbank.db', (f) => fs.rmSync(f), /bank\/data\/tensorbank\.db: missing/],
    ['square/data/history.db', (f) => fs.truncateSync(f, 0), /square\/data\/history\.db: not a database this Square made/],
    ['bank/data/tensorbank.db', (f) => fs.writeFileSync(f, dbFile(0)), /bank\/data\/tensorbank\.db: not a database this Square made/],
    ['square/data/square.db', (f) => fs.writeFileSync(f, 'not sqlite'), /square\/data\/square\.db: not a database this Square made/],
    ['keys/bank.key', (f) => fs.chmodSync(f, 0o644), /keys\/bank\.key: must be root's, mode 0400/],
    ['keys/connectors.key', (f) => {
      fs.renameSync(f, `${f}.real`);
      fs.symlinkSync(`${f}.real`, f);
    }, /keys\/connectors\.key: not a plain file/],
    ['keys/manifest.json', (f) => fs.chmodSync(f, 0o600), /keys\/manifest\.json: must be/],
  ];
  for (const [file, change, re] of cases) {
    const l = volume();
    firstStart(l);
    change(at(l, file));
    const problems = checkComplete(l, OWNERS);
    assert.ok(problems.some((p) => re.test(p)), `${file}: ${problems}`);
  }
});

test('folders: a link anywhere on the path, or a wrong mode, is named on every check; nothing is made through a link', () => {
  for (const which of ['keys', 'square', 'square/secrets', 'bank/data']) {
    const l = layout(fs.mkdtempSync(path.join(os.tmpdir(), 'ts-a2-volume-')));
    const target = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-a2-elsewhere-'));
    fs.mkdirSync(path.dirname(at(l, which)), { recursive: true });
    fs.symlinkSync(target, at(l, which));
    assert.ok(prepareFolders(l, OWNERS).some((p) => p.startsWith(which) && /not a folder/.test(p)), which);
    assert.deepEqual(fs.readdirSync(target), [], `${which}: nothing written through the link`);
  }
  const l = volume();
  fs.chmodSync(l.square.secrets, 0o755);
  assert.deepEqual(checkFolders(l, OWNERS), ["square/secrets: must be tsq's, mode 0700"]);
  // Custody's own folders are checked too, never made again on a completed volume (QC-a2-verify-2).
  for (const sub of ['square/custody/segments', 'square/custody/checkpoints']) {
    const c = volume();
    firstStart(c);
    fs.rmSync(at(c, sub), { recursive: true });
    assert.deepEqual(checkFolders(c, OWNERS), [`${sub}: not a folder`]);
    assert.equal(fs.existsSync(at(c, sub)), false);
  }
});

test('a keys-only volume: everything there is checked before the first change; a wrong entry stops it with nothing changed (QC-a2-verify-13)', () => {
  const fresh = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-a2-volume-'));
    fs.chmodSync(root, 0o755);
    return layout(root);
  };
  // A folder where a key belongs, and something that isn't a key in a key folder.
  for (const [where, make] of [
    ['keys', (l) => fs.mkdirSync(at(l, 'keys/vault.key'), { recursive: true })],
    ['square/secrets', (l) => fs.mkdirSync(at(l, 'square/secrets/seal.key/inner'), { recursive: true })],
  ]) {
    const l = fresh();
    fs.mkdirSync(l.keys, { mode: 0o700 });
    fs.writeFileSync(at(l, 'keys/bank.key'), 'kept');
    make(l);
    assert.equal(volumeState(l), 'empty', where);
    assert.deepEqual(checkBeforeFirstStart(l, OWNERS), [`${where}: holds something other than its keys`]);
    assert.equal(fs.statSync(l.root).mode & 0o7777, 0o755, 'the root is untouched');
    assert.equal(fs.readFileSync(at(l, 'keys/bank.key'), 'utf8'), 'kept', 'no key removed');
  }
  // Its own leftovers only (keys and their temporary files) are removed and made again.
  const l = fresh();
  assert.deepEqual(checkBeforeFirstStart(l, OWNERS), []);
  assert.deepEqual(prepareFolders(l, OWNERS), []);
  fs.writeFileSync(at(l, 'keys/vault.key.0123456789ab.tmp'), 'partial');
  assert.deepEqual(checkBeforeFirstStart(l, OWNERS), []);
  makeKeys(l, OWNERS);
  assert.deepEqual(fs.readdirSync(l.keys).sort(), ['bank-backup.key', 'bank.key', 'connectors.key', 'recovery.key', 'vault.key']);
});

test('no message names a file found on the volume or carries a key', () => {
  const l = volume();
  firstStart(l);
  fs.rmSync(at(l, 'keys/vault.key'));
  fs.writeFileSync(at(l, 'square/data/owner-private-name.txt'), 'x');
  const problems = checkComplete(l, OWNERS).join(' ');
  assert.ok(!problems.includes('owner-private-name'));
});

test('environments: from scratch, the allow-list only, empty values as unset, container mode set for both products', () => {
  const host = {
    TS_PUBLIC_URL: 'https://square.example.org',
    PORT: '8080',
    TS_HANDLE: 'river',
    TS_HALL: '',
    TS_PLAN_AUTH_URL: 'https://auth.example.org',
    TB_VECTORS: 'on',
    TS_DATA_DIR: '/elsewhere',
    TS_KEYS: '',
    TB_KEYS: '',
    CREDENTIALS_DIRECTORY: '/run/other',
    SOME_TOKEN: 'secret',
    NODE_OPTIONS: '--require /tmp/x.js',
  };
  const e = environments(host, layout('/data'), '/dev/shm/tensorsquare-run');
  assert.equal(e.square.TS_DATA_DIR, '/data/square/data');
  assert.equal(e.square.TS_KEYS, 'prepared');
  assert.equal(e.bank.TB_KEYS, 'prepared');
  assert.equal(e.bank.TB_SQUARE_MODE, '1');
  assert.equal(e.square.TS_DATABASES, 'existing', 'after the first start, databases are opened, never created');
  assert.equal(e.bank.TB_DATABASES, 'existing');
  assert.equal(e.squareInit.TS_DATABASES, undefined, "only the first start's own steps may create them");
  assert.equal(e.bankInit.TB_DATABASES, undefined);
  assert.equal(e.squareInit.TS_KEYS, 'prepared', 'and even they make no key');
  assert.equal(e.square.TS_HANDLE, 'river');
  assert.equal(e.square.TS_HALL, 'on', 'the image includes the Hall (A4, H5); an empty value leaves the default');
  assert.equal(e.square.TS_CUSTODY, 'host', 'custody as it is on a host: stored on this host (B4), never "development" (J1)');
  assert.equal(environments({ ...host, TS_CUSTODY: 'witnessed' }, layout('/data'), '/dev/shm/r').square.TS_CUSTODY, 'host', 'not a host setting');
  assert.equal(environments({ ...host, TS_HALL: 'off' }, layout('/data'), '/dev/shm/r').square.TS_HALL, 'off', "the host's off removes it");
  assert.equal(environments({ ...host, TS_CLIENT_IP_HEADER: 'x-real-ip' }, layout('/data'), '/dev/shm/r').square.TS_CLIENT_IP_HEADER, 'x-real-ip', 'passed through (A4, H2)');
  // I4: the list, not a prefix: the intake limits pass; the plan's addresses (only tests change them) never do.
  const i4 = environments({ ...host, TS_INTAKE_PER_DAY: '10', TS_INTAKE_OTHER: 'x' }, layout('/data'), '/dev/shm/r');
  assert.equal(i4.square.TS_INTAKE_PER_DAY, '10');
  assert.equal(i4.square.TS_INTAKE_OTHER, undefined);
  assert.equal(e.square.TS_PLAN_AUTH_URL, undefined, 'a host setting never redirects the plan sign-in');
  assert.equal(e.square.CREDENTIALS_DIRECTORY, '/dev/shm/tensorsquare-run/square');
  assert.equal(e.bank.TB_SQUARE_KEY_FILE, '/dev/shm/tensorsquare-run/bank/square-key');
  for (const env of [e.square, e.worker, e.bank, e.cli, e.bankCli]) {
    assert.equal(env.SOME_TOKEN, undefined);
    for (const k of Object.keys(env)) assert.ok(!k.startsWith('NODE_') || k === 'NODE_ENV', k);
  }
});

test('J1: recovery:now takes --pin (a point kept until the next pin) and nothing else', () => {
  assert.deepEqual(recoveryNowArgs([]), { pin: false });
  assert.deepEqual(recoveryNowArgs(['--pin']), { pin: true });
  for (const bad of [['--pin', '--pin'], ['pin'], ['--Pin'], ['--keep'], ['--pin=1'], ['x']]) assert.equal(recoveryNowArgs(bad), null, bad.join(' '));
});

test('the address and the port: https (or loopback http), an origin, a usable port; never echoed back', () => {
  assert.equal(publicUrl({ TS_PUBLIC_URL: 'https://Square.Example.org/' }), 'https://square.example.org');
  assert.equal(publicUrl({ TS_PUBLIC_URL: 'https://[2001:db8::1]:8443' }), 'https://[2001:db8::1]:8443', 'bracketed IPv6 (QC-a2-verify-20)');
  assert.equal(publicUrl({ TS_PUBLIC_URL: 'http://[::1]:8080' }), 'http://[::1]:8080', 'the IPv6 loopback over http');
  for (const [v, re] of [
    ['https://secret.example:99999', /origin only/], // passes the text check, refused by the parser: never echoed (verify-5)
    ['https://[secret]', /origin only/],
    ['http://[2001:db8::1]', /must use https/],
    [undefined, /must be set/],
    ['not a url sk-proj-abcdefghijklmnop', /origin only/],
    ['http://square.example.org', /must use https/],
    ['https://u:pw-secret@square.example.org', /origin only/],
    ['https://square.example.org/app', /origin only/],
    ['https://square.example.org/?', /origin only/],
    ['https://square.example.org/#', /origin only/],
    ['https://square.example.org/./', /origin only/],
  ]) {
    assert.throws(() => publicUrl({ TS_PUBLIC_URL: v }), (err) => err instanceof SettingError && re.test(err.message) && !(v && err.message.includes(v)) && !err.message.includes('secret'));
  }
  // Fly (A4, H3): unset means the app's own address; set always wins; anywhere else unset is refused.
  assert.equal(publicUrl({ FLY_APP_NAME: 'my-square-42' }), 'https://my-square-42.fly.dev');
  assert.equal(publicUrl({ TS_PUBLIC_URL: 'https://square.example.org', FLY_APP_NAME: 'my-square-42' }), 'https://square.example.org');
  assert.equal(publicUrl({ TS_PUBLIC_URL: '', FLY_APP_NAME: 'a' }), 'https://a.fly.dev');
  for (const v of ['My-Square', 'x.evil.example', '-lead', 'trail-', 'a b', 'a/b', 'é', 'a'.repeat(64), 'secret-x@y']) {
    assert.throws(() => publicUrl({ FLY_APP_NAME: v }), (err) => err instanceof SettingError && /FLY_APP_NAME is not an app name/.test(err.message) && !err.message.includes(v), v);
  }
  assert.throws(() => publicUrl({ RAILWAY_PUBLIC_DOMAIN: 'x.up.railway.app' }), /must be set/, "Railway's domain is never taken on its own: the template names it");
  assert.equal(publicPort({ PORT: '3000', TS_PORT: '9000' }), 3000);
  assert.equal(publicPort({ PORT: '', TS_PORT: '7720' }), 7720);
  for (const p of ['0', '80', '1023', '70000', '7421', '7422', '6000', '10080', 'abc']) assert.throws(() => publicPort({ PORT: p }), SettingError, p);
});

test('a completed volume: each key in its proper form and length; a malformed one is named, never its contents (QC-a2-rc2-4)', () => {
  const bad = {
    'keys/vault.key': '',
    'keys/bank.key': 'c2hvcnQ\n',
    'keys/connectors.key': 'not base64 at all SECRET',
    'square/secrets/seal.key': 'QUJD',
    'square/secrets/square-identity.pem': '-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----\n',
    'square/secrets/history-keys.json': '{"v":1,"key_id":"hk_0123456789abcdef","payload_key":"QUJD","mac_key":"SECRET","signing_key_pem":"x"}',
  };
  // Right length, wrong form (QC-a2-verify-14): non-canonical pad bits, and a history field wrapped in an array.
  const key = Buffer.alloc(32, 7).toString('base64');
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const padded = `${key.slice(0, 42)}${A[A.indexOf(key[42]) ^ 1]}=`; // the lowest bit of the last character is padding
  const bad2 = { 'keys/connectors.key': `${padded}\n` };
  for (const [file, body] of Object.entries(bad)) {
    const l = volume();
    firstStart(l);
    fs.chmodSync(at(l, file), 0o600);
    fs.writeFileSync(at(l, file), body);
    fs.chmodSync(at(l, file), 0o400);
    const problems = checkComplete(l, OWNERS);
    assert.ok(problems.includes(`${file}: not a valid key of its kind`), `${file}: ${problems}`);
    assert.ok(!problems.join(' ').includes('SECRET'));
  }
  for (const [file, body] of Object.entries(bad2)) {
    const l = volume();
    firstStart(l);
    fs.chmodSync(at(l, file), 0o600);
    fs.writeFileSync(at(l, file), body);
    fs.chmodSync(at(l, file), 0o400);
    assert.ok(checkComplete(l, OWNERS).includes(`${file}: not a valid key of its kind`), file);
  }
  const l = volume();
  firstStart(l);
  const hk = at(l, 'square/secrets/history-keys.json');
  const good = JSON.parse(fs.readFileSync(hk, 'utf8'));
  for (const change of [{ payload_key: [good.payload_key] }, { key_id: [good.key_id] }, { signing_key_pem: [good.signing_key_pem] }]) {
    fs.chmodSync(hk, 0o600);
    fs.writeFileSync(hk, JSON.stringify({ ...good, ...change }));
    fs.chmodSync(hk, 0o400);
    assert.ok(checkComplete(l, OWNERS).includes('square/secrets/history-keys.json: not a valid key of its kind'), Object.keys(change)[0]);
  }
});

test('CLI verbs: every one that prints a secret is listed (never the container command); worker passes are blocked', () => {
  const cli = fs.readFileSync(new URL('../../../apps/square-server/src/cli.ts', import.meta.url), 'utf8');
  const blocks = [...cli.matchAll(/case '([a-z:]+)': \{[\s\S]*?(?=case '|default:)/g)];
  const printing = blocks.filter((m) => /link\.url|out\.key|otpauthUri|\$\{secret\}/.test(m[0])).map((m) => m[1]);
  assert.deepEqual(printing.sort(), [...SECRET_VERBS].sort());
  const worker = blocks.filter((m) => /new Worker|\.tick\(|startFableFixture|restoreSquare|restore\(/.test(m[0])).map((m) => m[1]);
  for (const v of worker) assert.ok(BLOCKED_VERBS.has(v), v);
});

test("the supervisor's loop only supervises once the Square starts: nothing synchronous, no point made in it (class L)", () => {
  const src = fs.readFileSync(new URL('../supervisor.mjs', import.meta.url), 'utf8');
  const main = src.slice(src.indexOf('async function main() {'));
  const after = main.slice(main.indexOf('start(SQUARE);'), main.indexOf('\n}\n'));
  assert.ok(after.length > 100, 'the part after the Square starts was found');
  assert.doesNotMatch(after, /Sync\(/);
  assert.doesNotMatch(after, /makePoint|seal\(|writeManifest|sha256File/);
  assert.match(after, /spawn\(NODE, \[path\.join\(HERE, 'point\.mjs'\)/);
});

test('one creator of recovery points (a3-qc2, class P): the supervisor; recovery:now asks it, and makes none itself', () => {
  const src = fs.readFileSync(new URL('../supervisor.mjs', import.meta.url), 'utf8');
  const cliPart = src.slice(src.indexOf("verb === 'recovery:now'"), src.indexOf("verb === 'owner:create'"));
  assert.doesNotMatch(cliPart, /makePoint|point\.mjs/);
  assert.match(cliPart, /SIGUSR2/);
  assert.equal([...src.matchAll(/spawn\(NODE, \[path\.join\(HERE, 'point\.mjs'\)/g)].length, 1, 'one place starts a point');
  const point = fs.readFileSync(new URL('../point.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(point, /\.making'.*wx|export function lock/, 'no lock file');
});

test('the first-start record names the recovery key (a3-qc2, class K2): a changed key, or a record without it, is refused at every start', () => {
  const l = volume();
  firstStart(l);
  assert.deepEqual(checkComplete(l, OWNERS), []);
  const rec = JSON.parse(fs.readFileSync(at(l, 'keys/manifest.json'), 'utf8'));
  assert.equal(rec.recovery_key_check, keyCheckOf(fs.readFileSync(at(l, 'keys/recovery.key'), 'utf8')));
  // Another valid key in its place.
  const key = at(l, 'keys/recovery.key');
  fs.chmodSync(key, 0o600);
  fs.writeFileSync(key, `${Buffer.alloc(32, 9).toString('base64')}\n`);
  fs.chmodSync(key, 0o400);
  assert.deepEqual(checkComplete(l, OWNERS), ["keys/recovery.key: not the key this Square's points are sealed under (put the original key back)"]);
  // A record from before the key was recorded in it.
  const m = volume();
  firstStart(m);
  fs.chmodSync(at(m, 'keys/manifest.json'), 0o600);
  fs.writeFileSync(at(m, 'keys/manifest.json'), '{"v":1,"first_start":"complete"}\n');
  fs.chmodSync(at(m, 'keys/manifest.json'), 0o400);
  assert.match(checkComplete(m, OWNERS)[0], /made before the recovery key was recorded/);
});

test('a first start stopped before its databases leaves keys only, never "used": the next start begins again (a3-qc2, rc-16)', () => {
  const l = volume();
  assert.equal(volumeState(l), 'empty', 'folders');
  makeKeys(l, OWNERS);
  assert.equal(volumeState(l), 'empty', 'keys: nothing else is written before the record');
  assert.ok(!fs.existsSync(path.join(l.recovery, 'lineage.json')), 'no lineage file');
  assert.deepEqual(fs.readdirSync(l.recovery), [], 'the points folder is empty until a point');
  makeKeys(l, OWNERS); // the next start: keys made again, the record names the new recovery key
  for (const d of DATABASES) fs.writeFileSync(at(l, d.file), dbFile());
  writeRecord(l, OWNERS);
  assert.equal(volumeState(l), 'complete');
  assert.deepEqual(checkComplete(l, OWNERS), []);
});

test("a restore never makes a Square database: both come from the bundle, and its Square step runs on them as they are (QC-a3-1)", () => {
  const src = fs.readFileSync(new URL('../supervisor.mjs', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('async function restore()'), src.indexOf('\n}\n', src.indexOf('async function restore()')));
  assert.match(body, /holds no \$\{f\}/);
  const step = body.split('\n').find((x) => x.includes("asUser('square', ['backup:after-restore'"));
  assert.ok(step && !/init: true/.test(step), 'the Square step runs with TS_DATABASES=existing');
});

test('a recovery key: the container’s padded form and a systemd install’s unpadded one; nothing else (QC-a3-17)', async () => {
  const { RECOVERY_KEY } = await import('../keys.mjs');
  const k = Buffer.alloc(32, 7).toString('base64');
  for (const ok of [k, `${k}\n`, k.replace(/=$/, ''), `${k.replace(/=$/, '')}\n`]) assert.ok(RECOVERY_KEY.test(ok), JSON.stringify(ok));
  for (const bad of [`${k}\r\n`, `${k}==`, k.slice(1), ` ${k}`, `${k}\n\n`]) assert.ok(!RECOVERY_KEY.test(bad), JSON.stringify(bad));
});

// Consult 3 J11: the volume says which release last ran on it.
test('J11: /data/RELEASE is written whole (the commit, 0444, no temporary file left); anything but a commit is refused', () => {
  const l = volume();
  const c = 'a'.repeat(40);
  writeVolumeRelease(l.root, c);
  assert.equal(fs.readFileSync(path.join(l.root, VOLUME_RELEASE), 'utf8'), `${c}\n`);
  assert.equal(fs.statSync(path.join(l.root, VOLUME_RELEASE)).mode & 0o777, 0o444);
  assert.deepEqual(fs.readdirSync(l.root).filter((n) => n.startsWith('RELEASE.')), []);
  writeVolumeRelease(l.root, 'b'.repeat(40));
  assert.equal(fs.readFileSync(path.join(l.root, VOLUME_RELEASE), 'utf8'), `${'b'.repeat(40)}\n`, 'the next release replaces it');
  assert.throws(() => writeVolumeRelease(l.root, 'unknown'), SettingError);
});

test('J11: the marker (or its temporary file) is no data: a first start stopped after it begins again', () => {
  const l = volume();
  makeKeys(l, OWNERS);
  writeVolumeRelease(l.root, 'c'.repeat(40));
  fs.writeFileSync(path.join(l.root, 'RELEASE.0123456789ab.tmp'), 'partial');
  assert.equal(volumeState(l), 'empty');
});

test('J11: each start marks the volume after its settings and volume checks and before any database is made or opened; a restore marks it last', () => {
  const s = fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../supervisor.mjs'), 'utf8');
  const main = s.slice(s.indexOf('async function main()'), s.indexOf('const SQUARE = {'));
  const marks = [...main.matchAll(/writeVolumeRelease\(l\.root, readRelease\(\)\.commit\)/g)].map((m) => m.index);
  assert.equal(marks.length, 2, 'a first start, and every start');
  const at = (t) => main.indexOf(t);
  for (const m of marks) {
    assert.ok(at("step('settings-bank'") < m && at('volumeState(l)') < m, 'after the settings and the volume checks');
  }
  assert.ok(marks[0] < at("step('init-square'"), 'before the first start makes the databases');
  assert.ok(at('admissionProblems(l)') < marks[1], 'a completed volume: after its admission checks');
  assert.ok(main.length > 0 && s.indexOf('const SQUARE = {') > 0, 'before the Square (which opens and may migrate its databases) is started');
  const restore = s.slice(s.indexOf('async function restore()'), s.indexOf('async function settingsCheck()'));
  assert.ok(restore.indexOf('writeVolumeRelease(l.root, readRelease().commit)') > restore.indexOf('writeRecord(l, OWNERS)'), 'a restore: once the volume is complete');
});

test('J12: the image’s settings check runs with no volume: dispatched by the supervisor, exempt from the entrypoint’s volume rule', () => {
  const dir = path.dirname(new URL(import.meta.url).pathname);
  const s = fs.readFileSync(path.resolve(dir, '../supervisor.mjs'), 'utf8');
  assert.match(s, /process\.argv\[2\] === 'settings'\) settingsCheck\(\)/);
  const check = s.slice(s.indexOf('async function settingsCheck()'), s.indexOf('if (process.argv[1]'));
  assert.match(check, /environments\(process\.env, layout\('\/data'\), run\)/);
  assert.match(check, /step\('settings-square'[\s\S]*step\('settings-bank'[\s\S]*port \$\{envs\.square\.TS_PORT\}/);
  assert.doesNotMatch(check, /writeVolumeRelease|fs\.(?:mkdir|write|open)Sync\('\/data/, 'nothing on a volume');
  const e = fs.readFileSync(path.resolve(dir, '../entrypoint.sh'), 'utf8');
  assert.match(e, /if \[ "\$\{1:-\}" != cli \] && \[ "\$\{1:-\}" != settings \] && \[ "\$\{1:-\}" != volume-state \]; then/);
});

// QC-j1-r5-3: a CLI verb (all but version) runs only on a volume whose mark names this image's own release.
test('QC-j1-r5-3: the CLI refuses unless /data/RELEASE names the image’s commit (absent, another release, a link, unreadable)', () => {
  const c = 'd'.repeat(40);
  const l = volume();
  assert.match(cliMarkerProblem(l.root, c), /doesn.t say yet/, 'no mark yet (a start before its mark)');
  writeVolumeRelease(l.root, 'e'.repeat(40));
  assert.match(cliMarkerProblem(l.root, c), /another release/, 'the old release’s mark');
  writeVolumeRelease(l.root, c);
  assert.equal(cliMarkerProblem(l.root, c), null, 'its own release: runs (recovery:now on the old release’s own volume included)');
  assert.match(cliMarkerProblem(l.root, 'unknown'), /no release commit/);
  const m = volume();
  fs.symlinkSync(path.join(l.root, VOLUME_RELEASE), path.join(m.root, VOLUME_RELEASE));
  assert.match(cliMarkerProblem(m.root, c), /isn.t a plain file|couldn.t be read/, 'a link is never followed');
  const d = volume();
  fs.mkdirSync(path.join(d.root, VOLUME_RELEASE));
  assert.match(cliMarkerProblem(d.root, c), /isn.t a plain file|couldn.t be read/);
});

test('QC-j1-r5-3: cli() checks the mark after `version` and before recovery:now, the volume checks and any spawn', () => {
  const s = fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../supervisor.mjs'), 'utf8');
  const c = s.slice(s.indexOf('async function cli(argv)'));
  const at = (t) => { const i = c.indexOf(t); assert.ok(i >= 0, t); return i; };
  const mark = at("cliMarkerProblem('/data'");
  assert.ok(at("verb === 'version'") < mark, 'version reads nothing on the volume');
  assert.ok(mark < at("verb === 'recovery:now'"), 'before recovery:now');
  assert.ok(mark < at('admissionProblems(l)'), 'before the volume checks');
  assert.ok(mark < at('child = spawn('), 'before the product’s CLI is started');
});

// QC-j1-r8-28: the mark is read in one bounded piece, whatever its size (a sparse 3 GB file past what one whole read
// takes, and 1 MB), by the probe and the CLI's check alike.
test('QC-j1-r8-28: a release mark of any size is read in one bounded piece', () => {
  const c = 'e'.repeat(40);
  for (const size of [1024 ** 2, 3 * 1024 ** 3]) {
    const l = volume();
    const f = path.join(l.root, VOLUME_RELEASE);
    fs.writeFileSync(f, `${c}\n`);
    fs.truncateSync(f, size);
    assert.deepEqual(volumeProbe(l.root), { code: 0, out: `mark ${c}\n` }, `${size} bytes`);
    assert.equal(cliMarkerProblem(l.root, c), null, `${size} bytes`);
    fs.rmSync(f);
  }
});

// QC-j1-r7-5: the deploy script asks the image what a volume holds: "empty" is holdsData's, the supervisor's own.
test('QC-j1-r7-5: volume-state: the mark, a mark of another kind, empty by holdsData, data, and the record', () => {
  const c = 'f'.repeat(40);
  let l = volume();
  assert.deepEqual(volumeProbe(l.root), { code: 3 }, 'a new volume: empty');
  makeKeys(l, OWNERS);
  assert.deepEqual(volumeProbe(l.root), { code: 3 }, 'keys only (a first start stopped before its mark): empty');
  fs.writeFileSync(path.join(l.root, 'RELEASE.0123456789ab.tmp'), 'partial');
  assert.deepEqual(volumeProbe(l.root), { code: 3 }, 'the mark’s temporary name is no data');
  for (const f of ['recovery/20261124T010000Z.tar.gpg', 'square/data/history.db', 'stray.txt']) {
    const m = volume();
    makeKeys(m, OWNERS);
    fs.mkdirSync(path.dirname(path.join(m.root, f)), { recursive: true });
    fs.writeFileSync(path.join(m.root, f), 'x');
    assert.deepEqual(volumeProbe(m.root), { code: 5 }, `${f}: data, never "empty"`);
  }
  writeVolumeRelease(l.root, c);
  assert.deepEqual(volumeProbe(l.root), { code: 0, out: `mark ${c}\n` });
  const k = volume();
  fs.symlinkSync('/app/RELEASE', path.join(k.root, VOLUME_RELEASE));
  assert.deepEqual(volumeProbe(k.root), { code: 4 }, 'a link is never followed');
  assert.deepEqual(volumeProbe(path.join(k.root, 'missing')), { code: 9 }, 'a volume that can’t be read');
  // The record alone, for the first deploy's take-back.
  l = volume();
  assert.deepEqual(volumeProbe(l.root, 'record'), { code: 3 });
  firstStart(l);
  assert.deepEqual(volumeProbe(l.root, 'record'), { code: 5 });
  assert.deepEqual(volumeProbe(l.root, 'other'), { code: 2 });
});

test('QC-j1-r7-5: volume-state is dispatched by the supervisor and takes no lock in the entrypoint (the volume read only)', () => {
  const s = fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../supervisor.mjs'), 'utf8');
  assert.match(s, /process\.argv\[2\] === 'volume-state'\) \{\n\s+const r = volumeProbe\('\/data', process\.argv\[3\]\);/);
  const probe = s.slice(s.indexOf('export function volumeProbe'), s.indexOf('/** What `tensorsquare version` prints'));
  assert.doesNotMatch(probe, /writeFileSync|mkdirSync|openSync|rmSync|renameSync/, 'nothing written');
});
