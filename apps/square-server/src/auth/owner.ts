import { hash, verify } from '@node-rs/argon2';
import { randomBytes } from 'node:crypto';
import { newId, nowIso, sha256hex } from '@tensorsquare/contracts';
import { DEFAULT_WORKSPACE, getSetting, type DB } from '../db.js';
import type { Sealer } from '../sealed.js';
import { verifyTotp } from './totp.js';

// The owner account (TensorBank's model, auth/owner.ts): password (Argon2id) plus TOTP or a one-time recovery code,
// with a lockout per source address. Passkeys (auth/passkeys.ts, N1) sign in without either and are never refused by
// that lock. The owner is also a principal (kind owner), so what they do is attributed like everything else.

const ARGON2 = { algorithm: 2, memoryCost: 65536, timeCost: 3, parallelism: 1 } as const;
const MAX_FAILURES = 5;
const LOCKOUT_SEC = 15 * 60;
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 1024;
export const USERNAME_PATTERN = /^[a-z][a-z0-9._-]{0,31}$/;

interface OwnerRow {
  principal_id: string;
  username: string;
  password_hash: string;
  totp_secret: string;
  totp_last_step: number;
  failed_logins: number;
  locked_until: number;
  created_at: string;
}

// The authenticator seed is sealed with the instance's seal key (QC14-5): a copy of square.db alone doesn't give the
// second factor. A seed from before (base32, never containing ".") is sealed at the next start (sealOwnerTotp).
/** The owner's authenticator seed is sealed in this context (backup verification opens it too, M3-3). */
export const OWNER_TOTP_CONTEXT = 'owner-totp';
/**
 * Set by a restore (backup/after-restore.ts, QC-a1-26): the copy's password and authenticator may be ones the owner has
 * since replaced, so they open no session until the operator's reset link (owner:reset) has set new ones (resetOwner
 * clears it). Its value is when the restore began.
 */
export const OWNER_SIGNIN_HELD = 'owner_signin_held';
export const SIGNIN_HELD_MESSAGE = 'This Square was restored from a recovery point: sign-in opens again once its operator gives you a reset link (owner:reset) and you set a new password and authenticator.';
const TOTP_CONTEXT = OWNER_TOTP_CONTEXT;
const isSealed = (v: string) => v.startsWith('v1.');

function totpSeed(stored: string, sealer: Sealer): string {
  return isSealed(stored) ? sealer.open(stored, TOTP_CONTEXT) : stored;
}

/** Seals a seed stored before QC14-5. Sessions made under the old form end (the owner signs in again once). */
export function sealOwnerTotp(db: DB, sealer: Sealer): boolean {
  const o = db.prepare('SELECT totp_secret FROM owner WHERE id = 1').get() as { totp_secret: string } | undefined;
  if (!o || isSealed(o.totp_secret)) return false;
  return db.prepare('UPDATE owner SET totp_secret = ?, updated_at = ? WHERE id = 1 AND totp_secret = ?').run(sealer.seal(o.totp_secret, TOTP_CONTEXT), nowIso(), o.totp_secret).changes === 1;
}

export function hasOwner(db: DB): boolean {
  return db.prepare('SELECT 1 FROM owner WHERE id = 1').get() !== undefined;
}

export function ownerPrincipalId(db: DB): string | null {
  return (db.prepare('SELECT principal_id FROM owner WHERE id = 1').get() as { principal_id: string } | undefined)?.principal_id ?? null;
}

/** Changes whenever the owner's credentials do, so sessions and approvals made under earlier ones stop working. */
export function ownerGeneration(db: DB): string | null {
  const o = db.prepare('SELECT created_at, password_hash, totp_secret FROM owner WHERE id = 1').get() as Pick<OwnerRow, 'created_at' | 'password_hash' | 'totp_secret'> | undefined;
  return o ? sha256hex(`${o.created_at}\n${o.password_hash}\n${o.totp_secret}`) : null;
}

export function ownerUsername(db: DB): string | null {
  return (db.prepare('SELECT username FROM owner WHERE id = 1').get() as { username: string } | undefined)?.username ?? null;
}

/** The owner's authenticator seed as stored (sealed; account.ts changes it). */
export function sealOwnerSeed(sealer: Sealer, seed: string): string {
  return sealer.seal(seed, TOTP_CONTEXT);
}

/** A password hashed as the owner's is (account.ts changes it). */
export function hashPassword(password: string): Promise<string> {
  return hash(password, ARGON2);
}

/** Whether a password is the one this hash was made from. */
export function passwordMatches(passwordHash: string, password: string): Promise<boolean> {
  return verify(passwordHash, password).catch(() => false);
}

