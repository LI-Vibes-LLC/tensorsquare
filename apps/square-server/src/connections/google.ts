import { createHash, randomBytes } from 'node:crypto';
import * as z from 'zod';
import { SquareError } from '@tensorsquare/contracts';
import type { Principal } from '../principals.js';
import type { Square } from '../square.js';
import type { OpId } from './catalog.js';
import { getConnection, type Check, type Connection } from './connections.js';
import { egress, EgressError, scrub, scrubDeep, type EgressResponse } from './egress.js';

// A Google account (F-27): signed in with the owner's own OAuth app (its client ID and secret entered
// into the vault), one grant per account, scopes added as capabilities are turned on. Tokens stay in the vault; the
// Square calls Gmail and Drive itself and agents only ever see what an op returns.

const BASE_SCOPES = ['openid', 'email'];
/** What the TensorBank collectors read with (B16): Gmail, Drive and Calendar, read-only. */
export const COLLECT_SCOPES = ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/drive.readonly', 'https://www.googleapis.com/auth/calendar.readonly'];
const SCOPES: Record<string, string | string[]> = {
  collect: COLLECT_SCOPES,
  mail_read: 'https://www.googleapis.com/auth/gmail.readonly',
  mail_draft: 'https://www.googleapis.com/auth/gmail.compose',
  mail_send: 'https://www.googleapis.com/auth/gmail.send',
  drive_read: 'https://www.googleapis.com/auth/drive.readonly',
  drive_write: 'https://www.googleapis.com/auth/drive',
  drive_share: 'https://www.googleapis.com/auth/drive',
};
const STATE_TTL_MS = 10 * 60 * 1000;

export function googleHosts(sq: Square): string[] {
  const g = sq.config.google;
  return [...new Set([g.tokenUrl, g.revokeUrl, g.gmailBase, g.driveBase].map((u) => new URL(u).host.toLowerCase()))];
}

function scopesFor(c: Connection): string[] {
  const out = new Set(BASE_SCOPES);
  for (const [cap, v] of Object.entries(c.capabilities)) if (v !== 'off' && SCOPES[cap]) for (const s of [SCOPES[cap]!].flat()) out.add(s);
  return [...out];
}

/** What a caller is told when Google is off on this Square (N2, config.googleOn). */
export const GOOGLE_OFF = 'Google isn’t available on this Square.';

/** Refuses anything that would set up or use Google while it is off. Disconnecting is never refused. */
export function assertGoogleOn(sq: Square): void {
  if (!sq.config.googleOn) throw new SquareError('FORBIDDEN', GOOGLE_OFF);
}

export function redirectUri(sq: Square): string {
  // A page of the owner's app: the session cookie is SameSite=Strict, so Google's redirect arrives without it and the page
  // (same-origin, signed in) posts the code to /api/v1/oauth/google/finish.
  return `${sq.config.publicUrl}/oauth/google`;
}

const b64url = (b: Buffer) => b.toString('base64url');
const sha256 = (s: string) => createHash('sha256').update(s).digest();

/** Starts signing in (or adding scopes): the address of Google's consent page, with PKCE and a single-use state. */
export function startGoogleSignIn(sq: Square, owner: Principal, id: string): { url: string } {
  assertGoogleOn(sq);
  const c = getConnection(sq, id);
  if (!c || c.provider !== 'google' || c.status === 'disconnected') throw new SquareError('NOT_FOUND', 'No such connection.');
  const clientId = sq.vault.reveal(c.id, 'client_id');
  if (!clientId || !sq.vault.has(c.id, 'client_secret')) throw new SquareError('INVALID_REQUEST', 'Enter your Google OAuth client ID and secret first.');
  const state = b64url(randomBytes(32));
  const verifier = b64url(randomBytes(32));
  const scopes = scopesFor(c);
  sq.db.prepare('DELETE FROM oauth_states WHERE expires_at <= ?').run(new Date(sq.now()).toISOString());
  sq.db
    .prepare('INSERT INTO oauth_states (state_hash, connection_id, verifier_sealed, scopes, expires_at) VALUES (?, ?, ?, ?, ?)')
    .run(sha256(state).toString('hex'), c.id, sq.sealer.seal(verifier, `oauth:${c.id}`), JSON.stringify(scopes), new Date(sq.now() + STATE_TTL_MS).toISOString());
  sq.log({ type: 'connection.signin_started', actor: owner.id, chain: [owner.id], subject: c.id, payload: { scopes } });
  const u = new URL(sq.config.google.authUrl);
  u.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri(sq),
    response_type: 'code',
    scope: scopes.join(' '),
    state,
    code_challenge: b64url(sha256(verifier)),
    code_challenge_method: 'S256',
    access_type: 'offline',
    include_granted_scopes: 'true',
    prompt: 'consent',
  }).toString();
  return { url: u.href };
}

