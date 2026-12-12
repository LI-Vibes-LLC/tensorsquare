import { createPublicKey, verify as verifySig } from 'node:crypto';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { isPrivateAddress } from '../a2a/client.js';
import { findSecrets } from '@tensorsquare/policy';
import { Bytes } from '../bytes.js';

// Verification levels for whoever joins with an invite or asks to connect:
//   0  anonymous: nothing but the invite itself;
//   1  key-proof: an Ed25519 signature over a challenge this Square issued;
//   2  a signed token from a known issuer (an OAuth AS, a signed A2A Agent Card): not accepted yet (B9), so an invite
//      asking for 2 is met only by 3;
//   3  a DID or verified domain: the same key-proof, with the key published in the requester's did:web document.

export type Level = 0 | 1 | 2 | 3;

export interface ProofInput {
  /** The challenge this Square issued (its id), and the requester's Ed25519 public key (raw, base64url). */
  challenge_id?: string;
  public_key?: string;
  /** base64url Ed25519 signature over proofMessage(square, challenge). */
  signature?: string;
  /** did:web:<host>[:<path>] publishing that key, for level 3. */
  did?: string;
}

export interface Proven {
  level: Level;
  /** What was proven: the key's fingerprint, and the DID when there was one. */
  key?: string;
  did?: string;
}

export class ProofError extends Error {}

/** What a requester signs: this Square, and the challenge it was given (a signature can't be replayed elsewhere). */
export function proofMessage(squareOrigin: string, challenge: string): string {
  return `TensorSquare join\nsquare: ${squareOrigin}\nchallenge: ${challenge}\n`;
}

const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex');

function rawKey(b64: string | undefined): Buffer {
  if (!b64 || !/^[A-Za-z0-9_-]{43}$/.test(b64)) throw new ProofError('bad key');
  const raw = Buffer.from(b64, 'base64url');
  if (raw.length !== 32) throw new ProofError('bad key');
  return raw;
}

export function keyFingerprint(raw: Buffer): string {
  return `ed25519:${raw.toString('base64url')}`;
}

