import type { DB } from '../db/db.js';
import { safeHeaderText } from '../secrets.js';
import { nowSec, randomSecret, sha256hex } from '../util.js';
import { squareOwnerSession } from '../square/mode.js';

// Admin GUI sessions. The browser keeps the token in origin-scoped storage and sends it as a
// bearer header. Cookies would also be sent to every other service on 127.0.0.1, whatever the port.

export const SESSION_IDLE_SEC = 60 * 60;
export const SESSION_MAX_SEC = 12 * 60 * 60;

export interface SessionInfo {
  createdAt: number;
  expiresAt: number;
}

export function createSession(db: DB, meta: { ip?: string | undefined; userAgent?: string | undefined }, now = nowSec()): { token: string; expiresAt: number } {
  const token = randomSecret('tbs');
  const expiresAt = now + SESSION_MAX_SEC;
  db.prepare('INSERT INTO admin_sessions (token_hash, created_at, last_seen_at, expires_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?)').run(
    sha256hex(token),
    now,
    now,
    expiresAt,
    meta.ip ?? null,
    safeHeaderText(meta.userAgent ?? '', 200) || null, // checked whole, before shortening
  );
  return { token, expiresAt };
}

/** Validates a token and slides its idle window. */
export function touchSession(db: DB, token: string, now = nowSec()): SessionInfo | null {
  const square = squareOwnerSession(token, now); // TensorSquare fork (docs/fork-ledger.md)
  if (square !== undefined) return square;
  if (!token.startsWith('tbs_')) return null;
  const hash = sha256hex(token);
  const row = db.prepare('SELECT created_at, last_seen_at, expires_at, revoked_at FROM admin_sessions WHERE token_hash = ?').get(hash) as
    | { created_at: number; last_seen_at: number; expires_at: number; revoked_at: number | null }
    | undefined;
  if (!row || row.revoked_at !== null || row.expires_at <= now || row.last_seen_at + SESSION_IDLE_SEC <= now) return null;
  if (now - row.last_seen_at >= 30) db.prepare('UPDATE admin_sessions SET last_seen_at = ? WHERE token_hash = ?').run(now, hash);
  return { createdAt: row.created_at, expiresAt: Math.min(row.expires_at, now + SESSION_IDLE_SEC) };
}

export function revokeSession(db: DB, token: string): void {
  db.prepare('UPDATE admin_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL').run(nowSec(), sha256hex(token));
}

export function revokeAllSessions(db: DB): number {
  return db.prepare('UPDATE admin_sessions SET revoked_at = ? WHERE revoked_at IS NULL').run(nowSec()).changes;
}

export function cleanupSessions(db: DB, now = nowSec()): void {
  db.prepare('DELETE FROM admin_sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)').run(now - 86400, now - 86400);
}
