// A3: recovery points' bundle format and sealing, without a container (node --test deploy/container/test/*.test.mjs).
// Sealing needs gpg on the machine running the tests (the image has it); without it those cases are skipped.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { BUNDLE_KEYS, checkOpened, FS_OPS, keyCheck, listPinned, listPoints, openSealed, publishPoint, reconcile, RecoveryError, seal, writeManifest } from '../recovery.mjs';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), `ts-a3-${p}-`));
const BANK = 'tensorbank-20261122T030000Z.tbbk';
const SQ = 'bak_20261122T030500Z_abc123';

/** A set as a recovery point packs it: the Square's backup, the Bank's, the keys. */
function set() {
  const d = tmp('set');
  const w = (rel, body) => {
    fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true });
    fs.writeFileSync(path.join(d, rel), body);
  };
  w(`square-backup/${SQ}/manifest.json`, '{"files":[]}');
  w(`square-backup/${SQ}/square.db`, randomBytes(64));
  w(`square-backup/${SQ}/secrets/seal.key`, 'k');
  w(`bank/${BANK}`, randomBytes(128));
  for (const k of BUNDLE_KEYS) w(`keys/${k}`, `${randomBytes(32).toString('base64')}\n`);
  return d;
}
const manifest = (d) => writeManifest(d, { handle: 'example', squareBackup: SQ, squareCreatedAt: '2026-11-22T03:05:00.000Z', bankBackup: BANK, image: 'test' });

test('the manifest records the release commit the image was built from (I2), or "unknown"', () => {
  const c = 'a'.repeat(40);
  const d1 = set();
  writeManifest(d1, { handle: 'example', squareBackup: SQ, squareCreatedAt: '2026-11-22T03:05:00.000Z', bankBackup: BANK, image: 'test', commit: c });
  assert.equal(checkOpened(d1).commit, c);
  const d2 = set();
  manifest(d2);
  assert.equal(checkOpened(d2).commit, 'unknown');
  const d3 = set();
  writeManifest(d3, { handle: 'example', squareBackup: SQ, squareCreatedAt: '2026-11-22T03:05:00.000Z', bankBackup: BANK, image: 'test', commit: 'main' });
  assert.equal(checkOpened(d3).commit, 'unknown', 'only a full commit id is recorded');
});

test("the manifest is recovery.sh's: the older half names the point, both times and the skew recorded", () => {
  const d = set();
  assert.equal(manifest(d), '20261122T030000Z');
  const m = checkOpened(d);
  assert.equal(m.kind, 'tensorsquare-recovery-bundle');
  assert.equal(m.bank_snapshot_at, '2026-11-22T03:00:00Z');
  assert.equal(m.square_snapshot_at, '2026-11-22T03:05:00Z');
  assert.equal(m.skew_seconds, 300);
  assert.equal(m.files.length, 8);
});

test('an opened bundle is refused if a member changed, one is missing or extra, or a key or a half is absent', () => {
  const cases = [
    [(d) => fs.appendFileSync(path.join(d, 'bank', BANK), 'x'), /differs from its manifest/],
    [(d) => fs.writeFileSync(path.join(d, 'stray.txt'), 'x'), /does not list/],
    [(d) => fs.rmSync(path.join(d, 'keys', 'vault.key')), /does not list, or lacks/],
    [(d) => fs.symlinkSync('/etc/hostname', path.join(d, 'link')), /only folders and plain files/],
    [(d) => fs.writeFileSync(path.join(d, 'bundle-manifest.json'), '{"kind":"other"}'), /not a TensorSquare recovery bundle/],
  ];
  for (const [change, re] of cases) {
    const d = set();
    manifest(d);
    change(d);
    assert.throws(() => checkOpened(d), (e) => e instanceof RecoveryError && re.test(e.message), String(re));
  }
  const d = set();
  fs.rmSync(path.join(d, 'keys', 'bank-backup.key'));
  manifest(d);
  assert.throws(() => checkOpened(d), /lacks a key/);
});

