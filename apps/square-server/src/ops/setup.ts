import { randomBytes } from 'node:crypto';
import { SquareError, sha256hex } from '@tensorsquare/contracts';
import { resetOwner } from '../auth/account.js';
import { createOwner, hasOwner, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, ownerPrincipalId, ownerUsername, USERNAME_PATTERN } from '../auth/owner.js';
import { newTotpSecret, otpauthUri, verifyTotp } from '../auth/totp.js';
import { getSetting, setSetting } from '../db.js';
import type { Square } from '../square.js';

// Onboarding (B10): a new Square's owner account is made in the browser, from a one-time
// setup link the operator hands over (`tensorsquare <handle> owner:invite`), instead of over SSH (owner:create, which
// still works). The link:
// - works only while the Square has no owner, once, and for 72 hours; a new one replaces any earlier one;
// - is kept only as its hash; the token travels in the URL's fragment, so it never reaches a server log or a Referer;
// - proves the authenticator before the account exists: the secret is made at the first step (sealed on the link's
//   row) and the account is made only with a code from it, in one transaction with the link being used up;
// - stops after ten wrong codes (a new link is then needed).
// The operator's reset (S1, `owner:reset --confirm <username>`, after an identity check outside the product) is the same
// kind of link for a Square that has an owner: 24 hours, the username kept, and on use a new password and authenticator,
// new recovery codes, every passkey and session removed (auth/account.ts resetOwner). The owner sees a waiting link on
// Today and can cancel it; after a reset, Today says so until dismissed.

export const SETUP_TTL_MS = 72 * 3_600_000;
export const RESET_TTL_MS = 24 * 3_600_000;
const MAX_CODE_FAILURES = 10;
const TOTP_CONTEXT = 'setup-totp';

interface SetupRow {
  id: string;
  token_hash: string;
  created_ms: number;
  expires_ms: number;
  used_ms: number | null;
  revoked_ms: number | null;
  totp_sealed: string | null;
  failures: number;
  kind: 'create' | 'reset';
}

const INVALID = 'This setup link can’t be used: it was used, replaced by a newer one, or has expired. Ask for a new one.';

/** Operator (CLI): a setup link for the owner account. Only while the Square has no owner. */
export function createSetupLink(sq: Square): { url: string; expires_at: string } {
  if (hasOwner(sq.db)) throw new SquareError('CONFLICT', 'This Square already has an owner.');
  // Prefixed (QC57-5): a setup link pasted anywhere the Square screens is recognised as the credential it is.
  const token = `tssu_${randomBytes(32).toString('base64url')}`;
  const now = sq.now();
  sq.db
    .transaction(() => {
      sq.db.prepare('UPDATE setup_tokens SET revoked_ms = ? WHERE used_ms IS NULL AND revoked_ms IS NULL').run(now);
      sq.db
        .prepare('INSERT INTO setup_tokens (id, token_hash, created_ms, expires_ms, failures) VALUES (?, ?, ?, ?, 0)')
        .run(`stp_${randomBytes(8).toString('hex')}`, sha256hex(token), now, now + SETUP_TTL_MS);
    })
    .immediate();
  sq.log({ type: 'owner.setup_link', actor: 'system', chain: ['system'], subject: null, payload: { expires_at: new Date(now + SETUP_TTL_MS).toISOString() } });
  return { url: `${sq.config.publicUrl}/setup#${token}`, expires_at: new Date(now + SETUP_TTL_MS).toISOString() };
}

/**
 * Operator (CLI): a reset link for the owner account, after the operator has checked who is asking (outside the
 * product). `confirm` must be the owner's username. A new link replaces any earlier one. It is a new way into the account,
 * so its event (no secret in it) reaches custody before the link works (QC1-2 of S1); if history can't take it, there is
 * no link.
 */
export async function createResetLink(sq: Square, confirm: string): Promise<{ url: string; expires_at: string }> {
  const username = ownerUsername(sq.db);
  if (!username) throw new SquareError('CONFLICT', 'This Square has no owner yet: use owner:invite.');
  if (confirm !== username) throw new SquareError('INVALID_REQUEST', 'Give the owner’s username with --confirm.');
  const token = `tssr_${randomBytes(32).toString('base64url')}`;
  const now = sq.now();
  sq.assertMayExpand();
  await sq.journal.admitExternal({ type: 'owner.reset_link', actor: 'system', chain: ['system'], subject: null, payload: { expires_at: new Date(now + RESET_TTL_MS).toISOString() } });
  sq.db
    .transaction(() => {
      sq.db.prepare('UPDATE setup_tokens SET revoked_ms = ? WHERE used_ms IS NULL AND revoked_ms IS NULL').run(now);
      sq.db
        .prepare("INSERT INTO setup_tokens (id, token_hash, created_ms, expires_ms, failures, kind) VALUES (?, ?, ?, ?, 0, 'reset')")
        .run(`stp_${randomBytes(8).toString('hex')}`, sha256hex(token), now, now + RESET_TTL_MS);
    })
    .immediate();
  // The owner sees it on Today (auth/account.ts accountView) and can cancel it.
  return { url: `${sq.config.publicUrl}/setup#${token}`, expires_at: new Date(now + RESET_TTL_MS).toISOString() };
}

