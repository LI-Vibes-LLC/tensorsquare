import { randomBytes } from 'node:crypto';
import { sha256b64, verifyWith, type Identity } from './identity.js';

// HTTP Message Signatures (RFC 9421) for Road requests, the subset Roads need: Ed25519 over the method, the target URI and
// the body's Content-Digest (RFC 9530), with created, nonce and keyid parameters. The receiver rebuilds the target URI
// from its own public origin (never the Host header), so a signature is good for one Square only; it accepts a created
// time within five minutes and each nonce once (replay protection).

export const SIGNATURE_WINDOW_SEC = 300;
const COMPONENTS = '("@method" "@target-uri" "content-digest")';

export function contentDigest(body: Buffer | string): string {
  return `sha-256=:${sha256b64(body)}:`;
}

function signatureBase(method: string, targetUri: string, digest: string, params: string): string {
  return [`"@method": ${method.toUpperCase()}`, `"@target-uri": ${targetUri}`, `"content-digest": ${digest}`, `"@signature-params": ${params}`].join('\n');
}

/** The headers that sign a request from this Square. */
export function signRequest(identity: Identity, method: string, targetUri: string, body: string, nowSec: number): Record<string, string> {
  const digest = contentDigest(body);
  const nonce = randomBytes(16).toString('base64url');
  const params = `${COMPONENTS};created=${nowSec};nonce="${nonce}";keyid="${identity.fingerprint}";alg="ed25519"`;
  const sig = identity.sign(Buffer.from(signatureBase(method, targetUri, digest, params)));
  return { 'content-digest': digest, 'signature-input': `sig1=${params}`, signature: `sig1=:${sig}:` };
}

export interface SignedBy {
  /** The signer's key as named (ed25519:<raw>); the caller checks it is the pinned one. */
  keyid: string;
  nonce: string;
  created: number;
}

export class SignatureError extends Error {}

const INPUT = /^sig1=\("@method" "@target-uri" "content-digest"\);created=(\d{1,12});nonce="([A-Za-z0-9_-]{16,64})";keyid="(ed25519:[A-Za-z0-9_-]{43})";alg="ed25519"$/;
const SIG = /^sig1=:([A-Za-z0-9+/]{86}={0,2}):$/;

/**
 * Checks a request's signature: the shape this Square signs, the body's digest, the time window, and the signature by
 * the key it names. `keyFor` returns the raw public key the keyid may stand for (the pinned key, or for a first contact
 * the key the request itself presents), or null to refuse. `useNonce` records a nonce, false if seen before.
 */
export function verifyRequest(
  req: { method: string; targetUri: string; body: Buffer; headers: { signatureInput?: string; signature?: string; contentDigest?: string } },
  nowSec: number,
  keyFor: (keyid: string) => string | null,
  useNonce: (nonce: string, keyid: string) => boolean,
): SignedBy {
  const input = INPUT.exec(req.headers.signatureInput ?? '');
  const sig = SIG.exec(req.headers.signature ?? '');
  if (!input || !sig) throw new SignatureError('unsigned');
  const digest = contentDigest(req.body);
  if (req.headers.contentDigest !== digest) throw new SignatureError('digest');
  const created = Number(input[1]);
  if (Math.abs(nowSec - created) > SIGNATURE_WINDOW_SEC) throw new SignatureError('time');
  const keyid = input[3]!;
  const raw = keyFor(keyid);
  if (!raw || `ed25519:${raw}` !== keyid) throw new SignatureError('key');
  const params = req.headers.signatureInput!.slice('sig1='.length);
  if (!verifyWith(raw, Buffer.from(signatureBase(req.method, req.targetUri, digest, params)), sig[1]!)) throw new SignatureError('signature');
  // Only a good signature spends a nonce (a forged one can't use up someone else's).
  if (!useNonce(input[2]!, keyid)) throw new SignatureError('replay');
  return { keyid, nonce: input[2]!, created };
}

// Responses are signed too, bound to the request they answer (its nonce and target URI), so the caller knows the answer
// came from the key it pinned, not from whoever holds the other Square's address or certificate (QC10-7).

function responseBase(status: number, digest: string, requestNonce: string, targetUri: string, params: string): string {
  return [`"@status": ${status}`, `"content-digest": ${digest}`, `"@request-nonce": ${requestNonce}`, `"@request-target-uri": ${targetUri}`, `"@signature-params": ${params}`].join('\n');
}

export function signResponse(identity: Identity, status: number, body: string, requestNonce: string, targetUri: string): Record<string, string> {
  const digest = contentDigest(body);
  const params = `("@status" "content-digest" "@request-nonce" "@request-target-uri");keyid="${identity.fingerprint}";alg="ed25519"`;
  return { 'content-digest': digest, 'signature-input': `sig1=${params}`, signature: `sig1=:${identity.sign(Buffer.from(responseBase(status, digest, requestNonce, targetUri, params)))}:` };
}

const RESPONSE_INPUT = /^sig1=\("@status" "content-digest" "@request-nonce" "@request-target-uri"\);keyid="(ed25519:[A-Za-z0-9_-]{43})";alg="ed25519"$/;

/** Whether a response is the pinned key's answer to this very request. */
export function responseSignedBy(pinnedKey: string, res: { status: number; body: Buffer; signatureInput?: string; signature?: string; contentDigest?: string }, requestNonce: string, targetUri: string): boolean {
  const input = RESPONSE_INPUT.exec(res.signatureInput ?? '');
  const sig = SIG.exec(res.signature ?? '');
  if (!input || !sig || input[1] !== `ed25519:${pinnedKey}`) return false;
  const digest = contentDigest(res.body);
  if (res.contentDigest !== digest) return false;
  return verifyWith(pinnedKey, Buffer.from(responseBase(res.status, digest, requestNonce, targetUri, res.signatureInput!.slice('sig1='.length))), sig[1]!);
}

/** The nonce a request's signature carries. */
export function nonceOf(headers: Record<string, string>): string {
  return /nonce="([^"]+)"/.exec(headers['signature-input'] ?? '')?.[1] ?? '';
}
