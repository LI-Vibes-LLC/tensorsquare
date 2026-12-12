import * as z from 'zod';
import type { DB } from '../db/db.js';
import { clearToken, connection, GoogleError, refreshToken, saveToken } from '../google/client.js';
import { squareCallbackToken, squareModeOn } from './mode.js';

// The vault token source (TensorSquare B16, docs/fork-ledger.md): in Square mode the Bank's Gmail, Drive and Calendar
// collectors read through the owner's Google connection in the Square (marked "Remember in TensorBank" there). The Bank
// never holds a Google credential: in place of the refresh token it keeps, sealed as before, only the Square's link
// generation, and asks the Square for a short-lived access token when it syncs (POST <TB_SQUARE_URL>/bank-callback/
// google-token, signed with the key they share, once). The Square links and unlinks it (PUT-like calls on /square/google,
// its own channel); the Bank's own client, sign-in and disconnect are refused by the Square's proxy.
//
// Everything else is TensorBank's own: which labels, folders and calendars it collects, its schedules, and its
// generation fencing (a new link, like a new sign-in, makes a sync in progress stale).

/** What the Bank seals in place of a refresh token: the Square's link generation. */
const LINKED = 'tensorsquare-link:';
const TOKEN_TIMEOUT_MS = 30_000;
const ANSWER_MAX = 16 * 1024;

export const GoogleLinkBody = z
  .object({
    generation: z.string().regex(/^[A-Za-z0-9_:-]{1,120}$/),
    email: z.string().max(320).nullable(),
    sub: z.string().min(1).max(255),
    scopes: z.array(z.string().max(200)).max(20),
    rev: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export const GoogleUnlinkBody = z.object({ rev: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict();

/**
 * The Square's link and unlink commands are numbered (QC52-2): its server and worker may both send them, and a delayed
 * one must never undo a newer one (a stale link for another account would reset the collection settings). The Bank
 * applies a command only if its number is above the last it applied, in the same transaction; an older one is refused
 * with the number it holds, and the Square moves past it.
 */
const lastRev = (db: DB): number => Number((db.prepare("SELECT v FROM square_state WHERE k = 'google_rev'").get() as { v: string } | undefined)?.v ?? 0);
const setRev = (db: DB, rev: number) => db.prepare("INSERT INTO square_state (k, v) VALUES ('google_rev', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(String(rev));

export class StaleGoogleCommand extends Error {
  constructor(readonly rev: number) {
    super('A newer Google link command was already applied.');
  }
}

/** The Square links the Bank to a Google grant (a new one, or its first). Settings stay if it is the same account. */
export function squareGoogleLink(db: DB, key: Buffer, b: z.infer<typeof GoogleLinkBody>): { linked: true; changed: boolean } {
  return db.transaction(() => {
    if (b.rev <= lastRev(db)) throw new StaleGoogleCommand(lastRev(db));
    setRev(db, b.rev);
    const c = connection(db);
    if (c?.token_sealed && refreshToken(db, key) === `${LINKED}${b.generation}` && c.account_sub === b.sub) return { linked: true as const, changed: false };
    saveToken(db, key, `${LINKED}${b.generation}`, b.email ?? '', b.sub, b.scopes);
    return { linked: true as const, changed: true };
  })();
}

/** The link this Bank holds (the Square checks it every pass: a Bank restored from its own backup may hold an older one). */
export function squareGoogleHeld(db: DB, key: () => Buffer): { generation: string | null; rev: number } {
  // The connector key only when there is something sealed to read (a Bank without Google needs none).
  const held = connection(db)?.token_sealed ? refreshToken(db, key()) : null;
  return { generation: held?.startsWith(LINKED) ? held.slice(LINKED.length) : null, rev: lastRev(db) };
}

/** The Square unlinks it: no sync reads Google until it is linked again. */
export function squareGoogleUnlink(db: DB, b: z.infer<typeof GoogleUnlinkBody>): { linked: false } {
  return db.transaction(() => {
    if (b.rev <= lastRev(db)) throw new StaleGoogleCommand(lastRev(db));
    setRev(db, b.rev);
    if (connection(db)?.token_sealed) clearToken(db);
    return { linked: false as const };
  })();
}

/** Whether a sync may run without the Bank's own Google client (in Square mode the Square's is used). */
export function squareGoogleNeedsNoClient(): boolean {
  return squareModeOn();
}

/** Where the Square is: TB_SQUARE_URL, on this host only. */
function squareUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.TB_SQUARE_URL;
  let u: URL;
  try {
    u = new URL(raw ?? '');
  } catch {
    throw new GoogleError('This Bank doesn’t know where its Square is (TB_SQUARE_URL).');
  }
  if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) || u.pathname !== '/' || u.search || u.username) {
    throw new GoogleError('TB_SQUARE_URL must be the Square on this host (http://127.0.0.1:<port>).');
  }
  return u.origin;
}

/**
 * GoogleApi's access token in Square mode (google/client.ts accessToken): from the Square, for the link this Bank holds,
 * used until the time the Square gives (a minute at most: then it asks again, so a restriction in the Square reaches a
 * sync in progress within a minute, QC51-3). A 409 (the link changed) or 423 (the Square is paused) stops the sync as a
 * changed sign-in does.
 */
export async function squareAccessToken(db: DB, key: Buffer, fetchImpl: typeof fetch = fetch): Promise<{ token: string; expiresAt: number }> {
  const held = refreshToken(db, key);
  if (!held?.startsWith(LINKED)) throw new GoogleError('Google is not connected.');
  const token = squareCallbackToken('google-token');
  if (!token) throw new GoogleError('This Bank doesn’t have its Square’s key yet.');
  let res: Response;
  try {
    res = await fetchImpl(`${squareUrl()}/bank-callback/google-token`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ generation: held.slice(LINKED.length) }),
    });
  } catch {
    throw new GoogleError('The Square isn’t answering for Google just now.', 503);
  }
  const text = await res.text();
  if (text.length > ANSWER_MAX) throw new GoogleError('The Square’s answer for Google was too large.', 502);
  if (res.status === 409 || res.status === 423) throw new GoogleError(res.status === 423 ? 'The Square is paused.' : 'The Google link changed in the Square; it will run again.', 409);
  if (!res.ok) throw new GoogleError(`The Square couldn’t give a Google token (${res.status}).`, res.status === 404 ? 401 : 502);
  let body: { access_token?: unknown; expires_at?: unknown };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    throw new GoogleError('The Square’s answer for Google wasn’t readable.', 502);
  }
  if (typeof body.access_token !== 'string' || !body.access_token || body.access_token.length > 4096 || typeof body.expires_at !== 'number') {
    throw new GoogleError('The Square’s answer for Google wasn’t readable.', 502);
  }
  return { token: body.access_token, expiresAt: body.expires_at };
}
