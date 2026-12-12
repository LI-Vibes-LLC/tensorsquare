import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { audit } from './audit.js';
import { listCommitments } from './commitments.js';
import { foldCase, type DB } from './db/db.js';
import { seal, unseal } from './google/seal.js';
import { readableSql } from './memory.js';
import { currentPrincipal, getPrincipal, type Principal } from './principals.js';
import { checkOutboundUrl, defaultPoster, SafeFetchError, type Poster } from './safefetch.js';
import { findSecretsAcross } from './secrets.js';
import { pendingFor } from './triggers.js';
import { nowIso, sha256hex } from './util.js';
import { cancelRef, httpOutcome, newWake, prepareDelivery, registerWakeRoute, sendPrepared, signatures, unreachable, type Wake, type WakeOutcome } from './wake.js';
import { listWatches } from './watches.js';

// MCP Events (docs/events.md): an app or bot subscribes, through TensorBank's MCP endpoint, to an event, with an https
// address and a signing secret it supplies; when the event happens, TensorBank posts it there, signed the Standard
// Webhooks way, and the app starts working (ChatGPT: a Work chat or a dot follows the instructions it was given).
// Before a subscription is made the address must answer a challenge signed with that secret. Every event is a pointer:
// ids, counts and short names, never record content; the agent then reads through its own tools, under its own access.
//
// What an event says is worked out again, as the subscriber may read now, before every attempt (QC384-1): a record
// it may no longer read is dropped, and an event left with nothing is not sent. A subscription lives only while the
// sign-in it was made with does (its OAuth token family: QC384-2), and only in the generation it was made in (made
// again under the same id, an earlier event is not sent to it: QC384-10). Deliveries go through the wake log (wake.ts:
// route mcp-events), retried under the event's id; an event's checkpoint is recorded with its delivery, in one
// transaction (QC384-11).
//
// Loop guard: each subscription is sent at most EVENT_LIMITS.perHour events an hour, each kind at most once per its
// interval, and records.new leaves out what the subscriber itself saved.

export const EVENT_LIMITS = {
  perPrincipal: 20,
  perHour: 12,
  /** The least time between two events of one subscription. */
  minIntervalMs: 15 * 60_000,
  ttlMinMs: 5 * 60_000,
  ttlMaxMs: 24 * 3600_000,
  ttlDefaultMs: 3600_000,
  /** A new secret is signed alongside the old one this long (secret rotation). */
  rotationGraceMs: 3600_000,
  /** A passed verification (connection, address and secret) is trusted this long. */
  verifiedForMs: 24 * 3600_000,
  /** Verifications to one host per minute. */
  verifyPerHostPerMinute: 10,
  verifyTimeoutMs: 10_000,
  idsMax: 20,
  argsMax: 2000,
  bodyMax: 256 * 1024,
};

const AAD_URL = 'event-sub-url';
const AAD_SECRET = 'event-sub-secret';

/** An error answered to the client as a JSON-RPC error. */
export class EventError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The events

type Who = 'apps' | 'owner-apps' | 'all';
type ArgType = { type: 'string'; description: string } | { type: 'integer'; minimum: number; maximum: number; description: string };

interface EventDef {
  name: string;
  description: string;
  who: Who;
  /** What subscribing needs (OAuth scope). */
  scope: 'memory:read' | 'work:read';
  args: Record<string, ArgType>;
  payloadSchema: Record<string, unknown>;
}

const ids = { type: 'array', items: { type: 'string' }, maxItems: EVENT_LIMITS.idsMax };
const POINTER_NOTE = 'A pointer only: read with TensorBank’s tools (fetch, tensorbank_next_work, tensorbank_watches, tensorbank_commitments) under your own access.';
const BOT_ARG: ArgType = { type: 'string', description: 'A ChatGPT dot or sub-bot naming itself, as on the tools.' };

export const EVENTS: EventDef[] = [
  {
    name: 'work.pending',
    description: `AI work waits for this connection (digests, briefs, answers, briefings…). Sent when work comes in, at most every 15 minutes. Do it with tensorbank_next_work. ${POINTER_NOTE}`,
    who: 'apps',
    scope: 'work:read',
    args: { task: { type: 'string', description: 'Only this task (e.g. digest, answer, briefing).' } },
    payloadSchema: { type: 'object', properties: { connection: { type: 'string' }, pending: { type: 'integer' }, by_task: { type: 'object', additionalProperties: { type: 'integer' } } }, required: ['pending', 'by_task'] },
  },
  {
    name: 'schedule.fired',
    description: `A schedule the owner set in TensorBank (Operations → Schedules) wakes this connection now, with what waits for it. Do it with tensorbank_next_work. ${POINTER_NOTE}`,
    who: 'apps',
    scope: 'work:read',
    args: { schedule_id: { type: 'string', description: 'Only this schedule.' } },
    payloadSchema: {
      type: 'object',
      properties: { schedule_id: { type: 'string' }, schedule: { type: 'string' }, run_id: { type: 'string' }, pending: { type: 'integer' }, by_task: { type: 'object', additionalProperties: { type: 'integer' } } },
      required: ['schedule_id', 'run_id'],
    },
  },
  {
    name: 'watch.hit',
    description: `Something new turned up for one of the owner's watched questions. Read it with tensorbank_watches and fetch. ${POINTER_NOTE}`,
    who: 'owner-apps',
    scope: 'memory:read',
    args: { watch_id: { type: 'string', description: 'Only this watched question.' } },
    payloadSchema: { type: 'object', properties: { watches: { type: 'array', items: { type: 'object', properties: { watch_id: { type: 'string' }, new_hits: { type: 'integer' }, record_ids: ids } } } }, required: ['watches'] },
  },
  {
    name: 'commitment.due',
    description: `Open commitments come due within the days asked for. Read them with tensorbank_commitments. ${POINTER_NOTE}`,
    who: 'all',
    scope: 'memory:read',
    args: { days_ahead: { type: 'integer', minimum: 0, maximum: 14, description: 'Due within this many days (default 1; 0: today and overdue).' }, bot: BOT_ARG },
    payloadSchema: { type: 'object', properties: { due: { type: 'array', items: { type: 'object', properties: { commitment_id: { type: 'string' }, due_date: { type: 'string' }, source_record_id: { type: 'string' } } } } }, required: ['due'] },
  },
  {
    name: 'handoff.ready',
    description: `Work was handed to this connection or bot (tensorbank_handoff). Read it with tensorbank_handoffs. ${POINTER_NOTE}`,
    who: 'all',
    scope: 'memory:read',
    args: { bot: BOT_ARG },
    payloadSchema: { type: 'object', properties: { handoffs: { type: 'array', items: { type: 'object', properties: { handoff_id: { type: 'string' }, from: { type: 'string' } } } } }, required: ['handoffs'] },
  },
  {
    name: 'brief.changed',
    description: `A project's current-state brief changed: the one this connection or bot reads (bots read the one the owner accepted, unless the owner lets them read the newest). Read it with fetch. ${POINTER_NOTE}`,
    who: 'all',
    scope: 'memory:read',
    args: { project: { type: 'string', description: 'Only this project.' }, bot: BOT_ARG },
    payloadSchema: {
      type: 'object',
      properties: { briefs: { type: 'array', items: { type: 'object', properties: { project: { type: 'string' }, brief_record_id: { type: 'string' }, pending: { type: 'boolean' } } } } },
      required: ['briefs'],
    },
  },
  {
    name: 'records.new',
    description: `New source records this connection may read (notes, documents, conversations…), at most every 15 minutes; not ones it saved itself. Read them with fetch. ${POINTER_NOTE}`,
    who: 'all',
    scope: 'memory:read',
    args: { project: { type: 'string', description: 'Only this project.' }, type: { type: 'string', description: 'Only this type (note, document…).' }, bot: BOT_ARG },
    payloadSchema: { type: 'object', properties: { count: { type: 'integer' }, record_ids: ids }, required: ['count', 'record_ids'] },
  },
];

