import fs from 'node:fs';
import path from 'node:path';
import { SquareError } from '@tensorsquare/contracts';
import { getSetting, setSetting } from '../db.js';
import type { Principal } from '../principals.js';
import type { Square } from '../square.js';

// Settings → Recovery points (A3, container only): the points the container's supervisor seals in /data/recovery
// (deploy/container/recovery.mjs), for the owner to download and keep off the host, and the recovery key that opens
// them, handed over once. The Square reads both and changes neither, except removing its one copy of the key once
// it is downloaded. TS_RECOVERY_DIR names the folder (set by the supervisor); unset (the systemd install, where
// deploy/recovery.sh and the off-host pull do this), the card says so and nothing here is reachable.

/** A recovery point's file name: the snapshot time (UTC), sealed. */
const POINT = /^(\d{8}T\d{6}Z)(\.pinned)?\.tar\.gpg$/;
/** The one copy of the recovery key the Square holds (secrets/, its user's, 0400), written at the container's first start. */
export const RECOVERY_KEY_ONCE = 'recovery-key-once';
/** When the owner downloaded it. */
export const RECOVERY_KEY_DOWNLOADED = 'recovery_key_downloaded_at';

/** How many ordinary points the container keeps (deploy/container/recovery.mjs KEEP; a test holds them equal). */
export const RECOVERY_KEEP = 48;

export interface RecoveryView {
  enabled: boolean;
  /** How often a point is made, and how many are kept (QC-j1-r2-25): the card says what is in force. */
  every_minutes: number;
  keep: number;
  /** pinned: kept before an upgrade (`recovery:now --pin`, J1), out of the rotation until the next pinned one. */
  points: { name: string; made_at: string; bytes: number; pinned: boolean }[];
  key: { state: 'available' | 'downloaded' | 'host_only'; downloaded_at: string | null };
}

const madeAt = (stamp: string) => `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`;
const keyFile = (sq: Square) => path.join(sq.config.secretsDir, RECOVERY_KEY_ONCE);

export function recoveryView(sq: Square): RecoveryView {
  const dir = sq.config.recoveryDir;
  const downloaded = getSetting(sq.db, RECOVERY_KEY_DOWNLOADED);
  const key: RecoveryView['key'] = fs.existsSync(keyFile(sq)) && !downloaded ? { state: 'available', downloaded_at: null } : downloaded ? { state: 'downloaded', downloaded_at: downloaded } : { state: 'host_only', downloaded_at: null };
  const cadence = { every_minutes: sq.config.recoveryEveryMinutes, keep: RECOVERY_KEEP };
  if (!dir) return { enabled: false, ...cadence, points: [], key };
  // No folder yet is no point yet; any other fault is said, never shown as "no point" (QC-a3-36).
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new SquareError('INTERNAL', 'The recovery points could not be read here: ask the server’s operator to check /data/recovery.');
  }
  const points = names
    .map((n) => ({ n, m: POINT.exec(n) }))
    .filter((x): x is { n: string; m: RegExpExecArray } => x.m !== null)
    .sort((a, b) => (a.m[1]! === b.m[1]! ? 0 : a.m[1]! < b.m[1]! ? 1 : -1))
    .map(({ n, m }) => {
      const st = fs.statSync(path.join(dir, n), { throwIfNoEntry: false });
      return st ? { name: n, made_at: madeAt(m[1]!), bytes: st.size, pinned: m[2] !== undefined } : null;
    })
    // Pruned between the listing and here: gone, not 0 bytes.
    .filter((p): p is RecoveryView['points'][number] => p !== null);
  return { enabled: true, ...cadence, points, key };
}

/** A point's file, by its exact name only (never a path from the request). */
export function recoveryPointFile(sq: Square, name: string): string {
  const dir = sq.config.recoveryDir;
  if (!dir) throw new SquareError('NOT_FOUND', 'Recovery points are made by the container; this Square keeps them on its host.');
  if (!POINT.test(name)) throw new SquareError('NOT_FOUND', 'No such recovery point.');
  const f = path.join(dir, name);
  if (!fs.existsSync(f)) throw new SquareError('NOT_FOUND', 'No such recovery point (the newest 48 are kept, and the newest pinned one).');
  return f;
}

/**
 * The recovery key, once: read, then the Square's copy removed and the time recorded, so a later sign-in (or anyone
 * who takes over the Square) can't get it again here. The host keeps its own copy (/data/keys/recovery.key, root's).
 */
export function takeRecoveryKey(sq: Square, owner: Principal): string {
  const f = keyFile(sq);
  // Downloaded already, its copy back after a power loss (QC-a3-5): removed now, never handed over twice.
  if (getSetting(sq.db, RECOVERY_KEY_DOWNLOADED)) removeKeyCopy(f);
  let key: string;
  try {
    key = fs.readFileSync(f, 'utf8').trim();
  } catch {
    const at = getSetting(sq.db, RECOVERY_KEY_DOWNLOADED);
    throw new SquareError(
      'CONFLICT',
      at
        ? 'The recovery key was already downloaded here, once. The host keeps a copy: its operator can read it (podman exec … cat /data/keys/recovery.key).'
        : 'This Square holds no copy of the recovery key. The host keeps one: its operator can read it (podman exec … cat /data/keys/recovery.key).',
    );
  }
  const now = new Date(sq.now()).toISOString();
  // Recorded before the copy goes: a failure after leaves the copy (downloadable again), never a key lost unrecorded.
  sq.log({ type: 'recovery.key_downloaded', actor: owner.id, chain: [owner.id], subject: null, payload: {} });
  setSetting(sq.db, RECOVERY_KEY_DOWNLOADED, now);
  removeKeyCopy(f);
  return key;
}

/** At startup: once the key was downloaded, a copy of it that came back (a power loss after the download) is removed. */
export function reconcileRecoveryKey(sq: Square): void {
  try {
    if (getSetting(sq.db, RECOVERY_KEY_DOWNLOADED) && fs.existsSync(keyFile(sq))) removeKeyCopy(keyFile(sq));
  } catch {
    // never a reason not to start: the download refuses it anyway
  }
}

/** The Square's copy removed, and its folder flushed so the removal survives a power loss. */
function removeKeyCopy(f: string): void {
  fs.rmSync(f, { force: true });
  const fd = fs.openSync(path.dirname(f), 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
