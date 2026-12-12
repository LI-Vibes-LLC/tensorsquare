import { randomBytes } from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import * as z from 'zod';
import { newId, nowIso, sha256hex, SquareError } from '@tensorsquare/contracts';
import { findSecrets } from '@tensorsquare/policy';
import type { Config } from '../config.js';
import type { DB } from '../db.js';
import { ownerGeneration, ownerUsername } from './owner.js';
import { FRESH_AUTH_SEC } from './sessions.js';

// Passkeys (N1): the owner signs in with one tap (Face ID, fingerprint or the device's PIN). User
// verification is required, so a passkey stands in for both the password and the authenticator code, which stay as the
// fallback. A passkey works only for the domain it was made for (its rp_id): a Square reached at its public address and
// at an extra one (the owner's tailnet name) has a passkey per address, unless both sit under the configured passkey domain
// (TS_PASSKEY_RP_ID). Addresses that are IP literals, and plain http other than localhost, can't use passkeys at all.
//
// Every ceremony's challenge is handed out once, stored by its hash with what it is for, the address it was given to
// and (adding a passkey, confirming) the session that asked; answering it takes it, so a replayed or late answer finds
// nothing. Sign-in never consults the password lockout (auth/owner.ts): failed passwords can't keep the owner out.

export const CHALLENGE_SEC = 5 * 60;
const MAX_PASSKEYS = 20;
/** Unanswered sign-in challenges kept at most (the oldest go first); a session's own are never pushed out. */
const MAX_OPEN_SIGN_INS = 1000;
const RP_NAME = 'TensorSquare';
const TRANSPORTS = new Set(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']);

export type Purpose = 'register' | 'sign_in' | 'confirm';

/** Where a ceremony runs: the passkey domain and the exact page origin the browser will report. */
export interface Rp {
  rpID: string;
  origin: string;
}

interface PasskeyRow {
  id: string;
  credential_id: string;
  public_key: Buffer;
  counter: number;
  transports: string;
  rp_id: string;
  name: string;
  backed_up: number;
  created_at: string;
  last_used_at: string | null;
}

interface ChallengeRow {
  hash: string;
  purpose: Purpose;
  rp_id: string;
  origin: string;
  session_id: string | null;
  expires_at: number;
}

export interface PasskeyView {
  id: string;
  name: string;
  /** The address (passkey domain) it works on. */
  rp_id: string;
  created_at: string;
  last_used_at: string | null;
  /** Synced by its provider (iCloud Keychain, Google Password Manager…) rather than kept on one device. */
  synced: boolean;
}

const nowSec = () => Math.floor(Date.now() / 1000);

/**
 * The passkey domain for a page at `origin`, or null where passkeys can't be used: an origin that isn't one of this
 * Square's own (publicUrl, extraOrigins), an IP address (WebAuthn has no domain for one), or plain http other than
 * localhost (not a secure context).
 */
export function rpFor(config: Pick<Config, 'publicUrl' | 'extraOrigins' | 'passkeyRpId'>, origin: string | undefined): Rp | null {
  if (!origin) return null;
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return null;
  }
  if (u.origin !== config.publicUrl && !config.extraOrigins.includes(u.origin)) return null;
  const host = u.hostname.toLowerCase();
  if (host.startsWith('[') || host.includes(':') || /^[0-9.]+$/.test(host)) return null;
  if (u.protocol !== 'https:' && host !== 'localhost') return null;
  const base = config.passkeyRpId;
  return { rpID: base && (host === base || host.endsWith(`.${base}`)) ? base : host, origin: u.origin };
}

// What a browser sends back (@simplewebauthn/browser's JSON forms), bounded before anything parses it.
const B64 = z.string().max(16 * 1024).regex(/^[A-Za-z0-9_-]*$/);
const Common = {
  id: B64.min(1).max(1400),
  rawId: B64.min(1).max(1400),
  type: z.literal('public-key'),
  clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
};
const Registration = z.object({
  ...Common,
  response: z.object({
    clientDataJSON: B64,
    attestationObject: B64,
    authenticatorData: B64.optional(),
    transports: z.array(z.string().max(20)).max(10).optional(),
    publicKeyAlgorithm: z.number().int().optional(),
    publicKey: B64.optional(),
  }),
});
const Authentication = z.object({
  ...Common,
  response: z.object({ clientDataJSON: B64, authenticatorData: B64, signature: B64, userHandle: B64.max(200).optional() }),
});

