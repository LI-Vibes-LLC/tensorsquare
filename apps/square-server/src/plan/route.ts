import type { PlanReason } from '@tensorsquare/contracts';
import { createHash, createPublicKey, randomBytes, verify as verifySig, type JsonWebKey } from 'node:crypto';
import { findSecrets } from '@tensorsquare/policy';
import { egress, EgressError } from '../connections/egress.js';
import type { Square } from '../square.js';
import { SERVER_VERSION } from '../version.js';
import type { RouteId, TokenSet } from './store.js';

// What both plan routes share: the interface, the card's error states, outbound HTTP (only to OpenAI's
// configured hosts, through egress), PKCE and ID-token checks. Errors carry status, code and request id only: never a
// token, a body or a prompt (OS-13, OS-30).

/** The card's states. */
/**
 * What a sign-in step or a plan call can end in: the shared reason table's states (packages/contracts plan-reasons.ts,
 * B2 consult 4), less the four only the worker's readiness reaches (signed out, confirm, no model, the cap).
 */
export type PlanState = Exclude<PlanReason, 'signed_out' | 'confirm' | 'no_model' | 'cap'>; // anything else, said plainly

export class PlanError extends Error {
  constructor(
    readonly state: PlanState,
    message: string,
    readonly status: number | null = null,
    readonly code: string | null = null,
    readonly requestId: string | null = null,
    /** True when the request may have reached OpenAI (a timeout, a cut connection, a stream that stopped): paid, maybe (QC-b2-15). */
    readonly maybeSent = false,
    /** How long OpenAI asked us to wait (Retry-After), if it said. */
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
  }
}

export interface PlanRequest {
  model: string;
  instructions: string;
  input: string;
  /** Asked at the final send boundary (the item still pending and allowed, the work lock still held). */
  beforeSend?: () => boolean;
}

export interface PlanReply {
  text: string;
  request_id: string | null;
}

export interface BeginView {
  /** Official: the URL the owner opens (never logged). Codex: the device page and the user code. */
  url: string;
  user_code?: string;
}

export interface PlanRoute {
  id: RouteId;
  refresh(sq: Square, t: TokenSet): Promise<TokenSet>;
  respond(sq: Square, t: TokenSet, req: PlanRequest): Promise<PlanReply>;
  signOut(sq: Square, t: TokenSet): Promise<{ remoteRevoked: boolean | 'not_supported' }>;
  models(sq: Square, t: TokenSet): Promise<string[]>;
}

export const USER_AGENT = `TensorSquare/${SERVER_VERSION}`;

export function hostsOf(sq: Square): string[] {
  return [...new Set([sq.config.plan.authUrl, sq.config.plan.apiUrl, sq.config.plan.codexUrl].map((u) => new URL(u).host.toLowerCase()))];
}

export interface HttpOut {
  status: number;
  headers: Record<string, string>;
  text: string;
}

/**
 * One outbound request to OpenAI's configured hosts only, never following a redirect. A transport failure is
 * "unavailable", marked maybe-sent once anything was written (QC-b2-15). `beforeSend` is asked at the last moment, once
 * connected: false abandons the request unsent (QC-b2-16, QC-b2-30).
 */
export async function planHttp(sq: Square, url: string, init: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number; maxBytes?: number; beforeSend?: () => boolean }): Promise<HttpOut> {
  try {
    const r = await egress(url, {
      method: init.method ?? 'GET',
      headers: { 'user-agent': USER_AGENT, ...init.headers },
      body: init.body,
      allowPrivate: sq.config.allowPrivateAgentUrls,
      hosts: hostsOf(sq),
      timeoutMs: init.timeoutMs ?? 30_000,
      maxBytes: init.maxBytes ?? 4 * 1024 * 1024,
      ...(init.beforeSend ? { beforeSend: init.beforeSend } : {}),
    });
    return { status: r.status, headers: r.headers, text: r.body.toString('utf8') };
  } catch (e) {
    const maybe = e instanceof EgressError ? e.maybeSent : true;
    throw new PlanError('unavailable', e instanceof EgressError ? 'OpenAI could not be reached.' : 'OpenAI did not answer.', null, null, null, maybe);
  }
}

/**
 * Provider metadata kept only in a safe shape (QC-b2-33): a string of letters, digits and _ . -, at most 80 characters,
 * and never anything the credential detector recognises. Only a filter: what is stored is a digest (requestIdOf) or a
 * plain error code (safeCode).
 */
export function safeMeta(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(s) || findSecrets(s).length) return null;
  return s;
}

/**
 * The request id OpenAI gave, kept only as a digest (QC-b2-rc-30): a provider that echoed a bearer there would otherwise
 * put it in square.db and its backups. The digest still matches what OpenAI's support sees, when hashed the same way.
 */