/** Ten new recovery codes (shown once; stored hashed). */
export function makeRecoveryCodes(): string[] {
  return Array.from({ length: 10 }, newRecoveryCode);
}

function newRecoveryCode(): string {
  const raw = randomBytes(9).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, 'x');
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

/** Creates the single owner (and their principal). Returns the ten recovery codes, shown once and stored hashed. */
/** `inTx`, if given, runs inside the transaction that makes the account (a setup link is used up there, ops/setup.ts). */
export async function createOwner(db: DB, sealer: Sealer, o: { username: string; password: string; totpSecret: string }, inTx?: () => void): Promise<string[]> {
  if (o.password.length < MIN_PASSWORD_LENGTH) throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  // The same limit sign-in applies: a longer password could be set but never used.
  if (o.password.length > MAX_PASSWORD_LENGTH) throw new Error(`Password must be at most ${MAX_PASSWORD_LENGTH} characters`);
  if (!USERNAME_PATTERN.test(o.username)) throw new Error('Username must be lowercase letters, digits, ".", "_" or "-"');
  if (o.username === o.password) throw new Error('Username and password must differ');
  if (hasOwner(db)) throw new Error('Owner already exists');
  // A restore not yet in history comes first (QC23-11): the restored chain begins with it.
  if (db.prepare("SELECT 1 FROM settings WHERE k = 'restore_receipt'").get()) throw new Error('A restore is waiting to be recorded in history: run restore again first.');
  const passwordHash = await hash(o.password, ARGON2);
  const codes = makeRecoveryCodes();
  const now = nowIso();
  db.transaction(() => {
    if (hasOwner(db)) throw new Error('Owner already exists');
    // Again here, under the write lock (QC24-5): a restore may have committed while the password was hashed.
    if (db.prepare("SELECT 1 FROM settings WHERE k = 'restore_receipt'").get()) throw new Error('A restore is waiting to be recorded in history: run restore again first.');
    // A restored Square (backup/restore.ts) already has its owner principal, with everything it did attributed to it:
    // the new owner account takes it over (its name follows the new username) rather than becoming a second owner.
    const restored = db.prepare("SELECT id FROM principals WHERE workspace_id = ? AND kind = 'owner' ORDER BY created_at LIMIT 1").get(DEFAULT_WORKSPACE) as { id: string } | undefined;
    const pid = restored?.id ?? newId('principal');
    if (restored) db.prepare("UPDATE principals SET name = ?, name_key = ?, status = 'active', updated_at = ? WHERE id = ?").run(o.username, o.username.toLowerCase(), now, pid);
    else
      db.prepare(
        "INSERT INTO principals (id, workspace_id, kind, name, name_key, vendor, description, status, reachability, acts_as, rules, created_at, updated_at) VALUES (?, ?, 'owner', ?, ?, NULL, 'Owner of this Square', 'active', '[\"none\"]', 'own_identity', '[]', ?, ?)",
      ).run(pid, DEFAULT_WORKSPACE, o.username, o.username.toLowerCase(), now, now);
    db.prepare('INSERT INTO owner (id, principal_id, username, password_hash, totp_secret, created_at, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?)').run(pid, o.username, passwordHash, sealer.seal(o.totpSecret, TOTP_CONTEXT), now, now);
    db.prepare("INSERT OR IGNORE INTO memberships (workspace_id, principal_id, role, created_at) VALUES (?, ?, 'owner', ?)").run(DEFAULT_WORKSPACE, pid, now);
    const ins = db.prepare('INSERT INTO recovery_codes (code_hash, created_at) VALUES (?, ?)');
    for (const c of codes) ins.run(sha256hex(c), now);
    inTx?.();
  }).immediate();
  return codes;
}

export type LoginResult = { ok: true; generation: string; usedRecoveryCode: boolean } | { ok: false; reason: 'no_owner' | 'locked' | 'invalid' | 'held' };

/** What a recovery code looks like (newRecoveryCode), with or without its dashes. */
export const RECOVERY_SHAPE = /^[a-z0-9]{4}-?[a-z0-9]{4}-?[a-z0-9]{4}$/i;

/**
 * The address a sign-in attempt counts against (audit C3): an IPv4 address, or an IPv6 address's /64 (one household or
 * host usually holds a whole /64). Behind the host's gateway or `tailscale serve` this is the client's address (app.ts
 * trusts loopback proxies).
 */