function usable(sq: Square, token: string): SetupRow {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) throw new SquareError('UNAUTHENTICATED', INVALID);
  const row = sq.db.prepare('SELECT * FROM setup_tokens WHERE token_hash = ?').get(sha256hex(token)) as SetupRow | undefined;
  if (!row || row.used_ms !== null || row.revoked_ms !== null || row.expires_ms <= sq.now()) throw new SquareError('UNAUTHENTICATED', INVALID);
  // A setup link makes the owner only while there is none; a reset link resets only an owner that exists.
  if ((row.kind === 'reset') !== hasOwner(sq.db)) throw new SquareError('UNAUTHENTICATED', INVALID);
  return row;
}

/** Step one: the link is checked and an authenticator secret made for it (a new one each time, replacing the last). */
export function beginSetup(sq: Square, token: string): { totp_secret: string; otpauth_uri: string; handle: string; expires_at: string; mode: 'create' | 'reset'; username: string | null } {
  const row = usable(sq, token);
  const secret = newTotpSecret();
  const n = sq.db
    .prepare('UPDATE setup_tokens SET totp_sealed = ? WHERE id = ? AND used_ms IS NULL AND revoked_ms IS NULL AND expires_ms > ?')
    .run(sq.sealer.seal(secret, `${TOTP_CONTEXT}:${row.id}`), row.id, sq.now()).changes;
  if (n !== 1) throw new SquareError('UNAUTHENTICATED', INVALID);
  return { totp_secret: secret, otpauth_uri: otpauthUri(secret, sq.config.handle), handle: sq.config.handle, expires_at: new Date(row.expires_ms).toISOString(), mode: row.kind, username: row.kind === 'reset' ? ownerUsername(sq.db) : null };
}

/** Step two: the account, with a code from the authenticator just set up. Returns the ten recovery codes (shown once). */
export async function finishSetup(sq: Square, token: string, a: { username: string; password: string; code: string }): Promise<{ username: string; recovery_codes: string[] }> {
  const row = usable(sq, token);
  if (row.kind === 'reset') return finishReset(sq, row, a);
  if (!USERNAME_PATTERN.test(a.username)) throw new SquareError('INVALID_REQUEST', 'Username: lowercase letters, digits, “.”, “_” or “-”, starting with a letter.');
  if (a.password.length < MIN_PASSWORD_LENGTH || a.password.length > MAX_PASSWORD_LENGTH) throw new SquareError('INVALID_REQUEST', `Password: ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters.`);
  if (a.username === a.password) throw new SquareError('INVALID_REQUEST', 'The username and password must differ.');
  if (!row.totp_sealed) throw new SquareError('CONFLICT', 'Start again from the setup link.');
  const secret = sq.sealer.open(row.totp_sealed, `${TOTP_CONTEXT}:${row.id}`);
  const step = verifyTotp(secret, a.code.replace(/\s+/g, ''), 0, sq.now());
  if (step === null) {
    sq.db
      .prepare('UPDATE setup_tokens SET failures = failures + 1, revoked_ms = CASE WHEN failures + 1 >= ? THEN ? ELSE revoked_ms END WHERE id = ? AND used_ms IS NULL')
      .run(MAX_CODE_FAILURES, sq.now(), row.id);
    throw new SquareError('UNAUTHENTICATED', 'That code doesn’t match the authenticator just set up. Check the app’s clock and try the next code.');
  }
  let codes: string[];
  try {
    // The link is used up in the same transaction as the account is made: two tabs can't both make one.
    codes = await createOwner(sq.db, sq.sealer, { username: a.username, password: a.password, totpSecret: secret }, () => {
      const used = sq.db
        .prepare('UPDATE setup_tokens SET used_ms = ?, totp_sealed = NULL WHERE id = ? AND used_ms IS NULL AND revoked_ms IS NULL AND expires_ms > ? AND totp_sealed = ?')
        .run(sq.now(), row.id, sq.now(), row.totp_sealed).changes;
      if (used !== 1) throw new SquareError('UNAUTHENTICATED', INVALID);
      // The code just used can't sign in again (as after any sign-in).
      sq.db.prepare('UPDATE owner SET totp_last_step = ? WHERE id = 1').run(step);
    });
  } catch (e) {
    if (e instanceof SquareError) throw e;
    throw new SquareError('CONFLICT', e instanceof Error ? e.message : 'The account could not be made.');
  }
  const owner = ownerPrincipalId(sq.db)!;
  // The account is made and the link used up: the recovery codes are handed over even if history can't take the entry
  // just now (QC33-8), since they can never be shown again. The miss is reported (as owner:create does on the CLI).
  try {
    sq.log({ type: 'owner.created', actor: owner, chain: [owner], subject: null, payload: { username: a.username, via: 'setup_link' } });
  } catch {
    console.error(JSON.stringify({ level: 'error', msg: 'history append failed after the owner account was made', type: 'owner.created' }));
  }
  return { username: a.username, recovery_codes: codes };
}

