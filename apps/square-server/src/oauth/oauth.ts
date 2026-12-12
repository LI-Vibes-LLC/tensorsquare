import { createHash } from 'node:crypto';
import { newId, randomSecret, sha256hex, SquareError } from '@tensorsquare/contracts';
import { findSecrets } from '@tensorsquare/policy';
import { z } from 'zod';
import { getSetting, setSetting } from '../db.js';
import { getPrincipal, guardCredential, nonLogin, proveOwner, type OwnerProof, type Principal } from '../principals.js';
import { egress } from '../connections/egress.js';
import type { Square } from '../square.js';
import { DEFAULT_OAUTH, type OAuthConfig } from './schema.js';
import { helpLevel, setHelpLevel } from '../help/help.js';

// Agents signing in (B9; OAuth 2.1 for MCP clients, using CIMD): the Square as its own authorization server
// for /mcp, so ChatGPT, Claude.ai, Grok and Cursor can connect the way they connect to TensorBank. A sign-in is the
// owner choosing, on this Square's own page, which agent of the roster the app becomes: it never creates an agent and
// never gives more than that agent already has. Agent keys (tsak_) stay as they are.
//
// - Off until the owner turns it on (Agents → "Sign-in for apps"): until then the discovery documents and /oauth/*
//   are the one not-found answer, as in Stealth.
// - Clients: registered (RFC 7591) with callbacks on the allow-list only, or a client ID metadata document (CIMD)
//   from an allowed host. No client secrets: public clients with PKCE (S256) only.
// - Tokens: access (tsat_, an hour) and refresh (tsrt_, 30 days, rotated; a refresh token used twice ends its grant),
//   bound to this Square's /mcp. Stored as hashes. Disabling, removing or disconnecting the agent ends its grants.

export const ACCESS_TTL_SEC = 3600;
export const REFRESH_TTL_SEC = 30 * 24 * 3600;
const CODE_TTL_SEC = 300;
const REQUEST_TTL_SEC = 600;
const MAX_CLIENTS = 50;
const MAX_OPEN_REQUESTS = 50;
const CIMD_REFRESH_SEC = 24 * 3600;
const CIMD_MAX_BYTES = 16 * 1024;
const SETTING = 'agent_oauth';
const MAX_CIMD_IN_FLIGHT = 4;
let cimdInFlight = 0;
/** A registration no sign-in ever used is reclaimed after a day (QC25-6). */
const UNUSED_CLIENT_SEC = 86_400;

export interface OAuthClient {
  id: string;
  kind: 'registered' | 'cimd';
  name: string;
  redirect_uris: string[];
}

const iso = (sq: Square, plusSec = 0) => new Date(sq.now() + plusSec * 1000).toISOString();
const hash = (s: string) => sha256hex(s);

export function oauthEnabled(sq: Square): boolean {
  return getSetting(sq.db, SETTING) === '1';
}

export function oauthConfig(sq: Square): OAuthConfig {
  return sq.config.oauth ?? DEFAULT_OAUTH;
}

/** This Square's MCP resource: what every token is bound to. */
export function mcpResource(sq: Square): string {
  return `${sq.config.publicUrl}/mcp`;
}

export function protectedResourceMetadata(sq: Square): Record<string, unknown> {
  return { resource: mcpResource(sq), authorization_servers: [sq.config.publicUrl], scopes_supported: ['square'], bearer_methods_supported: ['header'] };
}

export function authorizationServerMetadata(sq: Square): Record<string, unknown> {
  const base = sq.config.publicUrl;
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['square'],
    client_id_metadata_document_supported: true,
  };
}

/** The owner turns sign-in for apps on or off. Off ends nothing already granted, but no token is accepted while off. */
export function setOAuthEnabled(sq: Square, owner: Principal, enabled: boolean): { enabled: boolean } {
  const event = { type: 'oauth.settings_changed', actor: owner.id, chain: [owner.id], subject: SETTING, payload: { enabled } };
  if (enabled) {
    sq.assertMayExpand();
    sq.log(event);
    setSetting(sq.db, SETTING, '1');
  } else {
    setSetting(sq.db, SETTING, '0');
    sq.logAfterRestrictive(event);
  }
  return { enabled };
}

// Callbacks

function isLoopback(u: URL): boolean {
  return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === '[::1]' || u.hostname === 'localhost');
}

function parseUrl(s: string): URL | null {
  try {
    const u = new URL(s);
    return u.username || u.password || u.hash ? null : u;
  } catch {
    return null;
  }
}

/** A callback a registered client may name: on the allow-list, or a loopback one (RFC 8252, for local apps). */
function allowedRegisteredCallback(cfg: OAuthConfig, s: string): boolean {
  const u = parseUrl(s);
  if (!u) return false;
  // Exactly as written, nothing a parser would rewrite (QC25-10): no "%2e%2e" climbing out of an allowed prefix.
  if (u.href !== s || /%2e|%2f|%5c/i.test(s)) return false;
  if (isLoopback(u)) return true;
  if (u.protocol !== 'https:') return false;
  return cfg.redirectUris.includes(s) || cfg.redirectPrefixes.some((p) => s.startsWith(p) && !s.slice(p.length).includes('..'));
}

