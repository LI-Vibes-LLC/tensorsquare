import type { Square } from '../square.js';
import { claimsOf, classify, classifyModelCall, completedText, failedStream, form, json, PlanError, planHttp, type PlanReply, type PlanRoute, requestIdOf } from './route.js';
import type { TokenSet } from './store.js';

// Route 2: the Codex sign-in, the method Hermes uses (off until the owner chooses it and ticks the risk
// wording, OS-18). A device-code login with the Codex tool's public client id; requests to the Codex Responses endpoint
// with the account and residency headers. We present ourselves as TensorSquare (our own originator and user agent),
// never as the Codex tool or Hermes, and never read another app's stored credentials.

const ORIGINATOR = 'tensorsquare';

export interface DeviceStart {
  device_auth_id: string;
  user_code: string;
  interval_ms: number;
  verify_url: string;
}

export async function codexDeviceStart(sq: Square): Promise<DeviceStart> {
  const base = sq.config.plan.authUrl;
  const r = await planHttp(sq, `${base}/api/accounts/deviceauth/usercode`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ client_id: sq.config.plan.codexClientId }),
  });
  if (r.status !== 200) throw classify(r);
  const b = json(r.text);
  const code = typeof b.user_code === 'string' ? b.user_code : typeof b.usercode === 'string' ? b.usercode : null;
  if (typeof b.device_auth_id !== 'string' || !code) throw new PlanError('failed', 'OpenAI’s device sign-in answer was unreadable.');
  const interval = Number(b.interval);
  // OpenAI's own interval, however long (QC-b2-rc-20): at least 2 s, at most 10 minutes (the attempt's life).
  return { device_auth_id: b.device_auth_id, user_code: code.slice(0, 32), interval_ms: Math.min(Math.max(Number.isFinite(interval) ? interval * 1000 : 5000, 2000), 600_000), verify_url: `${base}/codex/device` };
}

/** One poll: null while the owner hasn't approved yet; the token set once they have. */
export async function codexDevicePoll(sq: Square, d: Pick<DeviceStart, 'device_auth_id' | 'user_code'>): Promise<TokenSet | null> {
  const base = sq.config.plan.authUrl;
  const r = await planHttp(sq, `${base}/api/accounts/deviceauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ device_auth_id: d.device_auth_id, user_code: d.user_code }),
  });
  if (r.status === 403 || r.status === 404) return null; // still waiting for the owner
  if (r.status !== 200) throw classify(r);
  const b = json(r.text);
  if (typeof b.authorization_code !== 'string' || typeof b.code_verifier !== 'string') throw new PlanError('failed', 'OpenAI’s device sign-in answer was unreadable.');
  const x = await planHttp(sq, `${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form({ grant_type: 'authorization_code', code: b.authorization_code, redirect_uri: `${base}/deviceauth/callback`, client_id: sq.config.plan.codexClientId, code_verifier: b.code_verifier }),
  });
  if (x.status !== 200) throw classify(x);
  return codexTokens(sq, json(x.text));
}

function codexTokens(sq: Square, b: Record<string, unknown>, prev?: TokenSet): TokenSet {
  if (typeof b.access_token !== 'string') throw new PlanError('failed', 'OpenAI returned no access token.');
  const idToken = typeof b.id_token === 'string' ? b.id_token : (prev?.id_token ?? null);
  // Straight from the token endpoint over TLS: read, not re-verified (the Codex route has no client of ours to verify against).
  const c = claimsOf(idToken);
  const auth = (c['https://api.openai.com/auth'] ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v ? v.slice(0, 200) : null);
  return {
    route: 'codex',
    access_token: b.access_token,
    refresh_token: typeof b.refresh_token === 'string' ? b.refresh_token : (prev?.refresh_token ?? ''),
    id_token: idToken,
    expires_at_ms: sq.now() + (typeof b.expires_in === 'number' ? b.expires_in : 3600) * 1000,
    earliest_refresh_ms: null,
    scopes: [],
    client_id: sq.config.plan.codexClientId,
    account_label: str(c.email) ?? prev?.account_label ?? null,
    account_id: str(auth.chatgpt_account_id) ?? prev?.account_id ?? null,
    // The signed-in user as well as the workspace (QC-b2-rc-22).
    account_sub: str(c.sub) ?? prev?.account_sub ?? null,
    residency: str(auth.chatgpt_data_residency) ?? str(auth.chatgpt_compute_residency) ?? prev?.residency ?? null,
  };
}

export const codex: PlanRoute = {
  id: 'codex',
  async refresh(sq, t) {
    const r = await planHttp(sq, `${sq.config.plan.authUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: t.client_id }),
    });
    // A 429 from the token endpoint is quota, not "sign in again" (Hermes).
    if (r.status !== 200) throw classify(r);
    const next = codexTokens(sq, json(r.text), t);
    // Another ChatGPT account than the one signed in with: stop (QC-b2-6's sibling on route 2).
    if ((t.account_id && next.account_id !== t.account_id) || (t.account_sub && next.account_sub !== t.account_sub)) throw new PlanError('sign_in_again', 'ChatGPT returned a different account. Sign in again.');
    return next;
  },
  async respond(sq, t, req): Promise<PlanReply> {
    if (!t.account_id) throw new PlanError('sign_in_again', 'Sign in again: this sign-in has no ChatGPT account.');
    const r = await planHttp(sq, `${sq.config.plan.codexUrl}/responses`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${t.access_token}`,
        'chatgpt-account-id': t.account_id,
        ...(t.residency ? { 'x-openai-internal-codex-residency': t.residency } : {}),
        originator: ORIGINATOR,
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify({ model: req.model, instructions: req.instructions, input: [{ role: 'user', content: [{ type: 'input_text', text: req.input }] }], store: false, stream: true }),
      timeoutMs: 180_000,
      ...(req.beforeSend ? { beforeSend: req.beforeSend } : {}),
    });
    if (r.status === 401 || r.status === 403) {
      const e = classify(r);
      // An account-level answer is that answer, not a closed route or a sign-out (rc6-4).
      if (e.state === 'not_eligible' || e.state === 'usage_limit') throw e;
      throw new PlanError(r.status === 401 ? 'sign_in_again' : 'route_closed', r.status === 401 ? e.message : 'OpenAI may have closed this route; your work waits.', r.status, e.code, e.requestId, false, e.retryAfterMs);
    }
    if (r.status !== 200) throw classifyModelCall(r);
    const out = completedText(r.text);
    const requestId = requestIdOf(r.headers);
    if (out.failed) throw failedStream(out, r.headers);
    if (!out.completed) throw new PlanError('failed', 'The answer stopped before it was complete.', 200, 'incomplete', requestId, true);
    return { text: out.text, request_id: requestId };
  },
  async signOut() {
    // No documented revocation for this route: forgotten here; the owner removes the device in ChatGPT's settings.
    return { remoteRevoked: 'not_supported' as const };
  },
  async models() {
    return [];
  },
};