export const NOT_UNDERSTOOD = 'That isn’t a passkey answer this Square understands.';

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const r = schema.safeParse(raw);
  if (!r.success) throw new SquareError('INVALID_REQUEST', NOT_UNDERSTOOD);
  return r.data;
}

/** Whether `raw` has the shape of a sign-in answer (the gateway's stand-in answers as a Square would, QC1-4). */
export function isAuthenticationAnswer(raw: unknown): boolean {
  return Authentication.safeParse(raw).success;
}

function storeChallenge(db: DB, challenge: string, purpose: Purpose, rp: Rp, sessionId: string | null): void {
  const now = nowSec();
  db.transaction(() => {
    db.prepare('DELETE FROM webauthn_challenges WHERE expires_at <= ?').run(now);
    if (purpose === 'sign_in') {
      const open = (db.prepare("SELECT COUNT(*) AS n FROM webauthn_challenges WHERE purpose = 'sign_in'").get() as { n: number }).n;
      if (open >= MAX_OPEN_SIGN_INS)
        db.prepare("DELETE FROM webauthn_challenges WHERE hash IN (SELECT hash FROM webauthn_challenges WHERE purpose = 'sign_in' ORDER BY created_at LIMIT ?)").run(open - MAX_OPEN_SIGN_INS + 1);
    } else {
      // One open ceremony of a kind per session: asking again replaces the earlier one.
      db.prepare('DELETE FROM webauthn_challenges WHERE purpose = ? AND session_id = ?').run(purpose, sessionId);
    }
    db.prepare('INSERT INTO webauthn_challenges (hash, purpose, rp_id, origin, session_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      sha256hex(challenge),
      purpose,
      rp.rpID,
      rp.origin,
      sessionId,
      now,
      now + CHALLENGE_SEC,
    );
  }).immediate();
}

/**
 * Takes the challenge an answer names (whatever happens next, it can't be answered again). Null unless it was handed
 * out for this purpose, to this address (and session, where one asked), and hasn't expired.
 */
function takeChallenge(db: DB, clientDataJSON: string, purpose: Purpose, rp: Rp, sessionId: string | null): string | null {
  let challenge: unknown;
  try {
    challenge = (JSON.parse(Buffer.from(clientDataJSON, 'base64url').toString('utf8')) as { challenge?: unknown }).challenge;
  } catch {
    return null;
  }
  if (typeof challenge !== 'string' || challenge.length === 0 || challenge.length > 200) return null;
  const row = db.prepare('DELETE FROM webauthn_challenges WHERE hash = ? RETURNING *').get(sha256hex(challenge)) as ChallengeRow | undefined;
  if (!row || row.expires_at <= nowSec() || row.purpose !== purpose || row.rp_id !== rp.rpID || row.origin !== rp.origin) return null;
  if ((row.session_id ?? null) !== sessionId) return null;
  return challenge;
}

export const EXPIRED = 'That passkey request has run out or was already used. Try again.';
/**
 * The one answer to a failed passkey sign-in (QC2-1): run out, already used, not this Square's, or not verified all look
 * the same to an anonymous caller, as on an address that is no Square (shell.ts).
 */
export const SIGN_IN_FAILED = 'That passkey didn’t sign you in. Try again, or use your password and code.';
const NOT_OURS = 'That passkey isn’t one of this Square’s owner’s passkeys for this address.';

function transportsOf(row: PasskeyRow): AuthenticatorTransport[] {
  try {
    const t = JSON.parse(row.transports) as unknown;
    return Array.isArray(t) ? (t.filter((x) => typeof x === 'string' && TRANSPORTS.has(x)) as AuthenticatorTransport[]) : [];
  } catch {
    return [];
  }
}

