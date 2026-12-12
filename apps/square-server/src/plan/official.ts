import type { Square } from '../square.js';
import { classify, classifyModelCall, completedText, failedStream, form, json, modelNameOk, PlanError, planHttp, type PlanReply, type PlanRequest, type PlanRoute, requestIdOf, verifyIdToken } from './route.js';
import type { Incoming, TokenSet } from './store.js';

// Route 1: Sign in with ChatGPT, as OpenAI's guides describe it. The first sign-in uses
// the dynamic client with the app's name hint; the issued client id (oaiapp_…) is reused after that. The callback is
// loopback only (plan/routes.ts). Requests go to the Responses API with store:false, streamed, and count only at
// response.completed.

export const OFFICIAL_SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const RESOURCE = 'https://api.openai.com/v1';
const APP_NAME = 'TensorSquare';

interface Discovery {
  issuer: string;
  jwks_uri: string;
  revocation_endpoint: string | null;
}
const discovered = new Map<string, { at: number; d: Discovery }>();

async function discovery(sq: Square): Promise<Discovery> {
  const base = sq.config.plan.authUrl;
  const hit = discovered.get(base);
  if (hit && sq.now() - hit.at < 3600_000) return hit.d;
  const r = await planHttp(sq, `${base}/.well-known/openid-configuration`, {});
  if (r.status !== 200) throw classify(r);
  const b = json(r.text);
  if (typeof b.issuer !== 'string' || typeof b.jwks_uri !== 'string') throw new PlanError('unavailable', 'OpenAI’s sign-in settings were unreadable.');
  const d = { issuer: b.issuer, jwks_uri: b.jwks_uri, revocation_endpoint: typeof b.revocation_endpoint === 'string' ? b.revocation_endpoint : null };
  discovered.set(base, { at: sq.now(), d });
  return d;
}

/** The authorize URL the owner opens (never logged: it may carry a hint). */
export function officialAuthorizeUrl(sq: Square, a: { state: string; nonce: string; challenge: string; redirectUri: string; clientId: string | null; hostId: string }): string {
  const q = new URLSearchParams({
    client_id: a.clientId ?? 'dynamic_agent_client',
    ...(a.clientId ? {} : { agent_name_hint: APP_NAME }),
    ext_agent_host_id: a.hostId,
    response_type: 'code',
    redirect_uri: a.redirectUri,
    scope: OFFICIAL_SCOPES,
    resource: RESOURCE,
    state: a.state,
    nonce: a.nonce,
    code_challenge: a.challenge,
    code_challenge_method: 'S256',
  });
  return `${sq.config.plan.authUrl}/api/accounts/authorize?${q.toString()}`;
}

function tokenSet(b: Record<string, unknown>, clientId: string, nowMs: number, prev?: TokenSet): TokenSet {
  if (typeof b.access_token !== 'string') throw new PlanError('failed', 'OpenAI returned no access token.');
  const scopes = typeof b.scope === 'string' ? b.scope.split(/\s+/).filter(Boolean) : (prev?.scopes ?? []);
  const earliest = typeof b.earliest_refresh_at === 'number' ? b.earliest_refresh_at * 1000 : null;
  return {
    route: 'official',
    access_token: b.access_token,
    refresh_token: typeof b.refresh_token === 'string' ? b.refresh_token : (prev?.refresh_token ?? ''),
    id_token: typeof b.id_token === 'string' ? b.id_token : (prev?.id_token ?? null),
    expires_at_ms: nowMs + (typeof b.expires_in === 'number' ? b.expires_in : 3600) * 1000,
    earliest_refresh_ms: earliest,
    scopes,
    client_id: clientId,
    account_label: prev?.account_label ?? null,
    account_id: null,
    residency: null,
    account_sub: prev?.account_sub ?? null,
    confirm_attempt: prev?.confirm_attempt ?? null,
  };
}

/** An ID token checked against OpenAI's keys: signature, issuer, audience (the client id), expiry, and the nonce if one was sent. */
async function verified(sq: Square, idToken: string, clientId: string, nonce: string | null): Promise<Record<string, unknown>> {
  const d = await discovery(sq);
  const jr = await planHttp(sq, d.jwks_uri, {});
  if (jr.status !== 200) throw classify(jr);
  return verifyIdToken(idToken, json(jr.text) as { keys?: [] }, { issuer: d.issuer, audience: clientId, nonce, nowMs: sq.now() });
}

// The account as the card names it for the owner's confirmation: its email, or else its verified subject's end, so two
// accounts are never shown alike (QC-b2-rc-23).
const labelOf = (claims: Record<string, unknown>) => (typeof claims.email === 'string' ? claims.email.slice(0, 200) : typeof claims.sub === 'string' ? `ChatGPT account …${claims.sub.slice(-10)}` : null);

