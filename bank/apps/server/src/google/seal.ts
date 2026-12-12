import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';

// Connector credentials (the Google OAuth client secret and refresh token) are stored sealed:
// AES-256-GCM under a key kept outside the database (config/connectors.key, created by
// deploy/install.sh, readable by the service, never written by it and not in backups). A copy of
// the database alone doesn't reveal them.

export class SealError extends Error {}

const VERSION = 'v1';

/** The sealing key: SHA-256 of the key file's contents (a random base64 string). */
export function loadSealKey(file: string): Buffer {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8').trim();
  } catch {
    throw new SealError(`The connector key ${file} is missing. Run deploy/install.sh (it creates it once).`);
  }
  if (raw.length < 32) throw new SealError(`The connector key ${file} is too short.`);
  return createHash('sha256').update(raw).digest();
}

/** Seals text; `aad` binds it to what it is (a refresh token can't be swapped in as a client secret). */
export function seal(plain: string, key: Buffer, aad: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `${VERSION}:${Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64')}`;
}

export function unseal(sealed: string, key: Buffer, aad: string): string {
  const [v, b64] = sealed.split(':', 2);
  if (v !== VERSION || !b64) throw new SealError('Unknown sealed value');
  const buf = Buffer.from(b64, 'base64');
  if (buf.length < 29) throw new SealError('Sealed value too short');
  const d = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(buf.subarray(12, 28));
  try {
    return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
  } catch {
    throw new SealError('The sealed value could not be opened (a different connector key?)');
  }
}
