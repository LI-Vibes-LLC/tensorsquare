import { createHmac } from 'node:crypto';
import { newId, randomSecret, safeEqual, sha256hex, SquareError } from '@tensorsquare/contracts';
import type { DB } from '../db.js';
import { ownerGeneration } from './owner.js';

// Owner sessions: an HttpOnly, Secure, SameSite=Strict cookie plus a CSRF token the page sends back on
// every change. This replaces TensorBank's localStorage bearer, because a Square's UI is reachable from the internet.
// The cookie's secret is stored hashed. The CSRF token is derived from it (an HMAC keyed by the session secret), so
// every tab of one session shares it and the page can ask for it again after a reload. A session ends after 12 idle
// hours, 7 days in all, or when the owner's credentials change. Each session also records the passkey that made it (if
// one did: removing that passkey ends it) and when it last proved who is using it (auth_at: sign-in, or a later passkey
// tap or password and code), which a change like adding a passkey needs to be recent. A session a passkey made
// (N1 item 7) lasts 30 days, idle or not: sensitive actions in it need a fresh proof (item 8, requireFresh), so its
// length isn't its authority.

export const SESSION_COOKIE = '__Host-ts_session';
const IDLE_SEC = 12 * 60 * 60;
const ABSOLUTE_SEC = 7 * 24 * 60 * 60;
/** A passkey's session: 30 days, the idle limit too. */
export const PASSKEY_SESSION_SEC = 30 * 24 * 60 * 60;

/** How recent a proof of who is using a session must be for a change that needs one (adding a passkey). */
export const FRESH_AUTH_SEC = 10 * 60;

export interface Session {
  id: string;
  token: string;
  /** When this session last proved who is using it (seconds). */
  authAt: number;
  /** The passkey that made it, or null (password and code). */
  passkeyId: string | null;
}

export function csrfFor(token: string): string {
  return `tscsrf_${createHmac('sha256', token).update('tensorsquare-csrf-v1').digest('base64url')}`;
}

export function createSession(db: DB, generation: string, nowSec = Math.floor(Date.now() / 1000), opts: { passkeyId?: string } = {}): { token: string; csrf: string; id: string } {
  const token = randomSecret('tsses');
  const id = newId('session');
  db.transaction(() => {
    if (ownerGeneration(db) !== generation) throw new Error('The owner sign-in changed meanwhile; sign in again.');
    // A passkey removed while its sign-in was being checked makes no session (its removal ended the others).
    if (opts.passkeyId && !db.prepare('SELECT 1 FROM passkeys WHERE id = ?').get(opts.passkeyId)) throw new Error('That passkey was removed meanwhile; sign in again.');
    db.prepare("INSERT INTO sessions (id, token_hash, csrf_hash, generation, created_at, last_seen_at, expires_at, passkey_id, auth_at) VALUES (?, ?, '', ?, ?, ?, ?, ?, ?)").run(
      id,
      sha256hex(token),
      generation,
      nowSec,
      nowSec,
      nowSec + (opts.passkeyId ? PASSKEY_SESSION_SEC : ABSOLUTE_SEC),
      opts.passkeyId ?? null,
      nowSec,
    );
    // Old sessions are swept as new ones are made.
    db.prepare('DELETE FROM sessions WHERE expires_at <= ? OR last_seen_at <= ? - (CASE WHEN passkey_id IS NULL THEN ? ELSE ? END)').run(nowSec, nowSec, IDLE_SEC, PASSKEY_SESSION_SEC);
  }).immediate();
  return { token, csrf: csrfFor(token), id };
}

/** The live session for a cookie value, touched; null if unknown, expired, idle too long or from older credentials. */
export function sessionFor(db: DB, token: string | undefined, nowSec = Math.floor(Date.now() / 1000)): Session | null {
  if (!token || !/^tsses_[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const row = db.prepare('SELECT id, generation, last_seen_at, expires_at, auth_at, passkey_id FROM sessions WHERE token_hash = ?').get(sha256hex(token)) as
    | { id: string; generation: string; last_seen_at: number; expires_at: number; auth_at: number; passkey_id: string | null }
    | undefined;
  if (!row) return null;
  const idle = row.passkey_id ? PASSKEY_SESSION_SEC : IDLE_SEC;
  if (row.expires_at <= nowSec || row.last_seen_at <= nowSec - idle || row.generation !== ownerGeneration(db)) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(row.id);
    return null;
  }
  if (nowSec - row.last_seen_at >= 60) db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(nowSec, row.id);
  return { id: row.id, token, authAt: row.auth_at, passkeyId: row.passkey_id };
}

/** Whether a session proved who is using it recently enough for a change that needs that. */
export function isFresh(session: Session, nowSec = Math.floor(Date.now() / 1000)): boolean {
  return session.authAt > nowSec - FRESH_AUTH_SEC;
}

export const CONFIRM_MESSAGE = 'Confirm it’s you first: a passkey tap, or your password and code.';

/**
 * Sensitive actions (N1 item 8: widening a bot's permissions or an assistant's limits, connecting an assistant, export,
 * deleting records) need a recent proof of who is signed in. Releasing a held message doesn't.
 */
export function requireFresh(session: Session | undefined): void {
  if (!session || !isFresh(session)) throw new SquareError('CONFIRM_REQUIRED', CONFIRM_MESSAGE);
}

/** Records that a session just proved who is using it again (a passkey tap, or password and code). */
export function markAuthenticated(db: DB, sessionId: string, nowSec = Math.floor(Date.now() / 1000)): boolean {
  return db.prepare('UPDATE sessions SET auth_at = ? WHERE id = ?').run(nowSec, sessionId).changes === 1;
}

export function csrfMatches(session: Session, header: string | undefined): boolean {
  return typeof header === 'string' && header.length <= 100 && safeEqual(header, csrfFor(session.token));
}

export function endSession(db: DB, sessionId: string): void {
  db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
}

export function endAllSessions(db: DB): number {
  return db.prepare('DELETE FROM sessions').run().changes;
}

export function cookieHeader(token: string, maxAgeSec = ABSOLUTE_SEC): string {
  // __Host- requires Secure, Path=/ and no Domain. Browsers treat http://127.0.0.1 and localhost as secure contexts,
  // so the cookie works through the SSH tunnel too.
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=${maxAgeSec}`;
}

export function clearCookieHeader(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=0`;
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}