/** The worker's code exchange (the hand-off the loopback callback sealed): tokens, with the ID token verified. */
export async function officialExchange(sq: Square, inc: Extract<Incoming, { kind: 'code' }>): Promise<TokenSet> {
  // OpenAI's keys reachable before the single-use code is spent.
  await discovery(sq);
  const r = await planHttp(sq, `${sq.config.plan.authUrl}/api/accounts/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form({ grant_type: 'authorization_code', code: inc.code, redirect_uri: inc.redirect_uri, client_id: inc.client_id, code_verifier: inc.verifier }),
  });
  if (r.status !== 200) throw classify(r);
  const b = json(r.text);
  const t = tokenSet(b, inc.client_id, sq.now());
  if (!t.id_token) throw new PlanError('failed', 'The sign-in returned no ID token.');
  const claims = await verified(sq, t.id_token, inc.client_id, inc.nonce);
  if (!t.scopes.includes(PLAN_SCOPE)) throw new PlanError('not_enabled', 'Plan use isn’t enabled for this sign-in.');
  return { ...t, account_label: labelOf(claims), account_sub: claims.sub as string };
}

/**
 * An imported credential (hosted Squares, Option A), as a token set to refresh at once. Only its refresh token and client
 * id are taken: the account, the scopes and the ID token come from OpenAI's answer to that refresh, verified (QC-b2-6),
 * and the owner confirms the account on the card before any work runs.
 */
export function officialImported(inc: Extract<Incoming, { kind: 'import' }>, nowMs: number): TokenSet {
  const t = inc.tokens;
  if (!t.refresh_token || !t.client_id) throw new PlanError('failed', 'That sign-in can’t be used here (no refresh token or client id).');
  return { route: 'official', access_token: '', refresh_token: t.refresh_token, id_token: null, expires_at_ms: nowMs, earliest_refresh_ms: null, scopes: [], client_id: t.client_id, account_label: null, account_id: null, residency: null, account_sub: null, confirm_attempt: inc.attempt };
}

export const official: PlanRoute = {
  id: 'official',
  async refresh(sq, t) {
    const r = await planHttp(sq, `${sq.config.plan.authUrl}/api/accounts/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: t.client_id }),
    });
    if (r.status !== 200) throw classify(r);
    const b = json(r.text);
    // Never verified yet (an import): OpenAI must name the account and the scopes now; nothing the uploader said is used.
    const first = !t.account_sub;
    const next = tokenSet(b, t.client_id, sq.now(), first ? { ...t, scopes: [], id_token: null } : t);
    if (first && (typeof b.id_token !== 'string' || typeof b.scope !== 'string')) throw new PlanError('failed', 'OpenAI didn’t say which account this sign-in is for, so it isn’t used.');
    if (typeof b.id_token === 'string') {
      const claims = await verified(sq, b.id_token, t.client_id, null);
      // Another account than the one the owner signed in with (or confirmed) stops here: sign in again (QC-b2-6).
      if (!first && claims.sub !== t.account_sub) throw new PlanError('sign_in_again', 'ChatGPT returned a different account. Sign in again.');
      next.account_sub = claims.sub as string;
      next.account_label = labelOf(claims) ?? next.account_label;
    }
    if (!next.scopes.includes(PLAN_SCOPE)) throw new PlanError('not_enabled', 'Plan use isn’t enabled for this sign-in.');
    return next;
  },
  async respond(sq, t, req: PlanRequest): Promise<PlanReply> {
    const r = await planHttp(sq, `${sq.config.plan.apiUrl}/v1/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${t.access_token}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ model: req.model, instructions: req.instructions, input: [{ role: 'user', content: [{ type: 'input_text', text: req.input }] }], store: false, stream: true }),
      timeoutMs: 180_000,
      ...(req.beforeSend ? { beforeSend: req.beforeSend } : {}),
    });
    if (r.status !== 200) throw classifyModelCall(r);
    const out = completedText(r.text);
    const requestId = requestIdOf(r.headers);
    if (out.failed) throw failedStream(out, r.headers);
    // A stream that stopped short may still have used the plan (QC-b2-15).
    if (!out.completed) throw new PlanError('failed', 'The answer stopped before it was complete.', 200, 'incomplete', requestId, true);
    return { text: out.text, request_id: requestId };
  },
  async signOut(sq, t) {
    const d = await discovery(sq).catch(() => null);
    if (!d?.revocation_endpoint) return { remoteRevoked: false };
    const r = await planHttp(sq, d.revocation_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form({ token: t.refresh_token, token_type_hint: 'refresh_token', client_id: t.client_id }),
    }).catch(() => null);
    return { remoteRevoked: !!r && r.status === 200 };
  },
  async models(sq, t) {
    const r = await planHttp(sq, `${sq.config.plan.apiUrl}/v1/models`, { headers: { authorization: `Bearer ${t.access_token}` } });
    if (r.status !== 200) throw classify(r);
    const data = (json(r.text).data ?? []) as { id?: unknown; visibility?: unknown }[];
    return data.filter((m) => modelNameOk(m.id) && (m.visibility === undefined || m.visibility === 'list')).map((m) => m.id as string);
  },
};
