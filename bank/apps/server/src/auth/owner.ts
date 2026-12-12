import { hash, verify } from '@node-rs/argon2';
import { randomBytes } from 'node:crypto';
import type { DB } from '../db/db.js';
import { nowIso, sha256hex } from '../util.js';
import { verifyTotp } from './totp.js';

// Argon2id (algorithm 2) per OWASP guidance: 64 MiB, 3 passes.
const ARGON2 = { algorithm: 2, memoryCost: 65536, timeCost: 3, parallelism: 1 } as const;
const MAX_FAILURES = 5;
const LOCKOUT_SEC = 15 * 60;
export const MIN_PASSWORD_LENGTH = 12;
/** The longest password accepted anywhere: creating, changing, signing in and confirming a change (one limit, so a
 * password that signs in can always confirm account maintenance too). */
export const MAX_PASSWORD_LENGTH = 1024;
/** A display label only; sign-in never asks for it. Restricted so a pasted password stands out. */
export const USERNAME_PATTERN = /^[a-z][a-z0-9._-]{0,31}$/;

interface OwnerRow {
  username: string;
  password_hash: string;
  totp_secret: string;
  totp_last_step: number;
  failed_logins: number;
  locked_until: number;
}

export function hasOwner(db: DB): boolean {
  return db.prepare('SELECT 1 FROM owner WHERE id = 1').get() !== undefined;
}

/**
 * Identifies the current owner credentials. It changes when the owner is reset or recreated (or
 * the password or authenticator changes), so anything authorised under an earlier generation,
 * such as a half-finished approval, stops working.
 */
export function ownerGeneration(db: DB): string | null {
  const o = db.prepare('SELECT created_at, password_hash, totp_secret FROM owner WHERE id = 1').get() as
    | { created_at: string; password_hash: string; totp_secret: string }
    | undefined;
  return o ? sha256hex(`${o.created_at}\n${o.password_hash}\n${o.totp_secret}`) : null;
}

export function ownerUsername(db: DB): string | undefined {
  return (db.prepare('SELECT username FROM owner WHERE id = 1').get() as { username: string } | undefined)?.username;
}

function newRecoveryCode(): string {
  const raw = randomBytes(9).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, 'x');
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

function normalizeRecoveryCode(code: string): string {
  return code.trim().toLowerCase();
}

/** Creates the single owner account. Returns the one-time recovery codes (shown once, stored hashed). */
export async function createOwner(db: DB, o: { username: string; password: string; totpSecret: string }): Promise<string[]> {
  if (o.password.length < MIN_PASSWORD_LENGTH) throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  if (o.password.length > MAX_PASSWORD_LENGTH) throw new Error(`Password must be at most ${MAX_PASSWORD_LENGTH} characters`);
  if (!USERNAME_PATTERN.test(o.username)) throw new Error('Username must be lowercase letters, digits, ".", "_" or "-"');
  if (o.username === o.password) throw new Error('Username and password must differ');
  if (hasOwner(db)) throw new Error('Owner already exists');
  const passwordHash = await hash(o.password, ARGON2);
  const codes = Array.from({ length: 10 }, newRecoveryCode);
  const now = nowIso();
  db.transaction(() => {
    db.prepare(
      'INSERT INTO owner (id, username, password_hash, totp_secret, created_at, updated_at) VALUES (1, ?, ?, ?, ?, ?)',
    ).run(o.username, passwordHash, o.totpSecret, now, now);
    const ins = db.prepare('INSERT INTO recovery_codes (code_hash, created_at) VALUES (?, ?)');
    for (const c of codes) ins.run(sha256hex(normalizeRecoveryCode(c)), now);
  })();
  return codes;
}

/**
 * generation: the owner credentials that signed in (ownerGeneration). Whatever the sign-in grants
 * (an admin session, an OAuth code) must be created in a transaction that checks it is still
 * current, so an owner reset committed in between voids it.
 */
export type LoginResult = { ok: true; usedRecoveryCode: boolean; generation: string } | { ok: false; reason: 'no_owner' | 'locked' | 'invalid' };