function inputSchema(def: EventDef): Record<string, unknown> {
  return { type: 'object', properties: def.args, additionalProperties: false };
}

const limitedOrBot = (p: Principal): boolean => p.kind === 'agent' || !!p.read_limits || (!!p.ceiling && limitedOrBot(p.ceiling));

/** Whether a principal may have an event (as it is now), under the scopes its sign-in holds. */
function mayUse(p: Principal, def: EventDef, scopes: string[]): boolean {
  if (!scopes.includes(def.scope)) return false;
  if (def.who === 'all') return true;
  if (p.kind === 'agent') return false;
  // A watched question is for the owner's unlimited apps only (watches.ts listWatches).
  return def.who === 'apps' || !limitedOrBot(p);
}

/** events/list: the events this principal may subscribe to. */
export function listEvents(p: Principal, scopes: string[]): { name: string; description: string; delivery: string[]; inputSchema: unknown; payloadSchema: unknown }[] {
  return EVENTS.filter((d) => mayUse(p, d, scopes)).map((d) => ({ name: d.name, description: d.description, delivery: ['webhook'], inputSchema: inputSchema(d), payloadSchema: d.payloadSchema }));
}

// ---------------------------------------------------------------------------------------------------------------
// Subscriptions

interface SubRow {
  id: string;
  principal_id: string;
  via_principal_id: string | null;
  family_id: string | null;
  name: string;
  args: string;
  url_sealed: string;
  url_hash: string;
  secret_sealed: string;
  prev_secret_sealed: string | null;
  prev_until: string | null;
  ttl_ms: number;
  refresh_before: string;
  verified_at: string | null;
  state: string;
  lease_until: string | null;
  last_sent_at: string | null;
  last_status: string | null;
  created_at: string;
  updated_at: string;
}

/** JSON with its keys in order, so the same arguments always give the same subscription. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(',')}}`;
}

/** A subscription's id: from who holds it, where it goes, the event and its arguments (deterministic). */
export function subscriptionId(principalId: string, url: string, name: string, args: Record<string, unknown>): string {
  return `sub_${createHash('sha256').update(`${principalId}\n${url}\n${name}\n${canonicalJson(args)}`).digest('hex').slice(0, 32)}`;
}

/** The secret's key bytes (whsec_ then base64 of 24 to 64 bytes), or null. */
export function secretKey(secret: unknown): Buffer | null {
  if (typeof secret !== 'string' || !secret.startsWith('whsec_') || secret.length > 200) return null;
  const b64 = secret.slice(6);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  const key = Buffer.from(b64, 'base64');
  return key.length >= 24 && key.length <= 64 ? key : null;
}

export { signatures };

/**
 * The arguments, checked exactly against the event's own (own properties only, exact types; QC384-4). Messages never
 * repeat what was sent.
 */
function checkArgs(def: EventDef, raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new EventError('arguments must be an object.', -32602);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k === 'bot') continue; // who the caller is, not what it subscribes to
    const p = Object.prototype.hasOwnProperty.call(def.args, k) ? def.args[k] : undefined;
    if (!p) throw new EventError(`An argument is not one ${def.name} takes (it takes: ${Object.keys(def.args).filter((a) => a !== 'bot').join(', ') || 'none'}).`, -32602);
    if (p.type === 'string') {
      if (typeof v !== 'string' || !v.trim() || v.length > 200) throw new EventError(`${k} must be a short string.`, -32602);
      out[k] = v.trim();
    } else {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < p.minimum || v > p.maximum) throw new EventError(`${k} must be a whole number from ${p.minimum} to ${p.maximum}.`, -32602);
      out[k] = v;
    }
  }
  if (canonicalJson(out).length > EVENT_LIMITS.argsMax) throw new EventError('arguments are too long.', -32602);
  if (findSecretsAcross(Object.values(out).filter((v): v is string => typeof v === 'string')).length) throw new EventError('arguments must not contain credentials.', -32602);
  return out;
}

const verifyLog = new Map<string, number[]>();

