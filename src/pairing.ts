// The owner's browsers. A short code, made on the machine itself, becomes a long session in one browser.
import { randomInt } from 'node:crypto';
import type { Db } from './core/db.ts';
import { secret, sha, UserError } from './core/util.ts';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_MS = 10 * 60_000;
const SESSION_MS = 90 * 86_400_000;
const norm = (c: string) => c.toUpperCase().replace(/[^A-Z0-9]/g, '');

export function createPairingCode(db: Db): { code: string; expiresAt: number } {
  const raw = Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  const expiresAt = Date.now() + CODE_MS;
  db.tx(() => {
    db.run('DELETE FROM pairing'); // one live code at a time
    db.run('INSERT INTO pairing(code_hash, expires_at) VALUES(?, ?)', sha(raw), expiresAt);
  });
  return { code: `${raw.slice(0, 5)}-${raw.slice(5)}`, expiresAt };
}

/** Ten wrong tries spend the live code. The code has 50 bits, so guessing is hopeless anyway. */
export function redeem(db: Db, code: unknown, name: string): { token: string; expiresAt: number } {
  const c = typeof code === 'string' ? norm(code).slice(0, 40) : '';
  return db.tx(() => {
    const row = db.get('SELECT * FROM pairing WHERE expires_at > ?', Date.now());
    if (!row) return null;
    if (row.code_hash !== sha(c)) {
      if (row.tries + 1 >= 10) db.run('DELETE FROM pairing');
      else db.run('UPDATE pairing SET tries = tries + 1');
      return null;
    }
    db.run('DELETE FROM pairing');
    const token = secret(32), now = Date.now(), expiresAt = now + SESSION_MS;
    db.run('INSERT INTO sessions(hash, name, created_at, last_at, expires_at) VALUES(?, ?, ?, ?, ?)', sha(token), name.slice(0, 80) || 'A browser', now, now, expiresAt);
    return { token, expiresAt };
  }) ?? (() => {
    throw new UserError('That code is wrong or has run out. Make a new one with: tensorsquare pair', 401);
  })();
}

export function sessionOf(db: Db, token: string | undefined): { hash: string; name: string } | null {
  if (!token) return null;
  const now = Date.now();
  const s = db.get('SELECT hash, name, last_at FROM sessions WHERE hash = ? AND expires_at > ?', sha(token), now);
  if (!s) return null;
  if (now - s.last_at > 3_600_000) db.run('UPDATE sessions SET last_at = ?, expires_at = ? WHERE hash = ?', now, now + SESSION_MS, s.hash);
  return { hash: s.hash, name: s.name };
}
export const listSessions = (db: Db) => db.all('SELECT substr(hash, 1, 12) id, name, created_at, last_at FROM sessions WHERE expires_at > ? ORDER BY last_at DESC', Date.now());
/** Signs browsers out, and gives back what a restore needs to keep them out. */
export function endSession(db: Db, idPrefix: string): string[] {
  const gone = db.all('SELECT hash FROM sessions WHERE substr(hash, 1, 12) = ?', idPrefix).map((s) => `s:${sha(s.hash)}`);
  db.run('DELETE FROM sessions WHERE substr(hash, 1, 12) = ?', idPrefix);
  return gone;
}