const TokenAnswer = z.object({
  access_token: z.string().min(1).max(4096),
  expires_in: z.number().int().positive().max(86_400).default(3600),
  refresh_token: z.string().min(1).max(4096).optional(),
  scope: z.string().max(4096).optional(),
  id_token: z.string().max(8192).optional(),
});

async function tokenCall(sq: Square, form: Record<string, string>, secrets: string[], beforeSend?: () => boolean): Promise<z.infer<typeof TokenAnswer>> {
  let r: EgressResponse;
  try {
    r = await egress(sq.config.google.tokenUrl, {
      method: 'POST',
      allowPrivate: sq.config.allowPrivateAgentUrls,
      hosts: googleHosts(sq),
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(form).toString(),
      maxBytes: 64 * 1024,
      // A refresh made for an operation goes only while that operation may still send (QC18-4).
      ...(beforeSend ? { beforeSend } : {}),
    });
  } catch (e) {
    throw new SquareError('INVALID_REQUEST', `Couldn't reach Google: ${scrub((e as Error).message, secrets)}`);
  }
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(r.body.toString('utf8'));
  } catch {
    /* not JSON */
  }
  if (r.status !== 200) {
    const code = (parsed as { error?: unknown } | null)?.error;
    const known = typeof code === 'string' && /^[a-z_]{1,40}$/.test(code) ? code : String(r.status);
    throw new SquareError('INVALID_REQUEST', known === 'invalid_grant' ? 'Google no longer accepts this sign-in: sign in again.' : `Google refused it (${known}).`);
  }
  const t = TokenAnswer.safeParse(parsed);
  if (!t.success) throw new SquareError('INVALID_REQUEST', 'Google answered something unexpected.');
  return t.data;
}

