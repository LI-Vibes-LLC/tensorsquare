// One recovery point, in a process of its own (A3, a3-qc class L): never on the supervisor's loop, which must stay free
// to react when a process ends (supervisor.mjs's rule). Started only by the supervisor, one at a time (a3-qc2 class P:
// `tensorsquare recovery:now` asks the supervisor, it never makes one itself, so no lock is needed or kept):
//   node point.mjs <why>
// - what an interrupted point left (its work folder, a part-sealed file) is cleared first;
// - the Bank's own backup, its file named by its own report (never by sorting names), its archive checked against its
//   seal (`backup:verify`: the header and the HMAC over the whole archive; it does not hash each original again, a
//   recovery limit in docs/container.md); the Square's own backup, verified by the Square, and the bundled vault key
//   checked against it, as deploy/recovery.sh checks both;
// - the pair with its keys packed, the recovery key checked against the first-start record, sealed (recovery.mjs),
//   kept, the oldest pruned.
// Its result goes to the supervisor over the IPC channel ({ point } or { error }); exit 0 made, 1 not made.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { layout, recoveryKeyProblem } from './keys.mjs';
import { BUNDLE_KEYS, publishPoint, reconcile, RecoveryError, sealFile, writeManifest } from './recovery.mjs';
import { asUser, log, OWNERS, readRelease, stopSteps } from './supervisor.mjs';

/** Copies a file, or links it when it can (same volume, same bytes): a point's set is built of these. */
function place(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  try {
    fs.linkSync(src, dest);
  } catch {
    fs.copyFileSync(src, dest);
  }
}

export async function makePoint(l, why, opts = {}) {
  // The supervisor starts one point at a time, so what an earlier one left can only be an interrupted point's.
  for (const n of fs.readdirSync(l.recovery)) if (n.startsWith('.work-') || n.endsWith('.partial') || n === '.making') fs.rmSync(path.join(l.recovery, n), { recursive: true, force: true });
  // The pin state table (I3): of the pinned points only the newest stays (an interrupted replacement can leave two).
  reconcile(l.recovery);
  // A changed recovery key never seals or prunes (a3-qc2, class K2): checked against the record before any work.
  const keyProblem = recoveryKeyProblem(l);
  if (keyProblem) throw new RecoveryError(keyProblem);
  const work = fs.mkdtempSync(path.join(l.recovery, '.work-'));
  try {
    const bankOut = await asUser('bank', ['backup:run'], l);
    const named = /Backup (tensorbank-\d{8}T\d{6}Z\.tbbk):/.exec(bankOut);
    if (!named) throw new RecoveryError("the Bank's backup gave no report of its file");
    const tbbk = named[1];
    const tbbkPath = path.join(l.bank.backups, 'nightly', tbbk);
    // The archive against its seal (header and HMAC): what the Bank wrote is what the point keeps.
    await asUser('bank', ['backup:verify', tbbk, '--key-stdin'], l, { input: fs.readFileSync(path.join(l.keys, 'bank-backup.key')) });
    const out = await asUser('square', ['backup:run'], l);
    let sq;
    try {
      sq = JSON.parse(out.trim().split('\n').at(-1));
    } catch {
      throw new RecoveryError("the Square's backup gave no report");
    }
    if (!sq?.verified || typeof sq.id !== 'string' || !/^bak_[0-9A-Za-z_]+$/.test(sq.id)) throw new RecoveryError("the Square's backup did not verify");
    const from = path.join(l.square.data, 'backups', sq.id);
    // The vault key the point carries opens what the Square's backup sealed (QC-a3-15), as recovery.sh checks it.
    await asUser('square', (creds) => ['backup:verify-vault', from, path.join(creds, 'vault-key')], l);
    const set = path.join(work, 'set');
    const walk = (dir, rel) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) walk(path.join(dir, e.name), `${rel}/${e.name}`);
        else if (e.isFile()) place(path.join(dir, e.name), path.join(set, `${rel}/${e.name}`));
      }
    };
    walk(from, `square-backup/${sq.id}`);
    place(tbbkPath, path.join(set, 'bank', tbbk));
    for (const k of BUNDLE_KEYS) place(path.join(l.keys, k), path.join(set, 'keys', k));
    let rel = { commit: 'unknown', image: 'unnamed' };
    try {
      rel = readRelease();
    } catch {
      // an image built without a release file: the point records unknown
    }
    const stamp = writeManifest(set, { handle: process.env.TS_HANDLE || 'square', squareBackup: sq.id, squareCreatedAt: sq.created_at, bankBackup: tbbk, image: rel.image, commit: rel.commit });
    // Sealed straight to its name (I3): a pin (--pin, before an upgrade) to its pinned name, never through the rotation.
    // Readable by the Square (root, its group, 0440), which hands it to the owner; never changed after.
    const made = publishPoint(l.recovery, stamp, (f) => sealFile(set, path.join(l.keys, 'recovery.key'), f), { pin: opts.pin === true, gid: OWNERS.square.gid });
    if (made.tidy) log('warn', made.tidy, { point: stamp });
    log('info', made.pinned ? 'recovery point made and pinned' : 'recovery point made', { point: stamp, why });
    return { stamp, pinned: made.pinned };
  } finally {
    // The work folder's removal can't unmake a point already published (QC-j1-r1-6): the next point clears it.
    try {
      fs.rmSync(work, { recursive: true, force: true });
    } catch {
      log('warn', "a recovery point's work folder could not be removed yet: the next point removes it");
    }
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Stopped (the container stopping): its steps end with it; nothing it holds outlives it.
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      stopSteps();
      process.exit(1);
    });
  }
  const report = (msg, code) => (process.send ? process.send(msg, () => process.exit(code)) : process.exit(code));
  makePoint(layout('/data'), process.argv[2] ?? 'scheduled', { pin: process.argv[3] === 'pin' }).then(
    (made) => report({ point: made.stamp, pinned: made.pinned }, 0),
    (e) => {
      const reason = e instanceof RecoveryError ? e.message : 'unexpected';
      log('error', 'a recovery point could not be made', { reason, code: typeof e?.code === 'string' ? e.code : undefined });
      report({ error: reason }, 1);
    },
  );
}