/** Password plus a TOTP code or an unused recovery code. Locks for 15 minutes after 5 failures. */
export async function verifyOwnerLogin(db: DB, password: string, secondFactor: string, nowMs = Date.now()): Promise<LoginResult> {
  const owner = db.prepare('SELECT * FROM owner WHERE id = 1').get() as OwnerRow | undefined;
  if (!owner) return { ok: false, reason: 'no_owner' };
  const now = Math.floor(nowMs / 1000);
  if (owner.locked_until > now) return { ok: false, reason: 'locked' };

  const passwordOk = password.length > 0 && password.length <= MAX_PASSWORD_LENGTH && (await verify(owner.password_hash, password));

  // The rest decides on fresh state in one immediate transaction: concurrent attempts (including
  // from another process) can't both use one TOTP step or recovery code, or lose a failure count.
  return db
    .transaction((): LoginResult => {
      const cur = db.prepare('SELECT * FROM owner WHERE id = 1').get() as OwnerRow | undefined;
      if (!cur) return { ok: false, reason: 'no_owner' };
      if (cur.locked_until > now) return { ok: false, reason: 'locked' };
      let totpStep: number | null = null;
      let recoveryHash: string | null = null;
      // A password change while Argon2 ran invalidates this check.
      if (passwordOk && cur.password_hash === owner.password_hash) {
        const factor = secondFactor.trim();
        totpStep = verifyTotp(cur.totp_secret, factor, cur.totp_last_step, nowMs);
        if (totpStep === null && factor.length > 6) {
          const h = sha256hex(normalizeRecoveryCode(factor));
          if (db.prepare('UPDATE recovery_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL').run(nowIso(), h).changes === 1) recoveryHash = h;
        }
      }
      if (totpStep === null && recoveryHash === null) {
        const failures = cur.failed_logins + 1;
        const lockedUntil = failures >= MAX_FAILURES ? now + LOCKOUT_SEC : 0;
        db.prepare('UPDATE owner SET failed_logins = ?, locked_until = ?, updated_at = ? WHERE id = 1').run(lockedUntil ? 0 : failures, lockedUntil, nowIso());
        return { ok: false, reason: lockedUntil ? 'locked' : 'invalid' };
      }
      db.prepare('UPDATE owner SET failed_logins = 0, locked_until = 0, totp_last_step = MAX(totp_last_step, ?), updated_at = ? WHERE id = 1').run(totpStep ?? 0, nowIso());
      return { ok: true, usedRecoveryCode: recoveryHash !== null, generation: ownerGeneration(db)! };
    })
    .immediate();
}

/**
 * Deletes the owner account so it can be created again: password, authenticator secret, recovery
 * codes, admin sessions, pending OAuth codes and every OAuth token. Records and connections stay.
 * Run VACUUM afterwards so the deleted values don't linger in free pages.
 */
export function resetOwner(db: DB): { revokedTokens: number } {
  return db.transaction(() => {
    db.prepare('DELETE FROM recovery_codes').run();
    db.prepare('DELETE FROM owner').run();
    db.prepare('DELETE FROM admin_sessions').run();
    db.prepare('DELETE FROM oauth_codes').run();
    const revoked = db.prepare('UPDATE oauth_tokens SET revoked_at = unixepoch() WHERE revoked_at IS NULL').run().changes;
    // MCP event subscriptions are made under those sign-ins: gone with them, their deliveries called off (QC384-2).
    db.prepare("UPDATE wake_deliveries SET outcome = 'cancelled', error = 'The owner account was reset.', next_attempt_at = NULL, lease_until = NULL WHERE route = 'mcp-events' AND outcome IN ('retrying', 'sending')").run();
    db.prepare('DELETE FROM event_subscriptions').run();
    db.prepare('DELETE FROM event_verifications').run();
    return { revokedTokens: revoked };
  })();
}

export function unusedRecoveryCodes(db: DB): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM recovery_codes WHERE used_at IS NULL').get() as { n: number }).n;
}

/**
 * Replaces every recovery code with ten new ones (shown once, stored hashed). The caller re-checks the owner first and
 * passes the generation that check returned: if the owner's credentials changed since, nothing is replaced.
 */
export function regenerateRecoveryCodes(db: DB, generation?: string): string[] {
  const codes = Array.from({ length: 10 }, newRecoveryCode);
  const now = nowIso();
  db.transaction(() => {
    if (generation !== undefined && ownerGeneration(db) !== generation) throw new Error('The owner sign-in changed meanwhile; sign in again.');
    db.prepare('DELETE FROM recovery_codes').run();
    const ins = db.prepare('INSERT INTO recovery_codes (code_hash, created_at) VALUES (?, ?)');
    for (const c of codes) ins.run(sha256hex(normalizeRecoveryCode(c)), now);
  })();
  return codes;
}

/**
 * Sets a new password (the caller re-checks the owner first and passes the generation that check returned). Its
 * generation changes, so earlier approvals stop. If the owner's credentials changed while the new one was hashed
 * (another change, a reset), nothing is changed. `then` runs in the same transaction (ending sessions).
 */
export async function changeOwnerPassword(db: DB, password: string, generation: string, then?: () => void): Promise<void> {
  if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  if (password.length > MAX_PASSWORD_LENGTH) throw new Error(`Password must be at most ${MAX_PASSWORD_LENGTH} characters`);
  if (password === ownerUsername(db)) throw new Error('Username and password must differ');
  const h = await hash(password, ARGON2);
  db.transaction(() => {
    if (ownerGeneration(db) !== generation) throw new Error('The owner sign-in changed meanwhile; sign in again.');
    db.prepare('UPDATE owner SET password_hash = ?, updated_at = ? WHERE id = 1').run(h, nowIso());
    then?.();
  }).immediate();
}