/** Whether `signature` is `key`'s signature over `message`. */
export function signatureOk(key: Buffer, message: string, signature: string | undefined): boolean {
  if (!signature || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  try {
    const pub = createPublicKey({ key: Buffer.concat([ED25519_SPKI, key]), format: 'der', type: 'spki' });
    return verifySig(null, Buffer.from(message), pub, Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}

/** did:web:<host>[%3A<port>][:<path>...] → its document's https URL (null if it isn't one). */
export function didWebUrl(did: string, allowHttp: boolean): string | null {
  // A canonical host only (lowercase, no empty or trailing label: "blocked.example." is no way around a block, QC8-3).
  const m = /^did:web:((?:[a-z0-9-]+\.)*[a-z0-9-]+(?:%3[aA]\d{1,5})?)((?::[A-Za-z0-9._-]+)*)$/.exec(did);
  if (!m) return null;
  const host = m[1]!.replace(/%3[aA]/, ':');
  const path = m[2] ? `${m[2].slice(1).split(':').join('/')}/did.json` : '.well-known/did.json';
  return `${allowHttp ? 'http' : 'https'}://${host}/${path}`;
}

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(s: string): Buffer | null {
  let n = 0n;
  for (const c of s) {
    const i = BASE58.indexOf(c);
    if (i < 0) return null;
    n = n * 58n + BigInt(i);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n % 256n));
    n /= 256n;
  }
  for (const c of s) {
    if (c !== '1') break;
    bytes.unshift(0);
  }
  return Buffer.from(bytes);
}

/** The Ed25519 keys a DID document lists (publicKeyJwk OKP/Ed25519, or publicKeyMultibase z6Mk…). */
export function didKeys(doc: unknown, did: string): Buffer[] {
  const d = doc as { id?: unknown; verificationMethod?: unknown };
  if (!d || typeof d !== 'object' || d.id !== did || !Array.isArray(d.verificationMethod)) return [];
  const out: Buffer[] = [];
  for (const vm of d.verificationMethod.slice(0, 20) as { publicKeyJwk?: { kty?: string; crv?: string; x?: string }; publicKeyMultibase?: string }[]) {
    if (vm?.publicKeyJwk?.kty === 'OKP' && vm.publicKeyJwk.crv === 'Ed25519' && typeof vm.publicKeyJwk.x === 'string') {
      const k = Buffer.from(vm.publicKeyJwk.x, 'base64url');
      if (k.length === 32) out.push(k);
    } else if (typeof vm?.publicKeyMultibase === 'string' && vm.publicKeyMultibase.startsWith('z') && vm.publicKeyMultibase.length <= 60) {
      // (34 bytes in base58 is about 47 characters: anything much longer isn't an Ed25519 key, and isn't decoded, QC7-2.)
      const b = base58(vm.publicKeyMultibase.slice(1));
      // multicodec ed25519-pub: 0xed 0x01, then the 32-byte key.
      if (b && b.length === 34 && b[0] === 0xed && b[1] === 0x01) out.push(b.subarray(2));
    }
  }
  return out;
}

const DID_MAX_BYTES = 64 * 1024;
const DID_TIMEOUT_MS = 5_000;

/** GETs a small JSON document from a public address only (no redirects, a size cap, one deadline). */
export function safeGetJson(url: string, opts: { allowPrivate: boolean }): Promise<unknown> {
  const u = new URL(url);
  const isHttps = u.protocol === 'https:';
  if (!isHttps && !(u.protocol === 'http:' && opts.allowPrivate)) return Promise.reject(new ProofError('https only'));
  const literal = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(literal) !== 0 && !opts.allowPrivate) return Promise.reject(new ProofError('a name, not an address'));
  const lookup: net.LookupFunction = (hostname, options, cb) => {
    dns.lookup(hostname, { all: true, family: 0 }, (err, addrs) => {
      if (err) return cb(err, '', 0);
      const ok = addrs.filter((a) => opts.allowPrivate || !isPrivateAddress(a.address));
      if (ok.length === 0) return cb(new ProofError('private address') as NodeJS.ErrnoException, '', 0);
      if ((options as { all?: boolean }).all) return (cb as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, ok);
      cb(null, ok[0]!.address, ok[0]!.family);
    });
  };
  // Settled only once the request has closed (QC42-1): a proof slot (guests.ts boundedProof) is held for as long as its
  // connection lives, and a refused answer is cut off at once rather than left to trickle.
  let closed!: Promise<void>;
  const outcome = new Promise<unknown>((resolve, reject) => {
    const req = (isHttps ? https : http).get(u, { lookup, headers: { accept: 'application/did+json, application/json', 'user-agent': 'TensorSquare/0.1' }, timeout: DID_TIMEOUT_MS }, (res) => {
      if (res.statusCode !== 200) {
        reject(new ProofError(`HTTP ${res.statusCode}`));
        return void req.destroy();
      }
      let size = 0;
      const received = new Bytes();
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > DID_MAX_BYTES) return void req.destroy(new ProofError('too large'));
        received.push(c);
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(received.toBuffer().toString('utf8')));
        } catch {
          reject(new ProofError('not JSON'));
        }
      });
      res.on('error', reject);
    });
    closed = new Promise<void>((r) => req.on('close', () => r()));
    const deadline = setTimeout(() => req.destroy(new ProofError('too slow')), DID_TIMEOUT_MS);
    req.on('close', () => clearTimeout(deadline));
    req.on('timeout', () => req.destroy(new ProofError('too slow')));
    req.on('error', (e) => reject(e instanceof ProofError ? e : new ProofError('unreachable')));
  });
  return outcome.then(
    (v) => closed.then(() => v),
    (e: unknown) =>
      closed.then(() => {
        throw e;
      }),
  );
}

/**
 * The level a proof reaches, given the challenge text it should be over (or null when the challenge is unknown,
 * spent or expired). A proof that is offered but doesn't hold is an error, never a silent level 0.
 */
export async function proveLevel(proof: ProofInput | undefined, squareOrigin: string, challenge: string | null, opts: { allowPrivate: boolean }): Promise<Proven> {
  if (!proof || (proof.public_key === undefined && proof.signature === undefined && proof.did === undefined)) return { level: 0 };
  if (challenge === null) throw new ProofError('challenge');
  const key = rawKey(proof.public_key);
  if (!signatureOk(key, proofMessage(squareOrigin, challenge), proof.signature)) throw new ProofError('signature');
  if (proof.did === undefined) return { level: 1, key: keyFingerprint(key) };
  // An identifier carrying a credential is refused, not fetched and not recorded (QC7-5).
  if (findSecrets(proof.did).length) throw new ProofError('did');
  const url = didWebUrl(proof.did, opts.allowPrivate);
  if (!url) throw new ProofError('did');
  const doc = await safeGetJson(url, opts);
  if (!didKeys(doc, proof.did).some((k) => k.equals(key))) throw new ProofError('did key');
  return { level: 3, key: keyFingerprint(key), did: proof.did };
}
