import { createHash, randomBytes } from 'node:crypto';
import type { DB } from '../db/db.js';
import { clientCreds, connection, GOOGLE, GOOGLE_SCOPES, GOOGLE_TIMEOUTS, GoogleError, saveToken, smallJson } from './client.js';

// Signing in to Google: the owner starts it from the admin GUI (an authenticated request that
// creates a one-time state and PKCE verifier), signs in on Google's page, and Google sends the
// browser back to the admin GUI's /google/callback over the SSH tunnel with the code (or, where
// that page can't load, the owner pastes its address back: callbackParams). The state is single
// use, expires after ten minutes, and only the most recent few are kept.

const STATE_TTL_MS = 10 * 60_000;

/** Google's OAuth error codes, as the owner is told about them. */
const OAUTH_ERRORS: Record<string, string> = {
  access_denied: 'Google sign-in was cancelled.',
  admin_policy_enforced: 'Your Workspace admin settings blocked the sign-in. Check the OAuth consent screen is Internal and the APIs are enabled.',
  org_internal: 'This app is Internal to your Workspace: sign in with a Workspace account.',
  invalid_client: 'Google did not accept the OAuth client. Upload the client JSON again.',
  invalid_grant: 'The sign-in code expired. Start again.',
  redirect_uri_mismatch: 'The OAuth client must be a Desktop app client (it accepts the loopback address TensorBank uses).',
  invalid_scope: 'Google refused the requested access. Check the Gmail, Drive and Calendar APIs are enabled.',
};
const MAX_PENDING = 5;

/** Each started sign-in, with the client and connection it started from (a newer change supersedes it). */
const pending = new Map<string, { verifier: string; created: number; clientId: string; generation: number }>();

function prune(now: number): void {
  for (const [s, p] of pending) if (now - p.created > STATE_TTL_MS) pending.delete(s);
  while (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value!);
}

/**
 * The code, state and error from the address Google sent the browser back to, pasted by the owner when that page didn't
 * load (signing in over the tailnet, or without the SSH tunnel). It must be the configured callback (same path on a
 * loopback or the same host); anything else is refused. The state then ties it to a sign-in started here, as usual.
 */
export function callbackParams(pasted: string, redirectUri: string): { code?: string; state?: string; error?: string } {
  let u: URL;
  try {
    u = new URL(pasted.trim());
  } catch {
    throw new GoogleError("That isn't a web address. Copy the whole address from the tab Google sent you to.");
  }
  const want = new URL(redirectUri);
  const loopback = (h: string) => h === 'localhost' || h === '[::1]' || /^127\./.test(h);
  const sameHost = u.hostname === want.hostname || (loopback(u.hostname) && loopback(want.hostname));
  if (!/^https?:$/.test(u.protocol) || !sameHost || u.pathname !== want.pathname) {
    throw new GoogleError(`That address isn't Google's return to ${want.pathname}. Copy the address of the tab Google sent you to after you allowed access.`);
  }
  const get = (k: string) => u.searchParams.get(k)?.slice(0, 2000) || undefined;
  if (!get('state') || (!get('code') && !get('error'))) throw new GoogleError('That address has no sign-in code. Copy it again, whole, from the address bar.');
  return { code: get('code'), state: get('state'), error: get('error') };
}

/** The Google sign-in URL for a new connection (read-only Gmail, Drive and Calendar, offline access). */
export function startConnect(db: DB, key: Buffer, redirectUri: string): string {
  const creds = clientCreds(db, key);
  if (!creds) throw new GoogleError('Upload the OAuth client file first.');
  const now = Date.now();
  prune(now);
  const state = randomBytes(24).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  pending.set(state, { verifier, created: now, clientId: creds.client_id, generation: connection(db)?.generation ?? 0 });
  prune(now);
  const u = new URL(GOOGLE.authUrl);
  u.search = new URLSearchParams({
    client_id: creds.client_id,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GOOGLE_SCOPES.join(' '),
    access_type: 'offline',
    // Always ask, so Google returns a refresh token even if TensorBank was approved before.
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  }).toString();
  return u.toString();
}

export type ConnectOutcome = { ok: true; email: string; scopes: string[] } | { ok: false; message: string };