/** The account's address, from the ID token Google just gave us over TLS (its payload; Google is the only party). */
function emailOf(idToken: string | undefined): string | null {
  if (!idToken) return null;
  try {
    const p = JSON.parse(Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8')) as { email?: unknown };
    return typeof p.email === 'string' && p.email.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(p.email) ? p.email : null;
  } catch {
    return null;
  }
}

/** Google's stable id for the account (the ID token's `sub`): what a grant is bound to, never the address alone. */
function subOf(idToken: string | undefined): string | null {
  if (!idToken) return null;
  try {
    const p = JSON.parse(Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8')) as { sub?: unknown };
    return typeof p.sub === 'string' && /^[A-Za-z0-9_-]{1,255}$/.test(p.sub) ? p.sub : null;
  } catch {
    return null;
  }
}

export const grantGen = (c: Connection) => (typeof c.config.grant_gen === 'number' ? c.config.grant_gen : 0);

/**
 * Google sent the owner back: the code is exchanged for tokens (into the vault). Single use; ten minutes at most.
 * The grant is bound to the Google account's stable id (QC16-12): a sign-in that gives no new refresh token reuses the
 * stored one only for the same account. What comes back is stored only if the connection wasn't disconnected or
 * signed in again meanwhile (QC16-11); otherwise it is revoked at Google.
 */
export async function finishGoogleSignIn(sq: Square, owner: Principal, state: string, code: string, live?: () => boolean): Promise<string> {
  assertGoogleOn(sq);
  if (typeof state !== 'string' || typeof code !== 'string' || state.length > 200 || code.length > 2000) throw new SquareError('NOT_FOUND', 'This sign-in has expired. Start again.');
  const hash = sha256(state).toString('hex');
  const row = sq.db.prepare('DELETE FROM oauth_states WHERE state_hash = ? RETURNING *').get(hash) as { connection_id: string; verifier_sealed: string; scopes: string; expires_at: string } | undefined;
  if (!row || Date.parse(row.expires_at) <= sq.now()) throw new SquareError('NOT_FOUND', 'This sign-in has expired. Start again.');
  const c = getConnection(sq, row.connection_id);
  if (!c || c.status === 'disconnected') throw new SquareError('NOT_FOUND', 'This sign-in has expired. Start again.');
  const clientId = sq.vault.reveal(c.id, 'client_id');
  const clientSecret = sq.vault.reveal(c.id, 'client_secret');
  if (!clientId || !clientSecret) throw new SquareError('INVALID_REQUEST', 'Enter your Google OAuth client ID and secret first.');
  const verifier = sq.sealer.open(row.verifier_sealed, `oauth:${c.id}`);
  const gen = grantGen(c);
  const t = await tokenCall(sq, { code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri(sq), grant_type: 'authorization_code', code_verifier: verifier }, [clientSecret]);
  const sub = subOf(t.id_token);
  const sameAccount = !!sub && c.config.account_sub === sub;
  // A connection is one Google account (QC17-7): signed in as another, whatever Google gives, it is refused and that
  // grant revoked. (A first sign-in, or one Google gave no account id for, binds it.)
  if (c.config.account_sub && !sameAccount) {
    await googleRevoke(sq, t.refresh_token ?? t.access_token).catch(() => false);
    throw new SquareError('CONFLICT', 'That is a different Google account from the one this connection is for: add it as a connection of its own.');
  }
  if (!t.refresh_token && !(sameAccount && sq.vault.has(c.id, 'refresh_token'))) {
    throw new SquareError('INVALID_REQUEST', sub && c.config.account_sub && !sameAccount ? 'That is a different Google account: add it as a connection of its own.' : "Google didn't give a lasting sign-in. Remove this app's access at myaccount.google.com/permissions and sign in again.");
  }
  const account = emailOf(t.id_token) ?? (sameAccount ? c.account : null);
  const granted = (t.scope ?? JSON.parse(row.scopes).join(' ')).split(/\s+/).filter(Boolean);
  // The owner who started it signed out while Google answered (QC73-1): nothing is kept, and the grant is revoked.
  const signedOut = () => !!live && !live();
  if (signedOut()) {
    await googleRevoke(sq, t.refresh_token ?? t.access_token).catch(() => false);
    throw new SquareError('UNAUTHENTICATED', 'Sign in again.');
  }
  sq.assertMayExpand();
  sq.log({ type: 'connection.signed_in', actor: owner.id, chain: [owner.id], subject: c.id, payload: { account, account_sub: sub, scopes: granted, new_account: !sameAccount } });
  const stored = sq.db
    .transaction(() => {
      const fresh = getConnection(sq, c.id);
      if (!fresh || fresh.status === 'disconnected' || grantGen(fresh) !== gen || signedOut()) return false;
      // The OAuth app the code was exchanged with is still this connection's (QC62-6): replaced meanwhile, its tokens
      // would never refresh with the new one's secret.
      if (sq.vault.reveal(c.id, 'client_id', { touch: false }) !== clientId || sq.vault.reveal(c.id, 'client_secret', { touch: false }) !== clientSecret) return false;
      if (t.refresh_token) sq.vault.put(c.id, 'refresh_token', t.refresh_token);
      sq.vault.put(c.id, 'access_token', t.access_token);
      const config = { ...fresh.config, granted_scopes: granted, account_sub: sub, grant_gen: gen + 1, access_expires_at: new Date(sq.now() + t.expires_in * 1000).toISOString() };
      sq.db.prepare('UPDATE connections SET account = ?, config = ?, rev = rev + 1, updated_at = ? WHERE id = ?').run(account, JSON.stringify(config), new Date(sq.now()).toISOString(), c.id);
      return true;
    })
    .immediate();
  if (!stored) {
    await googleRevoke(sq, t.refresh_token ?? t.access_token).catch(() => false);
    throw new SquareError('CONFLICT', 'The connection was disconnected, signed in again or given another OAuth app meanwhile: this sign-in was discarded.');
  }
  return c.id;
}

/** One refresh at a time per connection (QC16-11): concurrent calls share it. */
const refreshing = new Map<string, Promise<string>>();

/** Who is making the calls: the credentials to scrub from what comes back (refreshed tokens added), and the last check before sending. */
export interface CallCtx {
  secrets: string[];
  beforeSend?: () => boolean;
}

/** A current access token: the stored one while it has a minute left, else a refresh (added to what is scrubbed, QC16-9). */
async function accessToken(sq: Square, c: Connection, ctx: CallCtx): Promise<string> {
  const fresh = getConnection(sq, c.id) ?? c;
  const exp = typeof fresh.config.access_expires_at === 'string' ? Date.parse(fresh.config.access_expires_at) : 0;
  const have = sq.vault.reveal(c.id, 'access_token');
  const remember = (tok: string) => {
    if (!ctx.secrets.includes(tok)) ctx.secrets.push(tok);
    return tok;
  };
  if (have && exp - 60_000 > sq.now()) return remember(have);
  const running = refreshing.get(c.id);
  if (running) return remember(await running);
  const job = (async () => {
    const refresh = sq.vault.reveal(c.id, 'refresh_token');
    const clientId = sq.vault.reveal(c.id, 'client_id');
    const clientSecret = sq.vault.reveal(c.id, 'client_secret');
    if (!refresh || !clientId || !clientSecret) throw new SquareError('INVALID_REQUEST', 'This Google account isn’t signed in yet.');
    const t = await tokenCall(sq, { refresh_token: refresh, client_id: clientId, client_secret: clientSecret, grant_type: 'refresh_token' }, [...ctx.secrets, refresh, clientSecret], ctx.beforeSend);
    // Stored only for the grant it was made for: disconnected or signed in again meanwhile, it is dropped (QC16-11).
    const ok = sq.db
      .transaction(() => {
        const now = getConnection(sq, c.id);
        if (!now || now.status === 'disconnected' || grantGen(now) !== grantGen(fresh) || sq.vault.reveal(c.id, 'refresh_token', { touch: false }) !== refresh) return false;
        sq.vault.put(c.id, 'access_token', t.access_token);
        sq.db.prepare('UPDATE connections SET config = ?, updated_at = ? WHERE id = ?').run(JSON.stringify({ ...now.config, access_expires_at: new Date(sq.now() + t.expires_in * 1000).toISOString() }), new Date(sq.now()).toISOString(), c.id);
        return true;
      })
      .immediate();
    if (!ok) throw new SquareError('CONFLICT', 'The Google sign-in changed meanwhile: try again.');
    return t.access_token;
  })();
  refreshing.set(c.id, job);
  try {
    return remember(await job);
  } finally {
    refreshing.delete(c.id);
  }
}

/** What a collection token may carry besides COLLECT_SCOPES (identity only). */
const IDENTITY_SCOPES = ['openid', 'email', 'profile', 'https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/userinfo.profile'];

/** Collection tokens made, per connection and grant, while they last: the Square's own cache (each handout is checked). */
const collectTokens = new Map<string, { token: string; expiresAt: number }>();

/**
 * An access token for the Bank's collectors (B16, bank/google.ts), of their own (QC51-7): a refresh of the connection's
 * grant asking Google for the read-only Gmail, Drive and Calendar scopes only, never the connection's own access token
 * (which may carry sending, writing or sharing). One whose scopes Google gives as anything more, or doesn't say, is
 * refused. The refresh token and client secret stay in the vault; `stillAllowed` is checked again just before sending.
 */
export async function bankAccessToken(sq: Square, c: Connection, stillAllowed: () => boolean): Promise<{ token: string; expiresAt: number }> {
  const key = `${c.id}:${grantGen(c)}`;
  const cached = collectTokens.get(key);
  if (cached && cached.expiresAt - 60_000 > sq.now()) return cached;
  const refresh = sq.vault.reveal(c.id, 'refresh_token');
  const clientId = sq.vault.reveal(c.id, 'client_id');
  const clientSecret = sq.vault.reveal(c.id, 'client_secret');
  if (!refresh || !clientId || !clientSecret) throw new SquareError('INVALID_REQUEST', 'This Google account isn’t signed in yet.');
  const t = await tokenCall(sq, { refresh_token: refresh, client_id: clientId, client_secret: clientSecret, grant_type: 'refresh_token', scope: COLLECT_SCOPES.join(' ') }, [refresh, clientSecret], () => !sq.paused() && stillAllowed());
  const given = (t.scope ?? '').split(/\s+/).filter(Boolean);
  if (!given.length || given.some((s) => !COLLECT_SCOPES.includes(s) && !IDENTITY_SCOPES.includes(s))) {
    throw new SquareError('FORBIDDEN', 'Google didn’t give a read-only token for TensorBank: use a Google connection that only reads, or sign in again.');
  }
  const out = { token: t.access_token, expiresAt: sq.now() + t.expires_in * 1000 };
  for (const k of collectTokens.keys()) if (k.startsWith(`${c.id}:`)) collectTokens.delete(k);
  collectTokens.set(key, out);
  return out;
}

/** Revokes a grant at Google (on disconnect). */
export async function googleRevoke(sq: Square, token: string): Promise<boolean> {
  const r = await egress(sq.config.google.revokeUrl, {
    method: 'POST',
    allowPrivate: sq.config.allowPrivateAgentUrls,
    hosts: googleHosts(sq),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
    maxBytes: 16 * 1024,
  });
  return r.status === 200;
}

async function api(sq: Square, c: Connection, ctx: CallCtx, method: string, url: string, opts: { json?: unknown; raw?: { body: Buffer; type: string }; maxBytes?: number } = {}): Promise<{ status: number; json: unknown; body: Buffer; headers: Record<string, string> }> {
  const token = await accessToken(sq, c, ctx);
  const body = opts.raw ? opts.raw.body : opts.json !== undefined ? Buffer.from(JSON.stringify(opts.json)) : undefined;
  const r = await egress(url, {
    method,
    allowPrivate: sq.config.allowPrivateAgentUrls,
    hosts: googleHosts(sq),
    headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body ? { 'content-type': opts.raw ? opts.raw.type : 'application/json' } : {}) },
    ...(body ? { body } : {}),
    maxBytes: opts.maxBytes ?? 2 * 1024 * 1024,
    ...(ctx.beforeSend ? { beforeSend: ctx.beforeSend } : {}),
  });
  let json: unknown = null;
  try {
    json = JSON.parse(r.body.toString('utf8'));
  } catch {
    /* not JSON */
  }
  if (r.status === 401) throw new SquareError('INVALID_REQUEST', 'Google no longer accepts this sign-in: your owner needs to sign in again.');
  if (r.status === 403) throw new SquareError('FORBIDDEN', 'Google refused it: the account hasn’t granted this (sign in again to add it).');
  if (r.status < 200 || r.status >= 300) throw new Error(`Google answered ${r.status}.`);
  return { status: r.status, json, body: r.body, headers: r.headers };
}