/** Posts the signed challenge and checks it comes back. Throws EventError -32015 (CallbackEndpointError) if not. */
async function verifyEndpoint(url: string, subId: string, key: Buffer, poster: Poster, principalId: string): Promise<void> {
  // Counted per connection and host: one app's subscribing can't use up another's.
  const host = `${principalId}|${new URL(url).hostname.toLowerCase()}`;
  const now = Date.now();
  // The per-host window is kept for a minute only, and never for more than a few hundred hosts (CQ384-3).
  for (const [h, ts] of verifyLog) if (!ts.some((t) => now - t < 60_000)) verifyLog.delete(h);
  if (verifyLog.size > 500) verifyLog.clear();
  const recent = (verifyLog.get(host) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= EVENT_LIMITS.verifyPerHostPerMinute) throw new EventError('Too many verifications to that host; try again in a minute.', -32015, { reason: 'rate_limited' });
  verifyLog.set(host, [...recent, now]);
  const challenge = randomBytes(24).toString('base64url');
  const body = JSON.stringify({ type: 'verification', challenge });
  const id = `msg_verification_${randomBytes(12).toString('hex')}`;
  const ts = Math.floor(now / 1000);
  const headers = { 'content-type': 'application/json', 'user-agent': 'TensorBank-Events/1', 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': signatures(id, ts, body, [key]), 'x-mcp-subscription-id': subId };
  let res;
  try {
    res = await poster(url, { headers, body, timeoutMs: EVENT_LIMITS.verifyTimeoutMs });
  } catch (err) {
    const reason = err instanceof SafeFetchError ? (err.reason === 'timeout' ? 'timeout' : err.reason === 'tls_error' ? 'tls_error' : 'connection_refused') : 'connection_refused';
    throw new EventError('The callback address could not be verified.', -32015, { reason });
  }
  if (res.status < 200 || res.status >= 300) throw new EventError('The callback address could not be verified.', -32015, { reason: res.status >= 500 ? 'http_5xx' : 'http_4xx' });
  let echoed: unknown;
  try {
    echoed = (JSON.parse(res.body) as { challenge?: unknown }).challenge;
  } catch {
    echoed = undefined;
  }
  const a = Buffer.from(typeof echoed === 'string' ? echoed : '');
  const b = Buffer.from(challenge);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new EventError('The callback address did not return the challenge.', -32015, { reason: 'challenge_failed' });
}

export interface SubscribeInput {
  name?: unknown;
  arguments?: unknown;
  delivery?: { mode?: unknown; url?: unknown; secret?: unknown } | undefined;
  cursor?: unknown;
  ttlMs?: unknown;
}

export interface EventsContext {
  sealKey: () => Buffer;
  poster?: Poster | undefined;
  nowMs?: number | undefined;
}

/** The sign-in a request came with: its OAuth token family and scopes. */
export interface Grant {
  family_id: string | null;
  scopes: string[];
}

/** The sign-in a token belongs to (its family), as the request was authenticated. */
export function grantOf(db: DB, token: string | undefined, scopes: string[]): Grant {
  const row = token ? (db.prepare('SELECT family_id FROM oauth_tokens WHERE token_hash = ?').get(sha256hex(token)) as { family_id: string } | undefined) : undefined;
  return { family_id: row?.family_id ?? null, scopes };
}

/** The scopes a sign-in still holds (its newest live token), or null when it was revoked, expired or never known. */
function liveScopes(db: DB, familyId: string | null): string[] | null {
  if (!familyId) return null;
  const row = db.prepare('SELECT scopes FROM oauth_tokens WHERE family_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1').get(familyId, Math.floor(Date.now() / 1000)) as { scopes: string } | undefined;
  return row ? row.scopes.split(' ').filter(Boolean) : null;
}

/** The subscriber as it is now: the bot (a dot or sub-bot) when one was named, bound by the connection it came through. */
function holder(db: DB, s: Pick<SubRow, 'principal_id' | 'via_principal_id'>): Principal | null {
  const p = getPrincipal(db, s.principal_id);
  if (!p) return null;
  if (s.via_principal_id && s.via_principal_id !== s.principal_id) {
    const via = getPrincipal(db, s.via_principal_id);
    if (!via) return null;
    return currentPrincipal(db, { ...p, ceiling: via });
  }
  return currentPrincipal(db, p);
}

const inactive = (p: Principal): boolean => p.status !== 'active' || !!p.removed_at || (!!p.ceiling && inactive(p.ceiling));

/** Where a verification is cached: the connection, the address and the secret together (QC384-9). */
const verifyKey = (principalId: string, url: string, secret: string) => sha256hex(`${principalId}\n${url}\n${sha256hex(secret)}`);

/**
 * events/subscribe. `who` is the caller (the bot named, bound by its connection, or the connection); `via` the
 * connection the request came through; `grant` the sign-in it came with.
 */
export async function subscribe(db: DB, who: Principal, via: Principal, grant: Grant, input: SubscribeInput, ctx: EventsContext): Promise<{ id: string; refreshBefore: string; cursor: null; truncated: boolean }> {
  const def = EVENTS.find((d) => d.name === input.name);
  if (!def || !mayUse(who, def, grant.scopes)) throw new EventError('No such event.', -32023, { kind: 'event' });
  if (!grant.family_id) throw new EventError('Sign in again to subscribe.', -32024);
  const args = checkArgs(def, input.arguments);
  const d = input.delivery;
  if (!d || typeof d !== 'object' || d.mode !== 'webhook') throw new EventError('delivery.mode must be "webhook".', -32602);
  if (typeof d.url !== 'string') throw new EventError('delivery.url must be an https address.', -32602);
  try {
    checkOutboundUrl(d.url);
  } catch (err) {
    throw new EventError(err instanceof Error ? err.message : 'delivery.url must be an https address.', -32602);
  }
  const key = secretKey(d.secret);
  if (!key) throw new EventError('delivery.secret must be whsec_ followed by base64 of 24 to 64 bytes.', -32602);
  const secret = String(d.secret);
  const url = new URL(d.url).toString();
  const id = subscriptionId(who.id, url, def.name, args);
  const now = ctx.nowMs ?? Date.now();
  const full = () => !db.prepare('SELECT 1 FROM event_subscriptions WHERE id = ?').get(id) && (db.prepare('SELECT COUNT(*) AS n FROM event_subscriptions WHERE principal_id = ?').get(who.id) as { n: number }).n >= EVENT_LIMITS.perPrincipal;
  const tooMany = () => new EventError(`At most ${EVENT_LIMITS.perPrincipal} subscriptions per connection.`, -32025, { limit: 'subscriptions', max: EVENT_LIMITS.perPrincipal });
  if (full()) throw tooMany();
  // The address answers the challenge, signed with this very secret, before anything is sent to it (cached a day).
  const vkey = verifyKey(who.id, url, secret);
  const verified = db.prepare('SELECT verified_at FROM event_verifications WHERE url_hash = ?').get(vkey) as { verified_at: string } | undefined;
  if (!verified || now - Date.parse(verified.verified_at) > EVENT_LIMITS.verifiedForMs) {
    await verifyEndpoint(url, id, key, ctx.poster ?? defaultPoster, who.id);
    db.prepare('INSERT INTO event_verifications (url_hash, verified_at) VALUES (?, ?) ON CONFLICT (url_hash) DO UPDATE SET verified_at = excluded.verified_at').run(vkey, new Date(now).toISOString());
  }
  const askedTtl = input.ttlMs;
  const ttl = typeof askedTtl === 'number' && Number.isFinite(askedTtl) ? Math.min(Math.max(Math.round(askedTtl), EVENT_LIMITS.ttlMinMs), EVENT_LIMITS.ttlMaxMs) : askedTtl === null ? EVENT_LIMITS.ttlMaxMs : EVENT_LIMITS.ttlDefaultMs;
  const refreshBefore = new Date(now + ttl).toISOString();
  const sealKey = ctx.sealKey();
  const at = new Date(now).toISOString();
  // Made or renewed in one transaction, the limit counted again in it (concurrent subscribes waited on their
  // verifications: QC384-8).
  const renewed = db
    .transaction(() => {
      const existing = db.prepare('SELECT * FROM event_subscriptions WHERE id = ?').get(id) as SubRow | undefined;
      if (existing) {
        // Renewed in place: the time granted again, the sign-in brought up to date, and a new secret kept alongside the
        // old one for a while.
        const rotated = unseal(existing.secret_sealed, sealKey, AAD_SECRET) !== secret;
        db.prepare(
          'UPDATE event_subscriptions SET secret_sealed = ?, prev_secret_sealed = ?, prev_until = ?, ttl_ms = ?, refresh_before = ?, verified_at = ?, via_principal_id = ?, family_id = ?, updated_at = ? WHERE id = ?',
        ).run(
          rotated ? seal(secret, sealKey, AAD_SECRET) : existing.secret_sealed,
          rotated ? existing.secret_sealed : existing.prev_secret_sealed,
          rotated ? new Date(now + EVENT_LIMITS.rotationGraceMs).toISOString() : existing.prev_until,
          ttl,
          refreshBefore,
          at,
          via.id,
          grant.family_id,
          at,
          id,
        );
        return true;
      }
      if (full()) throw tooMany();
      // Watermarks start now: nothing from before the subscription is sent. For brief.changed, the brief it reads now in
      // each project, taken in this same transaction (QC390-6): a change from here on is sent.
      const firstBriefs = (): SubState => {
        if (def.name !== 'brief.changed') return {};
        const h = holder(db, { principal_id: who.id, via_principal_id: via.id });
        const project = typeof (args as Record<string, unknown>).project === 'string' ? [foldCase((args as Record<string, string>).project!)] : null;
        return { sent_briefs: h ? Object.fromEntries([...briefsSeen(db, h, project)].map(([k, v]) => [k, v.version])) : {} };
      };
      db.prepare(
        `INSERT INTO event_subscriptions (id, principal_id, via_principal_id, family_id, name, args, url_sealed, url_hash, secret_sealed, ttl_ms, refresh_before, verified_at, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, who.id, via.id, grant.family_id, def.name, canonicalJson(args), seal(url, sealKey, AAD_URL), vkey, seal(secret, sealKey, AAD_SECRET), ttl, refreshBefore, at, JSON.stringify({ since: at, since_rid: null, last_pending: null, ...firstBriefs() }), at, at);
      return false;
    })
    .immediate();
  audit(db, { actor: via.id, action: 'event.subscribe', target: id, outcome: 'ok', detail: { event: def.name, as: who.id !== via.id ? who.id : undefined, renewed } });
  // No replay: a cursor sent back is accepted; what happened before can't be sent again.
  return { id, refreshBefore, cursor: null, truncated: input.cursor !== undefined && input.cursor !== null };
}

/** Deletes a subscription and calls off every delivery still to come to it, in one transaction (QC384-10). */
function dropSubscription(db: DB, id: string, why: string): boolean {
  return db.transaction(() => {
    cancelRef(db, 'mcp-events', id, why);
    return db.prepare('DELETE FROM event_subscriptions WHERE id = ?').run(id).changes > 0;
  })();
}

/** events/unsubscribe: by what it was made with. Always succeeds (idempotent). */
export function unsubscribe(db: DB, who: Principal, via: Principal, input: SubscribeInput): void {
  const def = EVENTS.find((d) => d.name === input.name);
  if (!def) return;
  let args: Record<string, unknown>;
  try {
    args = checkArgs(def, input.arguments);
  } catch {
    return;
  }
  let url: string;
  try {
    url = new URL(typeof input.delivery?.url === 'string' ? input.delivery.url : '').toString();
  } catch {
    return;
  }
  const id = subscriptionId(who.id, url, def.name, args);
  if (dropSubscription(db, id, 'Unsubscribed.')) audit(db, { actor: via.id, action: 'event.unsubscribe', target: id, outcome: 'ok', detail: { event: def.name } });
}

export function removeSubscription(db: DB, id: string): boolean {
  return dropSubscription(db, id, 'Removed by the owner.');
}

export interface SubscriptionView {
  id: string;
  name: string;
  args: Record<string, unknown>;
  connection: string | null;
  via: string | null;
  active: boolean;
  refresh_before: string;
  verified_at: string | null;
  last_sent_at: string | null;
  last_status: string | null;
  created_at: string;
}

export function listSubscriptions(db: DB, nowMs = Date.now()): SubscriptionView[] {
  return (db.prepare('SELECT * FROM event_subscriptions ORDER BY created_at DESC').all() as SubRow[]).map((s) => {
    const p = getPrincipal(db, s.principal_id);
    const v = s.via_principal_id ? getPrincipal(db, s.via_principal_id) : undefined;
    const h = holder(db, s);
    return {
      id: s.id,
      name: s.name,
      args: JSON.parse(s.args) as Record<string, unknown>,
      connection: p && !p.removed_at ? p.name : null,
      via: v && v.id !== s.principal_id ? v.name : null,
      active: Date.parse(s.refresh_before) > nowMs && !!h && !inactive(h) && liveScopes(db, s.family_id) !== null,
      refresh_before: s.refresh_before,
      verified_at: s.verified_at,
      last_sent_at: s.last_sent_at,
      last_status: s.last_status,
      created_at: s.created_at,
    };
  });
}

/** Subscriptions lapsed a week ago go (their deliveries called off), and verifications past their day (CQ384-3). */
export function pruneSubscriptions(db: DB, nowMs = Date.now()): number {
  const old = db.prepare('SELECT id FROM event_subscriptions WHERE refresh_before < ?').all(new Date(nowMs - 7 * 86400_000).toISOString()) as { id: string }[];
  for (const { id } of old) dropSubscription(db, id, 'The subscription lapsed.');
  db.prepare('DELETE FROM event_verifications WHERE verified_at < ?').run(new Date(nowMs - EVENT_LIMITS.verifiedForMs).toISOString());
  return old.length;
}

// ---------------------------------------------------------------------------------------------------------------
// Delivery: the mcp-events wake route

function liveKeys(s: SubRow, sealKey: Buffer, nowMs: number): Buffer[] {
  const keys = [secretKey(unseal(s.secret_sealed, sealKey, AAD_SECRET))!];
  if (s.prev_secret_sealed && s.prev_until && Date.parse(s.prev_until) > nowMs) {
    const prev = secretKey(unseal(s.prev_secret_sealed, sealKey, AAD_SECRET));
    if (prev) keys.push(prev);
  }
  return keys;
}

/** Why the subscription may not be sent this event now (null: it may). */
function refuseSub(db: DB, s: SubRow | undefined, wake: Wake, nowMs: number): string | null {
  if (!s) return 'The subscription was removed.';
  if (wake.event?.generation && wake.event.generation !== s.created_at) return 'The subscription was made again since this event.';
  if (Date.parse(s.refresh_before) <= nowMs) return 'The subscription lapsed (not renewed in time).';
  const h = holder(db, s);
  if (!h || inactive(h)) return 'Its connection is disabled or was removed.';
  const scopes = liveScopes(db, s.family_id);
  if (!scopes) return 'The sign-in it was made with was revoked or ended.';
  const def = EVENTS.find((d) => d.name === s.name);
  if (!def || !mayUse(h, def, scopes)) return 'This connection may no longer have this event.';
  if (wake.principal_id !== s.principal_id) return 'The subscription belongs to another connection.';
  return null;
}

/** The watched questions the holder may know of now (none for a bot or a limited app: watches.ts listWatches). */
function liveWatchIds(db: DB, h: Principal): Set<string> {
  // As listWatches decides it (none for a bot, a limited app, or one inactive), with ids only (CQ386-2).
  if (limitedOrBot(h) || inactive(h)) return new Set();
  return new Set((db.prepare('SELECT id FROM watches WHERE active = 1').all() as { id: string }[]).map((w) => w.id));
}

/** Records among `ids` the holder may read now, in their order (and, for watch hits, not rejected: as listWatches). */
function readableIds(db: DB, h: Principal, ids: unknown, opts: { notRejected?: boolean } = {}): string[] {
  const list = Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : [];
  if (!list.length) return [];
  const cond = readableSql(h);
  const ok = new Set(
    (
      db
        .prepare(
          `SELECT r.id FROM records r WHERE r.id IN (SELECT value FROM json_each(?)) AND r.lifecycle_state NOT IN ('deleted', 'deletion_pending')${opts.notRejected ? " AND r.review_state <> 'rejected'" : ''} AND ${cond.sql}`,
        )
        .all(JSON.stringify(list), ...cond.args) as { id: string }[]
    ).map((r) => r.id),
  );
  return list.filter((x) => ok.has(x));
}

/** A project's brief as one holder reads it, with its version: the record, its text's revision, and whether it waits. */
interface SeenBrief {
  project: string;
  brief_record_id: string;
  pending: boolean;
  version: string;
}

/**
 * The brief the holder reads now for each project (every project, read in pages: QC390-8; or only those named): the
 * newest of the waiting and the current one that it may read (readableSql leaves a held one out for bots unless the
 * owner lets them read the newest: agents.ts). Its version moves with an edit and with acceptance too (QC390-7).
 */
function briefsSeen(db: DB, h: Principal, projects: string[] | null): Map<string, SeenBrief> {
  type Row = { project_folded: string; project: string; brief_record_id: string; pending_record_id: string | null };
  const rows: Row[] = projects
    ? (db.prepare('SELECT project_folded, project, brief_record_id, pending_record_id FROM briefs WHERE project_folded IN (SELECT value FROM json_each(?))').all(JSON.stringify(projects)) as Row[])
    : [];
  if (!projects) {
    const page = db.prepare('SELECT project_folded, project, brief_record_id, pending_record_id FROM briefs WHERE project_folded > ? ORDER BY project_folded LIMIT 500');
    for (let after = ''; ; ) {
      const got = page.all(after) as Row[];
      rows.push(...got);
      if (got.length < 500) break;
      after = got.at(-1)!.project_folded;
    }
  }
  const cond = readableSql(h);
  const read = db.prepare(
    `SELECT r.id, r.current_revision_id AS rev FROM records r WHERE r.id IN (SELECT value FROM json_each(?)) AND r.lifecycle_state = 'active' AND r.review_state <> 'rejected' AND ${cond.sql}`,
  );
  const ok = new Map<string, string>();
  for (let i = 0; i < rows.length; i += 250) {
    const ids = rows.slice(i, i + 250).flatMap((r) => [r.pending_record_id, r.brief_record_id]).filter((x): x is string => !!x);
    for (const r of read.all(JSON.stringify(ids), ...cond.args) as { id: string; rev: string | null }[]) ok.set(r.id, r.rev ?? '');
  }
  const out = new Map<string, SeenBrief>();
  for (const r of rows) {
    const id = r.pending_record_id && ok.has(r.pending_record_id) ? r.pending_record_id : ok.has(r.brief_record_id) ? r.brief_record_id : null;
    if (!id) continue;
    const pending = id === r.pending_record_id;
    out.set(r.project_folded, { project: r.project, brief_record_id: id, pending, version: `${id}:${ok.get(id)}:${pending ? 'p' : 'c'}` });
  }
  return out;
}

/** What brief.changed sends for one project: its brief as the holder reads it now (never a field from before). */
const briefPayload = (b: SeenBrief) => ({ project: b.project, brief_record_id: b.brief_record_id, pending: b.pending });

/**
 * What an event says, worked out again as the holder may read now (QC384-1): records it may no longer read dropped,
 * commitments re-read, work counts taken afresh. Null when nothing is left to send.
 */
function currentData(db: DB, s: SubRow, h: Principal, data: Record<string, unknown>, playbooksDir: string | null): Record<string, unknown> | null {
  switch (s.name) {
    case 'work.pending':
    case 'schedule.fired': {
      if (!playbooksDir) return data;
      const p = pendingFor(db, playbooksDir, h.id);
      const args = JSON.parse(s.args) as { task?: string };
      const byTask = Object.fromEntries(Object.entries(p?.by_task ?? {}).filter(([t]) => !args.task || t === args.task));
      const pending = Object.values(byTask).reduce((a, n) => a + n, 0);
      if (s.name === 'work.pending' && !pending) return null;
      return { ...data, pending, by_task: byTask };
    }
    case 'handoff.ready': {
      // Still open, and still for it.
      const list = (Array.isArray(data.handoffs) ? (data.handoffs as { handoff_id: string; from: string }[]) : []).filter(
        (x) => !!db.prepare("SELECT 1 FROM handoffs WHERE id = ? AND to_principal_id = ? AND status = 'open'").get(x.handoff_id, h.id),
      );
      return list.length ? { handoffs: list } : null;
    }
    case 'brief.changed': {
      // Only the projects it names, each still at the version it was sent for, as the holder reads it now (QC390-7, 8).
      // One that has moved on since is left out: the next check sends its newer version, with its own checkpoint, so it
      // is never sent twice under two event ids (QC391-4).
      const versions = data.versions && typeof data.versions === 'object' ? (data.versions as Record<string, string>) : {};
      const named = Object.keys(versions);
      const seen = briefsSeen(db, h, named);
      const briefs = named.flatMap((k) => (seen.get(k)?.version === versions[k] ? [briefPayload(seen.get(k)!)] : []));
      return briefs.length ? { briefs } : null;
    }
    case 'records.new': {
      const ids = readableIds(db, h, data.all ?? data.record_ids);
      return ids.length ? { count: ids.length, record_ids: ids.slice(-EVENT_LIMITS.idsMax) } : null;
    }
    case 'watch.hit': {
      const live = liveWatchIds(db, h);
      const watches = (Array.isArray(data.watches) ? (data.watches as { watch_id: string; record_ids: string[]; all?: string[] }[]) : [])
        .filter((w) => live.has(w.watch_id))
        .map((w) => {
          const ids = readableIds(db, h, w.all ?? w.record_ids, { notRejected: true });
          return { watch_id: w.watch_id, new_hits: ids.length, record_ids: ids.slice(0, EVENT_LIMITS.idsMax) };
        })
        .filter((w) => w.new_hits > 0);
      return watches.length ? { watches } : null;
    }
    case 'commitment.due': {
      const wanted = new Map((Array.isArray(data.due) ? (data.due as { commitment_id: string; due_date: string }[]) : []).map((c) => [c.commitment_id, c.due_date]));
      if (!wanted.size) return null;
      // Exactly those it names, each still open, still due then and readable (QC385-5).
      const due = listCommitments(db, { kind: 'commitment', status: 'open', ids: [...wanted.keys()], limit: 500 }, h)
        .filter((c) => wanted.get(c.id) === c.due_date)
        .map((c) => ({ commitment_id: c.id, due_date: c.due_date, source_record_id: c.source_record_id }));
      return due.length ? { due } : null;
    }
    default:
      return null;
  }
}

let routePlaybooksDir: string | null = null;

async function sendTo(db: DB, s: SubRow, h: Principal, wake: Wake, sealKey: Buffer, poster: Poster): Promise<WakeOutcome> {
  const data = currentData(db, s, h, wake.event?.data ?? {}, routePlaybooksDir);
  if (!data) return { outcome: 'cancelled', status: 'not sent', error: 'Nothing in this event may be shown to it now.', retry: false };
  const url = unseal(s.url_sealed, sealKey, AAD_URL);
  const body = JSON.stringify({ eventId: wake.id, name: s.name, timestamp: wake.at, data, cursor: null });
  if (Buffer.byteLength(body) > EVENT_LIMITS.bodyMax) return { outcome: 'failed', status: 'too large', error: 'The event was too large to send.', retry: false };
  // Signed afresh on every attempt (a new timestamp), with every secret still in force.
  const ts = Math.floor(Date.now() / 1000);
  const headers = { 'content-type': 'application/json', 'user-agent': 'TensorBank-Events/1', 'webhook-id': wake.id, 'webhook-timestamp': String(ts), 'webhook-signature': signatures(wake.id, ts, body, liveKeys(s, sealKey, Date.now())), 'x-mcp-subscription-id': s.id };
  let out: WakeOutcome;
  try {
    out = httpOutcome((await poster(url, { headers, body, timeoutMs: 10_000 })).status);
  } catch (err) {
    out = unreachable(err, url);
  }
  db.prepare('UPDATE event_subscriptions SET last_sent_at = ?, last_status = ? WHERE id = ?').run(nowIso(), out.status, s.id);
  return out;
}

let registered = false;

/**
 * The mcp-events wake route: one delivery per subscription (ref). A schedule waking through it makes one delivery per
 * schedule.fired subscription of the connection (scheduler.ts, with eventTargets), each claimed, checked and retried on
 * its own (QC384-3, -6, -7).
 */
export function registerEventRoute(opts: { playbooksDir?: string } = {}): void {
  if (opts.playbooksDir) routePlaybooksDir = opts.playbooksDir;
  if (registered) return;
  registered = true;
  registerWakeRoute({
    kind: 'mcp-events',
    label: 'MCP Events (ChatGPT Work chats and dots)',
    // Proven against a stand-in receiver in the tests (Standard Webhooks signing, the challenge); not yet against ChatGPT.
    qualification: 'contract-tested',
    refuse(db, wake, ref) {
      if (!ref) return 'An MCP event goes to one subscription.';
      return refuseSub(db, db.prepare('SELECT * FROM event_subscriptions WHERE id = ?').get(ref) as SubRow | undefined, wake, Date.now());
    },
    async send(db, wake, ref, ctx) {
      const s = ref ? (db.prepare('SELECT * FROM event_subscriptions WHERE id = ?').get(ref) as SubRow | undefined) : undefined;
      const why = refuseSub(db, s, wake, Date.now());
      if (why || !s) return { outcome: 'cancelled', status: 'not sent', error: why ?? 'No subscription.', retry: false };
      return sendTo(db, s, holder(db, s)!, wake, ctx.sealKey(), ctx.poster);
    },
  });
}

/** A schedule's wake through MCP Events: the connection's live schedule.fired subscriptions it goes to. */
export function eventTargets(db: DB, principalId: string, scheduleId: string): { ref: string; generation: string }[] {
  const now = Date.now();
  return (db.prepare("SELECT * FROM event_subscriptions WHERE principal_id = ? AND name = 'schedule.fired'").all(principalId) as SubRow[])
    .filter((s) => {
      const a = JSON.parse(s.args) as { schedule_id?: string };
      return (!a.schedule_id || a.schedule_id === scheduleId) && !refuseSub(db, s, { id: '', principal_id: principalId, connection: '', reason: 'schedule', schedule_id: scheduleId, run_id: null, pending: 0, by_task: {}, at: '' }, now);
    })
    .map((s) => ({ ref: s.id, generation: s.created_at }));
}

// ---------------------------------------------------------------------------------------------------------------
// Sources: what fires, checked each minute

interface SubState {
  since?: string;
  since_rid?: number | null;
  last_pending?: number | null;
  sent_due?: string[];
  /** brief.changed: the brief it read last, by project. */
  sent_briefs?: Record<string, string>;
}

function sentThisHour(db: DB, subId: string, nowMs: number): number {
  return (db.prepare("SELECT COUNT(DISTINCT wake_id) AS n FROM wake_deliveries WHERE route = 'mcp-events' AND route_ref = ? AND at > ?").get(subId, new Date(nowMs - 3600_000).toISOString()) as { n: number }).n;
}

/** The event a subscription is due now, if any, and its new state. */
function evaluate(db: DB, s: SubRow, h: Principal, playbooksDir: string, nowMs: number): { data: Record<string, unknown> | null; state: SubState } {
  const st = JSON.parse(s.state || '{}') as SubState;
  const args = JSON.parse(s.args) as Record<string, unknown>;
  const recent = s.last_sent_at !== null && nowMs - Date.parse(s.last_sent_at) < EVENT_LIMITS.minIntervalMs;
  const at = new Date(nowMs).toISOString();
  switch (s.name) {
    case 'work.pending': {
      const p = pendingFor(db, playbooksDir, h.id);
      const byTask = Object.fromEntries(Object.entries(p?.by_task ?? {}).filter(([t]) => !args.task || t === args.task));
      const pending = Object.values(byTask).reduce((a, n) => a + n, 0);
      const grew = pending > 0 && (st.last_pending === null || st.last_pending === undefined || pending > st.last_pending);
      // Held back by the interval: the count it grew from is kept, so it is sent once the interval has passed.
      if (!grew || recent) return { data: null, state: { ...st, last_pending: recent && grew ? (st.last_pending ?? 0) : pending } };
      return { data: { connection: p?.name ?? h.name, pending, by_task: byTask }, state: { ...st, last_pending: pending } };
    }
    case 'watch.hit': {
      if (recent) return { data: null, state: st };
      // Hits read in pages from a (found_at, rowid) checkpoint, which moves only past the hits this event counts: a
      // page that fills up leaves the rest for the next event, none passed over (QC385-6).
      const since = st.since ?? s.created_at;
      const rid = st.since_rid ?? null;
      const live = liveWatchIds(db, h);
      const cond = readableSql(h);
      const rows = (
        db
          .prepare(
            `SELECT h.watch_id, h.record_id, h.found_at, h.rowid AS rid FROM watch_hits h JOIN records r ON r.id = h.record_id
              WHERE (h.found_at > ? OR (h.found_at = ? AND ? IS NOT NULL AND h.rowid > ?)) AND (? IS NULL OR h.watch_id = ?)
                AND r.lifecycle_state NOT IN ('deleted', 'deletion_pending') AND r.review_state <> 'rejected' AND ${cond.sql}
              ORDER BY h.found_at, h.rowid LIMIT 1000`,
          )
          .all(since, since, rid, rid, args.watch_id ?? null, args.watch_id ?? null, ...cond.args) as { watch_id: string; record_id: string; found_at: string; rid: number }[]
      ).filter((x) => live.has(x.watch_id));
      if (!rows.length) return { data: null, state: st };
      const by = new Map<string, string[]>();
      for (const x of rows) by.set(x.watch_id, [...(by.get(x.watch_id) ?? []), x.record_id]);
      const last = rows.at(-1)!;
      return {
        data: { watches: [...by].map(([watch_id, all]) => ({ watch_id, new_hits: all.length, record_ids: all.slice(0, EVENT_LIMITS.idsMax), all })) },
        state: { ...st, since: last.found_at, since_rid: last.rid },
      };
    }
    case 'commitment.due': {
      if (recent) return { data: null, state: st };
      const days = typeof args.days_ahead === 'number' ? args.days_ahead : 1;
      const sent = new Set(st.sent_due ?? []);
      // Paged past the ones already sent, so later due items are reached (QC384-12).
      const due: { id: string; due_date: string | null; source_record_id: string }[] = [];
      // The unsent ones are found by reading on until there are enough (or none are left), however many sent ones come
      // first; a marker is kept while its own commitment is still open and due on that date, checked by its id, never
      // because it happened to be on a page (QC387-3).
      for (let offset = 0; due.length < EVENT_LIMITS.idsMax && offset < 100_000; offset += 200) {
        const page = listCommitments(db, { kind: 'commitment', status: 'open', dueWithinDays: days, limit: 200, offset }, h);
        for (const c of page) if (c.due_date && !sent.has(`${c.id}:${c.due_date}`) && due.length < EVENT_LIMITS.idsMax) due.push(c);
        if (page.length < 200) break;
      }
      const ids = [...new Set([...sent].map((k) => k.slice(0, k.lastIndexOf(':'))))];
      const still = new Set<string>();
      for (let i = 0; i < ids.length; i += 500) {
        for (const c of listCommitments(db, { kind: 'commitment', status: 'open', dueWithinDays: days, ids: ids.slice(i, i + 500), limit: 500 }, h)) {
          if (c.due_date) still.add(`${c.id}:${c.due_date}`);
        }
      }
      const live = [...sent].filter((k) => still.has(k));
      if (!due.length) return { data: null, state: { ...st, sent_due: live } };
      const keep = [...live, ...due.map((c) => `${c.id}:${c.due_date}`)];
      return { data: { due: due.map((c) => ({ commitment_id: c.id, due_date: c.due_date, source_record_id: c.source_record_id })) }, state: { ...st, sent_due: keep } };
    }
    case 'handoff.ready': {
      // Each handoff once, from a (created_at, rowid) checkpoint; not held back by the interval (a handoff is waited on),
      // only by the hourly cap.
      const since = st.since ?? s.created_at;
      const rid = st.since_rid ?? null;
      const rows = db
        .prepare(
          `SELECT id, from_principal_id, created_at, rowid AS rid FROM handoffs WHERE to_principal_id = ? AND status = 'open'
             AND (created_at > ? OR (created_at = ? AND ? IS NOT NULL AND rowid > ?)) ORDER BY created_at, rowid LIMIT ?`,
        )
        .all(h.id, since, since, rid, rid, EVENT_LIMITS.idsMax) as { id: string; from_principal_id: string | null; created_at: string; rid: number }[];
      if (!rows.length) return { data: null, state: st };
      const last = rows.at(-1)!;
      const from = (pid: string | null) => (pid ? (getPrincipal(db, pid)?.name ?? 'a removed connection') : 'the owner');
      return { data: { handoffs: rows.map((r) => ({ handoff_id: r.id, from: from(r.from_principal_id) })) }, state: { ...st, since: last.created_at, since_rid: last.rid } };
    }
    case 'brief.changed': {
      if (recent) return { data: null, state: st };
      // What it read last, by project, as a version (record, revision, waiting or not), from when it subscribed
      // (subscribe takes the first: QC390-6). A project whose brief it reads is now another version is sent; projects it
      // may no longer read are forgotten.
      const seen = briefsSeen(db, h, typeof args.project === 'string' ? [foldCase(args.project)] : null);
      // A subscription from before subscribe took the first (none were made then, but just in case): it is taken now.
      if (!st.sent_briefs) return { data: null, state: { ...st, sent_briefs: Object.fromEntries([...seen].map(([k, v]) => [k, v.version])) } };
      const was = st.sent_briefs;
      const changed = [...seen].filter(([k, v]) => was[k] !== v.version).slice(0, EVENT_LIMITS.idsMax);
      // Those not sent this time (over the cap) stay as they were, to be sent next.
      const sending = new Set(changed.map(([k]) => k));
      const sentBriefs = Object.fromEntries([...seen].flatMap(([k, v]) => (sending.has(k) ? [[k, v.version]] : k in was ? [[k, was[k]!]] : [])));
      if (!changed.length) return { data: null, state: { ...st, sent_briefs: sentBriefs } };
      // The versions it was decided for go with the delivery (never sent: `versions`), so a retry sends only those still
      // current (QC391-4).
      return { data: { briefs: changed.map(([, v]) => briefPayload(v)), versions: Object.fromEntries(changed.map(([k, v]) => [k, v.version])) }, state: { ...st, sent_briefs: sentBriefs } };
    }
    case 'records.new': {
      if (recent) return { data: null, state: st };
      const since = st.since ?? s.created_at;
      const rid = st.since_rid ?? null;
      const cond = readableSql(h);
      // Not what the subscriber (or the connection it came through) saved: its own writes don't wake it (loop guard).
      // A checkpoint of time and row, so records sharing a time across two pages are never passed over (QC384-13).
      const self = [s.principal_id, s.via_principal_id ?? s.principal_id];
      const project = (args.project as string | undefined) ?? null;
      const type = (args.type as string | undefined) ?? null;
      const rows = db
        .prepare(
          `SELECT r.id, r.created_at, r.rowid AS rid FROM records r WHERE r.kind = 'source' AND r.lifecycle_state = 'active' AND r.is_fixture = 0
             AND (r.created_at > ? OR (r.created_at = ? AND ? IS NOT NULL AND r.rowid > ?))
             AND COALESCE(r.origin_principal_id, '') NOT IN (?, ?) AND (? IS NULL OR r.project = ?) AND (? IS NULL OR r.type = ?) AND ${cond.sql}
           ORDER BY r.created_at, r.rowid LIMIT 500`,
        )
        .all(since, since, rid, rid, self[0], self[1], project, project, type, type, ...cond.args) as { id: string; created_at: string; rid: number }[];
      if (!rows.length) return { data: null, state: st };
      const last = rows.at(-1)!;
      // Every id kept with the delivery (never sent: `all`), so the count can be worked out again before each attempt.
      return { data: { count: rows.length, record_ids: rows.slice(-EVENT_LIMITS.idsMax).map((r) => r.id), all: rows.map((r) => r.id) }, state: { ...st, since: last.created_at, since_rid: last.rid } };
    }
    default:
      return { data: null, state: st };
  }
}

let checking = false;

/**
 * Each minute: every live subscription whose event happened is sent it. Each is claimed first (none is evaluated
 * twice at once), and its new checkpoint and the event's delivery are recorded in one transaction before the event is
 * sent, so an interruption never loses an event (QC384-11).
 */
export async function checkEvents(db: DB, ctx: EventsContext & { playbooksDir: string }): Promise<number> {
  if (checking) return 0;
  checking = true;
  routePlaybooksDir = ctx.playbooksDir;
  let sent = 0;
  try {
    const nowMs = ctx.nowMs ?? Date.now();
    const now = new Date(nowMs).toISOString();
    const subs = db.prepare("SELECT id FROM event_subscriptions WHERE name <> 'schedule.fired' AND refresh_before > ? AND (lease_until IS NULL OR lease_until <= ?)").all(now, now) as { id: string }[];
    for (const { id } of subs) {
      const prepared = db
        .transaction(() => {
          const s = db.prepare('SELECT * FROM event_subscriptions WHERE id = ? AND (lease_until IS NULL OR lease_until <= ?)').get(id, now) as SubRow | undefined;
          if (!s) return null;
          const h = holder(db, s);
          const fakeWake = { id: '', principal_id: s.principal_id, connection: '', reason: 'event' as const, schedule_id: null, run_id: null, pending: 0, by_task: {}, at: now };
          if (!h || refuseSub(db, s, fakeWake, nowMs) || sentThisHour(db, id, nowMs) >= EVENT_LIMITS.perHour) return null;
          const { data, state } = evaluate(db, s, h, ctx.playbooksDir, nowMs);
          db.prepare('UPDATE event_subscriptions SET state = ? WHERE id = ?').run(JSON.stringify(state), id);
          if (!data) return null;
          const counts = s.name === 'work.pending' ? { pending: Number(data.pending ?? 0), by_task: (data.by_task ?? {}) as Record<string, number> } : { pending: 0, by_task: {} };
          const wake = newWake({ principal_id: s.principal_id, connection: h.name, reason: 'event', schedule_id: null, run_id: null, ...counts, at: now, event: { name: s.name, data, generation: s.created_at } });
          db.prepare('UPDATE event_subscriptions SET last_sent_at = ? WHERE id = ?').run(now, id);
          const p = prepareDelivery(db, wake, { route: 'mcp-events', ref: id }, nowMs);
          return p.id ? { rowId: p.id, wake } : null;
        })
        .immediate();
      if (!prepared) continue;
      // Timed from when this one is actually sent, not when the check began (its claim is renewed then: QC385-7).
      await sendPrepared(db, prepared.rowId, prepared.wake, { route: 'mcp-events', ref: id }, { sealKey: ctx.sealKey, poster: ctx.poster, nowMs: ctx.nowMs ?? Date.now() });
      sent++;
    }
  } finally {
    checking = false;
  }
  return sent;
}