/** Completes a sign-in from Google's redirect: the code is exchanged and the refresh token sealed. */
export async function finishConnect(
  db: DB,
  key: Buffer,
  redirectUri: string,
  q: { code?: string | undefined; state?: string | undefined; error?: string | undefined },
  fetchImpl: typeof fetch = fetch,
): Promise<ConnectOutcome> {
  const p = q.state ? pending.get(q.state) : undefined;
  if (q.state) pending.delete(q.state); // single use, whatever happens next
  if (!p || Date.now() - p.created > STATE_TTL_MS) return { ok: false, message: 'This sign-in link is old or was already used. Start again from Import › Google.' };
  // Google's error codes map to fixed messages: nothing from the redirect is echoed or stored.
  if (q.error) return { ok: false, message: OAUTH_ERRORS[q.error] ?? 'Google refused the sign-in.' };
  if (!q.code) return { ok: false, message: 'Google sent no sign-in code.' };
  const creds = clientCreds(db, key);
  if (!creds || creds.client_id !== p.clientId) return { ok: false, message: 'The OAuth client changed meanwhile. Start the sign-in again.' };
  // Each exchange has a deadline covering its body too, and reads a small, bounded answer, as the client does (QC413-5):
  // a reply that never finishes ends the sign-in (to be started again) rather than holding the request open.
  let t: { access_token?: string; refresh_token?: string; scope?: string; error?: string };
  let info: { sub?: string; email?: string };
  let status: number;
  let whoOk: boolean;
  try {
    const res = await fetchImpl(GOOGLE.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: q.code, client_id: creds.client_id, client_secret: creds.client_secret, redirect_uri: redirectUri, code_verifier: p.verifier }),
      signal: AbortSignal.timeout(GOOGLE_TIMEOUTS.tokenMs),
    });
    t = await smallJson<{ access_token: string; refresh_token: string; scope: string; error: string }>(res);
    status = res.status;
    if (!res.ok || !t.access_token) return { ok: false, message: t.error && OAUTH_ERRORS[t.error] ? OAUTH_ERRORS[t.error]! : `Google did not complete the sign-in (${status}).` };
    if (!t.refresh_token) return { ok: false, message: 'Google returned no refresh token. Remove TensorBank at myaccount.google.com → Security → Third-party access, then connect again.' };
    const who = await fetchImpl(GOOGLE.userinfoUrl, { headers: { authorization: `Bearer ${t.access_token}` }, signal: AbortSignal.timeout(GOOGLE_TIMEOUTS.tokenMs) });
    info = await smallJson<{ sub: string; email: string }>(who);
    whoOk = who.ok;
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) return { ok: false, message: 'Google took too long to answer. Start the sign-in again from Import › Google.' };
    return { ok: false, message: 'Google could not be reached. Start the sign-in again from Import › Google.' };
  }
  const scopes = (t.scope ?? '').split(' ').filter(Boolean);
  if (!whoOk || !info.email || !info.sub) return { ok: false, message: 'Google did not say which account signed in.' };
  // Saved only if nothing changed while Google answered: the same client and connection generation
  // (every sign-in, disconnect and client change makes a new one), so a slower, older sign-in never
  // overwrites a newer state or undoes a disconnect.
  const saved = db.transaction(() => {
    const c = connection(db);
    if (c?.client_id !== p.clientId || (c?.generation ?? 0) !== p.generation) return false;
    saveToken(db, key, t.refresh_token!, info.email!, info.sub!, scopes);
    return true;
  })();
  if (!saved) return { ok: false, message: 'Another sign-in or change happened meanwhile; this one was not used. Start again if needed.' };
  return { ok: true, email: info.email, scopes };
}

/** Revokes the refresh token at Google (best effort; it is deleted here either way). */
export async function revoke(token: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  try {
    const res = await fetchImpl(GOOGLE.revokeUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token }), signal: AbortSignal.timeout(GOOGLE_TIMEOUTS.tokenMs) });
    await res.body?.cancel().catch(() => {});
  } catch {
    // offline: the owner can remove access at myaccount.google.com
  }
}

/** For tests: forget pending sign-ins. */
export function resetPendingConnects(): void {
  pending.clear();
}