export function loginSource(ip: string | undefined): string {
  const a = (ip ?? '').trim().toLowerCase().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');
  if (!a.includes(':')) return a || 'unknown';
  const [head = '', tail = ''] = a.split('::', 2);
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const full = a.includes('::') ? [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  const prefix = full.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '') || '0');
  return `${prefix.join(':')}::/64`;
}

function lockedUntil(db: DB, source: string): number {
  return (db.prepare('SELECT locked_until FROM login_failures WHERE source = ?').get(source) as { locked_until: number } | undefined)?.locked_until ?? 0;
}

/**
 * Password plus a TOTP code or an unused recovery code. Five failures from one source address lock sign-in from that
 * address for 15 minutes (audit C3: one address can no longer lock the owner out everywhere). A locked address may
 * still try a recovery code: the lock never stands between the owner and their recovery codes. Passkey sign-in doesn't
 * come here, so no number of failures here refuses it.
 */
export async function verifyOwnerLogin(db: DB, sealer: Sealer, password: string, secondFactor: string, source: string, nowMs = Date.now()): Promise<LoginResult> {
  const owner = db.prepare('SELECT * FROM owner WHERE id = 1').get() as OwnerRow | undefined;
  if (!owner) return { ok: false, reason: 'no_owner' };
  // After a restore, neither the password nor any code is even tried (QC-a1-26): nothing to guess against, no lock.
  if (getSetting(db, OWNER_SIGNIN_HELD) !== null) return { ok: false, reason: 'held' };
  const now = Math.floor(nowMs / 1000);
  const factor = secondFactor.trim();
  const recoveryShaped = RECOVERY_SHAPE.test(factor);
  if (lockedUntil(db, source) > now && !recoveryShaped) return { ok: false, reason: 'locked' };
  const passwordOk = password.length > 0 && password.length <= MAX_PASSWORD_LENGTH && (await verify(owner.password_hash, password));
  // Decided on fresh state in one immediate transaction: concurrent attempts can't share a TOTP step or recovery code.
  return db
    .transaction((): LoginResult => {
      const cur = db.prepare('SELECT * FROM owner WHERE id = 1').get() as OwnerRow | undefined;
      if (!cur) return { ok: false, reason: 'no_owner' };
      const locked = lockedUntil(db, source) > now;
      if (locked && !recoveryShaped) return { ok: false, reason: 'locked' };
      let step: number | null = null;
      let recovery = false;
      if (passwordOk && cur.password_hash === owner.password_hash) {
        // While locked, only a recovery code is tried (an authenticator code isn't, so the lock still bounds guessing).
        if (!locked) step = verifyTotp(totpSeed(cur.totp_secret, sealer), factor, cur.totp_last_step, nowMs);
        if (step === null && recoveryShaped) {
          // Stored with its dashes (newRecoveryCode); typed with or without them.
          const typed = factor.toLowerCase().replace(/-/g, '');
          const code = `${typed.slice(0, 4)}-${typed.slice(4, 8)}-${typed.slice(8, 12)}`;
          recovery = db.prepare('UPDATE recovery_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL').run(nowIso(), sha256hex(code)).changes === 1;
        }
      }
      // Rows for addresses not seen for a day go as others are written.
      db.prepare('DELETE FROM login_failures WHERE locked_until <= ? AND updated_at <= ?').run(now, now - 86_400);
      if (step === null && !recovery) {
        const prev = db.prepare('SELECT failures, locked_until FROM login_failures WHERE source = ?').get(source) as { failures: number; locked_until: number } | undefined;
        // A lock that has run out starts the count again.
        const expired = prev !== undefined && prev.locked_until > 0 && prev.locked_until <= now;
        const failures = (expired ? 0 : (prev?.failures ?? 0)) + 1;
        const held = prev && prev.locked_until > now ? prev.locked_until : 0;
        const until = failures >= MAX_FAILURES ? Math.max(now + LOCKOUT_SEC, held) : held;
        db.prepare(
          'INSERT INTO login_failures (source, failures, locked_until, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(source) DO UPDATE SET failures = excluded.failures, locked_until = excluded.locked_until, updated_at = excluded.updated_at',
        ).run(source, failures, until, now);
        return { ok: false, reason: until > now ? 'locked' : 'invalid' };
      }
      db.prepare('DELETE FROM login_failures WHERE source = ?').run(source);
      db.prepare('UPDATE owner SET totp_last_step = MAX(totp_last_step, ?), updated_at = ? WHERE id = 1').run(step ?? 0, nowIso());
      return { ok: true, generation: ownerGeneration(db)!, usedRecoveryCode: recovery };
    })
    .immediate();
}
