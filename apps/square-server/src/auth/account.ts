import * as z from 'zod';
import { SquareError, sha256hex } from '@tensorsquare/contracts';
import { getSetting, setSetting } from '../db.js';
import type { Principal } from '../principals.js';
import type { Square } from '../square.js';
import { hashPassword, makeRecoveryCodes, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, OWNER_SIGNIN_HELD, ownerGeneration, ownerUsername, passwordMatches, sealOwnerSeed } from './owner.js';
import type { Session } from './sessions.js';
import { newTotpSecret, otpauthUri, verifyTotp } from './totp.js';

// Account recovery (S1; audit C4). Signed in, with a fresh proof (the routes ask for it), the owner can
// change their password, move to a new authenticator and make new recovery codes. A new password or authenticator signs
// out every other session (the generation changes) and keeps this one, re-tied to the new generation in the same
// transaction; new recovery codes end the other sessions too. The operator's reset (a one-time link, ops/setup.ts) replaces both, makes new codes, removes every passkey
// and session, and leaves a notice the owner sees on Today until they dismiss it. These protect the owner: each applies
// first and history follows (logAfterRestrictive).

const PENDING_MS = 10 * 60_000;
const PENDING_CONTEXT = 'totp-pending';
const MAX_PENDING_FAILURES = 5;
const RESET_NOTICE = 'account_reset_at';

const PasswordBody = z.object({ password: z.string().min(1).max(MAX_PASSWORD_LENGTH) }).strict();
const CodeBody = z.object({ code: z.string().max(20) }).strict();

function body<T extends z.ZodType>(schema: T, raw: unknown): z.infer<T> {
  const r = schema.safeParse(raw);
  if (!r.success) throw new SquareError('INVALID_REQUEST', 'The request is not valid.');
  return r.data;
}

/** A password the owner may set: the same rules as at setup, and not the username. */
export function checkNewPassword(sq: Square, password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) throw new SquareError('INVALID_REQUEST', `Password: ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters.`);
  if (password === ownerUsername(sq.db)) throw new SquareError('INVALID_REQUEST', 'The username and password must differ.');
}

/** This session carries on under the owner's new credentials; every other one ends, with its pending authenticator. */
function keepOnly(sq: Square, sessionId: string): number {
  sq.db.prepare('UPDATE sessions SET generation = ? WHERE id = ?').run(ownerGeneration(sq.db), sessionId);
  sq.db.prepare('DELETE FROM totp_pending WHERE session_id != ?').run(sessionId);
  return sq.db.prepare('DELETE FROM sessions WHERE id != ?').run(sessionId).changes;
}

/** The session is still this owner's (not ended, nor from earlier credentials) as the change is made. */
function stillLive(sq: Square, session: Session): void {
  if (!sq.db.prepare('SELECT 1 FROM sessions WHERE id = ? AND generation = ?').get(session.id, ownerGeneration(sq.db))) throw new SquareError('CONFLICT', 'Your sign-in changed meanwhile: sign in again.');
}

export async function changePassword(sq: Square, owner: Principal, session: Session, raw: unknown): Promise<{ changed: true; other_sessions_ended: number }> {
  const { password } = body(PasswordBody, raw);
  checkNewPassword(sq, password);
  const current = (sq.db.prepare('SELECT password_hash FROM owner WHERE id = 1').get() as { password_hash: string }).password_hash;
  if (await passwordMatches(current, password)) throw new SquareError('INVALID_REQUEST', 'That is your current password. Choose a new one.');
  const hashed = await hashPassword(password);
  const ended = sq.db
    .transaction(() => {
      stillLive(sq, session);
      sq.db.prepare('UPDATE owner SET password_hash = ?, updated_at = ? WHERE id = 1').run(hashed, new Date(sq.now()).toISOString());
      return keepOnly(sq, session.id);
    })
    .immediate();
  sq.logAfterRestrictive({ type: 'owner.password_changed', actor: owner.id, chain: [owner.id], subject: null, payload: { other_sessions_ended: ended } });
  return { changed: true, other_sessions_ended: ended };
}