function view(row: PasskeyRow): PasskeyView {
  return { id: row.id, name: row.name, rp_id: row.rp_id, created_at: row.created_at, last_used_at: row.last_used_at, synced: row.backed_up === 1 };
}

/**
 * A name as the owner gave it: one line, no control characters, at most 60 characters, and never something that looks
 * like a password, key or token (QC5-1): names are stored and written to history.
 */
export function passkeyName(raw: unknown, rp: Rp): string {
  const s = typeof raw === 'string' ? raw.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim() : '';
  if (findSecrets(s).length) throw new SquareError('INVALID_REQUEST', 'The name looks like a password, key or token. Choose another.');
  return s.slice(0, 60) || `Passkey for ${rp.rpID}`;
}

export function listPasskeys(db: DB): PasskeyView[] {
  return (db.prepare('SELECT * FROM passkeys ORDER BY created_at').all() as PasskeyRow[]).map(view);
}

export function hasPasskeyFor(db: DB, rpID: string): boolean {
  return db.prepare('SELECT 1 FROM passkeys WHERE rp_id = ?').get(rpID) !== undefined;
}

/** The owner's WebAuthn user handle (random, made with the first passkey): names the account inside every passkey. */
function userHandle(db: DB): string {
  db.prepare('UPDATE owner SET webauthn_user = ? WHERE id = 1 AND webauthn_user IS NULL').run(randomBytes(32).toString('base64url'));
  const h = (db.prepare('SELECT webauthn_user FROM owner WHERE id = 1').get() as { webauthn_user: string | null } | undefined)?.webauthn_user;
  if (!h) throw new SquareError('CONFLICT', 'This Square has no owner yet.');
  return h;
}

// Sign-in (no session yet)

export async function signInOptions(db: DB, rp: Rp): Promise<PublicKeyCredentialRequestOptionsJSON> {
  // No allowCredentials: the browser offers whichever of this domain's passkeys it holds (discoverable credentials), and
  // the answer says nothing about which passkeys, if any, this Square knows.
  const opts = await generateAuthenticationOptions({ rpID: rp.rpID, userVerification: 'required', timeout: CHALLENGE_SEC * 1000 });
  storeChallenge(db, opts.challenge, 'sign_in', rp, null);
  return opts;
}

/** Checks a passkey answer against one of the owner's passkeys for this address; returns that passkey's id. */
async function verifyAssertion(db: DB, rp: Rp, raw: unknown, purpose: 'sign_in' | 'confirm', sessionId: string | null): Promise<string> {
  const response = parse(Authentication, raw) as AuthenticationResponseJSON;
  const challenge = takeChallenge(db, response.response.clientDataJSON, purpose, rp, sessionId);
  if (!challenge) throw new SquareError('UNAUTHENTICATED', EXPIRED);
  const pk = db.prepare('SELECT * FROM passkeys WHERE credential_id = ? AND rp_id = ?').get(response.id, rp.rpID) as PasskeyRow | undefined;
  if (!pk) throw new SquareError('UNAUTHENTICATED', NOT_OURS);
  const handle = (db.prepare('SELECT webauthn_user FROM owner WHERE id = 1').get() as { webauthn_user: string | null } | undefined)?.webauthn_user;
  if (!handle || (response.response.userHandle !== undefined && response.response.userHandle !== handle)) throw new SquareError('UNAUTHENTICATED', NOT_OURS);
  let info;
  try {
    const out = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpID,
      credential: { id: pk.credential_id, publicKey: new Uint8Array(pk.public_key), counter: pk.counter, transports: transportsOf(pk) },
      requireUserVerification: true,
    });
    if (!out.verified || !out.authenticationInfo.userVerified) throw new Error('not verified');
    info = out.authenticationInfo;
  } catch {
    throw new SquareError('UNAUTHENTICATED', 'That passkey couldn’t be checked. Try again, or sign in with your password and code.');
  }
  // A counter that went backwards was refused above (a cloned authenticator); a concurrent use keeps the larger.
  const changed = db
    .prepare('UPDATE passkeys SET counter = MAX(counter, ?), backed_up = ?, last_used_at = ? WHERE id = ?')
    .run(info.newCounter, info.credentialBackedUp ? 1 : 0, nowIso(), pk.id).changes;
  if (changed !== 1) throw new SquareError('UNAUTHENTICATED', NOT_OURS);
  return pk.id;
}