export function requestIdOf(headers: Record<string, string>): string | null {
  const v = safeMeta(headers['x-request-id']);
  return v ? `sha256:${createHash('sha256').update(v).digest('hex').slice(0, 24)}` : null;
}

/** An error code kept only as OpenAI documents them: lowercase words joined by _ or . (no digits), at most 60 characters. */
export function safeCode(v: unknown): string | null {
  const s = safeMeta(v);
  return s && /^[a-z]+(?:[_.][a-z]+)*$/.test(s) && s.length <= 60 ? s : null;
}

/**
 * A model name the plan may store, record or send (QC-b2-rc-42): letters, digits and . _ : -, at most 64 characters,
 * never one the credential detector recognises. A pasted key is refused, and never echoed.
 */
export function modelNameOk(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(v) && findSecrets(v).length === 0;
}

/** Retry-After as milliseconds (seconds or an HTTP date), bounded to a day. */
export function retryAfterOf(headers: Record<string, string>, nowMs: number): number | null {
  const v = headers['retry-after'];
  if (!v) return null;
  const s = Number(v);
  const ms = Number.isFinite(s) ? s * 1000 : Date.parse(v) - nowMs;
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, 86_400_000) : null;
}

export function form(o: Record<string, string>): string {
  return new URLSearchParams(o).toString();
}