const gpg = spawnSync('gpg', ['--version']).status === 0;

test('sealed under a key, opened only with it; a changed file opens nothing', { skip: !gpg && 'no gpg here' }, () => {
  const d = set();
  manifest(d);
  const keys = tmp('keys');
  const key = path.join(keys, 'recovery.key');
  fs.writeFileSync(key, `${randomBytes(32).toString('base64')}\n`, { mode: 0o400 });
  const other = path.join(keys, 'other.key');
  fs.writeFileSync(other, `${randomBytes(32).toString('base64')}\n`, { mode: 0o400 });
  const out = path.join(tmp('out'), '20261122T030000Z.tar.gpg');
  seal(d, key, out);
  assert.ok(!fs.readFileSync(out).includes(Buffer.from('tensorsquare-recovery-bundle')), 'nothing readable in the sealed file');
  const opened = tmp('opened');
  openSealed(out, key, opened);
  assert.equal(checkOpened(opened).square_backup, SQ);
  assert.throws(() => openSealed(out, other, tmp('wrong')), (e) => e instanceof RecoveryError && /does not open with this key/.test(e.message));
  const bytes = fs.readFileSync(out);
  bytes[bytes.length - 20] ^= 0xff;
  fs.writeFileSync(out, bytes);
  assert.throws(() => openSealed(out, key, tmp('altered')), RecoveryError);
});

test('the newest 48 points are kept; a part-written one goes', () => {
  const d = tmp('points');
  for (let i = 0; i < 50; i++) fs.writeFileSync(path.join(d, `202611${String(10 + Math.floor(i / 24)).padStart(2, '0')}T${String(i % 24).padStart(2, '0')}0000Z.tar.gpg`), 'x');
  fs.writeFileSync(path.join(d, '20261130T000000Z.tar.gpg.abc.partial'), 'x');
  reconcile(d);
  assert.ok(!fs.readdirSync(d).some((n) => n.endsWith('.partial')));
  const made = publishPoint(d, '20261113T000000Z', (f) => fs.writeFileSync(f, 'n'));
  assert.deepEqual([made.file, made.pinned, made.tidy], ['20261113T000000Z.tar.gpg', false, null]);
  const left = listPoints(d);
  assert.equal(left.length, 48);
  assert.equal(left[0].stamp, '20261113T000000Z');
  assert.equal(left.at(-1).stamp, '20261110T030000Z');
});

test('J1: a pinned point is never rotated out; the next pin replaces it, only once that one is in place', () => {
  const d = tmp('pinned');
  fs.writeFileSync(path.join(d, '20261101T000000Z.pinned.tar.gpg'), 'old pin');
  for (let i = 0; i < 48; i++) fs.writeFileSync(path.join(d, `202611${String(10 + Math.floor(i / 24)).padStart(2, '0')}T${String(i % 24).padStart(2, '0')}0000Z.tar.gpg`), 'x');
  publishPoint(d, '20261112T000000Z', (f) => fs.writeFileSync(f, 'x'));
  assert.equal(listPoints(d).length, 48, 'the rotation counts ordinary points only');
  assert.deepEqual(listPinned(d).map((p) => p.stamp), ['20261101T000000Z'], 'older than all 48, still kept');
  // A failed pin (the seal fails) changes nothing: the older pin stays.
  assert.throws(() => publishPoint(d, '20261130T000000Z', () => { throw new RecoveryError('the recovery point could not be sealed'); }, { pin: true }), RecoveryError);
  assert.deepEqual(listPinned(d).map((p) => p.stamp), ['20261101T000000Z']);
  const made = publishPoint(d, '20261120T000000Z', (f) => fs.writeFileSync(f, 'new'), { pin: true });
  assert.deepEqual([made.file, made.pinned], ['20261120T000000Z.pinned.tar.gpg', true]);
  assert.deepEqual(listPinned(d).map((p) => [p.stamp, p.file]), [['20261120T000000Z', '20261120T000000Z.pinned.tar.gpg']]);
  assert.equal(fs.readFileSync(path.join(d, '20261120T000000Z.pinned.tar.gpg'), 'utf8'), 'new');
  assert.equal(fs.statSync(path.join(d, '20261120T000000Z.pinned.tar.gpg')).mode & 0o777, 0o440);
  assert.ok(!fs.existsSync(path.join(d, '20261120T000000Z.tar.gpg')), 'sealed straight to the pinned name: never an ordinary point');
  assert.ok(!fs.existsSync(path.join(d, '20261101T000000Z.pinned.tar.gpg')), 'the older pin goes once the new one is in place');
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(d, `202612${String(10 + Math.floor(i / 24)).padStart(2, '0')}T${String(i % 24).padStart(2, '0')}0000Z.tar.gpg`), 'x');
  publishPoint(d, '20261220T000000Z', (f) => fs.writeFileSync(f, 'x'));
  assert.equal(listPoints(d).length, 48);
  assert.deepEqual(listPinned(d).map((p) => p.stamp), ['20261120T000000Z'], 'still there after any number of newer points');
});