/** A new authenticator, step one: its secret, kept sealed for this session for ten minutes until a code proves it. */
export function beginTotp(sq: Square, session: Session): { totp_secret: string; otpauth_uri: string; expires_at: string } {
  const secret = newTotpSecret();
  const expires = sq.now() + PENDING_MS;
  sq.db
    .prepare('INSERT INTO totp_pending (session_id, sealed, expires_ms, failures) VALUES (?, ?, ?, 0) ON CONFLICT(session_id) DO UPDATE SET sealed = excluded.sealed, expires_ms = excluded.expires_ms, failures = 0')
    .run(session.id, sq.sealer.seal(secret, `${PENDING_CONTEXT}:${session.id}`), expires);
  return { totp_secret: secret, otpauth_uri: otpauthUri(secret, sq.config.handle), expires_at: new Date(expires).toISOString() };
}

/** Step two: a code from the new authenticator replaces the old one. A wrong code changes nothing (five end the try). */
export function finishTotp(sq: Square, owner: Principal, session: Session, raw: unknown): { changed: true; other_sessions_ended: number } {
  const code = body(CodeBody, raw).code.replace(/\s+/g, '');
  const row = sq.db.prepare('SELECT sealed, expires_ms FROM totp_pending WHERE session_id = ? AND expires_ms > ? AND failures < ?').get(session.id, sq.now(), MAX_PENDING_FAILURES) as { sealed: string; expires_ms: number } | undefined;
  if (!row) throw new SquareError('CONFLICT', 'Start again: set up the new authenticator from the beginning.');
  const secret = sq.sealer.open(row.sealed, `${PENDING_CONTEXT}:${session.id}`);
  const step = verifyTotp(secret, code, 0, sq.now());
  if (step === null) {
    sq.db.prepare('UPDATE totp_pending SET failures = failures + 1 WHERE session_id = ?').run(session.id);
    // Not a 401 (QC1-4 of S1): the session is fine, and the app would take a 401 as signed out.
    throw new SquareError('FORBIDDEN', 'That code doesn’t match the new authenticator. Check the app’s clock and try the next code.');
  }
  const ended = sq.db
    .transaction(() => {
      stillLive(sq, session);
      // Used once: a second tab can't apply it again.
      if (sq.db.prepare('DELETE FROM totp_pending WHERE session_id = ? AND sealed = ?').run(session.id, row.sealed).changes !== 1) throw new SquareError('CONFLICT', 'Start again: set up the new authenticator from the beginning.');
      sq.db.prepare('UPDATE owner SET totp_secret = ?, totp_last_step = ?, updated_at = ? WHERE id = 1').run(sealOwnerSeed(sq.sealer, secret), step, new Date(sq.now()).toISOString());
      return keepOnly(sq, session.id);
    })
    .immediate();
  sq.logAfterRestrictive({ type: 'owner.totp_changed', actor: owner.id, chain: [owner.id], subject: null, payload: { other_sessions_ended: ended } });
  return { changed: true, other_sessions_ended: ended };
}

/**
 * Ten new recovery codes, shown once; every earlier one stops working, and every other session ends (QC1-3 of S1: one
 * signed in with a code that leaked goes with it), this one kept.
 */
export function renewRecoveryCodes(sq: Square, owner: Principal, session: Session): { recovery_codes: string[]; other_sessions_ended: number } {
  const codes = makeRecoveryCodes();
  const now = new Date(sq.now()).toISOString();
  const ended = sq.db
    .transaction(() => {
      stillLive(sq, session);
      sq.db.prepare('DELETE FROM recovery_codes').run();
      const ins = sq.db.prepare('INSERT INTO recovery_codes (code_hash, created_at) VALUES (?, ?)');
      for (const c of codes) ins.run(sha256hex(c), now);
      return keepOnly(sq, session.id);
    })
    .immediate();
  // The codes are handed over even if history can't take the entry now: they are never shown again.
  sq.logAfterRestrictive({ type: 'owner.recovery_codes_renewed', actor: owner.id, chain: [owner.id], subject: null, payload: { other_sessions_ended: ended } });
  return { recovery_codes: codes, other_sessions_ended: ended };
}