/** RFC 8252 §7.3: a loopback callback matches whatever port it is asked on. Everything else matches exactly. */
function callbackMatches(registered: string[], asked: string): boolean {
  if (registered.includes(asked)) return true;
  const a = parseUrl(asked);
  if (!a || !isLoopback(a)) return false;
  return registered.some((r) => {
    const u = parseUrl(r);
    return !!u && isLoopback(u) && u.hostname === a.hostname && u.pathname === a.pathname && u.search === a.search;
  });
}

// Clients

/** Nothing secret in what an app says about itself (QC26-8): its name and callbacks, as sent and decoded. */
function holdsSecret(values: (string | undefined)[]): boolean {
  return values.some((v) => {
    if (v === undefined) return false;
    let decoded = v;
    try {
      decoded = decodeURIComponent(v);
    } catch {
      return true;
    }
    return findSecrets(v).length > 0 || findSecrets(decoded).length > 0;
  });
}

const Registration = z.object({
  redirect_uris: z.array(z.string().max(500)).min(1).max(10),
  client_name: z.string().trim().min(1).max(100).optional(),
  token_endpoint_auth_method: z.literal('none').optional(),
  grant_types: z.array(z.enum(['authorization_code', 'refresh_token'])).optional(),
  response_types: z.array(z.literal('code')).optional(),
});

export function registerClient(sq: Square, body: unknown): Record<string, unknown> {
  const p = Registration.safeParse(body);
  if (!p.success) throw new SquareError('INVALID_REQUEST', 'invalid_client_metadata');
  if (holdsSecret([p.data.client_name, ...p.data.redirect_uris])) throw new SquareError('INVALID_REQUEST', 'invalid_client_metadata');
  const cfg = oauthConfig(sq);
  const bad = p.data.redirect_uris.find((u) => !allowedRegisteredCallback(cfg, u));
  if (bad !== undefined) throw new SquareError('INVALID_REQUEST', 'invalid_redirect_uri');
  // Registrations nothing ever signed in with are reclaimed after a day (QC25-6); the same registration again is
  // the one already made.
  sq.db
    .prepare("DELETE FROM oauth_clients WHERE kind = 'registered' AND created_at < ? AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = oauth_clients.id) AND NOT EXISTS (SELECT 1 FROM oauth_requests r WHERE r.client_id = oauth_clients.id AND r.decided_at IS NULL AND r.expires_at > ?)")
    .run(iso(sq, -UNUSED_CLIENT_SEC), iso(sq));
  const name = p.data.client_name ?? 'An app';
  const same = sq.db.prepare("SELECT id FROM oauth_clients WHERE kind = 'registered' AND name = ? AND redirect_uris = ?").get(name, JSON.stringify(p.data.redirect_uris)) as { id: string } | undefined;
  if (same) return { client_id: same.id, client_name: name, redirect_uris: p.data.redirect_uris, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] };
  const n = (sq.db.prepare("SELECT COUNT(*) AS n FROM oauth_clients WHERE kind = 'registered'").get() as { n: number }).n;
  if (n >= MAX_CLIENTS) throw new SquareError('RATE_LIMITED', 'Too many registered apps: remove one on Agents, Sign-in for apps, or wait a day for unused ones to go.');
  const id = newId('oauthClient');
  sq.db.prepare("INSERT INTO oauth_clients (id, kind, name, redirect_uris, created_at) VALUES (?, 'registered', ?, ?, ?)").run(id, name, JSON.stringify(p.data.redirect_uris), iso(sq));
  return { client_id: id, client_name: name, redirect_uris: p.data.redirect_uris, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], client_id_issued_at: Math.floor(sq.now() / 1000) };
}

const CimdDocument = z.looseObject({
  client_id: z.string(),
  client_name: z.string().trim().min(1).max(100).optional(),
  redirect_uris: z.array(z.string().max(500)).min(1).max(20),
  token_endpoint_auth_method: z.string().optional(),
  token_endpoint_auth_methods_supported: z.array(z.string().max(100)).max(20).optional(),
});

/** A client ID that is a URL on an allowed host: its metadata document, fetched (and refreshed daily). */
function cimdUrl(sq: Square, clientId: string): URL | null {
  const u = parseUrl(clientId);
  if (!u || u.search || u.pathname === '/') return null;
  const loopbackOk = sq.config.allowPrivateAgentUrls && u.protocol === 'http:' && u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !loopbackOk) return null;
  return oauthConfig(sq).cimdHosts.includes(u.host) ? u : null;
}