export async function verifySignIn(db: DB, rp: Rp, raw: unknown): Promise<{ passkeyId: string; generation: string }> {
  // The answer's shape is checked first, as on an address that is no Square (400 for both).
  parse(Authentication, raw);
  const generation = ownerGeneration(db);
  try {
    if (!generation) throw new SquareError('UNAUTHENTICATED', NOT_OURS);
    const passkeyId = await verifyAssertion(db, rp, raw, 'sign_in', null);
    return { passkeyId, generation };
  } catch (e) {
    if (e instanceof SquareError && e.code === 'UNAUTHENTICATED') throw new SquareError('UNAUTHENTICATED', SIGN_IN_FAILED);
    throw e;
  }
}

// Confirming it's the owner, inside a session (a fresh passkey tap)

export async function confirmOptions(db: DB, rp: Rp, sessionId: string): Promise<PublicKeyCredentialRequestOptionsJSON> {
  const mine = db.prepare('SELECT * FROM passkeys WHERE rp_id = ?').all(rp.rpID) as PasskeyRow[];
  if (!mine.length) throw new SquareError('CONFLICT', 'There’s no passkey for this address yet: confirm with your password and code.');
  const opts = await generateAuthenticationOptions({
    rpID: rp.rpID,
    userVerification: 'required',
    timeout: CHALLENGE_SEC * 1000,
    allowCredentials: mine.map((p) => ({ id: p.credential_id, transports: transportsOf(p) })),
  });
  storeChallenge(db, opts.challenge, 'confirm', rp, sessionId);
  return opts;
}

export async function verifyConfirm(db: DB, rp: Rp, raw: unknown, sessionId: string): Promise<string> {
  return verifyAssertion(db, rp, raw, 'confirm', sessionId);
}

// Adding a passkey (a session that proved who it is recently: sessions.ts isFresh)

export async function registerOptions(db: DB, rp: Rp, sessionId: string, squareHandle: string): Promise<PublicKeyCredentialCreationOptionsJSON> {
  const username = ownerUsername(db);
  if (!username) throw new SquareError('CONFLICT', 'This Square has no owner yet.');
  if ((db.prepare('SELECT COUNT(*) AS n FROM passkeys').get() as { n: number }).n >= MAX_PASSKEYS)
    throw new SquareError('CONFLICT', `There are already ${MAX_PASSKEYS} passkeys: remove one first.`);
  const mine = db.prepare('SELECT * FROM passkeys WHERE rp_id = ?').all(rp.rpID) as PasskeyRow[];
  const opts = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: rp.rpID,
    userName: username,
    userID: new Uint8Array(Buffer.from(userHandle(db), 'base64url')),
    userDisplayName: `${username} (${squareHandle})`,
    attestationType: 'none',
    // The same authenticator isn't added twice for one address.
    excludeCredentials: mine.map((p) => ({ id: p.credential_id, transports: transportsOf(p) })),
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
    timeout: CHALLENGE_SEC * 1000,
  });
  storeChallenge(db, opts.challenge, 'register', rp, sessionId);
  return opts;
}

/** A checked new passkey, not yet usable: committed (commitPasskey) only once history has the change. */
export interface NewPasskey {
  id: string;
  credentialId: string;
  publicKey: Buffer;
  counter: number;
  transports: string[];
  rpID: string;
  name: string;
  backedUp: boolean;
}

