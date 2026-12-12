import type { DB } from '../db/db.js';
import { redactSecrets } from '../secrets.js';
import { nowIso } from '../util.js';
import { seal, unseal } from './seal.js';
import { squareAccessToken } from '../square/google.js'; // TensorSquare fork (docs/fork-ledger.md)
import { squareModeOn } from '../square/mode.js'; // TensorSquare fork (docs/fork-ledger.md)

// The Google connection: the owner's OAuth client (a Desktop app client of a Workspace "Internal"
// app, DEC-11), the refresh token from signing in, and an API helper that refreshes access tokens
// and retries rate limits. Read-only scopes only: TensorBank never changes anything in Google.

export const GOOGLE = {
  authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  revokeUrl: 'https://oauth2.googleapis.com/revoke',
  userinfoUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
  gmail: 'https://gmail.googleapis.com/gmail/v1/users/me',
  drive: 'https://www.googleapis.com/drive/v3',
  calendar: 'https://www.googleapis.com/calendar/v3',
};

export const SCOPE_GMAIL = 'https://www.googleapis.com/auth/gmail.readonly';
export const SCOPE_DRIVE = 'https://www.googleapis.com/auth/drive.readonly';
export const SCOPE_CALENDAR = 'https://www.googleapis.com/auth/calendar.readonly';
export const GOOGLE_SCOPES = ['openid', 'email', SCOPE_GMAIL, SCOPE_DRIVE, SCOPE_CALENDAR];

// What each sealed value is (bound into its seal, so one can't stand in for another).
const AAD_CLIENT = 'google-client';
const AAD_TOKEN = 'google-refresh-token';

export class GoogleError extends Error {
  constructor(
    message: string,
    readonly status = 0,
  ) {
    super(message);
  }
}

export interface GoogleConnectionRow {
  client_id: string | null;
  client_sealed: string | null;
  account_email: string | null;
  token_sealed: string | null;
  scopes: string | null;
  connected_at: string | null;
  last_sync_at: string | null;
  last_error: string | null;
  /** Google's stable ID for the signed-in account, and the account the label and folder settings belong to. */
  account_sub: string | null;
  settings_sub: string | null;
  gmail_history_id: string | null;
  /** Changes on every sign-in, disconnect and client change (bump). */
  generation: number;
}

export interface ClientCreds {
  client_id: string;
  client_secret: string;
}

export function connection(db: DB): GoogleConnectionRow | null {
  return (db.prepare('SELECT * FROM google_connection WHERE id = 1').get() as GoogleConnectionRow | undefined) ?? null;
}

/** A new connection generation: earlier sign-ins in progress and running syncs no longer apply. */
function bump(db: DB): void {
  db.prepare('INSERT INTO google_connection (id, updated_at) VALUES (1, ?) ON CONFLICT (id) DO NOTHING').run(nowIso());
  db.prepare('UPDATE google_connection SET generation = generation + 1 WHERE id = 1').run();
}

function upsert(db: DB, fields: Partial<GoogleConnectionRow>): void {
  const now = nowIso();
  db.prepare('INSERT INTO google_connection (id, updated_at) VALUES (1, ?) ON CONFLICT (id) DO NOTHING').run(now);
  const keys = Object.keys(fields) as (keyof GoogleConnectionRow)[];
  if (keys.length === 0) return;
  db.prepare(`UPDATE google_connection SET ${keys.map((k) => `${k} = @${k}`).join(', ')}, updated_at = @now WHERE id = 1`).run({ ...fields, now });
}

/**
 * The OAuth client file Google Cloud gives for a Desktop app client ({"installed": {...}}), or a
 * web client ({"web": {...}}). Only the id and secret are kept.
 */
export function parseClientJson(text: string): ClientCreds {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new GoogleError('That is not the JSON file Google Cloud downloads for an OAuth client.');
  }
  const inner = (j as { installed?: unknown; web?: unknown }).installed ?? (j as { web?: unknown }).web;
  const c = inner as { client_id?: unknown; client_secret?: unknown } | undefined;
  if (!c || typeof c.client_id !== 'string' || typeof c.client_secret !== 'string') throw new GoogleError('The file has no client_id and client_secret. Download it from Credentials → your OAuth client → Download JSON.');
  if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(c.client_id)) throw new GoogleError('The client_id does not look like a Google OAuth client ID.');
  if (c.client_secret.length < 10 || c.client_secret.length > 200) throw new GoogleError('The client_secret looks wrong.');
  return { client_id: c.client_id, client_secret: c.client_secret };
}

export function saveClient(db: DB, key: Buffer, creds: ClientCreds): void {
  // A new client invalidates the old sign-in (refresh tokens belong to the client that got them).
  const prev = connection(db);
  const changed = prev?.client_id && prev.client_id !== creds.client_id;
  bump(db);
  upsert(db, {
    client_id: creds.client_id,
    client_sealed: seal(JSON.stringify(creds), key, AAD_CLIENT),
    ...(changed ? { token_sealed: null, account_email: null, scopes: null, connected_at: null } : {}),
  });
}