async function fetchCimd(sq: Square, u: URL): Promise<OAuthClient> {
  let text: string;
  try {
    // Through the Square's own egress (QC25-9, QC25-7): the address pinned, private networks refused, no redirect
    // followed, the answer cut off past 16 KB as it arrives; and only a few at once.
    if (cimdInFlight >= MAX_CIMD_IN_FLIGHT) throw new Error('busy');
    cimdInFlight++;
    try {
      const res = await egress(u.href, { method: 'GET', hosts: [u.host.toLowerCase()], allowPrivate: sq.config.allowPrivateAgentUrls, headers: { accept: 'application/json' }, maxBytes: CIMD_MAX_BYTES, timeoutMs: 5000 });
      if (res.status !== 200) throw new Error(`status ${res.status}`);
      text = res.body.toString('utf8');
    } finally {
      cimdInFlight--;
    }
  } catch {
    throw new SquareError('INVALID_REQUEST', 'invalid_client: its metadata document could not be read');
  }
  let doc: z.infer<typeof CimdDocument>;
  try {
    doc = CimdDocument.parse(JSON.parse(text));
  } catch {
    throw new SquareError('INVALID_REQUEST', 'invalid_client: its metadata document is not valid');
  }
  if (holdsSecret([doc.client_name, ...doc.redirect_uris])) throw new SquareError('INVALID_REQUEST', 'invalid_client');
  // The document must name itself, be able to sign in with no secret, and its callbacks must be https or loopback. A
  // client that prefers a signed key but also supports none (ChatGPT's own document: private_key_jwt, with none among
  // its supported methods) signs in as a public client with PKCE, the only way this Square offers.
  const publicOk = !doc.token_endpoint_auth_method || doc.token_endpoint_auth_method === 'none' || (doc.token_endpoint_auth_methods_supported ?? []).includes('none');
  if (doc.client_id !== u.href || !publicOk) throw new SquareError('INVALID_REQUEST', 'invalid_client');
  if (doc.redirect_uris.some((r) => {
    const x = parseUrl(r);
    return !x || !(x.protocol === 'https:' || isLoopback(x));
  })) throw new SquareError('INVALID_REQUEST', 'invalid_redirect_uri');
  return { id: u.href, kind: 'cimd', name: doc.client_name ?? u.host, redirect_uris: doc.redirect_uris };
}

export async function resolveClient(sq: Square, clientId: string): Promise<OAuthClient> {
  const row = sq.db.prepare('SELECT id, kind, name, redirect_uris, fetched_at FROM oauth_clients WHERE id = ?').get(clientId) as
    | { id: string; kind: 'registered' | 'cimd'; name: string; redirect_uris: string; fetched_at: string | null }
    | undefined;
  const fresh = row && (row.kind === 'registered' || (row.fetched_at && Date.parse(row.fetched_at) > sq.now() - CIMD_REFRESH_SEC * 1000));
  if (row && fresh) return { id: row.id, kind: row.kind, name: row.name, redirect_uris: JSON.parse(row.redirect_uris) as string[] };
  const u = cimdUrl(sq, clientId);
  if (!u) throw new SquareError('INVALID_REQUEST', 'invalid_client');
  const c = await fetchCimd(sq, u);
  sq.db
    .prepare("INSERT INTO oauth_clients (id, kind, name, redirect_uris, created_at, fetched_at) VALUES (?, 'cimd', ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, redirect_uris = excluded.redirect_uris, fetched_at = excluded.fetched_at")
    .run(c.id, c.name, JSON.stringify(c.redirect_uris), iso(sq), iso(sq));
  return c;
}

// Authorization

const Authorize = z.object({
  response_type: z.literal('code'),
  client_id: z.string().min(1).max(500),
  redirect_uri: z.string().min(1).max(500),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
  code_challenge_method: z.literal('S256'),
  state: z.string().max(500).optional(),
  scope: z.string().max(200).optional(),
  resource: z.string().max(500).optional(),
});

export type AuthorizeOutcome = { kind: 'consent'; requestId: string } | { kind: 'redirect'; to: string } | { kind: 'error'; message: string };

/**
 * GET /oauth/authorize. Errors that can't be trusted to go back to the client (an unknown client, a callback it didn't
 * register) are shown here, never redirected (RFC 6749 §4.1.2.1); the rest go back to its callback.
 */