// I3: the pin state table, with a fault injected at every file step (QC-j1-r1-4, -5, -6). The seal is stubbed; each
// step goes through `ops`, and a step that fails does nothing. After every outcome, then after the next point's
// reconcile: the ordinary points a pin leaves are every one there was (-4); a pin that existed never drops to none
// (-6); at most one pin after reconcile (-5); and the point is reported pinned exactly when its pinned file is there.
const stamps = (n, day) => Array.from({ length: n }, (_, i) => `202611${day}T${String(Math.floor(i / 60) % 24).padStart(2, '0')}${String(i % 60).padStart(2, '0')}00Z`);
function faulty(failAt) {
  let n = 0;
  let failed = null;
  const step = (name, fn) => (...a) => {
    n += 1;
    if (n === failAt) {
      failed = name;
      throw Object.assign(new Error('injected'), { code: 'EIO' });
    }
    return fn(...a);
  };
  const ops = Object.fromEntries(Object.entries(FS_OPS).map(([k, fn]) => [k, k === 'exists' || k === 'size' ? fn : step(k, fn)]));
  return { ops, count: () => n, failed: () => failed };
}
const names = (d) => fs.readdirSync(d).sort();
const ordinary = (d) => names(d).filter((n) => /^\d{8}T\d{6}Z\.tar\.gpg$/.test(n));
const pinned = (d) => names(d).filter((n) => /^\d{8}T\d{6}Z\.pinned\.tar\.gpg$/.test(n));