// Mail

const header = (m: { payload?: { headers?: { name: string; value: string }[] } }, name: string) => m.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? null;

interface Part {
  mimeType?: string;
  body?: { data?: string };
  parts?: Part[];
}

function plainText(p: Part | undefined): string {
  if (!p) return '';
  if (p.mimeType === 'text/plain' && p.body?.data) return Buffer.from(p.body.data, 'base64url').toString('utf8');
  for (const x of p.parts ?? []) {
    const t = plainText(x);
    if (t) return t;
  }
  if (p.mimeType === 'text/html' && p.body?.data) return Buffer.from(p.body.data, 'base64url').toString('utf8').replace(/<[^>]+>/g, ' ');
  return '';
}

function encodeHeader(s: string): string {
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

/** An RFC 5322 message (the arguments are already checked: addresses, no line breaks in headers). */
function rfc822(a: { to: string[]; cc?: string[]; subject: string; body: string }, from: string | null): string {
  const lines = [...(from ? [`From: ${from}`] : []), `To: ${a.to.join(', ')}`, ...(a.cc?.length ? [`Cc: ${a.cc.join(', ')}`] : []), `Subject: ${encodeHeader(a.subject)}`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', ''];
  return `${lines.join('\r\n')}\r\n${Buffer.from(a.body, 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n')}`;
}

const ListArgs = z.object({ query: z.string().max(300).default(''), max: z.number().int().min(1).max(20).default(10) });
const IdArgs = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{6,100}$/) });