/**
 * The operator's reset (ops/setup.ts finishSetup with a reset link): a new password and authenticator, new codes, and
 * nothing of before kept that could sign in: passkeys (and the owner's passkey handle), sessions, pending
 * authenticators, sign-in failures. `consume` uses up the link in the same transaction.
 */
export async function resetOwner(sq: Square, a: { password: string; secret: string; step: number }, consume: () => void): Promise<string[]> {
  checkNewPassword(sq, a.password);
  const hashed = await hashPassword(a.password);
  const codes = makeRecoveryCodes();
  const now = new Date(sq.now()).toISOString();
  sq.db
    .transaction(() => {
      consume();
      sq.db.prepare('UPDATE owner SET password_hash = ?, totp_secret = ?, totp_last_step = ?, webauthn_user = NULL, updated_at = ? WHERE id = 1').run(hashed, sealOwnerSeed(sq.sealer, a.secret), a.step, now);
      sq.db.prepare('DELETE FROM recovery_codes').run();
      const ins = sq.db.prepare('INSERT INTO recovery_codes (code_hash, created_at) VALUES (?, ?)');
      for (const c of codes) ins.run(sha256hex(c), now);
      for (const t of ['passkeys', 'webauthn_challenges', 'sessions', 'totp_pending', 'login_failures']) sq.db.prepare(`DELETE FROM ${t}`).run();
      setSetting(sq.db, RESET_NOTICE, now);
      // New factors set: a restore's hold on sign-in ends (QC-a1-26).
      sq.db.prepare('DELETE FROM settings WHERE k = ?').run(OWNER_SIGNIN_HELD);
    })
    .immediate();
  return codes;
}

export interface AccountView {
  username: string | null;
  recovery_codes_left: number;
  passkeys: number;
  /** A reset link the operator issued that is still usable: the owner can cancel it. */
  reset_link: { issued_at: string; expires_at: string } | null;
  /** When the operator last reset the account, until the owner dismisses it. */
  reset_at: string | null;
}

export function accountView(sq: Square): AccountView {
  const n = (sql: string, ...args: unknown[]) => (sq.db.prepare(sql).get(...args) as { n: number }).n;
  const link = sq.db.prepare("SELECT created_ms, expires_ms FROM setup_tokens WHERE kind = 'reset' AND used_ms IS NULL AND revoked_ms IS NULL AND expires_ms > ? ORDER BY created_ms DESC LIMIT 1").get(sq.now()) as { created_ms: number; expires_ms: number } | undefined;
  return {
    username: ownerUsername(sq.db),
    recovery_codes_left: n('SELECT COUNT(*) AS n FROM recovery_codes WHERE used_at IS NULL'),
    passkeys: n('SELECT COUNT(*) AS n FROM passkeys'),
    reset_link: link ? { issued_at: new Date(link.created_ms).toISOString(), expires_at: new Date(link.expires_ms).toISOString() } : null,
    reset_at: getSetting(sq.db, RESET_NOTICE),
  };
}

/** The owner cancels a reset link they didn't ask for. */
export function revokeResetLink(sq: Square, owner: Principal): { revoked: number } {
  const n = sq.db.prepare("UPDATE setup_tokens SET revoked_ms = ? WHERE kind = 'reset' AND used_ms IS NULL AND revoked_ms IS NULL").run(sq.now()).changes;
  if (n) sq.logAfterRestrictive({ type: 'owner.reset_link_revoked', actor: owner.id, chain: [owner.id], subject: null, payload: {} });
  return { revoked: n };
}

export function dismissResetNotice(sq: Square): AccountView {
  sq.db.prepare('DELETE FROM settings WHERE k = ?').run(RESET_NOTICE);
  return accountView(sq);
}
