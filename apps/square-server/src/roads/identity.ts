import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureDurable, refuseKeyCreation, writeDurableOnce } from '@tensorsquare/history';

// The Square's own identity: an Ed25519 key it signs Road requests with, and the did:web its public
// origin names. Peers pin the key when a Road is established; nothing on another Square trusts a request for being on
// the same host, only for carrying this key's signature.

export interface Identity {
  did: string;
  /** Raw 32-byte public key, base64url. */
  publicKey: string;
  /** ed25519:<publicKey>: what peers pin and requests name as keyid. */
  fingerprint: string;
  sign: (data: Buffer) => string;
}

const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex');
export const IDENTITY_KEY_FILE = 'square-identity.pem';

export function didFor(publicUrl: string): string {
  const u = new URL(publicUrl);
  return `did:web:${u.hostname}${u.port ? `%3A${u.port}` : ''}`;
}

export function publicKeyObject(raw: string): KeyObject | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(raw)) return null;
  const b = Buffer.from(raw, 'base64url');
  if (b.length !== 32) return null;
  try {
    return createPublicKey({ key: Buffer.concat([ED25519_SPKI, b]), format: 'der', type: 'spki' });
  } catch {
    return null;
  }
}

export function verifyWith(raw: string, data: Buffer, signature: string): boolean {
  const key = publicKeyObject(raw);
  if (!key || !/^[A-Za-z0-9+/_-]{86}={0,2}$/.test(signature)) return false;
  try {
    return verify(null, data, key, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

/** The identity key, written once (0600, write-once) on first use. */
export function loadIdentity(secretsDir: string, publicUrl: string, dependents: string | null = null): Identity {
  const file = path.join(secretsDir, IDENTITY_KEY_FILE);
  if (!fs.existsSync(file)) {
    // Roads know the Square by this key: a new one would silently make it a stranger to them (QC21-6).
    if (dependents) throw new Error(`The Square's identity key is missing, and ${dependents} know it by that key.`);
    refuseKeyCreation(file);
    const { privateKey } = generateKeyPairSync('ed25519');
    writeDurableOnce(file, privateKey.export({ format: 'pem', type: 'pkcs8' }) as string); // flushed and published once (QC21-6)
  }
  ensureDurable(file); // on disk before it is used, even one found already there (QC22-1)
  const priv = createPrivateKey(fs.readFileSync(file, 'utf8'));
  const raw = (createPublicKey(priv).export({ format: 'jwk' }) as { x: string }).x;
  return {
    did: didFor(publicUrl),
    publicKey: raw,
    fingerprint: `ed25519:${raw}`,
    sign: (data) => sign(null, data, priv).toString('base64'),
  };
}

export function sha256b64(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('base64');
}