function argsOf<T>(schema: z.ZodType<T>, raw: unknown): T {
  const r = schema.safeParse(raw ?? {});
  if (!r.success) throw new SquareError('INVALID_REQUEST', r.error.issues[0]?.message ?? 'Invalid arguments');
  return r.data;
}

const DOC_EXPORT: Record<string, string> = {
  'application/vnd.google-apps.document': 'text/plain',
  'application/vnd.google-apps.spreadsheet': 'text/csv',
  'application/vnd.google-apps.presentation': 'text/plain',
};

/** One Gmail or Drive op (reads for agents, and effects being executed). Returns what may be shown or kept. */
export async function googleOp(sq: Square, _agent: Principal, c: Connection, op: OpId, raw: Record<string, unknown>, ctx: CallCtx & { log: (d: Record<string, unknown>) => void }): Promise<Record<string, unknown>> {
  const g = sq.config.google;
  const gm = `${g.gmailBase}/gmail/v1/users/me`;
  const dr = `${g.driveBase}/drive/v3`;
  const clean = (o: Record<string, unknown>) => scrubDeep(o, ctx.secrets);
  // A long text, scrubbed whole and then cut (QC48-2: cut first, a credential across the cut would no longer be found).
  const cut = (t: string) => {
    const s = (scrubDeep({ t }, ctx.secrets) as { t: string }).t;
    return { text: s.slice(0, 100_000), truncated: s.length > 100_000 };
  };
  try {
    switch (op) {
      case 'mail.list': {
        const a = argsOf(ListArgs, raw);
        const list = (await api(sq, c, ctx, 'GET', `${gm}/messages?${new URLSearchParams({ q: a.query, maxResults: String(a.max) })}`)).json as { messages?: { id: string }[] };
        const out = [];
        for (const m of (list.messages ?? []).slice(0, a.max)) {
          if (!/^[A-Za-z0-9_-]{6,100}$/.test(m.id)) continue;
          const meta = (await api(sq, c, ctx, 'GET', `${gm}/messages/${m.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`)).json as { id: string; threadId?: string; snippet?: string; payload?: { headers?: { name: string; value: string }[] } };
          out.push({ id: meta.id, thread_id: meta.threadId ?? null, from: header(meta, 'From'), subject: header(meta, 'Subject'), date: header(meta, 'Date'), snippet: meta.snippet ?? '' });
        }
        ctx.log({ query_length: a.query.length, results: out.length });
        return clean({ messages: out, untrusted: true });
      }
      case 'mail.read': {
        const a = argsOf(IdArgs, raw);
        const m = (await api(sq, c, ctx, 'GET', `${gm}/messages/${a.id}?format=full`)).json as { id: string; threadId?: string; payload?: Part & { headers?: { name: string; value: string }[] } };
        ctx.log({ message: a.id });
        const text = plainText(m.payload);
        return clean({ id: m.id, thread_id: m.threadId ?? null, from: header(m, 'From'), to: header(m, 'To'), subject: header(m, 'Subject'), date: header(m, 'Date'), ...cut(text), untrusted: true });
      }
      case 'mail.draft': {
        const a = raw as { to: string[]; cc?: string[]; subject: string; body: string };
        const r = (await api(sq, c, ctx, 'POST', `${gm}/drafts`, { json: { message: { raw: Buffer.from(rfc822(a, c.account)).toString('base64url') } } })).json as { id?: string };
        return { draft_id: typeof r.id === 'string' ? r.id : null };
      }
      case 'mail.send': {
        const a = raw as { to: string[]; cc?: string[]; subject: string; body: string };
        const r = (await api(sq, c, ctx, 'POST', `${gm}/messages/send`, { json: { raw: Buffer.from(rfc822(a, c.account)).toString('base64url') } })).json as { id?: string };
        return { message_id: typeof r.id === 'string' ? r.id : null };
      }
      case 'drive.list': {
        const a = argsOf(ListArgs, raw);
        const q = a.query ? `name contains '${a.query.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}' and trashed = false` : 'trashed = false';
        const r = (await api(sq, c, ctx, 'GET', `${dr}/files?${new URLSearchParams({ q, pageSize: String(a.max), fields: 'files(id,name,mimeType,modifiedTime)' })}`)).json as { files?: unknown[] };
        ctx.log({ query_length: a.query.length, results: r.files?.length ?? 0 });
        return clean({ files: (r.files ?? []).slice(0, a.max), untrusted: true });
      }
      case 'drive.read': {
        const a = argsOf(IdArgs, raw);
        const meta = (await api(sq, c, ctx, 'GET', `${dr}/files/${a.id}?fields=id,name,mimeType,size`)).json as { id: string; name?: string; mimeType?: string };
        const exp = meta.mimeType ? DOC_EXPORT[meta.mimeType] : undefined;
        if (!exp && !/^(text\/|application\/json)/.test(meta.mimeType ?? '')) throw new SquareError('INVALID_REQUEST', 'Only text files and Google Docs, Sheets and Slides can be read.');
        const body = (await api(sq, c, ctx, 'GET', exp ? `${dr}/files/${a.id}/export?${new URLSearchParams({ mimeType: exp })}` : `${dr}/files/${a.id}?alt=media`, { maxBytes: 1024 * 1024 })).body.toString('utf8');
        ctx.log({ file: a.id });
        return clean({ id: meta.id, name: meta.name ?? null, mime_type: meta.mimeType ?? null, ...cut(body), untrusted: true });
      }
      case 'drive.write': {
        const a = raw as { id?: string; name: string; content: string; mime_type: string };
        if (a.id) {
          const r = (await api(sq, c, ctx, 'PATCH', `${g.driveBase}/upload/drive/v3/files/${a.id}?uploadType=media`, { raw: { body: Buffer.from(a.content, 'utf8'), type: a.mime_type } })).json as { id?: string };
          return { file_id: typeof r.id === 'string' ? r.id : a.id, updated: true };
        }
        const boundary = `ts${randomBytes(12).toString('hex')}`;
        const multipart = Buffer.concat([
          Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name: a.name, mimeType: a.mime_type })}\r\n--${boundary}\r\nContent-Type: ${a.mime_type}\r\n\r\n`),
          Buffer.from(a.content, 'utf8'),
          Buffer.from(`\r\n--${boundary}--`),
        ]);
        const r = (await api(sq, c, ctx, 'POST', `${g.driveBase}/upload/drive/v3/files?uploadType=multipart`, { raw: { body: multipart, type: `multipart/related; boundary=${boundary}` } })).json as { id?: string };
        return { file_id: typeof r.id === 'string' ? r.id : null, created: true };
      }
      case 'drive.share': {
        const a = raw as { id: string; email: string; role: string };
        const r = (await api(sq, c, ctx, 'POST', `${dr}/files/${a.id}/permissions?sendNotificationEmail=false`, { json: { type: 'user', role: a.role, emailAddress: a.email } })).json as { id?: string };
        return { permission_id: typeof r.id === 'string' ? r.id : null };
      }
      default:
        throw new SquareError('INVALID_REQUEST', `Google has no ${op}.`);
    }
  } catch (e) {
    if (e instanceof EgressError) throw e;
    if (e instanceof SquareError) throw new SquareError(e.code, scrub(e.message, ctx.secrets));
    throw new Error(scrub(e instanceof Error ? e.message : 'failed', ctx.secrets));
  }
}

/** The Test step for a Google account: read what is granted, prove a write and undo it, show that sends are held. */
export async function googleQualify(sq: Square, owner: Principal, c: Connection, secrets: string[], guard: () => boolean = () => true): Promise<Check[]> {
  const ctx: CallCtx = { secrets, beforeSend: guard };
  const checks: Check[] = [];
  const g = sq.config.google;
  const run = async (path: Check['path'], fn: () => Promise<string>) => {
    try {
      checks.push({ path, ok: true, detail: await fn() });
    } catch (e) {
      checks.push({ path, ok: false, detail: scrub(e instanceof Error ? e.message : 'failed', secrets) });
    }
  };
  if (!sq.vault.has(c.id, 'refresh_token')) return [{ path: 'read', ok: false, detail: 'Not signed in to Google yet.' }];
  const anyRead = c.capabilities.mail_read === 'on' || c.capabilities.drive_read === 'on';
  if (!anyRead) checks.push({ path: 'read', ok: true, detail: 'No reads are turned on.' });
  if (c.capabilities.mail_read === 'on') await run('read', async () => (await api(sq, c, ctx, 'GET', `${g.gmailBase}/gmail/v1/users/me/messages?maxResults=1`), 'Listed your mail.'));
  if (c.capabilities.drive_read === 'on') await run('read', async () => (await api(sq, c, ctx, 'GET', `${g.driveBase}/drive/v3/files?pageSize=1&fields=files(id)`), 'Listed your Drive.'));
  if (c.capabilities.mail_draft === 'on') {
    await run('write', async () => {
      // A real write and its undo in the owner's mailbox: external effects like any other, admitted first (QC16-14).
      await sq.journal.admitExternal({ type: 'connection.qualifying_write', actor: owner.id, chain: [owner.id], subject: c.id, payload: { op: 'mail.draft', then: 'delete' } });
      const d =(await api(sq, c, ctx, 'POST', `${g.gmailBase}/gmail/v1/users/me/drafts`, { json: { message: { raw: Buffer.from(rfc822({ to: [c.account ?? 'me@example.com'], subject: 'TensorSquare connection test', body: 'This draft is deleted straight away.' }, c.account)).toString('base64url') } } })).json as { id?: string };
      if (typeof d.id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(d.id)) throw new Error('Google didn’t return the draft.');
      await api(sq, c, ctx, 'DELETE', `${g.gmailBase}/gmail/v1/users/me/drafts/${d.id}`);
      return 'Saved a draft and deleted it.';
    });
  } else checks.push({ path: 'write', ok: true, detail: c.capabilities.drive_write !== 'off' ? 'Drive writes are checked when first used.' : 'No writes are turned on.' });
  checks.push({ path: 'deny', ok: true, detail: c.capabilities.mail_send === 'held' || c.capabilities.drive_share === 'held' ? 'Sends and shares wait for your approval; agents never see the tokens.' : 'Sending and sharing are off; agents never see the tokens.' });
  return checks;
}