const CODE_MISMATCH = 'That code doesn’t match the authenticator just set up. Check the app’s clock and try the next code.';

/** A wrong code counts against the link; ten revoke it. */
function codeFailed(sq: Square, row: SetupRow): never {
  sq.db
    .prepare('UPDATE setup_tokens SET failures = failures + 1, revoked_ms = CASE WHEN failures + 1 >= ? THEN ? ELSE revoked_ms END WHERE id = ? AND used_ms IS NULL')
    .run(MAX_CODE_FAILURES, sq.now(), row.id);
  throw new SquareError('UNAUTHENTICATED', CODE_MISMATCH);
}

/** The operator's reset, used (resetOwner): the username stays the owner's, whatever the form sent. */
async function finishReset(sq: Square, row: SetupRow, a: { password: string; code: string }): Promise<{ username: string; recovery_codes: string[] }> {
  if (a.password.length < MIN_PASSWORD_LENGTH || a.password.length > MAX_PASSWORD_LENGTH) throw new SquareError('INVALID_REQUEST', `Password: ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters.`);
  if (!row.totp_sealed) throw new SquareError('CONFLICT', 'Start again from the reset link.');
  const secret = sq.sealer.open(row.totp_sealed, `${TOTP_CONTEXT}:${row.id}`);
  const step = verifyTotp(secret, a.code.replace(/\s+/g, ''), 0, sq.now());
  if (step === null) codeFailed(sq, row);
  const codes = await resetOwner(sq, { password: a.password, secret, step }, () => {
    const used = sq.db
      .prepare("UPDATE setup_tokens SET used_ms = ?, totp_sealed = NULL WHERE id = ? AND kind = 'reset' AND used_ms IS NULL AND revoked_ms IS NULL AND expires_ms > ? AND totp_sealed = ?")
      .run(sq.now(), row.id, sq.now(), row.totp_sealed).changes;
    if (used !== 1) throw new SquareError('UNAUTHENTICATED', INVALID);
  });
  const owner = ownerPrincipalId(sq.db)!;
  sq.logAfterRestrictive({ type: 'owner.reset', actor: owner, chain: ['system', owner], subject: null, payload: { via: 'reset_link' } });
  return { username: ownerUsername(sq.db)!, recovery_codes: codes };
}

// Getting started (B10): the first things a new owner does, as a card on Today until all are done or it is dismissed.
// Each step is read from the Square itself (nothing to tick by hand), with the screen where it is done.

export interface GettingStarted {
  show: boolean;
  /** `phrase`: the step as the rest of a sentence, for Today's one line ("Next step: connect your first agent"). */
  steps: { id: string; label: string; phrase: string; done: boolean; to: string; where: string }[];
}

function any(sq: Square, sql: string): boolean {
  return sq.db.prepare(sql).get() !== undefined;
}

export function gettingStarted(sq: Square): GettingStarted {
  // Each step opens the exact place that does it (B24): the wizard or card, not just its screen. `where` names that
  // place as the app's navigation does (apps/web destinations.ts).
  const steps = [
    { id: 'agent', label: 'Connect your first agent', phrase: 'connect your first agent', done: any(sq, "SELECT 1 FROM principals WHERE kind = 'agent' LIMIT 1"), to: '/agents?add=1', where: 'Agents' },
    { id: 'conversation', label: 'Start a conversation with it', phrase: 'ask your agent something', done: any(sq, 'SELECT 1 FROM threads LIMIT 1'), to: '/conversations?new=1', where: 'Conversations' },
    { id: 'connection', label: 'Add a connection (mail, files, a site or a model)', phrase: 'add a connection your agents can use', done: any(sq, 'SELECT 1 FROM connections LIMIT 1'), to: '/connections?add=1', where: 'Connections' },
    { id: 'presence', label: 'Choose who can find you (Presence)', phrase: 'choose who can find you', done: getSetting(sq.db, 'presence') !== null, to: '/presence?show=presence-mode', where: 'Presence' },
  ];
  return { show: getSetting(sq.db, 'getting_started_dismissed') === null && steps.some((s) => !s.done), steps };
}

export function dismissGettingStarted(sq: Square): GettingStarted {
  setSetting(sq.db, 'getting_started_dismissed', new Date(sq.now()).toISOString());
  return gettingStarted(sq);
}