export function clientCreds(db: DB, key: Buffer): ClientCreds | null {
  const c = connection(db);
  if (!c?.client_sealed) return null;
  return JSON.parse(unseal(c.client_sealed, key, AAD_CLIENT)) as ClientCreds;
}

export function clearClient(db: DB): void {
  bump(db);
  upsert(db, { client_id: null, client_sealed: null, token_sealed: null, account_email: null, scopes: null, connected_at: null });
}

/**
 * Stores a sign-in. Signing in as a different Google account than the one the Gmail and Drive
 * settings were made for starts those settings afresh: nothing is collected or shared until the
 * owner chooses again (label and folder IDs are the account's own). Records already collected
 * stay, and threads lose their label memberships, so none stays shared with apps.
 */
export function saveToken(db: DB, key: Buffer, refreshToken: string, email: string, sub: string, scopes: string[]): void {
  db.transaction(() => {
    const c = connection(db);
    const hasSettings = !!db.prepare('SELECT 1 FROM gmail_labels UNION ALL SELECT 1 FROM drive_folders UNION ALL SELECT 1 FROM calendars UNION ALL SELECT 1 FROM gmail_thread_labels LIMIT 1').get();
    if ((c?.settings_sub ?? null) !== sub && hasSettings) resetSettings(db);
    bump(db);
    upsert(db, { token_sealed: seal(refreshToken, key, AAD_TOKEN), account_email: email, account_sub: sub, settings_sub: sub, scopes: scopes.join(' '), connected_at: nowIso(), last_error: null });
  })();
}

/** Forgets which labels, folders and calendars are collected and shared, and every sync checkpoint. */
export function resetSettings(db: DB): void {
  for (const t of ['gmail_labels', 'gmail_threads', 'gmail_thread_labels', 'drive_folders', 'drive_files', 'calendars', 'calendar_events']) db.exec(`DELETE FROM ${t}`);
  upsert(db, { gmail_history_id: null });
}

export function refreshToken(db: DB, key: Buffer): string | null {
  const c = connection(db);
  return c?.token_sealed ? unseal(c.token_sealed, key, AAD_TOKEN) : null;
}

export function clearToken(db: DB, error: string | null = null): void {
  // settings_sub stays: signing in again as the same account keeps the label and folder choices.
  bump(db);
  upsert(db, { token_sealed: null, account_email: null, account_sub: null, scopes: null, connected_at: null, last_error: error });
}

export function setSyncResult(db: DB, error: string | null): void {
  upsert(db, { last_sync_at: nowIso(), last_error: error });
}

