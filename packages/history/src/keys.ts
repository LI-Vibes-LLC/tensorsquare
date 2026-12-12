import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// The history keys of one instance: one key encrypts payloads, one keys their digests (so a digest can't be used to
// confirm a guessed message), and an Ed25519 key signs segments and checkpoints.
//
// B1 keeps them in a file under the instance's secrets directory (0600). B8 moves them to a systemd credential, with
// an escrow copy so the owner can't make history unreadable either.

export interface HistoryKeys {
  keyId: string;
  payloadKey: Buffer;
  macKey: Buffer;
  signingKey: KeyObject;
  verifyKey: KeyObject;
}

interface KeyFile {
  v: 1;
  key_id: string;
  payload_key: string;
  mac_key: string;
  signing_key_pem: string;
}

function fsyncPath(p: string): void {
  const fd = fs.openSync(p, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** An ancestor's entry flushed if we may open it: one we can't read isn't one this process made. */
function fsyncAncestor(p: string): void {
  try {
    fsyncPath(p);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'EACCES' && code !== 'EPERM') throw e;
  }
}

/** Makes a directory (and any missing parents), each new one's entry flushed to its parent (QC22-1). */
export function mkdirDurable(dir: string): void {
  const made0 = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Already there, made a moment ago by another process perhaps, at any depth: every directory up to the root is
  // flushed anyway (QC24-1, QC25-1). A handful of fsyncs, at start-up and when a key or spool is first made.
  if (!made0) {
    for (let d = path.resolve(dir); ; d = path.dirname(d)) {
      fsyncAncestor(d);
      if (path.dirname(d) === d) break;
    }
    return;
  }
  const first = path.resolve(made0);
  // From the first one made down to dir: each is flushed, and so is the parent holding its entry.
  const made: string[] = [];
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    made.unshift(d);
    if (d === first || path.dirname(d) === d) break;
  }
  for (const d of made) fsyncPath(d);
  for (let d = path.dirname(first); ; d = path.dirname(d)) {
    fsyncAncestor(d);
    if (path.dirname(d) === d) break;
  }
}

/**
 * That a file and its directory entry are on disk: every key loader asks this before using a key, including one it
 * found already there (QC22-1: another process may have published it a moment ago and not yet flushed it).
 */
export function ensureDurable(file: string): void {
  fsyncPath(file);
  // And every directory above it (QC23-1, QC25-1): any of them may have been made a moment ago, by anyone.
  for (let d = path.dirname(path.resolve(file)); ; d = path.dirname(d)) {
    fsyncAncestor(d);
    if (path.dirname(d) === d) break;
  }
}

/**
 * Writes a key (or any file that must never be lost once used) durably and once (QC21-6): to a temporary file, flushed,
 * then linked into place only if nothing is there yet (a racing process loses with EEXIST), then flushed with its
 * directory. Returns false if the file already existed.
 */
export function writeDurableOnce(file: string, data: string | Buffer, mode = 0o600): boolean {
  mkdirDurable(path.dirname(file));
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    // Every byte, or a failure (QC23-3): a short write is never published.
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    for (let off = 0; off < buf.length; ) off += fs.writeSync(fd, buf, off, buf.length - off);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  let created = true;
  try {
    fs.linkSync(tmp, file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    created = false;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  ensureDurable(file);
  return created;
}

/**
 * Container mode (TS_KEYS=prepared, A2): every key was made once, before any database, by the container's preparer, so
 * no loader may make one (QC-a2-rc-4). Each key loader calls this where it would create a key: a fixed refusal naming
 * the file. Outside container mode (the systemd install, development, tests) it does nothing.
 */
export function refuseKeyCreation(file: string, env: NodeJS.ProcessEnv = process.env): void {
  if (env.TS_KEYS === 'prepared') {
    throw new Error(`A key this Square needs is missing (${path.basename(file)}): in a container, keys are made only at the first start on an empty volume. Restore it from your copy.`);
  }
}

export function loadOrCreateHistoryKeys(file: string): HistoryKeys {
  if (!fs.existsSync(file)) {
    refuseKeyCreation(file);
    const { privateKey } = generateKeyPairSync('ed25519');
    const body: KeyFile = {
      v: 1,
      key_id: `hk_${randomBytes(8).toString('hex')}`,
      payload_key: randomBytes(32).toString('base64'),
      mac_key: randomBytes(32).toString('base64'),
      signing_key_pem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    };
    // Once and durably: two processes starting at once can't both create (and then disagree on) the keys, and a power
    // loss can't keep history encrypted under a key that never reached the disk.
    writeDurableOnce(file, JSON.stringify(body));
  }
  ensureDurable(file);
  // A file that isn't a key file gets one fixed message (QC-a2-10): a parser's or crypto's own error can quote the
  // text around the fault, and this text is key material.
  const invalid = () => new Error(`${path.basename(file)} is not a valid history key file: restore it from your copy.`);
  let raw: KeyFile;
  let signingKey: KeyObject;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8')) as KeyFile;
    if (raw === null || typeof raw !== 'object' || raw.v !== 1 || typeof raw.key_id !== 'string' || typeof raw.payload_key !== 'string' || typeof raw.mac_key !== 'string' || typeof raw.signing_key_pem !== 'string') throw invalid();
    // Each field in its exact form (A2, QC-a2-rc2-4, verify-14; the container's admission checks the same): both
    // symmetric keys 32 bytes in canonical base64 (a short one would seal and sign new history under a weak key), an
    // hk_ id, an Ed25519 signing key.
    const whole = (s: string) => Buffer.from(s, 'base64').length === 32 && Buffer.from(s, 'base64').toString('base64') === s;
    if (!/^hk_[0-9a-f]{16}$/.test(raw.key_id) || !whole(raw.payload_key) || !whole(raw.mac_key)) throw invalid();
    signingKey = createPrivateKey(raw.signing_key_pem);
    if (signingKey.asymmetricKeyType !== 'ed25519') throw invalid();
  } catch {
    throw invalid();
  }
  return {
    keyId: raw.key_id,
    payloadKey: Buffer.from(raw.payload_key, 'base64'),
    macKey: Buffer.from(raw.mac_key, 'base64'),
    signingKey,
    verifyKey: createPublicKey(signingKey),
  };
}

/** Fresh keys held in memory only (tests and fixtures). */
export function ephemeralHistoryKeys(): HistoryKeys {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { keyId: `hk_${randomBytes(8).toString('hex')}`, payloadKey: randomBytes(32), macKey: randomBytes(32), signingKey: privateKey, verifyKey: publicKey };
}