test('I3: pin and ordinary points under a fault at each file step keep the pin state table', () => {
  let cases = 0;
  for (const ord of [0, 47, 48]) {
    for (const pins of [0, 1, 2]) {
      for (const pin of [true, false]) {
        for (const sealFails of [false, true]) {
          // A fault-free run counts the steps; then a fault at each one in turn (0: none).
          const steps = (() => {
            const d = tmp('i3c');
            for (const s of stamps(ord, '10')) fs.writeFileSync(path.join(d, `${s}.tar.gpg`), 'o');
            for (const s of stamps(pins, '05')) fs.writeFileSync(path.join(d, `${s}.pinned.tar.gpg`), 'p');
            const f = faulty(0);
            publishPoint(d, '20261120T000000Z', (file) => fs.writeFileSync(file, 'new'), { pin, ops: f.ops });
            return f.count();
          })();
          for (let failAt = 0; failAt <= steps; failAt++) {
            cases += 1;
            const d = tmp('i3');
            for (const s of stamps(ord, '10')) fs.writeFileSync(path.join(d, `${s}.tar.gpg`), 'o');
            for (const s of stamps(pins, '05')) fs.writeFileSync(path.join(d, `${s}.pinned.tar.gpg`), 'p');
            const before = ordinary(d);
            const pinsBefore = pinned(d);
            const f = faulty(failAt);
            let made = null;
            try {
              made = publishPoint(d, '20261120T000000Z', (file) => {
                if (sealFails) throw new RecoveryError('the recovery point could not be sealed');
                fs.writeFileSync(file, 'new');
              }, { pin, ops: f.ops });
            } catch (e) {
              assert.ok(e instanceof Error);
            }
            const what = `ord ${ord} pins ${pins} pin ${pin} sealFails ${sealFails} failAt ${failAt}`;
            const file = pin ? '20261120T000000Z.pinned.tar.gpg' : '20261120T000000Z.tar.gpg';
            // Reported made only when the file is in place and its folder was flushed (QC-j1-r2-8). A file in place but
            // not reported is the one indeterminate case: the flush right after the rename failed.
            const there = fs.existsSync(path.join(d, file));
            if (made) assert.ok(there, `${what}: reported made, but no file`);
            if (!made && there) assert.equal(f.failed(), 'fsyncDir', `${what}: in place but not reported, after ${f.failed()}`);
            if (made) assert.equal(made.pinned, pin, what);
            // Not acknowledged: every older pin is untouched (the durable one is kept).
            if (!made) for (const p of pinsBefore) assert.ok(pinned(d).includes(p), `${what}: an older pin went for an unconfirmed one`);
            for (const check of ['after', 'reconciled']) {
              if (check === 'reconciled') reconcile(d);
              const w = `${what} (${check})`;
              if (pin) for (const o of before) assert.ok(ordinary(d).includes(o), `${w}: an ordinary point went (${o})`);
              else {
                const want = [...before, ...(made ? [file] : [])].sort().reverse().slice(0, 48);
                if (check === 'reconciled') for (const o of want) assert.ok(ordinary(d).includes(o), `${w}: ${o}`);
              }
              if (pinsBefore.length) assert.ok(pinned(d).length >= 1, `${w}: the pin dropped to none`);
              if (check === 'reconciled') {
                assert.ok(pinned(d).length <= 1, `${w}: ${pinned(d).length} pins`);
                assert.ok(!names(d).some((n) => n.endsWith('.partial')), `${w}: a part-written file stayed`);
                if (pin && made) assert.deepEqual(pinned(d), [file], `${w}: the new pin is the one kept`);
              }
            }
          }
        }
      }
    }
  }
  assert.ok(cases > 100, `${cases} cases`);
});

test('QC-j1-r2-8: a pin whose folder flush fails after the rename is not acknowledged, and the older pin stays', () => {
  for (const pin of [true, false]) {
    const d = tmp('flush');
    fs.writeFileSync(path.join(d, '20261101T000000Z.pinned.tar.gpg'), 'old pin');
    let calls = 0;
    const ops = { ...FS_OPS, fsyncDir: (x) => { calls += 1; if (calls === 1) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return FS_OPS.fsyncDir(x); } };
    assert.throws(() => publishPoint(d, '20261120T000000Z', (f) => fs.writeFileSync(f, 'new'), { pin, ops }), (e) => e instanceof RecoveryError && /not confirmed/.test(e.message));
    assert.ok(fs.existsSync(path.join(d, '20261101T000000Z.pinned.tar.gpg')), 'the older, durable pin is kept');
  }
});

test('I3: reconcile keeps the newest pin and removes part-written files; a listing that fails is an error, never "no pins"', () => {
  const d = tmp('rec');
  for (const n of ['20261101T000000Z.pinned.tar.gpg', '20261102T000000Z.pinned.tar.gpg', '20261103T000000Z.tar.gpg', '20261104T000000Z.pinned.tar.gpg.abc.partial']) fs.writeFileSync(path.join(d, n), 'x');
  reconcile(d);
  assert.deepEqual(names(d), ['20261102T000000Z.pinned.tar.gpg', '20261103T000000Z.tar.gpg']);
  assert.throws(() => listPinned(path.join(d, 'missing')), RecoveryError);
  const bad = { ...FS_OPS, readdir: () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); } };
  assert.throws(() => listPinned(d, bad), RecoveryError);
  assert.throws(() => reconcile(d, bad), RecoveryError);
  assert.throws(() => publishPoint(d, '20261120T000000Z', (f) => fs.writeFileSync(f, 'n'), { pin: true, ops: bad }), RecoveryError, 'a pin whose older pins cannot be listed is not made');
  assert.deepEqual(pinned(d), ['20261102T000000Z.pinned.tar.gpg']);
});