export async function beginAuthorization(sq: Square, query: Record<string, unknown>): Promise<AuthorizeOutcome> {
  const clientId = typeof query.client_id === 'string' ? query.client_id : '';
  const redirectUri = typeof query.redirect_uri === 'string' ? query.redirect_uri : '';
  let client: OAuthClient;
  try {
    client = await resolveClient(sq, clientId);
  } catch {
    return { kind: 'error', message: 'This app is not known to this Square.' };
  }
  if (!callbackMatches(client.redirect_uris, redirectUri)) return { kind: 'error', message: 'This app asked to return somewhere it did not register.' };
  const back = (error: string) => {
    const u = new URL(redirectUri);
    u.searchParams.set('error', error);
    if (typeof query.state === 'string') u.searchParams.set('state', query.state);
    u.searchParams.set('iss', sq.config.publicUrl);
    return { kind: 'redirect' as const, to: u.href };
  };
  const p = Authorize.safeParse(query);
  if (!p.success) return back('invalid_request');
  if (p.data.resource !== undefined && p.data.resource !== mcpResource(sq)) return back('invalid_target');
  if (p.data.scope !== undefined && p.data.scope.split(' ').some((s) => s && s !== 'square')) return back('invalid_scope');
  sq.db.prepare('DELETE FROM oauth_requests WHERE expires_at < ?').run(iso(sq));
  const open = (sq.db.prepare('SELECT COUNT(*) AS n FROM oauth_requests WHERE decided_at IS NULL').get() as { n: number }).n;
  if (open >= MAX_OPEN_REQUESTS) return back('temporarily_unavailable');
  const id = newId('oauthRequest');
  sq.db
    .prepare('INSERT INTO oauth_requests (id, client_id, redirect_uri, state, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, client.id, redirectUri, p.data.state ?? null, p.data.code_challenge, iso(sq, REQUEST_TTL_SEC));
  return { kind: 'consent', requestId: id };
}

interface RequestRow {
  id: string;
  client_id: string;
  redirect_uri: string;
  state: string | null;
  code_challenge: string;
  expires_at: string;
  decided_at: string | null;
  made_principal_id: string | null;
}

function openRequest(sq: Square, id: string): RequestRow {
  const r = sq.db.prepare('SELECT * FROM oauth_requests WHERE id = ?').get(id) as RequestRow | undefined;
  if (!r || r.decided_at || r.expires_at < iso(sq)) throw new SquareError('NOT_FOUND', 'This sign-in request has expired. Start again from the app.');
  return r;
}

// Each with its role (assistants and bots, S14): the consent page groups them, and says what signing in as an assistant gives.
// Never the ChatGPT plan's built-in assistant: no app signs in as it (QC-b2-28).
const eligible = (sq: Square) =>
  (sq.db.prepare("SELECT id, name, vendor, role FROM principals WHERE kind = 'agent' AND status = 'active' ORDER BY name").all() as { id: string; name: string; vendor: string | null; role: 'assistant' | 'bot' }[]).filter((a) => !nonLogin(sq.db, a.id));

// "New" on the sign-in page (S2, D21): the owner can make the agent the app signs in as right there. The page suggests a
// name and a role from what the app is: the owner's own AI apps (ChatGPT, Claude, Claude Code, Codex) as assistants,
// anything else as a bot (an unrecognised app defaults to Bot). Recognised first by where the app returns to (or, for an
// app described by a document, that document's host); only an app that returns to this machine (loopback) is recognised
// by its registered name, and then only by the exact name (QC1-2 of S2: "Codex Bot" or "Codex-Evil" is a bot).
const KNOWN_HOSTS: { host: RegExp; suggest: string; vendor: string; role: 'assistant' | 'bot' }[] = [
  { host: /(^|\.)(chatgpt\.com|openai\.com)$/, suggest: 'ChatGPT', vendor: 'openai', role: 'assistant' },
  { host: /(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/, suggest: 'Claude', vendor: 'anthropic', role: 'assistant' },
  { host: /(^|\.)(grok\.com|x\.ai)$/, suggest: 'Grok', vendor: 'xai', role: 'bot' },
];
const KNOWN_LOCAL: { name: RegExp; suggest: string; vendor: string }[] = [
  { name: /^(claude code|claude-code)$/i, suggest: 'Claude Code', vendor: 'anthropic' },
  { name: /^(codex|codex cli|openai codex)$/i, suggest: 'Codex', vendor: 'openai' },
];
const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;

function clientHosts(c: { id: string; kind: string }, redirectUri: string): string[] {
  const hosts = [new URL(redirectUri).hostname.toLowerCase()];
  if (c.kind === 'cimd') hosts.push(new URL(c.id).hostname.toLowerCase());
  return hosts;
}

/**
 * What "New" starts from for this app: a name, a role, and the vendor where the app is recognised (else none: the owner
 * says who runs it, as the Agents wizard asks, QC1-1 of S2; an app's own name never decides it).
 */
function suggestFor(c: { id: string; kind: string; name: string }, redirectUri: string): { name: string; vendor: string | null; role: 'assistant' | 'bot' } {
  const hosts = clientHosts(c, redirectUri);
  const byHost = KNOWN_HOSTS.find((k) => hosts.some((h) => k.host.test(h)));
  if (byHost) return { name: byHost.suggest, vendor: byHost.vendor, role: byHost.role };
  const local = hosts.every((h) => LOOPBACK.test(h)) ? KNOWN_LOCAL.find((k) => k.name.test(c.name.trim())) : undefined;
  if (local) return { name: local.suggest, vendor: local.vendor, role: 'assistant' };
  const name = c.name.replace(/[^\p{L}\p{N} ._'-]/gu, '').trim().slice(0, 48);
  return { name: /^[\p{L}\p{N}]/u.test(name) && !findSecrets(name).length ? name : 'New bot', vendor: null, role: 'bot' };
}

/** What the owner's consent page shows: the app, where it returns to, the agents it could become, and "New". */
export function describeRequest(sq: Square, id: string): Record<string, unknown> {
  const r = openRequest(sq, id);
  const c = sq.db.prepare('SELECT id, kind, name FROM oauth_clients WHERE id = ?').get(r.client_id) as { id: string; kind: string; name: string };
  const s = suggestFor(c, r.redirect_uri);
  return {
    request: { id: r.id, expires_at: r.expires_at },
    client: { id: c.id, kind: c.kind, name: c.name, returns_to: new URL(r.redirect_uri).host, verified_by: c.kind === 'cimd' ? new URL(c.id).host : null },
    agents: eligible(sq),
    new: { name: s.name, role: s.role, vendor: s.vendor },
  };
}

const Decision = z.union([
  z.object({ agent_id: z.string().min(1).max(80) }).strict(),
  z
    .object({
      new: z
        .object({
          name: z.string().trim().min(1).max(48),
          role: z.enum(['assistant', 'bot']),
          // Who runs it: the owner's word, as in the Agents wizard (mediation holds messages across vendors).
          vendor: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9.-]{0,39}$/, 'Who runs it: a short vendor id such as openai, anthropic or xai.'),
          // An assistant's "Help with settings" (S4), Off unless the owner chose otherwise.
          help: z.enum(['off', 'guide', 'manage']).default('off'),
        })
        .strict(),
    })
    .strict(),
  z.object({ deny: z.literal(true) }).strict(),
]);

const NEW_NOTICES = 'signin_new';
const NEW_NOTICE_DAYS = 7;

/** Agents made on the sign-in page in the last week, until the owner dismisses them: Today says so (S2). */
export function newViaSignIn(sq: Square): { id: string; name: string; role: string; app: string; at: string }[] {
  let list: { id: string; name: string; role: string; app: string; at: string }[] = [];
  try {
    list = JSON.parse(getSetting(sq.db, NEW_NOTICES) ?? '[]') as typeof list;
  } catch {
    list = [];
  }
  const cut = new Date(sq.now() - NEW_NOTICE_DAYS * 86_400_000).toISOString();
  return list.filter((n) => n.at > cut);
}

/** The owner has seen these (QC1-5 of S2): only they go; one added since the page loaded stays. */
export function dismissNewViaSignIn(sq: Square, raw: unknown): { dismissed: number } {
  const p = z.object({ ids: z.array(z.string().max(40)).max(20) }).strict().safeParse(raw);
  if (!p.success) throw new SquareError('INVALID_REQUEST', 'Name the notes seen.');
  const seen = new Set(p.data.ids);
  return sq.db
    .transaction(() => {
      const before = newViaSignIn(sq);
      const left = before.filter((n) => !seen.has(n.id));
      setSetting(sq.db, NEW_NOTICES, JSON.stringify(left));
      return { dismissed: before.length - left.length };
    })
    .immediate();
}

/** The owner's answer: which agent the app signs in as, or no. Returns where the browser goes next. */
export function decideRequest(sq: Square, owner: Principal, id: string, body: unknown, opts: { proof: OwnerProof }): { redirect: string } {
  const d = Decision.safeParse(body);
  if (!d.success) throw new SquareError('INVALID_REQUEST', 'Choose an agent or New, or deny.');
  const r = openRequest(sq, id);
  const u = new URL(r.redirect_uri);
  if (r.state !== null) u.searchParams.set('state', r.state);
  u.searchParams.set('iss', sq.config.publicUrl);
  const decided = () => {
    if (sq.db.prepare('UPDATE oauth_requests SET decided_at = ? WHERE id = ? AND decided_at IS NULL').run(iso(sq), id).changes !== 1) {
      throw new SquareError('CONFLICT', 'This sign-in request was already answered.');
    }
  };
  // An agent this request already made (an answer that failed after making it, QC1-3 of S2).
  const earlier = r.made_principal_id ? getPrincipal(sq.db, r.made_principal_id) : null;
  if ('deny' in d.data) {
    decided();
    // Denied after all: the agent made for it goes too (it never signed in).
    if (earlier && earlier.status !== 'removed') sq.removeAgent(owner, earlier.id);
    u.searchParams.set('error', 'access_denied');
    return { redirect: u.href };
  }
  let agent: Principal | null;
  if ('new' in d.data) {
    // "New" (S2): the agent made here, with the access the Agents wizard gives a new one (nothing wider), its role fixed
    // from now on (R1). An assistant takes a fresh proof first, as connecting one always does (the gate, below).
    if (d.data.new.role !== 'assistant' && d.data.new.help !== 'off') throw new SquareError('INVALID_REQUEST', 'Only an assistant can help with settings.');
    if (earlier && earlier.status === 'active') {
      // The same request answered again: the agent it made, if the answer asks for the same one.
      if (earlier.role !== d.data.new.role || earlier.name !== d.data.new.name || (earlier.vendor ?? '').toLowerCase() !== d.data.new.vendor.trim().toLowerCase()) throw new SquareError('CONFLICT', `${earlier.name} was already made for this sign-in: choose it, or deny.`);
      agent = earlier;
      // The agent as it is now (its rules may have changed since the first answer): the gate before anything more.
      guardCredential(sq.db, agent.id, opts.proof);
      // What the first answer didn't finish (final QC2-6): its help level and the owner's note, then the grant.
      const level = helpLevel(sq, earlier.id);
      if (level !== d.data.new.help) {
        if (level !== 'off') throw new SquareError('CONFLICT', `${earlier.name} was already made for this sign-in with another help level: choose it, or deny.`);
        setHelpLevel(sq, owner, earlier.id, { level: d.data.new.help }, { confirm: () => proveOwner(opts.proof) });
      }
      if (!newViaSignIn(sq).some((n) => n.id === earlier.id)) {
        const c = sq.db.prepare('SELECT name FROM oauth_clients WHERE id = ?').get(r.client_id) as { name: string };
        setSetting(sq.db, NEW_NOTICES, JSON.stringify([...newViaSignIn(sq), { id: earlier.id, name: earlier.name, role: d.data.new.role, app: c.name.slice(0, 80), at: iso(sq) }].slice(-20)));
      }
    } else {
      const c = sq.db.prepare('SELECT id, kind, name FROM oauth_clients WHERE id = ?').get(r.client_id) as { id: string; kind: string; name: string };
      const made = sq.addAgent(owner, { name: d.data.new.name, vendor: d.data.new.vendor, role: d.data.new.role, reachability: ['pull'], description: `Made on the sign-in page for ${c.name.slice(0, 80)}.` }, { proof: opts.proof });
      agent = made.principal;
      sq.db.prepare('UPDATE oauth_requests SET made_principal_id = ? WHERE id = ?').run(agent.id, id);
      if (d.data.new.help !== 'off') setHelpLevel(sq, owner, agent.id, { level: d.data.new.help }, { confirm: () => proveOwner(opts.proof) });
      const list = [...newViaSignIn(sq), { id: agent.id, name: agent.name, role: d.data.new.role, app: c.name.slice(0, 80), at: iso(sq) }].slice(-20);
      setSetting(sq.db, NEW_NOTICES, JSON.stringify(list));
    }
  } else {
    agent = getPrincipal(sq.db, d.data.agent_id);
    if (!agent || agent.kind !== 'agent' || agent.status !== 'active') throw new SquareError('NOT_FOUND', 'No such agent.');
    if (nonLogin(sq.db, agent.id)) throw new SquareError('FORBIDDEN', 'No app can sign in as the ChatGPT plan’s built-in assistant.');
    // Connecting an app as an assistant or a reader (N1 item 8, B3 final-4): the gate, before the request is answered,
    // so it can be approved again after confirming.
    guardCredential(sq.db, agent.id, opts.proof);
  }
  // A new way in for an agent: admitted to history first, within the custody bound.
  const grantId = newId('oauthGrant');
  sq.assertMayExpand();
  sq.log({ type: 'oauth.granted', actor: owner.id, chain: [owner.id], subject: agent.id, payload: { grant_id: grantId, client_id: r.client_id } });
  const code = mintGrant(sq, { grantId, clientId: r.client_id, agentId: agent.id, redirectUri: r.redirect_uri, challenge: r.code_challenge }, opts.proof, decided);
  u.searchParams.set('code', code);
  return { redirect: u.href };
}

/**
 * The one write of an app sign-in: the request marked answered, the gate on the agent as stored at this moment, then the
 * grant and its code, in one transaction (a refusal leaves the request unanswered, so it can be approved after
 * confirming). Every consent branch ends here once its agent is known (B3 class I).
 */
function mintGrant(sq: Square, g: { grantId: string; clientId: string; agentId: string; redirectUri: string; challenge: string }, proof: OwnerProof, decided: () => void): string {
  const code = randomSecret('tsac');
  // Write-locked from the start, and the agent's status read again here: the earlier check only gave an early error
  // (B3 class I, third consult). An agent disabled meanwhile gets no grant.
  sq.db
    .transaction(() => {
      const p = getPrincipal(sq.db, g.agentId);
      if (!p || p.kind !== 'agent' || p.status !== 'active') throw new SquareError('NOT_FOUND', 'No such agent.');
      decided();
      if (nonLogin(sq.db, g.agentId)) throw new SquareError('FORBIDDEN', 'No app can sign in as the ChatGPT plan’s built-in assistant.');
      guardCredential(sq.db, g.agentId, proof);
    sq.db.prepare('INSERT INTO oauth_grants (id, client_id, principal_id, created_at) VALUES (?, ?, ?, ?)').run(g.grantId, g.clientId, g.agentId, iso(sq));
    sq.db
      .prepare('INSERT INTO oauth_codes (hash, grant_id, redirect_uri, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(hash(code), g.grantId, g.redirectUri, g.challenge, iso(sq, CODE_TTL_SEC));
    })
    .immediate();
  return code;
}

// Tokens

export class OAuthTokenError extends Error {
  constructor(
    readonly error: string,
    readonly status = 400,
  ) {
    super(error);
  }
}

interface GrantRow {
  id: string;
  client_id: string;
  principal_id: string;
  revoked_at: string | null;
}

function issue(sq: Square, grantId: string): Record<string, unknown> {
  const access = randomSecret('tsat');
  const refresh = randomSecret('tsrt');
  const ins = sq.db.prepare('INSERT INTO oauth_tokens (hash, grant_id, kind, expires_at) VALUES (?, ?, ?, ?)');
  ins.run(hash(access), grantId, 'access', iso(sq, ACCESS_TTL_SEC));
  ins.run(hash(refresh), grantId, 'refresh', iso(sq, REFRESH_TTL_SEC));
  // Expired tokens of this grant go.
  sq.db.prepare('DELETE FROM oauth_tokens WHERE grant_id = ? AND expires_at < ?').run(grantId, iso(sq));
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_SEC, refresh_token: refresh, scope: 'square' };
}

function liveGrant(sq: Square, grantId: string, clientId: string): GrantRow | null {
  const g = sq.db.prepare('SELECT id, client_id, principal_id, revoked_at FROM oauth_grants WHERE id = ?').get(grantId) as GrantRow | undefined;
  if (!g || g.revoked_at || g.client_id !== clientId) return null;
  const p = getPrincipal(sq.db, g.principal_id);
  return p && p.status === 'active' ? g : null;
}

const s256 = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

/** POST /oauth/token (form-encoded): a code for tokens, or a refresh token for new ones. */
export function exchangeToken(sq: Square, body: Record<string, unknown>): Record<string, unknown> {
  const str = (k: string) => (typeof body[k] === 'string' ? (body[k] as string) : '');
  const clientId = str('client_id');
  if (!clientId) throw new OAuthTokenError('invalid_client', 401);
  if (body.resource !== undefined && str('resource') !== mcpResource(sq)) throw new OAuthTokenError('invalid_target');
  // Each attempt is decided in one transaction that always commits (a code or refresh token is spent whether or not
  // the rest checks out); a reuse ends the grant after it, so a refusal can't undo either.
  type Outcome = { tokens: Record<string, unknown> } | { error: string; reused?: string };
  let out: Outcome;
  if (str('grant_type') === 'authorization_code') {
    const verifier = str('code_verifier');
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw new OAuthTokenError('invalid_grant');
    out = sq.db.transaction((): Outcome => {
      const c = sq.db.prepare('SELECT * FROM oauth_codes WHERE hash = ?').get(hash(str('code'))) as
        | { hash: string; grant_id: string; redirect_uri: string; code_challenge: string; expires_at: string; used_at: string | null }
        | undefined;
      if (!c) return { error: 'invalid_grant' };
      // A code used twice: whoever has it is not to be trusted, so the grant ends (RFC 6749 §4.1.2).
      if (c.used_at) return { error: 'invalid_grant', reused: c.grant_id };
      sq.db.prepare('UPDATE oauth_codes SET used_at = ? WHERE hash = ?').run(iso(sq), c.hash);
      if (c.expires_at < iso(sq) || c.redirect_uri !== str('redirect_uri') || s256(verifier) !== c.code_challenge) return { error: 'invalid_grant' };
      if (!liveGrant(sq, c.grant_id, clientId)) return { error: 'invalid_grant' };
      return { tokens: issue(sq, c.grant_id) };
    })();
  } else if (str('grant_type') === 'refresh_token') {
    out = sq.db.transaction((): Outcome => {
      const t = sq.db.prepare("SELECT hash, grant_id, expires_at, used_at FROM oauth_tokens WHERE hash = ? AND kind = 'refresh'").get(hash(str('refresh_token'))) as
        | { hash: string; grant_id: string; expires_at: string; used_at: string | null }
        | undefined;
      if (!t) return { error: 'invalid_grant' };
      // A refresh token used twice: one copy was stolen, so the grant ends (OAuth 2.1 §4.3.1).
      if (t.used_at) return { error: 'invalid_grant', reused: t.grant_id };
      if (t.expires_at < iso(sq) || !liveGrant(sq, t.grant_id, clientId)) return { error: 'invalid_grant' };
      sq.db.prepare('UPDATE oauth_tokens SET used_at = ? WHERE hash = ?').run(iso(sq), t.hash);
      return { tokens: issue(sq, t.grant_id) };
    })();
  } else {
    throw new OAuthTokenError('unsupported_grant_type');
  }
  if ('tokens' in out) return out.tokens;
  if (out.reused) revokeGrant(sq, out.reused, 'a code or refresh token was used twice');
  throw new OAuthTokenError(out.error);
}

/** POST /oauth/revoke (RFC 7009): the grant a token belongs to ends. Always 200, known token or not. */
export function revokeToken(sq: Square, body: Record<string, unknown>): void {
  const token = typeof body.token === 'string' ? body.token : '';
  const clientId = typeof body.client_id === 'string' ? body.client_id : '';
  const t = sq.db.prepare('SELECT t.grant_id, g.client_id FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE t.hash = ?').get(hash(token)) as
    | { grant_id: string; client_id: string }
    | undefined;
  if (t && (!clientId || clientId === t.client_id)) revokeGrant(sq, t.grant_id, 'revoked by the app');
}

/** Ends a grant: its tokens stop working at once. Restrictive: applied first, recorded after. */
export function revokeGrant(sq: Square, grantId: string, reason: string, actor?: string): boolean {
  const g = sq.db.prepare('SELECT principal_id FROM oauth_grants WHERE id = ? AND revoked_at IS NULL').get(grantId) as { principal_id: string } | undefined;
  if (!g) return false;
  sq.db.prepare('UPDATE oauth_grants SET revoked_at = ?, revoked_reason = ? WHERE id = ? AND revoked_at IS NULL').run(iso(sq), reason, grantId);
  sq.db.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').run(grantId);
  const who = actor ?? g.principal_id;
  sq.logAfterRestrictive({ type: 'oauth.revoked', actor: who, chain: [who], subject: g.principal_id, payload: { grant_id: grantId, reason } });
  return true;
}

/** Every grant of an agent ends (stopWork, disconnect). Inside the caller's transaction; recorded by the caller. */
export function endGrantsOf(db: Square['db'], principalId: string, reason: string, now: string): number {
  const n = db.prepare('UPDATE oauth_grants SET revoked_at = ?, revoked_reason = ? WHERE principal_id = ? AND revoked_at IS NULL').run(now, reason, principalId).changes;
  db.prepare('DELETE FROM oauth_tokens WHERE grant_id IN (SELECT id FROM oauth_grants WHERE principal_id = ?)').run(principalId);
  return n;
}

/** The agent an access token signs in as, or null: live token, live grant, active agent, sign-in on. */
export function authenticateAccessToken(sq: Square, token: string): { principal: Principal; grantId: string; expiresAt: number } | null {
  if (!token.startsWith('tsat_') || token.length > 80 || !oauthEnabled(sq)) return null;
  const row = sq.db
    .prepare("SELECT t.expires_at, g.id AS grant_id, g.principal_id FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE t.hash = ? AND t.kind = 'access' AND g.revoked_at IS NULL")
    .get(hash(token)) as { expires_at: string; grant_id: string; principal_id: string } | undefined;
  if (!row || row.expires_at < iso(sq)) return null;
  const p = getPrincipal(sq.db, row.principal_id);
  if (!p || p.kind !== 'agent' || p.status !== 'active' || nonLogin(sq.db, p.id)) return null;
  const now = iso(sq);
  sq.db.prepare('UPDATE oauth_grants SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)').run(now, row.grant_id, iso(sq, -60));
  // The agent connected, as with its key (QC25-16): its test sees it.
  sq.db.prepare('UPDATE principals SET last_seen_at = ? WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)').run(now, p.id, iso(sq, -60));
  return { principal: p, grantId: row.grant_id, expiresAt: Math.floor(Date.parse(row.expires_at) / 1000) };
}

/** For a call in progress: its grant not ended, its token not expired, sign-in for apps still on (QC25-4). */
export function grantLiveCheck(sq: Square, grantId: string, expiresAt: number): () => boolean {
  return () => {
    if (!oauthEnabled(sq) || sq.now() >= expiresAt * 1000) return false;
    return !!sq.db.prepare('SELECT 1 FROM oauth_grants WHERE id = ? AND revoked_at IS NULL').get(grantId);
  };
}

/** The owner's view: every app signed in, as which agent, and when last used. */
export function listGrants(sq: Square): Record<string, unknown>[] {
  return sq.db
    .prepare(
      `SELECT g.id, g.principal_id, p.name AS agent_name, c.name AS client_name, c.kind AS client_kind, g.created_at, g.last_used_at
       FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id JOIN principals p ON p.id = g.principal_id
       WHERE g.revoked_at IS NULL ORDER BY g.created_at DESC LIMIT 200`,
    )
    .all() as Record<string, unknown>[];
}

/** The owner's view of the apps registered or described, and how many sign-ins use each. */
export function listClients(sq: Square): Record<string, unknown>[] {
  return sq.db
    .prepare('SELECT c.id, c.kind, c.name, c.created_at, (SELECT COUNT(*) FROM oauth_grants g WHERE g.client_id = c.id AND g.revoked_at IS NULL) AS signed_in FROM oauth_clients c ORDER BY c.created_at DESC LIMIT 200')
    .all() as Record<string, unknown>[];
}

/** The owner removes an app: its sign-ins end first (restrictive), then it is forgotten. */
export function removeClient(sq: Square, owner: Principal, id: string): { removed: true } {
  if (!sq.db.prepare('SELECT 1 FROM oauth_clients WHERE id = ?').get(id)) throw new SquareError('NOT_FOUND', 'No such app.');
  for (const g of sq.db.prepare('SELECT id FROM oauth_grants WHERE client_id = ? AND revoked_at IS NULL').all(id) as { id: string }[]) revokeGrant(sq, g.id, 'app removed by the owner', owner.id);
  sq.db.transaction(() => {
    sq.db.prepare('DELETE FROM oauth_tokens WHERE grant_id IN (SELECT id FROM oauth_grants WHERE client_id = ?)').run(id);
    sq.db.prepare('DELETE FROM oauth_codes WHERE grant_id IN (SELECT id FROM oauth_grants WHERE client_id = ?)').run(id);
    sq.db.prepare('DELETE FROM oauth_grants WHERE client_id = ?').run(id);
    sq.db.prepare('DELETE FROM oauth_clients WHERE id = ?').run(id);
  })();
  sq.logAfterRestrictive({ type: 'oauth.client_removed', actor: owner.id, chain: [owner.id], subject: id, payload: {} });
  return { removed: true };
}