export function grantedScopes(db: DB): Set<string> {
  return new Set((connection(db)?.scopes ?? '').split(' ').filter(Boolean));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Calls Google with the connection's access token (refreshed as needed), retrying rate limits and outages. */
export class GoogleApi {
  private access: { token: string; expiresAt: number } | null = null;
  /**
   * The sign-in this sync is for (account and when it signed in): another sign-in meanwhile, even
   * as the same account, makes every later response and write of this sync stale.
   */
  private readonly generation: number | null;

  constructor(
    private readonly db: DB,
    private readonly key: Buffer,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly retryDelayMs = 1000,
  ) {
    this.generation = connection(db)?.generation ?? null;
  }

  /** Whether the sign-in this sync started with is still the current one. */
  current(): boolean {
    const c = connection(this.db);
    return !!c?.token_sealed && c.generation === this.generation;
  }

  /** Throws unless the sign-in is still current: call before using a response, inside the transaction that stores it. */
  assertCurrent(): void {
    if (!this.current()) throw new GoogleError('The Google sign-in changed during the sync; it will run again.', 409);
  }

  private async accessToken(): Promise<string> {
    this.assertCurrent();
    if (squareModeOn()) return this.access && this.access.expiresAt > Date.now() ? this.access.token : (this.access = await squareAccessToken(this.db, this.key, this.fetchImpl)).token; // TensorSquare fork (docs/fork-ledger.md)
    if (this.access && this.access.expiresAt > Date.now() + 60_000) return this.access.token;
    const creds = clientCreds(this.db, this.key);
    const refresh = refreshToken(this.db, this.key);
    if (!creds || !refresh) throw new GoogleError('Google is not connected.');
    const res = await this.fetchImpl(GOOGLE.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh, client_id: creds.client_id, client_secret: creds.client_secret }),
      signal: AbortSignal.timeout(GOOGLE_TIMEOUTS.tokenMs),
    });
    const j = await smallJson<{ access_token?: string; expires_in?: number; error?: string }>(res);
    if (!res.ok || !j.access_token) {
      if (j.error === 'invalid_grant') {
        // Revoked, expired or the password changed: this sign-in is useless now. Cleared only if it
        // is still the current one (a newer sign-in isn't undone by the old one's refusal).
        this.db.transaction(() => this.current() && clearToken(this.db, 'Google sign-in was revoked or expired. Connect again.'))();
        throw new GoogleError('Google sign-in was revoked or expired. Connect again.', 401);
      }
      throw new GoogleError(`Google token refresh failed (${res.status}${j.error ? `: ${redactSecrets(String(j.error)).text.slice(0, 60)}` : ''}).`, res.status);
    }
    this.access = { token: j.access_token, expiresAt: Date.now() + (j.expires_in ?? 3600) * 1000 };
    return j.access_token;
  }

  /**
   * A request whose whole exchange (headers and body, read by the caller under the same signal) has a deadline: a
   * response that never finishes ends the sync instead of holding its guard forever (QC356-2). A response not used (a
   * retry) is cancelled.
   */
  private async request(url: string, timeoutMs: number): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.accessToken(); // TensorSquare fork (docs/fork-ledger.md)
      this.assertCurrent(); // TensorSquare fork (docs/fork-ledger.md): still this sign-in once the token is in hand (QC53-3)
      const res = await this.fetchImpl(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) }); // TensorSquare fork (docs/fork-ledger.md)
      if (res.status === 401 && attempt === 0) {
        await res.body?.cancel().catch(() => {});
        this.access = null; // expired early: refresh once
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        await res.body?.cancel().catch(() => {});
        await sleep(this.retryDelayMs * (attempt + 1) * 2);
        continue;
      }
      return res;
    }
  }

  /**
   * A JSON response, read at most maxBytes (a larger one is refused with 413 before it is parsed: a
   * huge Gmail thread can't exhaust memory).
   */
  async json<T>(url: string, maxBytes = JSON_MAX_BYTES): Promise<T> {
    return timedOut(() => this.jsonUntimed<T>(url, maxBytes));
  }

  private async jsonUntimed<T>(url: string, maxBytes: number): Promise<T> {
    const res = await this.request(url, GOOGLE_TIMEOUTS.jsonMs);
    if (!res.ok) {
      const j = await smallJson<{ error?: { message?: string } }>(res);
      // Google's text is redacted before it reaches a log, the database or the browser.
      throw new GoogleError(`Google API ${res.status}: ${redactSecrets(String(j.error?.message ?? res.statusText)).text.slice(0, 200)}`, res.status);
    }
    const raw = await readBounded(res, maxBytes, 'The response is too large');
    let body: T;
    try {
      body = JSON.parse(raw.toString('utf8')) as T;
    } catch {
      throw new GoogleError('Google sent a response that is not JSON.', 502);
    }
    this.assertCurrent(); // a response that arrived after another sign-in is not used
    return body;
  }

  /** A download, at most maxBytes (larger is refused). */
  async bytes(url: string, maxBytes: number): Promise<Buffer> {
    return timedOut(() => this.bytesUntimed(url, maxBytes));
  }

  private async bytesUntimed(url: string, maxBytes: number): Promise<Buffer> {
    const res = await this.request(url, GOOGLE_TIMEOUTS.downloadMs);
    if (!res.ok) throw new GoogleError(`Google API ${res.status} downloading a file`, res.status);
    const out = await readBounded(res, maxBytes, 'The file is too large');
    this.assertCurrent();
    return out;
  }
}

/** How long one exchange with Google may take, body included: a token refresh, a JSON call, a file download. */
export const GOOGLE_TIMEOUTS = { tokenMs: 30_000, jsonMs: 120_000, downloadMs: 10 * 60_000 };

/** A deadline passed while Google answered: a sync error like any other (the next sync tries again). */
async function timedOut<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) throw new GoogleError('Google did not answer in time; the next sync tries again.', 504);
    throw err;
  }
}

/** A small JSON answer (an error, a token): at most 64 KB read, anything else as {}. */
export async function smallJson<T>(res: Response): Promise<Partial<T>> {
  try {
    return JSON.parse((await readBounded(res, 64 << 10, 'too large')).toString('utf8')) as Partial<T>;
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) throw err;
    return {};
  }
}

/** Most a JSON response may be (a Gmail thread in full, a page of a listing). */
export const JSON_MAX_BYTES = 32 << 20;

/** A response body, at most maxBytes (413 beyond, without reading the rest). */
async function readBounded(res: Response, maxBytes: number, tooLarge: string): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new GoogleError(tooLarge, 413);
  }
  if (!res.body) return Buffer.from(await res.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let n = 0;
  for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
    n += c.length;
    if (n > maxBytes) throw new GoogleError(tooLarge, 413); // leaving the loop cancels the stream
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}