const python = spawnSync('python3', ['--version']).status === 0;
test("the lineage value is the one deploy/recovery.sh computes for the same key", { skip: !python && 'no python3 here' }, () => {
  const keys = tmp('pkeys');
  const a = path.join(keys, 'a.key');
  fs.writeFileSync(a, `${randomBytes(32).toString('base64')}\n`);
  const r = spawnSync('python3', ['-c', 'import hashlib, hmac, sys; k = open(sys.argv[1], "rb").read().strip(); print(hmac.new(k, b"tensorsquare recovery key check v1", hashlib.sha256).hexdigest())', a], { encoding: 'utf8' });
  assert.equal(r.stdout.trim(), keyCheck(a));
});

test("a systemd install's key (43 characters, no padding) seals and opens, and its lineage is its own text (QC-a3-17)", { skip: !gpg && 'no gpg here' }, () => {
  const d = set();
  manifest(d);
  const keys = tmp('skeys');
  const k = path.join(keys, 'offsite.key');
  fs.writeFileSync(k, randomBytes(32).toString('base64').replace(/=/g, ''));
  assert.equal(fs.readFileSync(k, 'utf8').length, 43);
  const out = path.join(tmp('sout'), '20261122T030000Z.tar.gpg');
  seal(d, k, out);
  const opened = tmp('sopened');
  openSealed(out, k, opened);
  assert.equal(checkOpened(opened).square_backup, SQ);
  const padded = path.join(keys, 'padded.key');
  fs.writeFileSync(padded, `${fs.readFileSync(k, 'utf8')}=\n`);
  assert.throws(() => openSealed(out, padded, tmp('spad')), RecoveryError, 'the passphrase is the text as given: padding it is another key');
});

test("the Square's backup against its own manifest: whole passes; a changed, missing or unlisted file is refused (a3-qc2, class R5)", async () => {
  const { createHash } = await import('node:crypto');
  const { checkSquareBackup } = await import('../recovery.mjs');
  const make = () => {
    const d = tmp('sqb');
    fs.mkdirSync(path.join(d, 'secrets'));
    fs.writeFileSync(path.join(d, 'square.db'), randomBytes(64));
    fs.writeFileSync(path.join(d, 'secrets', 'seal.key'), 'k');
    const files = ['square.db', 'secrets/seal.key'].map((p) => ({ path: p, size: fs.statSync(path.join(d, p)).size, sha256: createHash('sha256').update(fs.readFileSync(path.join(d, p))).digest('hex') }));
    fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({ format: 'tensorsquare-backup/1', files }));
    return d;
  };
  checkSquareBackup(make());
  // Its verification's status, written into the folder after the manifest, is the backup's own (a real backup has it).
  const v = make();
  fs.writeFileSync(path.join(v, 'verified.json'), '{"ok":true}');
  checkSquareBackup(v);
  const cases = [
    [(d) => fs.writeFileSync(path.join(d, 'square.db'), ''), /not whole/],
    [(d) => fs.rmSync(path.join(d, 'secrets', 'seal.key')), /not whole/],
    [(d) => fs.writeFileSync(path.join(d, 'stray.txt'), 'x'), /doesn't list/],
    [(d) => fs.writeFileSync(path.join(d, 'square.db-wal'), 'x'), /log or journal/],
    [(d) => fs.writeFileSync(path.join(d, 'manifest.json'), '{"format":"other","files":[]}'), /no manifest of its kind/],
    [(d) => fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({ format: 'tensorsquare-backup/1', files: [{ path: '../x', size: 1, sha256: 'x' }] })), /outside it/],
  ];
  for (const [change, re] of cases) {
    const d = make();
    change(d);
    assert.throws(() => checkSquareBackup(d), (e) => e instanceof RecoveryError && re.test(e.message), String(re));
  }
});
