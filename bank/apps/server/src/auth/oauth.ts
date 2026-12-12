import { OAuthError, OAuthErrorCode, type AuthInfo } from '@modelcontextprotocol/server';
import { createLocalJWKSet, decodeJwt, jwtVerify, type JSONWebKeySet, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { createHash, randomBytes } from 'node:crypto';
import * as z from 'zod';
import { audit } from '../audit.js';
import { markConnected, waitingBot } from '../botindex.js';
import { isLoopbackHost, type Config } from '../config.js';
import type { DB } from '../db/db.js';
import { attachableKinds, createPrincipal, getPrincipal, grantableScopes, listPrincipals, principalKindForClient, SCOPES, type Principal } from '../principals.js';
import { findSecrets, redactSecrets, safeErrorText } from '../secrets.js';
import { newId, nowIso, nowSec, randomSecret, safeEqual, sha256hex } from '../util.js';
import { ownerGeneration, verifyOwnerLogin } from './owner.js';
import { squareAgentAuth } from '../square/mode.js';

const CODE_TTL_SEC = 300;
const PENDING_TTL_MS = 10 * 60 * 1000;
/** How long a resubmitted completed approval is recognised (and answered "already approved"). */
const COMPLETED_TTL_MS = 2 * 60 * 1000;
const MAX_PENDING = 50;
const MAX_LOGIN_ATTEMPTS_PER_REQUEST = 5;
/** How long a sign-in on the approval page stays valid for choosing the connection. */
const VERIFIED_TTL_MS = 5 * 60 * 1000; // = CONSENT_SIGNED_IN_MS
const CIMD_REFRESH_SEC = 24 * 3600;
const JWT_BEARER = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
/** A client's stored signing keys: used without refetching, fetched again for an unknown key, and the fallback limit. */
const JWKS_FRESH_SEC = 10 * 60;
const JWKS_MIN_REFETCH_SEC = 30;
const JWKS_STALE_SEC = 7 * 24 * 3600;

export interface ClientRow {
  client_id: string;
  registration: 'dcr' | 'cimd';
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: string;
  client_secret_hash: string | null;
  jwks_uri: string | null;
  metadata: Record<string, unknown>;
  fetched_at: number | null;
}

export interface PendingAuthorization {
  id: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  state: string | undefined;
  codeChallenge: string;
  scopes: string[];
  resource: string;
  createdAt: number;
  attempts: number;
  /** When the owner signed in on this request (step 1); step 2 picks the connection. */
  verifiedAt?: number | undefined;
  usedRecoveryCode?: boolean;
  /** The owner credentials that signed in (see ownerGeneration). */
  ownerGeneration?: string | null;
  /** Hash of the token (a cookie) held by the browser that signed in; step 2 must come from it. */
  browserHash?: string;
}

type Params = Record<string, unknown>;

/** signin: password and code only; choose: (after sign-in) pick or name the connection. */
export type ConsentStage = 'signin' | 'choose';

export type BeginResult =
  | { kind: 'consent'; stage: ConsentStage; pending: PendingAuthorization; principals: Principal[] }
  | { kind: 'redirect'; location: string }
  | { kind: 'error'; status: number; message: string };

export type CompleteResult =
  | { kind: 'redirect'; location: string }
  | { kind: 'consent'; stage: ConsentStage; pending: PendingAuthorization; principals: Principal[]; error: string; status: number; setBrowser?: string }
  | { kind: 'error'; status: number; message: string };

/** The cookie that binds the approval step to the browser that signed in. */
export const CONSENT_COOKIE = 'tb_consent';
/** How long a sign-in on the approval page stays valid for choosing the connection (and the cookie lives). */
export const CONSENT_SIGNED_IN_MS = 5 * 60 * 1000;

export interface TokenResponse {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

class TokenError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const DcrRequest = z.object({
  redirect_uris: z.array(z.string().max(2000)).min(1).max(10),
  client_name: z.string().max(200).optional(),
  token_endpoint_auth_method: z.enum(['none', 'client_secret_post', 'client_secret_basic']).optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  application_type: z.enum(['native', 'web']).optional(),
  scope: z.string().max(500).optional(),
  client_uri: z.string().max(2000).optional(),
  logo_uri: z.string().max(2000).optional(),
  software_id: z.string().max(200).optional(),
  software_version: z.string().max(100).optional(),
});

const CimdDocument = z.looseObject({
  client_id: z.string(),
  client_name: z.string().max(200).optional(),
  redirect_uris: z.array(z.string().max(2000)).min(1).max(20),
  token_endpoint_auth_method: z.string().optional(),
  jwks_uri: z.string().max(2000).optional(),
  jwks: z.looseObject({ keys: z.array(z.record(z.string(), z.unknown())) }).optional(),
});

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function trimSlash(s: string): string {
  return s.endsWith('/') ? s.slice(0, -1) : s;
}

export class OAuthService {
  private readonly pending = new Map<string, PendingAuthorization>();
  /**
   * Approvals just completed (post-sign-in request ids), so a second click on Approve, or a
   * browser resubmitting, gets an "already approved" page instead of "expired". The code is never
   * sent twice.
   */
  private readonly completed = new Map<string, { at: number }>();
  private readonly seenJti = new Map<string, number>();
  /** Per client: when its key set was last fetched (or tried), and a fetch under way. */
  private readonly jwksAttempts = new Map<string, number>();
  private readonly jwksInflight = new Map<string, Promise<JSONWebKeySet>>();

  constructor(
    private readonly db: DB,
    private readonly config: Config,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  get issuer(): string {
    return this.config.publicUrl;
  }

  get tokenEndpoint(): string {
    return `${this.issuer}/oauth/token`;
  }

  get protectedResourceMetadataUrl(): string {
    return `${this.issuer}/.well-known/oauth-protected-resource/mcp`;
  }

  authorizationServerMetadata(): Record<string, unknown> {
    const methods = ['none', 'client_secret_basic', 'client_secret_post', 'private_key_jwt'];
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/oauth/authorize`,
      token_endpoint: this.tokenEndpoint,
      registration_endpoint: `${this.issuer}/oauth/register`,
      revocation_endpoint: `${this.issuer}/oauth/revoke`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: methods,
      token_endpoint_auth_signing_alg_values_supported: ['RS256', 'PS256', 'ES256', 'EdDSA'],
      revocation_endpoint_auth_methods_supported: methods,
      scopes_supported: Object.keys(SCOPES),
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    };
  }

  protectedResourceMetadata(): Record<string, unknown> {
    return {
      resource: this.config.mcpResource,
      authorization_servers: [this.issuer],
      scopes_supported: Object.keys(SCOPES),
      bearer_methods_supported: ['header'],
      resource_name: 'TensorBank',
    };
  }

  // ---------------------------------------------------------------- clients

  /** https URIs must be allowlisted; loopback http URIs (RFC 8252 native apps) are always allowed. */
  isAllowedRedirectUri(uri: string): boolean {
    let u: URL;
    try {
      u = new URL(uri);
    } catch {
      return false;
    }
    if (u.hash || u.username || u.password) return false;
    if (u.protocol === 'http:') return isLoopbackHost(u.hostname);
    if (u.protocol !== 'https:') return false;
    return this.config.redirectUris.includes(uri) || this.config.redirectUriPrefixes.some((p) => uri.startsWith(p));
  }

  /** Exact match, except loopback redirects may use any port (RFC 8252 §7.3). */
  private redirectMatches(registered: string[], requested: string): boolean {
    if (registered.includes(requested)) return true;
    let req: URL;
    try {
      req = new URL(requested);
    } catch {
      return false;
    }
    if (req.protocol !== 'http:' || !isLoopbackHost(req.hostname)) return false;
    return registered.some((r) => {
      const reg = new URL(r);
      return reg.protocol === 'http:' && reg.hostname === req.hostname && reg.pathname === req.pathname && reg.search === req.search;
    });
  }

  private loadClient(clientId: string): ClientRow | undefined {
    const row = this.db.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').get(clientId) as
      | (Omit<ClientRow, 'redirect_uris' | 'metadata'> & { redirect_uris: string; metadata: string })
      | undefined;
    if (!row) return undefined;
    return { ...row, redirect_uris: JSON.parse(row.redirect_uris), metadata: JSON.parse(row.metadata) };
  }

  private isCimdClientId(clientId: string): boolean {
    try {
      const u = new URL(clientId);
      // A plain document URL: no query, fragment, user info, port or percent-encoding, and a path of short
      // plain segments (/oauth/client.json), so a credential can't ride along into the fetch, the
      // client table or the audit log.
      return (
        u.protocol === 'https:' &&
        this.config.cimdHosts.includes(u.hostname) &&
        !u.search &&
        !u.hash &&
        !u.username &&
        !u.password &&
        !u.port &&
        clientId === `https://${u.hostname}${u.pathname}` &&
        /^(?:\/[A-Za-z0-9._-]{1,32}){1,6}$/.test(u.pathname) &&
        findSecrets(clientId).length === 0
      );
    } catch {
      return false;
    }
  }

  /** Looks up a DCR client, or fetches (and caches) a Client ID Metadata Document from an allowlisted host. */
  async resolveClient(clientId: string, opts: { forceRefresh?: boolean } = {}): Promise<ClientRow | undefined> {
    const cached = this.loadClient(clientId);
    if (cached?.registration === 'dcr') return cached;
    if (!this.isCimdClientId(clientId)) return undefined;
    if (cached && !opts.forceRefresh && cached.fetched_at && nowSec() - cached.fetched_at < CIMD_REFRESH_SEC) return cached;
    try {
      return await this.fetchCimd(clientId);
    } catch (err) {
      audit(this.db, { actor: 'anonymous', action: 'oauth.cimd_fetch', target: clientId, outcome: 'error', detail: { error: safeErrorText(err).slice(0, 200) } });
      return cached;
    }
  }

  private async fetchCimd(clientId: string): Promise<ClientRow> {
    const res = await this.fetchImpl(clientId, {
      redirect: 'error',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (text.length > 64 * 1024) throw new Error('metadata document too large');
    let doc: z.infer<typeof CimdDocument>;
    try {
      doc = CimdDocument.parse(JSON.parse(text));
    } catch {
      throw new Error('metadata document is not valid'); // parser messages can quote the body
    }
    if (doc.client_id !== clientId) throw new Error('client_id in document does not match its URL');
    const redirects = doc.redirect_uris.filter((u) => this.isAllowedRedirectUri(u));
    if (redirects.length === 0) throw new Error('no allowed redirect_uris');
    let jwksUri: string | null = null;
    if (doc.jwks_uri) {
      const u = new URL(doc.jwks_uri);
      // The same plain form as client IDs: https, an allowlisted host, no port (not even :443),
      // user info, query or fragment, checked against the URL exactly as written.
      if (
        u.protocol !== 'https:' ||
        !this.config.cimdHosts.includes(u.hostname) ||
        doc.jwks_uri !== `https://${u.hostname}${u.pathname}` ||
        !/^(?:\/[A-Za-z0-9._-]{1,32}){1,6}$/.test(u.pathname)
      ) {
        throw new Error('jwks_uri not allowed');
      }
      jwksUri = doc.jwks_uri;
    }
    // A document whose authentication can't be honoured is invalid (the stored client stays as it
    // was): quietly treating it as 'none' would let its refresh tokens work without the signing key.
    const declared = doc.token_endpoint_auth_method ?? 'none';
    if (declared !== 'none' && declared !== 'private_key_jwt') throw new Error('unsupported token_endpoint_auth_method');
    if (declared === 'private_key_jwt' && !jwksUri && !doc.jwks?.keys.length) throw new Error('private_key_jwt without keys');
    const method = declared;
    const name = doc.client_name && !findSecrets(doc.client_name).length ? doc.client_name : new URL(clientId).hostname;
    this.db
      .prepare(
        `INSERT INTO oauth_clients (client_id, registration, client_name, redirect_uris, token_endpoint_auth_method, client_secret_hash, jwks_uri, metadata, fetched_at, created_at)
         VALUES (?, 'cimd', ?, ?, ?, NULL, ?, ?, ?, ?)
         ON CONFLICT(client_id) DO UPDATE SET client_name = excluded.client_name, redirect_uris = excluded.redirect_uris,
           token_endpoint_auth_method = excluded.token_endpoint_auth_method, jwks_uri = excluded.jwks_uri,
           jwks_cache = CASE WHEN oauth_clients.jwks_uri IS excluded.jwks_uri THEN oauth_clients.jwks_cache END,
           jwks_fetched_at = CASE WHEN oauth_clients.jwks_uri IS excluded.jwks_uri THEN oauth_clients.jwks_fetched_at END,
           metadata = excluded.metadata, fetched_at = excluded.fetched_at`,
      )
      .run(clientId, name, JSON.stringify(redirects), method, jwksUri, JSON.stringify(doc), nowSec(), nowIso());
    return this.loadClient(clientId)!;
  }

  /** RFC 7591 Dynamic Client Registration. */
  register(body: unknown, ip?: string): TokenResponse {
    const parsed = DcrRequest.safeParse(body);
    if (!parsed.success) {
      return { status: 400, body: { error: 'invalid_client_metadata', error_description: parsed.error.issues[0]?.message ?? 'invalid' } };
    }
    const req = parsed.data;
    // Registration metadata is stored, audited and shown on the approval page: refuse credentials
    // in it first, and never echo submitted values in errors.
    if (findSecrets(JSON.stringify(req)).length) {
      return { status: 400, body: { error: 'invalid_client_metadata', error_description: 'Client metadata must not contain credentials' } };
    }
    const refused = req.redirect_uris.filter((u) => !this.isAllowedRedirectUri(u));
    if (refused.length) {
      // Which callback an app wanted (scheme, host and path only), so a new app's callback can be
      // allowlisted. The metadata was checked for credentials above.
      const shown = refused.map((u) => {
        try {
          const p = new URL(u);
          return `${p.protocol}//${p.host}${p.pathname}`.slice(0, 200);
        } catch {
          return '(not a URL)';
        }
      });
      audit(this.db, { actor: 'anonymous', action: 'oauth.register', target: req.client_name?.slice(0, 100) ?? null, outcome: 'rejected', detail: { redirect_uris: shown }, ip });
      return { status: 400, body: { error: 'invalid_redirect_uri', error_description: 'A redirect URI is not allowed (loopback or an approved app host only)' } };
    }
    if (req.grant_types && req.grant_types.some((g) => g !== 'authorization_code' && g !== 'refresh_token')) {
      return { status: 400, body: { error: 'invalid_client_metadata', error_description: 'Only authorization_code and refresh_token grants are supported' } };
    }
    if (req.response_types && req.response_types.some((t) => t !== 'code')) {
      return { status: 400, body: { error: 'invalid_client_metadata', error_description: 'Only the code response type is supported' } };
    }
    const method = req.token_endpoint_auth_method ?? 'client_secret_basic';
    const clientId = newId('cli');
    const secret = method === 'none' ? undefined : randomSecret('tbcs');
    const name = req.client_name?.trim() || 'Unnamed client';
    const issuedAt = nowSec();
    this.db
      .prepare(
        `INSERT INTO oauth_clients (client_id, registration, client_name, redirect_uris, token_endpoint_auth_method, client_secret_hash, jwks_uri, metadata, fetched_at, created_at)
         VALUES (?, 'dcr', ?, ?, ?, ?, NULL, ?, NULL, ?)`,
      )
      .run(clientId, name, JSON.stringify(req.redirect_uris), method, secret ? sha256hex(secret) : null, JSON.stringify(req), nowIso());
    audit(this.db, { actor: 'anonymous', action: 'oauth.register', target: clientId, outcome: 'ok', detail: { client_name: name, method }, ip });
    return {
      status: 201,
      body: {
        ...req,
        client_id: clientId,
        client_name: name,
        client_id_issued_at: issuedAt,
        token_endpoint_auth_method: method,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      },
    };
  }

  // ---------------------------------------------------------- authorization

  private redirectWith(redirectUri: string, params: Record<string, string | undefined>): string {
    const u = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
    u.searchParams.set('iss', this.issuer); // RFC 9207, on success and error alike
    return u.toString();
  }

  private prunePending(): void {
    const cutoff = Date.now() - PENDING_TTL_MS;
    for (const [id, p] of this.pending) if (p.createdAt < cutoff) this.pending.delete(id);
    while (this.pending.size >= MAX_PENDING) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
  }

  getPending(id: string): PendingAuthorization | undefined {
    const p = this.pending.get(id);
    if (p && Date.now() - p.createdAt > PENDING_TTL_MS) {
      this.pending.delete(id);
      return undefined;
    }
    return p;
  }

  async beginAuthorization(q: Params): Promise<BeginResult> {
    const clientId = str(q.client_id);
    const redirectUri = str(q.redirect_uri);
    if (!clientId) return { kind: 'error', status: 400, message: 'Missing client_id.' };
    let client = await this.resolveClient(clientId);
    if (!client) return { kind: 'error', status: 400, message: 'Unknown or disallowed client.' };
    if (!redirectUri) return { kind: 'error', status: 400, message: 'Missing redirect_uri.' };
    if (!this.redirectMatches(client.redirect_uris, redirectUri) && client.registration === 'cimd') {
      client = (await this.resolveClient(clientId, { forceRefresh: true })) ?? client;
    }
    if (!this.redirectMatches(client.redirect_uris, redirectUri) || !this.isAllowedRedirectUri(redirectUri)) {
      return { kind: 'error', status: 400, message: 'The redirect URI is not registered for this client.' };
    }

    // From here on, errors are reported back to the client.
    const state = str(q.state);
    const fail = (error: string, description: string): BeginResult => ({
      kind: 'redirect',
      location: this.redirectWith(redirectUri, { error, error_description: description, state }),
    });
    if (str(q.response_type) !== 'code') return fail('unsupported_response_type', 'response_type must be code');
    const challenge = str(q.code_challenge);
    if (!challenge || !/^[A-Za-z0-9_-]{43}$/.test(challenge) || str(q.code_challenge_method) !== 'S256') {
      return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required');
    }
    const resource = str(q.resource) ?? this.config.mcpResource;
    if (trimSlash(resource) !== this.config.mcpResource) return fail('invalid_target', 'Unknown resource');
    const requested = (str(q.scope) ?? '').split(' ').filter((s) => s in SCOPES);
    const scopes = requested.length > 0 ? requested : Object.keys(SCOPES);

    this.prunePending();
    const pending: PendingAuthorization = {
      id: randomBytes(24).toString('base64url'),
      clientId: client.client_id,
      clientName: client.client_name,
      redirectUri,
      state,
      codeChallenge: challenge,
      scopes,
      resource: this.config.mcpResource,
      createdAt: Date.now(),
      attempts: 0,
    };
    this.pending.set(pending.id, pending);
    return { kind: 'consent', stage: 'signin', pending, principals: [] };
  }

  /** The connections listed on the approval page; a bot the owner is onboarding is marked as waiting. */
  private choices(): Principal[] {
    const waiting = waitingBot(this.db);
    // Sub-bots never sign in (they act through their primary bot's connection): not offered.
    return listPrincipals(this.db).filter((p) => !p.parent_id).map((p) => (p.id === waiting ? { ...p, waiting: true } : p));
  }

  /**
   * The approval page's two steps. The request id shown before sign-in is public to the app that
   * started the request, so a successful sign-in replaces it with a fresh one (sent only in the
   * signed-in page) and binds step 2 to the signing-in browser with a cookie (`browser`): the app
   * can't finish the approval itself with the id it knew.
   */
  async completeAuthorization(form: Params, ip?: string, browser?: string): Promise<CompleteResult> {
    const requestId = str(form.request_id) ?? '';
    const pending = this.getPending(requestId);
    if (!pending) {
      for (const [id, c] of this.completed) if (Date.now() - c.at > COMPLETED_TTL_MS) this.completed.delete(id);
      const done = this.completed.get(requestId);
      if (done) {
        // Never sent again, even unused: two deliveries of one code mean two exchanges, and the
        // second counts as replay and revokes the connection the first created. If the first
        // delivery failed, the app starts a fresh sign-in.
        return {
          kind: 'error',
          status: 200,
          message: 'This connection is already approved. Return to the app; if it did not finish connecting, start the connection again from the app.',
        };
      }
      return { kind: 'error', status: 400, message: 'This sign-in request expired. Start the connection again from the app.' };
    }
    const deny = (error: string, description: string): CompleteResult => {
      this.pending.delete(pending.id);
      return { kind: 'redirect', location: this.redirectWith(pending.redirectUri, { error, error_description: description, state: pending.state }) };
    };
    const signedIn = pending.verifiedAt !== undefined && Date.now() - pending.verifiedAt <= VERIFIED_TTL_MS;
    // Existing connection names are private: they are listed only after the owner has signed in.
    const retry = (error: string, status = 400): CompleteResult =>
      signedIn
        ? { kind: 'consent', stage: 'choose', pending, principals: this.choices(), error, status }
        : { kind: 'consent', stage: 'signin', pending, principals: [], error, status };

    if (str(form.action) !== 'approve') {
      audit(this.db, { actor: 'owner', action: 'oauth.consent', target: pending.clientId, outcome: 'denied', ip });
      return deny('access_denied', 'The owner denied the request');
    }

    // Step 1: owner sign-in.
    if (!signedIn) {
      pending.verifiedAt = undefined;
      pending.attempts += 1;
      if (pending.attempts > MAX_LOGIN_ATTEMPTS_PER_REQUEST) return deny('access_denied', 'Too many sign-in attempts');
      const login = await verifyOwnerLogin(this.db, str(form.password) ?? '', str(form.code) ?? '');
      if (!login.ok) {
        audit(this.db, { actor: 'anonymous', action: 'owner.login', target: pending.clientId, outcome: 'denied', detail: { reason: login.reason }, ip });
        if (login.reason === 'no_owner') return { kind: 'error', status: 503, message: 'TensorBank has no owner account yet. Run "tensorbank owner:create" on the server first.' };
        if (login.reason === 'locked') return retry('Too many failed sign-ins. Try again in 15 minutes.', 429);
        return retry('Incorrect password or code.', 401);
      }
      pending.verifiedAt = Date.now();
      pending.usedRecoveryCode = login.usedRecoveryCode;
      pending.ownerGeneration = login.generation; // the credentials actually verified
      // The pre-sign-in id stops working; the new one reaches only this browser.
      this.pending.delete(pending.id);
      pending.id = randomBytes(24).toString('base64url');
      this.pending.set(pending.id, pending);
      const token = randomBytes(24).toString('base64url');
      pending.browserHash = sha256hex(token);
      return { kind: 'consent', stage: 'choose', pending, principals: this.choices(), error: '', status: 200, setBrowser: token };
    }

    // Step 2: choose the connection, from the browser that signed in.
    if (!browser || !pending.browserHash || !safeEqual(sha256hex(browser), pending.browserHash)) {
      return deny('access_denied', 'The approval must be finished in the browser that signed in');
    }
    // The owner check, the connection and the code are read and written under one write lock, so an
    // owner reset (another process) is either seen here or comes after the code and revokes it.
    return this.db.transaction(() => this.approveLocked(pending, form, ip, deny, retry)).immediate();
  }

  private approveLocked(
    pending: PendingAuthorization,
    form: Params,
    ip: string | undefined,
    deny: (error: string, description: string) => CompleteResult,
    retry: (error: string, status?: number) => CompleteResult,
  ): CompleteResult {
    // The sign-in must still belong to the current owner (an owner reset in between voids it).
    if (!pending.ownerGeneration || pending.ownerGeneration !== ownerGeneration(this.db)) {
      return deny('access_denied', 'The owner account changed; start the connection again');
    }
    let principal: Principal | undefined;
    const choice = str(form.principal) ?? 'new';
    if (choice === 'new') {
      const name = (str(form.new_name) ?? '').trim();
      if (!name || name.length > 60) return retry('Enter a name of up to 60 characters for the new connection.');
      if (findSecrets(name).length) return retry('A connection name must not contain a password, key or token.');
      if (listPrincipals(this.db).some((p) => p.name.toLowerCase() === name.toLowerCase())) {
        return retry(`A connection named "${name}" already exists. Pick it above or choose another name.`);
      }
      principal = createPrincipal(this.db, { kind: principalKindForClient(pending.clientId), name });
    } else {
      principal = getPrincipal(this.db, choice);
      if (!principal || principal.status !== 'active' || principal.parent_id || !attachableKinds(principalKindForClient(pending.clientId)).includes(principal.kind)) {
        return retry('That connection is not available.');
      }
    }

    const scopes = pending.scopes.filter((s) => grantableScopes(principal.kind).includes(s));
    if (scopes.length === 0) return deny('invalid_scope', 'None of the requested scopes can be granted');
    if (principal.kind === 'agent') markConnected(this.db, principal.id);
    const code = randomSecret('tbac');
    this.db
      .prepare(
        `INSERT INTO oauth_codes (code_hash, client_id, principal_id, redirect_uri, code_challenge, scopes, resource, family_id, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(sha256hex(code), pending.clientId, principal.id, pending.redirectUri, pending.codeChallenge, scopes.join(' '), pending.resource, newId('fam'), nowSec() + CODE_TTL_SEC);
    this.pending.delete(pending.id);
    audit(this.db, {
      actor: 'owner',
      action: 'oauth.consent',
      target: pending.clientId,
      outcome: 'ok',
      detail: { principal: principal.id, scopes, recovery_code_used: pending.usedRecoveryCode ?? false },
      ip,
    });
    const location = this.redirectWith(pending.redirectUri, { code, state: pending.state });
    this.completed.set(pending.id, { at: Date.now() });
    return { kind: 'redirect', location };
  }

  // ------------------------------------------------------------------ token

  private async authenticateClient(body: Params, authorization: string | undefined): Promise<ClientRow> {
    let clientId = str(body.client_id);
    let secret: string | undefined;
    const assertion = str(body.client_assertion);
    if (authorization?.startsWith('Basic ')) {
      const decoded = Buffer.from(authorization.slice(6), 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      if (idx < 0) throw new TokenError('invalid_client', 'Malformed Basic credentials', 401);
      clientId = decodeURIComponent(decoded.slice(0, idx));
      secret = decodeURIComponent(decoded.slice(idx + 1));
    } else if (str(body.client_secret)) {
      secret = str(body.client_secret);
    }
    if (assertion && !clientId) {
      try {
        clientId = str(decodeJwt(assertion).iss);
      } catch {
        throw new TokenError('invalid_client', 'Malformed client assertion', 401);
      }
    }
    if (!clientId) throw new TokenError('invalid_client', 'Client authentication required', 401);
    const client = await this.resolveClient(clientId);
    if (!client) throw new TokenError('invalid_client', 'Unknown client', 401);

    // Each client must authenticate exactly as it registered: a secret, a signed assertion, or (for
    // public clients) nothing, with PKCE as proof of possession.
    if (client.client_secret_hash) {
      if (!secret || !safeEqual(sha256hex(secret), client.client_secret_hash)) throw new TokenError('invalid_client', 'Invalid client credentials', 401);
      return client;
    }
    if (secret) throw new TokenError('invalid_client', 'This client has no secret', 401);
    if (client.token_endpoint_auth_method === 'private_key_jwt') {
      if (!assertion) throw new TokenError('invalid_client', 'This client must authenticate with private_key_jwt', 401);
      if (str(body.client_assertion_type) !== JWT_BEARER) throw new TokenError('invalid_client', 'Unsupported client_assertion_type', 401);
      await this.verifyClientAssertion(client, assertion);
      return client;
    }
    if (assertion) throw new TokenError('invalid_client', 'This client is not registered for private_key_jwt', 401);
    return client;
  }

  /**
   * A client's published signing keys (jwks_uri). The last good set is kept in the database: it is
   * used as-is for a few minutes, refetched when an assertion names a key it lacks (rotation), and
   * used as a fallback when the fetch fails, so a slow or briefly unreachable key endpoint doesn't
   * break the client's token refreshes.
   */
  private async clientKeys(client: ClientRow, opts: { refetch?: boolean } = {}): Promise<{ keys: JWTVerifyGetKey; fresh: boolean }> {
    type KeyRow = { jwks_uri: string | null; jwks_cache: string | null; jwks_fetched_at: number | null };
    const read = () => this.db.prepare('SELECT jwks_uri, jwks_cache, jwks_fetched_at FROM oauth_clients WHERE client_id = ?').get(client.client_id) as KeyRow | undefined;
    const row = read();
    if (!row?.jwks_uri) throw new TokenError('invalid_client', 'Client has no keys for private_key_jwt', 401);
    const uri = row.jwks_uri;
    // Stored keys count only while they belong to the URI in use and are under the fallback limit.
    const storedKeys = (r: KeyRow | undefined) =>
      r && r.jwks_uri === uri && r.jwks_cache && r.jwks_fetched_at && nowSec() - r.jwks_fetched_at < JWKS_STALE_SEC
        ? createLocalJWKSet(JSON.parse(r.jwks_cache) as JSONWebKeySet)
        : null;
    const age = row.jwks_cache && row.jwks_fetched_at ? nowSec() - row.jwks_fetched_at : Infinity;
    const wantFetch = age >= JWKS_FRESH_SEC || opts.refetch;
    // A fetch already under way for this URI is joined. New fetches: at most one per client per
    // JWKS_MIN_REFETCH_SEC, whatever the last outcome, so requests can't hammer a slow endpoint.
    const inflight = this.jwksInflight.get(`${client.client_id}\n${uri}`);
    const sinceAttempt = nowSec() - (this.jwksAttempts.get(client.client_id) ?? -Infinity);
    if (wantFetch && (inflight || sinceAttempt >= JWKS_MIN_REFETCH_SEC)) {
      try {
        return { keys: createLocalJWKSet(await (inflight ?? this.fetchJwks(client.client_id, uri))), fresh: true };
      } catch (err) {
        // Only a failed fetch falls back (a successful answer is authoritative, even an empty key
        // set), and only to keys stored for this same URI as they are now: a metadata refresh during
        // the fetch may have moved or cleared them.
        const keys = storedKeys(read());
        if (keys) {
          audit(this.db, { actor: client.client_id, action: 'oauth.jwks_fetch', target: redactSecrets(uri).text, outcome: 'error', detail: { error: safeErrorText(err).slice(0, 200), using_stored_keys: true } });
          return { keys, fresh: false };
        }
        throw new TokenError('invalid_client', 'Client keys could not be fetched', 401);
      }
    }
    const keys = storedKeys(row);
    if (keys) return { keys, fresh: false };
    throw new TokenError('invalid_client', 'Client keys are unavailable; try again shortly', 401);
  }

  /** Fetches and stores a client's key set; concurrent callers for the same URI share one request. */
  private fetchJwks(clientId: string, uri: string): Promise<JSONWebKeySet> {
    const key = `${clientId}\n${uri}`;
    const inflight = this.jwksInflight.get(key);
    if (inflight) return inflight;
    this.jwksAttempts.set(clientId, nowSec());
    const p = (async () => {
      const res = await this.fetchImpl(uri, { redirect: 'error', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (text.length > 64 * 1024) throw new Error('key set too large');
      let jwks: JSONWebKeySet;
      try {
        jwks = z.object({ keys: z.array(z.record(z.string(), z.unknown())).max(20) }).parse(JSON.parse(text)) as JSONWebKeySet;
      } catch {
        throw new Error('response is not a valid key set'); // parser messages can quote the body
      }
      // Stored only if the client still publishes its keys at this URI: a metadata refresh during
      // the fetch may have moved them, and keys from the old location must not come back.
      const saved = this.db
        .prepare('UPDATE oauth_clients SET jwks_cache = ?, jwks_fetched_at = ? WHERE client_id = ? AND jwks_uri = ?')
        .run(JSON.stringify(jwks), nowSec(), clientId, uri).changes;
      if (!saved) throw new Error('client metadata changed during the key fetch');
      return jwks;
    })().finally(() => this.jwksInflight.delete(key));
    this.jwksInflight.set(key, p);
    return p;
  }

  private async verifyClientAssertion(client: ClientRow, assertion: string): Promise<void> {
    const verify = (keys: JWTVerifyGetKey) =>
      jwtVerify(assertion, keys, {
        issuer: client.client_id,
        subject: client.client_id,
        audience: [this.tokenEndpoint, this.issuer],
        maxTokenAge: '5m',
        clockTolerance: 30,
      });
    try {
      let payload: JWTPayload;
      if (client.jwks_uri) {
        const first = await this.clientKeys(client);
        try {
          payload = (await verify(first.keys)).payload;
        } catch (err) {
          // A key the stored set lacks: the client may have rotated its keys.
          if ((err as { code?: string }).code !== 'ERR_JWKS_NO_MATCHING_KEY' || first.fresh) throw err;
          payload = (await verify((await this.clientKeys(client, { refetch: true })).keys)).payload;
        }
      } else if (client.metadata.jwks) {
        payload = (await verify(createLocalJWKSet(client.metadata.jwks as JSONWebKeySet))).payload;
      } else {
        throw new TokenError('invalid_client', 'Client has no keys for private_key_jwt', 401);
      }
      const now = nowSec();
      for (const [k, exp] of this.seenJti) if (exp < now) this.seenJti.delete(k);
      const jti = `${client.client_id}|${payload.jti ?? ''}`;
      if (!payload.jti || this.seenJti.has(jti)) throw new TokenError('invalid_client', 'Client assertion rejected (missing or replayed jti)', 401);
      this.seenJti.set(jti, (payload.exp ?? now + 300) + 30);
    } catch (err) {
      if (err instanceof TokenError) throw err;
      // Only a fixed code is returned and audited: verifier messages can quote the assertion's
      // (attacker-controlled) header, e.g. an unknown "crit" name.
      const code = (err as { code?: unknown }).code;
      const reason = typeof code === 'string' && /^ERR_[A-Z_]{1,60}$/.test(code) ? code : 'invalid_assertion';
      throw new TokenError('invalid_client', `Client assertion rejected (${reason})`, 401);
    }
  }

  private issueTokens(clientId: string, principalId: string, scopes: string, resource: string, familyId: string): Record<string, unknown> {
    const access = randomSecret('tbat');
    const refresh = randomSecret('tbrt');
    const now = nowSec();
    const ins = this.db.prepare(
      `INSERT INTO oauth_tokens (token_hash, kind, client_id, principal_id, scopes, resource, family_id, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    ins.run(sha256hex(access), 'access', clientId, principalId, scopes, resource, familyId, now + this.config.accessTokenTtlSec, now);
    ins.run(sha256hex(refresh), 'refresh', clientId, principalId, scopes, resource, familyId, now + this.config.refreshTokenTtlSec, now);
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: this.config.accessTokenTtlSec,
      refresh_token: refresh,
      scope: scopes,
    };
  }

  private revokeFamily(familyId: string): void {
    this.db.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL').run(nowSec(), familyId);
  }

  async token(body: Params, authorization: string | undefined, ip?: string): Promise<TokenResponse> {
    const noStore = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };
    try {
      const client = await this.authenticateClient(body, authorization);
      const grant = str(body.grant_type);
      let result: Record<string, unknown>;
      if (grant === 'authorization_code') result = this.exchangeCode(client, body);
      else if (grant === 'refresh_token') result = this.exchangeRefresh(client, body);
      else throw new TokenError('unsupported_grant_type', 'Supported grants: authorization_code, refresh_token');
      audit(this.db, { actor: client.client_id, action: `oauth.token.${grant}`, outcome: 'ok', ip });
      return { status: 200, body: result, headers: noStore };
    } catch (err) {
      if (err instanceof TokenError) {
        audit(this.db, { actor: 'anonymous', action: 'oauth.token', outcome: 'denied', detail: { error: err.code, description: err.message }, ip });
        const headers: Record<string, string> = { ...noStore };
        if (err.status === 401 && authorization?.startsWith('Basic ')) headers['WWW-Authenticate'] = 'Basic realm="tensorbank"';
        return { status: err.status, body: { error: err.code, error_description: err.message }, headers };
      }
      throw err;
    }
  }

  /**
   * Runs a grant exchange in one write-locked transaction: the grant and connection are read,
   * checked and consumed, and tokens issued, with no other process (an owner reset, a disable, a
   * concurrent exchange) able to change them in between. A TokenError thrown inside rolls back,
   * except that a replay's family revocation (via `revoked`) is committed before it is reported.
   */
  private exchange(run: (revoked: (err: TokenError) => TokenError) => Record<string, unknown>): Record<string, unknown> {
    let replay: TokenError | undefined;
    const out = this.db
      .transaction(() => {
        try {
          return run((err) => (replay = err));
        } catch (err) {
          if (err === replay) return undefined; // commit the revocation, report after
          throw err;
        }
      })
      .immediate();
    if (!out) throw replay!;
    return out;
  }

  private exchangeCode(client: ClientRow, body: Params): Record<string, unknown> {
    return this.exchange((revoked) => this.exchangeCodeLocked(client, body, revoked));
  }

  private exchangeCodeLocked(client: ClientRow, body: Params, revoked: (err: TokenError) => TokenError): Record<string, unknown> {
    const code = str(body.code);
    const verifier = str(body.code_verifier);
    if (!code || !verifier) throw new TokenError('invalid_request', 'code and code_verifier are required');
    const row = this.db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').get(sha256hex(code)) as
      | { client_id: string; principal_id: string; redirect_uri: string; code_challenge: string; scopes: string; resource: string; family_id: string; expires_at: number; used_at: number | null }
      | undefined;
    if (!row) throw new TokenError('invalid_grant', 'Unknown authorization code');
    // Bound first (the client it was issued to, its redirect URI, its PKCE verifier), replay after: only a replay by
    // whoever holds all of that revokes what the code issued. Someone with just a leaked, used code can't revoke the
    // owner's connection with it (the refresh path checks its client first too).
    if (row.client_id !== client.client_id) throw new TokenError('invalid_grant', 'Code was issued to another client');
    if (str(body.redirect_uri) !== row.redirect_uri) throw new TokenError('invalid_grant', 'redirect_uri does not match');
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw new TokenError('invalid_grant', 'Malformed code_verifier');
    const computed = createHash('sha256').update(verifier).digest('base64url');
    if (!safeEqual(computed, row.code_challenge)) throw new TokenError('invalid_grant', 'PKCE verification failed');
    if (row.used_at) {
      this.revokeFamily(row.family_id); // code replay: kill anything issued from it
      throw revoked(new TokenError('invalid_grant', 'Authorization code already used'));
    }
    if (row.expires_at <= nowSec()) throw new TokenError('invalid_grant', 'Authorization code expired');
    const resource = str(body.resource);
    if (resource !== undefined && trimSlash(resource) !== row.resource) throw new TokenError('invalid_target', 'resource does not match the authorization');
    const principal = getPrincipal(this.db, row.principal_id);
    if (!principal || principal.status !== 'active') throw new TokenError('invalid_grant', 'Connection is disabled');
    // Exactly this one unused code is consumed, or nothing is issued.
    if (this.db.prepare('UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL').run(nowSec(), sha256hex(code)).changes !== 1) {
      throw new TokenError('invalid_grant', 'Authorization code already used');
    }
    return this.issueTokens(client.client_id, row.principal_id, row.scopes, row.resource, row.family_id);
  }

  private exchangeRefresh(client: ClientRow, body: Params): Record<string, unknown> {
    return this.exchange((revoked) => this.exchangeRefreshLocked(client, body, revoked));
  }

  private exchangeRefreshLocked(client: ClientRow, body: Params, revoked: (err: TokenError) => TokenError): Record<string, unknown> {
    const token = str(body.refresh_token);
    if (!token) throw new TokenError('invalid_request', 'refresh_token is required');
    const hash = sha256hex(token);
    const row = this.db.prepare("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'").get(hash) as
      | { client_id: string; principal_id: string; scopes: string; resource: string; family_id: string; expires_at: number; revoked_at: number | null }
      | undefined;
    if (!row) throw new TokenError('invalid_grant', 'Unknown refresh token');
    if (row.client_id !== client.client_id) throw new TokenError('invalid_grant', 'Refresh token was issued to another client');
    if (row.revoked_at) {
      this.revokeFamily(row.family_id); // rotated token presented again: assume theft
      throw revoked(new TokenError('invalid_grant', 'Refresh token was already used or revoked'));
    }
    if (row.expires_at <= nowSec()) throw new TokenError('invalid_grant', 'Refresh token expired');
    const resource = str(body.resource);
    if (resource !== undefined && trimSlash(resource) !== row.resource) throw new TokenError('invalid_target', 'resource does not match the grant');
    let scopes = row.scopes;
    const requested = str(body.scope);
    if (requested) {
      const granted = new Set(row.scopes.split(' '));
      const narrowed = requested.split(' ').filter(Boolean);
      if (narrowed.some((s) => !granted.has(s))) throw new TokenError('invalid_scope', 'Requested scope exceeds the grant');
      scopes = narrowed.join(' ');
    }
    const principal = getPrincipal(this.db, row.principal_id);
    if (!principal || principal.status !== 'active') throw new TokenError('invalid_grant', 'Connection is disabled');
    // Exactly this one live refresh token is rotated out, or nothing is issued.
    if (this.db.prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ? AND kind = 'refresh' AND revoked_at IS NULL").run(nowSec(), hash).changes !== 1) {
      throw new TokenError('invalid_grant', 'Refresh token was already used or revoked');
    }
    return this.issueTokens(client.client_id, row.principal_id, scopes, row.resource, row.family_id);
  }

  /** RFC 7009. Always answers 200 so token validity is not revealed. */
  async revoke(body: Params, authorization: string | undefined): Promise<TokenResponse> {
    let client: ClientRow;
    try {
      client = await this.authenticateClient(body, authorization);
    } catch (err) {
      if (err instanceof TokenError) return { status: err.status, body: { error: err.code, error_description: err.message } };
      throw err;
    }
    const token = str(body.token);
    if (token) {
      const row = this.db.prepare('SELECT kind, client_id, family_id FROM oauth_tokens WHERE token_hash = ?').get(sha256hex(token)) as
        | { kind: string; client_id: string; family_id: string }
        | undefined;
      if (row && row.client_id === client.client_id) {
        if (row.kind === 'refresh') this.revokeFamily(row.family_id);
        else this.db.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ?').run(nowSec(), sha256hex(token));
      }
    }
    return { status: 200, body: {} };
  }

  // ----------------------------------------------------------- resource side

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const square = squareAgentAuth(this.db, token, this.config.mcpResource); // TensorSquare fork (docs/fork-ledger.md)
    if (square) return square;
    const row = this.db.prepare("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'access'").get(sha256hex(token)) as
      | { client_id: string; principal_id: string; scopes: string; resource: string; expires_at: number; revoked_at: number | null }
      | undefined;
    if (!row || row.revoked_at || row.expires_at <= nowSec()) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Access token is invalid or expired');
    const principal = getPrincipal(this.db, row.principal_id);
    if (!principal || principal.status !== 'active') throw new OAuthError(OAuthErrorCode.InvalidToken, 'Connection is disabled');
    return {
      token,
      clientId: row.client_id,
      scopes: row.scopes.split(' ').filter(Boolean),
      expiresAt: row.expires_at,
      resource: new URL(row.resource),
      extra: { principalId: row.principal_id },
    };
  }

  /** Revokes every token of a connection and drops its unredeemed codes, so re-enabling it later revives nothing. */
  revokePrincipalTokens(principalId: string): number {
    return this.db.transaction(() => {
      this.db.prepare('DELETE FROM oauth_codes WHERE principal_id = ?').run(principalId);
      return this.db.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL').run(nowSec(), principalId).changes;
    })();
  }

  /** Drops expired codes and long-dead tokens. */
  cleanup(): void {
    const now = nowSec();
    this.db.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').run(now - 3600);
    this.db.prepare('DELETE FROM oauth_tokens WHERE expires_at < ?').run(now - 7 * 24 * 3600);
    this.prunePending();
  }
}