/** Checks the browser's answer to registerOptions. Nothing is stored yet. */
export async function checkRegistration(db: DB, rp: Rp, raw: unknown, sessionId: string, name: unknown): Promise<NewPasskey> {
  const response = parse(Registration, raw) as RegistrationResponseJSON;
  const challenge = takeChallenge(db, response.response.clientDataJSON, 'register', rp, sessionId);
  if (!challenge) throw new SquareError('UNAUTHENTICATED', EXPIRED);
  let info;
  try {
    const out = await verifyRegistrationResponse({ response, expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.rpID, requireUserVerification: true });
    if (!out.verified || !out.registrationInfo.userVerified) throw new Error('not verified');
    info = out.registrationInfo;
  } catch {
    throw new SquareError('INVALID_REQUEST', 'That passkey couldn’t be added. Try again.');
  }
  if (db.prepare('SELECT 1 FROM passkeys WHERE credential_id = ?').get(info.credential.id)) throw new SquareError('CONFLICT', 'That passkey is already added.');
  return {
    id: newId('passkey'),
    credentialId: info.credential.id,
    publicKey: Buffer.from(info.credential.publicKey),
    counter: info.credential.counter,
    transports: (response.response.transports ?? []).filter((t) => TRANSPORTS.has(t)),
    rpID: rp.rpID,
    name: passkeyName(name, rp),
    backedUp: info.credentialBackedUp,
  };
}

/**
 * Makes a checked passkey usable (QC1-1): only if the session that asked is still signed in, under the owner's current
 * credentials, and proved who it is recently (allowing the ceremony's own five minutes). Checked in the transaction
 * that adds it, so a sign-out, a removal of that session's passkey or a credential change meanwhile adds nothing.
 */
export function commitPasskey(db: DB, p: NewPasskey, sessionId: string): PasskeyView {
  db.transaction(() => {
    const s = db.prepare('SELECT generation, auth_at, expires_at FROM sessions WHERE id = ?').get(sessionId) as { generation: string; auth_at: number; expires_at: number } | undefined;
    const now = nowSec();
    if (!s || s.generation !== ownerGeneration(db) || s.expires_at <= now || s.auth_at <= now - FRESH_AUTH_SEC - CHALLENGE_SEC)
      throw new SquareError('UNAUTHENTICATED', 'Sign in again.');
    if ((db.prepare('SELECT COUNT(*) AS n FROM passkeys').get() as { n: number }).n >= MAX_PASSKEYS)
      throw new SquareError('CONFLICT', `There are already ${MAX_PASSKEYS} passkeys: remove one first.`);
    if (db.prepare('SELECT 1 FROM passkeys WHERE credential_id = ?').get(p.credentialId)) throw new SquareError('CONFLICT', 'That passkey is already added.');
    db.prepare('INSERT INTO passkeys (id, credential_id, public_key, counter, transports, rp_id, name, backed_up, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)').run(
      p.id,
      p.credentialId,
      p.publicKey,
      p.counter,
      JSON.stringify(p.transports),
      p.rpID,
      p.name,
      p.backedUp ? 1 : 0,
      nowIso(),
    );
  }).immediate();
  return view(db.prepare('SELECT * FROM passkeys WHERE id = ?').get(p.id) as PasskeyRow);
}

export function renamePasskey(db: DB, id: string, name: unknown): PasskeyView {
  const row = db.prepare('SELECT * FROM passkeys WHERE id = ?').get(id) as PasskeyRow | undefined;
  if (!row) throw new SquareError('NOT_FOUND', 'No such passkey.');
  db.prepare('UPDATE passkeys SET name = ? WHERE id = ?').run(passkeyName(name, { rpID: row.rp_id, origin: '' }), id);
  return view(db.prepare('SELECT * FROM passkeys WHERE id = ?').get(id) as PasskeyRow);
}

/** Removes a passkey and ends every session it made (other sessions stay). Returns what it removed, or null. */
export function removePasskey(db: DB, id: string): { passkey: PasskeyView; sessionsEnded: number } | null {
  return db
    .transaction(() => {
      const row = db.prepare('SELECT * FROM passkeys WHERE id = ?').get(id) as PasskeyRow | undefined;
      if (!row) return null;
      db.prepare('DELETE FROM passkeys WHERE id = ?').run(id);
      const sessionsEnded = db.prepare('DELETE FROM sessions WHERE passkey_id = ?').run(id).changes;
      return { passkey: view(row), sessionsEnded };
    })
    .immediate();
}
