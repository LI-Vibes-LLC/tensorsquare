import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';

// A fake OpenAI: sign-in discovery and JWKS from a test RSA key, the token endpoint (single-use codes
// checked against their PKCE challenge, refresh with rotation bound to the client that was issued it: reusing an old
// refresh token answers refresh_token_reused and voids the family), revocation that really ends the family, models and
// the Responses API as SSE with switches (both refuse an access token that isn't live), and the Codex device sign-in and
// Codex Responses endpoint, which checks our own originator, account and residency headers. Every request is recorded
// (QC-b2-37: broken authentication or revocation fails here as it would at OpenAI).

export type ResponsesMode = 'ok' | 'usage_limit' | 'admission_401' | 'admission_403' | 'admission_503' | 'gateway_502' | 'unsupported_400' | 'cut' | 'not_eligible' | 'fail_after_text';

export interface Recorded {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface FakeOpenAI {
  base: string;
  requests: Recorded[];
  /** Switches. */
  set: (o: Partial<{ responses: ResponsesMode; grantScope: string; expiresIn: number; deviceApproved: boolean; replyText: string; omitPlanScope: boolean; sub: string; refreshOmitsIdentity: boolean; requestIdHeader: string; retryAfter: string; offered: string[] | null; listed: string[] }>) => void;
  /** The model each Responses call asked for, in order. */
  modelsAsked: () => string[];
  /** Tokens it issued (for the sweep: none may appear in logs, errors or history). */
  issued: string[];
  /** Whether the family of this refresh token was revoked or voided. */
  revoked: (refresh: string) => boolean;
  close: () => Promise<void>;
}

const b64u = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

export async function fakeOpenAI(): Promise<FakeOpenAI> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'test-key', alg: 'RS256', use: 'sig' };
  const requests: Recorded[] = [];
  const issued: string[] = [];
  const modelsAsked: string[] = [];
  const s = { responses: 'ok' as ResponsesMode, grantScope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct', expiresIn: 3600, deviceApproved: false, replyText: '{"title":"T","summary_md":"S"}', omitPlanScope: false, sub: 'user-1', refreshOmitsIdentity: false, requestIdHeader: '', retryAfter: '', offered: null as string[] | null, listed: ['gpt-test'] };
  const codes = new Map<string, { client_id: string; nonce: string; verifier_challenge: string }>();
  // refresh token -> family; a used one in a live family voids it. Each family is bound to the client it was issued to.
  const live = new Map<string, string>();
  const used = new Set<string>();
  const voided = new Set<string>();
  const familyClient = new Map<string, string>();
  // access token -> family and expiry: only an unexpired access token of a live family is accepted (QC-b2-rc-43).
  const access = new Map<string, { family: string; exp: number }>();
  // Device codes handed out at an approved poll: each exchanged once, with its verifier and the client (QC-b2-rc-24).
  const deviceCodes = new Map<string, { verifier: string; client: string }>();
  let base = '';
  const tok = (p: string) => {
    const t = `${p}_${randomBytes(18).toString('base64url')}`;
    issued.push(t);
    return t;
  };
  const idToken = (aud: string, nonce: string | null, extra: Record<string, unknown> = {}) => {
    const head = b64u({ alg: 'RS256', kid: 'test-key', typ: 'JWT' });
    const body = b64u({ iss: base, aud, exp: Math.floor(Date.now() / 1000) + 3600, iat: Math.floor(Date.now() / 1000), sub: s.sub, email: `${s.sub === 'user-1' ? 'owner' : s.sub}@example.com`, ...(nonce ? { nonce } : {}), ...extra });
    const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(privateKey).toString('base64url');
    return `${head}.${body}.${sig}`;
  };
  const tokens = (aud: string, nonce: string | null, family: string, extra: Record<string, unknown> = {}, identity = true) => {
    const refresh = tok('rt');
    live.set(refresh, family);
    if (!familyClient.has(family)) familyClient.set(family, aud);
    const at = tok('at');
    access.set(at, { family, exp: Date.now() + s.expiresIn * 1000 });
    return { access_token: at, refresh_token: refresh, ...(identity ? { id_token: idToken(aud, nonce, extra), scope: s.omitPlanScope ? 'openid profile email offline_access' : s.grantScope } : {}), expires_in: s.expiresIn, token_type: 'Bearer' };
  };
  const bearerLive = (h: string | undefined) => {
    const m = /^Bearer (\S+)$/.exec(h ?? '');
    const a = m ? access.get(m[1]!) : undefined;
    return !!a && !voided.has(a.family) && a.exp > Date.now();
  };
  const codexClaims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-123', chatgpt_data_residency: 'eu' } };

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      const u = new URL(req.url ?? '/', base);
      requests.push({ method: req.method ?? '', path: u.pathname + u.search, headers: req.headers, body });
      const rid = () => s.requestIdHeader || `req_${requests.length}`;
      const send = (status: number, o: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': rid(), ...(s.retryAfter ? { 'retry-after': s.retryAfter } : {}), ...headers });
        res.end(JSON.stringify(o));
      };
      const params = (() => {
        if ((req.headers['content-type'] ?? '').includes('application/json')) {
          try {
            return JSON.parse(body) as Record<string, string>;
          } catch {
            return {};
          }
        }
        return Object.fromEntries(new URLSearchParams(body)) as Record<string, string>;
      })();
      switch (u.pathname) {
        case '/.well-known/openid-configuration':
          return send(200, { issuer: base, jwks_uri: `${base}/jwks`, revocation_endpoint: `${base}/oauth/revoke`, token_endpoint: `${base}/api/accounts/oauth/token` });
        case '/jwks':
          return send(200, { keys: [jwk] });
        case '/test/issue-code': {
          // Test hook: what the browser's trip to /authorize would produce.
          const code = tok('code');
          codes.set(code, { client_id: u.searchParams.get('client_id') ?? 'oaiapp_test', nonce: u.searchParams.get('nonce') ?? '', verifier_challenge: u.searchParams.get('challenge') ?? '' });
          return send(200, { code });
        }
        case '/api/accounts/oauth/token':
        case '/oauth/token': {
          if (params.grant_type === 'authorization_code') {
            if (u.pathname === '/oauth/token' && params.redirect_uri === `${base}/deviceauth/callback`) {
              const dc = deviceCodes.get(params.code ?? '');
              if (!dc || dc.verifier !== params.code_verifier || dc.client !== params.client_id) return send(400, { error: 'invalid_grant' });
              deviceCodes.delete(params.code ?? '');
              return send(200, tokens(params.client_id ?? '', null, tok('fam'), { ...codexClaims, sub: s.sub }));
            }
            const c = codes.get(params.code ?? '');
            if (!c) return send(400, { error: 'invalid_grant' });
            codes.delete(params.code ?? '');
            if (params.client_id !== c.client_id) return send(400, { error: 'invalid_client' });
            // PKCE: the verifier must hash to the challenge the authorize request carried.
            if (createHash('sha256').update(params.code_verifier ?? '').digest('base64url') !== c.verifier_challenge) return send(400, { error: 'invalid_grant' });
            return send(200, tokens(c.client_id, c.nonce, tok('fam')));
          }
          if (params.grant_type === 'refresh_token') {
            const rt = params.refresh_token ?? '';
            const fam = live.get(rt);
            if (used.has(rt)) {
              if (fam) voided.add(fam);
              return send(400, { error: 'refresh_token_reused' });
            }
            if (!fam || voided.has(fam)) return send(400, { error: 'invalid_grant' });
            if (familyClient.get(fam) !== params.client_id) return send(400, { error: 'invalid_client' });
            used.add(rt);
            const extra = u.pathname === '/oauth/token' ? codexClaims : {};
            const t = tokens(params.client_id ?? '', null, fam, extra, !s.refreshOmitsIdentity);
            return send(200, { ...t, earliest_refresh_at: Math.floor(Date.now() / 1000) + 60 });
          }
          return send(400, { error: 'unsupported_grant_type' });
        }
        case '/oauth/revoke': {
          // Revoking a refresh token ends its family: its access tokens and later refreshes stop working.
          const fam = live.get(params.token ?? '');
          if (fam && familyClient.get(fam) === params.client_id) voided.add(fam);
          return send(200, {});
        }
        case '/v1/models':
          if (!bearerLive(req.headers.authorization)) return send(401, { error: { code: 'invalid_token' } });
          return send(200, { data: [...s.listed.map((id) => ({ id, visibility: 'list' })), { id: 'hidden', visibility: 'hide' }] });
        case '/v1/responses':
        case '/backend-api/codex/responses': {
          if (u.pathname.startsWith('/backend-api')) {
            if (req.headers.originator !== 'tensorsquare' || req.headers['chatgpt-account-id'] !== 'acct-123' || req.headers['x-openai-internal-codex-residency'] !== 'eu' || /codex_cli_rs|hermes/i.test(String(req.headers['user-agent']))) {
              return send(400, { error: { code: 'bad_headers' } });
            }
          }
          if (!bearerLive(req.headers.authorization) || s.responses === 'admission_401') return send(401, { detail: 'invalid user' });
          if (s.responses === 'admission_403') return send(403, { detail: 'blocked' });
          if (s.responses === 'admission_503') return send(503, { detail: 'unavailable' });
          if (s.responses === 'gateway_502') return send(502, { detail: 'bad gateway' });
          if (s.responses === 'unsupported_400') return send(400, { error: { code: 'unsupported_parameter' } });
          if (s.responses === 'not_eligible') return send(403, { error: { code: 'subscription_not_eligible' } });
          // A model the plan doesn't offer (consult U): OpenAI's 400 naming the model.
          {
            let asked = '';
            try {
              asked = String((JSON.parse(body) as { model?: unknown }).model ?? '');
            } catch {
              // no body
            }
            modelsAsked.push(asked);
            if (s.offered && !s.offered.includes(asked)) return send(400, { error: { code: 'model_not_found', message: 'The model does not exist or you do not have access to it.' } });
          }
          res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': rid() });
          const ev = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
          res.write(ev({ type: 'response.created' }));
          if (s.responses === 'usage_limit') return res.end(ev({ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } }));
          res.write(ev({ type: 'response.output_text.delta', delta: s.replyText.slice(0, 5) }));
          if (s.responses === 'cut') return res.end();
          // OpenAI's own failure event once output began (the model ran): rc3-6.
          if (s.responses === 'fail_after_text') return res.end(ev({ type: 'response.failed', response: { error: { code: 'server_error' } } }));
          res.write(ev({ type: 'response.output_text.delta', delta: s.replyText.slice(5) }));
          return res.end(ev({ type: 'response.completed', response: { output: [{ content: [{ type: 'output_text', text: s.replyText }] }] } }));
        }
        case '/api/accounts/deviceauth/usercode':
          return send(200, { device_auth_id: 'dev-1', user_code: 'ABCD-1234', interval: 2 });
        case '/api/accounts/deviceauth/token':
          if (!s.deviceApproved) return send(403, { error: 'authorization_pending' });
          {
            const dcode = tok('dcode');
            const verifier = tok('dver');
            deviceCodes.set(dcode, { verifier, client: 'app_codex_test' });
            return send(200, { authorization_code: dcode, code_verifier: verifier, code_challenge: 'c' });
          }
        default:
          return send(404, { error: 'not_found' });
      }
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    requests,
    issued,
    revoked: (refresh: string) => voided.has(live.get(refresh) ?? ''),
    set: (o) => Object.assign(s, o),
    modelsAsked: () => [...modelsAsked],
    close: () => new Promise<void>((ok) => server.close(() => ok())),
  };
}

export function planEnv(base: string): Record<string, string> {
  return { TS_PLAN_AUTH_URL: base, TS_PLAN_API_URL: base, TS_PLAN_CODEX_URL: `${base}/backend-api/codex`, TS_PLAN_CODEX_CLIENT_ID: 'app_codex_test' };
}