export function json(text: string): Record<string, unknown> {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** An error answer reduced to what may be kept: status, a short code, the request id. */
export function errorOf(r: HttpOut): { code: string | null; requestId: string | null } {
  const b = json(r.text);
  const e = (b.error && typeof b.error === 'object' ? b.error : b) as Record<string, unknown>;
  const code = typeof e.code === 'string' ? e.code : typeof b.error === 'string' ? b.error : typeof e.type === 'string' ? e.type : null;
  return { code: safeCode(code), requestId: requestIdOf(r.headers) };
}

/**
 * A model request's error answer (QC-b2-rc-9): a gateway's 500, 502 or 504 can come after OpenAI started the work, so the
 * call may have used the plan (uncertain, held a day). A 503 is OpenAI refusing to take it, and other statuses are its
 * own answer.
 */
export function classifyModelCall(r: HttpOut): PlanError {
  const e = classify(r);
  // A model the plan doesn't offer is the owner's choice to change, not this item's failure (B2 consult U). Only when
  // OpenAI's own code names the model; anything else falls back to the general states.
  if ((r.status === 400 || r.status === 404) && e.code && /model/.test(e.code)) return new PlanError('model_refused', 'Your ChatGPT plan doesn’t offer that model here: choose another.', e.status, e.code, e.requestId, false, null);
  if (r.status !== 500 && r.status !== 502 && r.status !== 504) return e;
  return new PlanError(e.state, e.message, e.status, e.code, e.requestId, true, e.retryAfterMs);
}

/** OpenAI's answers mapped onto the card's states. */
export function classify(r: HttpOut): PlanError {
  const { code, requestId } = errorOf(r);
  const c = code ?? '';
  const mk = (s: PlanState, m: string) => new PlanError(s, m, r.status, code, requestId, false, retryAfterOf(r.headers, Date.now()));
  if (c === 'access_denied') return mk('cancelled', 'The sign-in was cancelled.');
  if (c.includes('usage_limit')) return mk('usage_limit', 'Your ChatGPT plan’s usage limit for TensorSquare is reached.');
  if (c.includes('not_eligible')) return mk('not_eligible', 'This ChatGPT account can’t use its plan in other apps.');
  if (c === 'refresh_token_reused' || c === 'invalid_grant' || c === 'invalid_token' || r.status === 401) return mk('sign_in_again', 'Sign in to ChatGPT again.');
  if (r.status === 503 || r.status === 502 || r.status === 504) return mk('unavailable', 'OpenAI is unavailable right now.');
  if (r.status === 403) return mk('blocked', 'OpenAI refused this here (a policy or region limit).');
  if (r.status === 400 && (c.includes('unsupported') || c.includes('invalid_request'))) return mk('unsupported', 'OpenAI doesn’t support this request with the plan.');
  if (r.status === 429) return mk('usage_limit', 'Your ChatGPT plan’s usage limit is reached for now.');
  return mk('failed', `OpenAI answered ${r.status}.`);
}

export function b64url(b: Buffer): string {
  return b.toString('base64url');
}

export function pkce(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
}

export function randomToken(): string {
  return b64url(randomBytes(24));
}

/** A JWT's claims, unverified (for tokens that came straight from the token endpoint over TLS). */
export function claimsOf(jwt: string | null | undefined): Record<string, unknown> {
  if (!jwt) return {};
  const part = jwt.split('.')[1];
  if (!part) return {};
  return json(Buffer.from(part, 'base64url').toString('utf8'));
}

/**
 * Verifies an ID token against the JWKS: RS256 signature, issuer, audience (the issued client id), expiry, nonce.
 * Node's own crypto; no new dependency.
 */
export function verifyIdToken(jwt: string, jwks: { keys?: (JsonWebKey & { kid?: string; alg?: string })[] }, want: { issuer: string; audience: string; nonce: string | null; nowMs: number }): Record<string, unknown> {
  const [h, p, s] = jwt.split('.');
  if (!h || !p || !s) throw new PlanError('failed', 'The sign-in returned an unreadable ID token.');
  const header = json(Buffer.from(h, 'base64url').toString('utf8'));
  if (header.alg !== 'RS256') throw new PlanError('failed', 'The sign-in returned an ID token in an unexpected form.');
  const key = (jwks.keys ?? []).find((k) => k.kid === header.kid) ?? (jwks.keys?.length === 1 ? jwks.keys[0] : undefined);
  if (!key) throw new PlanError('failed', 'The sign-in’s ID token key is unknown.');
  const ok = verifySig('RSA-SHA256', Buffer.from(`${h}.${p}`), createPublicKey({ key, format: 'jwk' }), Buffer.from(s, 'base64url'));
  if (!ok) throw new PlanError('failed', 'The sign-in’s ID token did not verify.');
  const c = json(Buffer.from(p, 'base64url').toString('utf8'));
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  // A refreshed token carries no nonce (none was sent): checked only for a sign-in that sent one.
  if (c.iss !== want.issuer || !aud.includes(want.audience) || (want.nonce !== null && c.nonce !== want.nonce) || typeof c.exp !== 'number' || c.exp * 1000 <= want.nowMs || typeof c.sub !== 'string') {
    throw new PlanError('failed', 'The sign-in’s ID token is not for this sign-in.');
  }
  return c;
}

/** The text of a completed Responses stream (SSE, buffered): success only at response.completed (OpenAI's rule). */
/**
 * OpenAI's own failure event in a stream. Before any output it is a definite refusal; once output began, the model ran
 * and the call may have used the plan (rc3-6): uncertain, never sent again for the ask.
 */
export function failedStream(out: { failed: string | null; text: string; began?: boolean }, headers: Record<string, string>): PlanError {
  const e = classify({ status: (out.failed ?? '').includes('usage_limit') ? 429 : 400, headers, text: JSON.stringify({ error: { code: out.failed } }) });
  return out.text || out.began ? new PlanError(e.state, e.message, e.status, e.code, e.requestId, true, e.retryAfterMs) : e;
}

/** Stream events that say nothing about output: the request's own lifecycle. */
const NOT_OUTPUT = new Set(['response.created', 'response.in_progress', 'response.queued', 'response.failed', 'response.completed', 'response.incomplete']);

export function completedText(sse: string): { text: string; failed: string | null; completed: boolean; began: boolean } {
  let text = '';
  let began = false;
  let failed: string | null = null;
  let completed = false;
  for (const block of sse.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .join('\n');
    if (!data || data === '[DONE]') continue;
    const e = json(data);
    if (e.type === 'response.output_text.delta' && typeof e.delta === 'string') text += e.delta;
    // Any output the model produced (text, a refusal, reasoning, a tool call, audio): the model ran, whatever follows
    // (rc4-16). By class (rc5-14): every response event but the bookkeeping ones, so a new output kind counts too.
    if (typeof e.type === 'string' && e.type.startsWith('response.') && !NOT_OUTPUT.has(e.type)) began = true;
    if (e.type === 'response.failed' || e.type === 'error') {
      const r = (e.response ?? e) as Record<string, unknown>;
      // Output carried in the failure itself (a partial response): the model ran too.
      if (Array.isArray(r.output) && r.output.length > 0) began = true;
      // A stream's error event carries its code at the top level (rc6-11).
      const err = (r.error ?? e.error ?? (e.type === 'error' ? e : {})) as Record<string, unknown>;
      failed = typeof err.code === 'string' ? err.code.slice(0, 80) : 'failed';
    }
    if (e.type === 'response.completed') {
      completed = true;
      // The completed response's own output text is the authority when present.
      const out = ((e.response as Record<string, unknown> | undefined)?.output ?? []) as { content?: { type?: string; text?: string }[] }[];
      const full = out.flatMap((o) => o.content ?? []).filter((c) => c.type === 'output_text' && typeof c.text === 'string').map((c) => c.text).join('');
      if (full) text = full;
    }
  }
  return { text, failed, completed, began };
}
