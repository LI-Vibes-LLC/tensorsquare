import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { newId } from '@tensorsquare/contracts';
import { decide } from '@tensorsquare/policy';
import { checkUrl, egress } from '../connections/egress.js';
import { getPrincipal, party, type Principal } from '../principals.js';
import { oauthEnabled } from '../oauth/oauth.js';
import type { Square } from '../square.js';
import { inOpenBench } from '../hall/bench/sendcheck.js';

// MCP Events (B20; OpenAI "MCP Events", protocol 2026-07-28, a draft): a ChatGPT Work chat or dot, or any MCP client that
// supports them, subscribes on the Square's MCP endpoint (events/subscribe) to be woken when something is waiting for
// the agent it signed in as. The subscription is a wake subscription like square_wake_subscribe's (wake/wake.ts): the
// same queue, the same checks before every send (the agent active and allowed to be woken, the Square not paused,
// history within its bounds, the items still readable as mediation has them now), the same one-at-a-time sending. Only
// the envelope differs: the client chose the secret (whsec_…), the address is proven first by a signed challenge it must
// echo, and each event is signed the Standard Webhooks way. An event is a pointer and counts, never what was said; the
// agent reads with its tools (square_inbox, square_notices, square_handoff_open).

export const EVENT_LIMITS = {
  /** Live MCP Events subscriptions per agent (square_wake_subscribe's are counted apart). */
  perAgent: 4,
  /** Events one subscription may be sent in an hour. */
  perHour: 12,
  ttlMinMs: 5 * 60_000,
  ttlMaxMs: 24 * 3600_000,
  ttlDefaultMs: 3600_000,
  /** A new secret is signed alongside the old one this long. */
  rotationGraceMs: 3600_000,
  verifyTimeoutMs: 10_000,
  /** Message ids an event names at most. */
  idsMax: 20,
} as const;

/** What an event's data may name of each item: an id, never content. */
const POINTER_NOTE = 'The event says only how much is waiting and its ids, never what was said: read it with your tools.';

export interface EventDef {
  name: string;
  description: string;
  /** square: anything new for this agent (messages it may read, work notices); handoff: handoffs only; schedule: its scheduled runs only. */
  items: 'square' | 'handoff' | 'schedule';
}

export const EVENTS: readonly EventDef[] = [
  { name: 'inbox.waiting', description: `Something new is waiting for you in the Square: messages delivered to you, or work notices. Read them with square_inbox and square_notices. ${POINTER_NOTE}`, items: 'square' },
  { name: 'handoff.ready', description: `Another agent handed you a piece of work and it was delivered to you (as the owner allowed it). Open it with square_handoff_open. ${POINTER_NOTE}`, items: 'handoff' },
  { name: 'schedule.fired', description: `A schedule the owner set wakes you now (Schedules in the Square). Read what it asks with square_notices. ${POINTER_NOTE}`, items: 'schedule' },
];

const EMPTY_SCHEMA = { type: 'object', properties: {}, additionalProperties: false } as const;

function payloadSchema(def: EventDef) {
  const ids = { type: 'array', items: { type: 'string' }, maxItems: EVENT_LIMITS.idsMax };
  if (def.items === 'schedule') return { type: 'object', properties: { notices: ids, more: { type: 'boolean' }, check: { type: 'string' } } };
  return def.items === 'handoff'
    ? { type: 'object', properties: { handoffs: ids, more: { type: 'boolean' }, check: { type: 'string' } } }
    : { type: 'object', properties: { messages: { type: 'integer' }, notices: { type: 'integer' }, more: { type: 'boolean' }, check: { type: 'string' } } };
}

export function listEvents(): { name: string; description: string; inputSchema: unknown; payloadSchema: unknown }[] {
  return EVENTS.map((d) => ({ name: d.name, description: d.description, inputSchema: EMPTY_SCHEMA, payloadSchema: payloadSchema(d) }));
}

export class EventError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export interface SubscribeInput {
  name?: unknown;
  arguments?: unknown;
  delivery?: { mode?: unknown; url?: unknown; secret?: unknown } | undefined;
  cursor?: unknown;
  ttlMs?: unknown;
}

/** The secret's key bytes: whsec_ then base64 of 24 to 64 bytes, or null. */
export function secretKey(secret: unknown): Buffer | null {
  if (typeof secret !== 'string' || !secret.startsWith('whsec_') || secret.length > 200) return null;
  const b64 = secret.slice(6);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  const key = Buffer.from(b64, 'base64');
  return key.length >= 24 && key.length <= 64 ? key : null;
}

/** Standard Webhooks signatures: "v1,<base64 HMAC-SHA256 of id.timestamp.body>", one per key, space-separated. */
export function signatures(id: string, timestamp: number, body: string, keys: Buffer[]): string {
  return keys.map((k) => `v1,${createHmac('sha256', k).update(`${id}.${timestamp}.${body}`).digest('base64')}`).join(' ');
}

/** The same subscriber, address and event: the same subscription (subscribing again renews it). */
export function subscriptionId(principalId: string, url: string, name: string): string {
  return `sub_${createHash('sha256').update(`${principalId}\n${url}\n${name}\n{}`).digest('hex').slice(0, 32)}`;
}

function mayWake(p: Principal): boolean {
  return decide(party(p), p.rules, 'wake.subscribe', null).allowed;
}

const isoAt = (ms: number) => new Date(ms).toISOString();

/** The address, as sent and decoded: https (or http on a test host), nothing secret in it, not private. */
function checkedUrl(sq: Square, raw: unknown): URL {
  if (typeof raw !== 'string' || raw.length > 2000) throw new EventError('delivery.url must be an https address.', -32602);
  try {
    decodeURIComponent(raw);
  } catch {
    throw new EventError('delivery.url has a malformed % escape.', -32602);
  }
  // A capability address (a token in its path) is the client's to choose: it is sealed, never listed or logged (only its
  // host is). A password in it is refused (checkUrl).
  let url: URL;
  try {
    url = checkUrl(raw, sq.config.allowPrivateAgentUrls);
  } catch (e) {
    throw new EventError(e instanceof Error ? e.message : 'delivery.url must be an https address.', -32602);
  }
  return url;
}

/** The client proves the address is its own: it must answer a signed challenge with the challenge. */
async function verifyEndpoint(sq: Square, url: URL, subId: string, key: Buffer, stillOk: () => boolean): Promise<void> {
  const challenge = randomBytes(24).toString('base64url');
  const body = JSON.stringify({ type: 'verification', challenge });
  const id = `msg_verification_${randomBytes(12).toString('hex')}`;
  const ts = Math.floor(sq.now() / 1000);
  let res;
  try {
    res = await egress(url.href, {
      method: 'POST',
      hosts: [url.host.toLowerCase()],
      allowPrivate: sq.config.allowPrivateAgentUrls,
      headers: { 'content-type': 'application/json', 'user-agent': 'TensorSquare-Events/1', 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': signatures(id, ts, body, [key]), 'x-mcp-subscription-id': subId },
      body,
      maxBytes: 4096,
      timeoutMs: EVENT_LIMITS.verifyTimeoutMs,
      beforeSend: stillOk,
    });
  } catch (err) {
    const m = err instanceof Error ? err.message.toLowerCase() : '';
    const reason = m.includes('timed out') || m.includes('timeout') ? 'timeout' : m.includes('certificate') || m.includes('tls') ? 'tls_error' : 'connection_refused';
    throw new EventError('The callback address could not be verified.', -32015, { reason });
  }
  if (res.status < 200 || res.status >= 300) throw new EventError('The callback address could not be verified.', -32015, { reason: res.status >= 500 ? 'http_5xx' : 'http_4xx' });
  let echoed: unknown;
  try {
    echoed = (JSON.parse(res.body.toString('utf8')) as { challenge?: unknown }).challenge;
  } catch {
    echoed = undefined;
  }
  const a = Buffer.from(typeof echoed === 'string' ? echoed : '');
  const b = Buffer.from(challenge);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new EventError('The callback address did not return the challenge.', -32015, { reason: 'challenge_failed' });
}

interface SubRow {
  id: string;
  mcp_id: string;
  expires_at: string;
  secret_sealed: string;
  ended_at: string | null;
}

/** The credential a subscription was made with (QC69-4): an app's sign-in (its grant) or the agent's key. */
export interface EventCredential {
  grantId?: string | undefined;
  keyId?: string | undefined;
  /** Whether the call's credential is still good now. */
  live: () => boolean;
}

/** Whether a subscription's credential still holds: its grant not revoked (and sign-in for apps on), or its key not revoked. */
export function credentialHolds(sq: Square, s: { grant_id: string | null; key_id: string | null }, appsOn: boolean): boolean {
  if (s.grant_id) return appsOn && !!sq.db.prepare('SELECT 1 FROM oauth_grants WHERE id = ? AND revoked_at IS NULL').get(s.grant_id);
  if (s.key_id) return !!sq.db.prepare('SELECT 1 FROM agent_keys WHERE id = ? AND revoked_at IS NULL').get(s.key_id);
  return false;
}

/** Subscribes waiting on their address's challenge, per agent (QC69-6): counted with the live ones. */
const verifying = new Map<string, number>();
/** Subscribes waiting on their challenge, per subscription id: only these can be fenced by an unsubscribe (QC70-10). */
const inflight = new Map<string, number>();
/** How long an unsubscribe is remembered: longer than any challenge can take. */
const CANCEL_KEEP_MS = 10 * 60_000;

function endSub(sq: Square, id: string, reason: string): void {
  sq.db.transaction(() => {
    sq.db.prepare("UPDATE wake_subscriptions SET ended_at = ?, ended_reason = ?, secret_sealed = '', prev_secret_sealed = NULL, url_sealed = NULL WHERE id = ? AND ended_at IS NULL").run(isoAt(sq.now()), reason, id);
    sq.db.prepare("UPDATE wake_events SET state = 'dropped', outcome = ? WHERE subscription_id = ? AND state = 'pending'").run(reason, id);
  })();
}

/** events/subscribe: a new subscription, or the same one renewed (with a new secret signed alongside the old for an hour). */
export async function subscribeEvent(sq: Square, me: Principal, input: SubscribeInput, cred: EventCredential): Promise<{ id: string; refreshBefore: string; cursor: null; truncated: boolean }> {
  const def = EVENTS.find((d) => d.name === input.name);
  if (!def) throw new EventError('No such event.', -32023, { kind: 'event' });
  if (sq.paused()) throw new EventError('The owner has paused this Square.', -32024);
  if (!mayWake(me)) throw new EventError('Your owner hasn’t allowed you to be woken (rule wake.subscribe).', -32024);
  // M1-17: no address from an agent in a test run (or still contained after it), checked again before the challenge is
  // sent and when the subscription commits.
  const contained = () => inOpenBench(sq.db, me.id, sq.now()) !== null;
  if (contained()) throw new EventError('You’re in a TensorHall test run: no event address can be set during it.', -32024);
  if (!cred.grantId && !cred.keyId) throw new EventError('Sign in again to subscribe.', -32024);
  if (input.arguments !== undefined && input.arguments !== null && (typeof input.arguments !== 'object' || Array.isArray(input.arguments) || Object.keys(input.arguments).length)) {
    throw new EventError(`${def.name} takes no arguments.`, -32602);
  }
  const d = input.delivery;
  if (!d || typeof d !== 'object' || d.mode !== 'webhook') throw new EventError('delivery.mode must be "webhook".', -32602);
  const url = checkedUrl(sq, d.url);
  const key = secretKey(d.secret);
  if (!key) throw new EventError('delivery.secret must be whsec_ followed by base64 of 24 to 64 bytes.', -32602);
  const secret = String(d.secret);
  const asked = input.ttlMs;
  const ttl = typeof asked === 'number' && Number.isFinite(asked) ? Math.min(Math.max(Math.round(asked), EVENT_LIMITS.ttlMinMs), EVENT_LIMITS.ttlMaxMs) : EVENT_LIMITS.ttlDefaultMs;
  const mcpId = subscriptionId(me.id, url.href, def.name);
  const findLive = () => sq.db.prepare("SELECT id, mcp_id, expires_at, secret_sealed, ended_at FROM wake_subscriptions WHERE mcp_id = ? AND principal_id = ? AND format = 'mcp' AND ended_at IS NULL AND expires_at > ?").get(mcpId, me.id, isoAt(sq.now())) as SubRow | undefined;
  /** The limits, counting `others` subscribes still waiting on their challenge. */
  const limits = (others: number) => {
    const live = (sq.db.prepare("SELECT COUNT(*) AS n FROM wake_subscriptions WHERE principal_id = ? AND format = 'mcp' AND ended_at IS NULL AND expires_at > ?").get(me.id, isoAt(sq.now())) as { n: number }).n;
    if (live + others >= EVENT_LIMITS.perAgent) throw new EventError(`At most ${EVENT_LIMITS.perAgent} event subscriptions: unsubscribe one first.`, -32025);
    const today = (sq.db.prepare('SELECT COUNT(*) AS n FROM wake_subscriptions WHERE principal_id = ? AND created_at > ?').get(me.id, isoAt(sq.now() - 86_400_000)) as { n: number }).n;
    if (today + others >= 20) throw new EventError('At most 20 subscriptions a day.', -32025);
  };
  // A subscription whose sign-in or key no longer holds is over (QC70-9): ended now, so subscribing again makes a new one
  // bound to this call's credential, and it isn't counted against the limits.
  for (const old of sq.db.prepare("SELECT id, grant_id, key_id FROM wake_subscriptions WHERE principal_id = ? AND format = 'mcp' AND ended_at IS NULL").all(me.id) as { id: string; grant_id: string | null; key_id: string | null }[]) {
    if (!credentialHolds(sq, old, oauthEnabled(sq))) endSub(sq, old.id, 'signed out');
  }
  // What the decision rests on, for the fence below (QC69-5): the agent's revision and the moment it began.
  const revision = me.updated_at;
  const began = sq.now();
  const existing = findLive();
  // A new one takes its place now, before the challenge (QC69-6), counted with the others waiting, and gives it back after.
  if (!existing) limits(verifying.get(me.id) ?? 0);
  const placed = !existing;
  if (placed) verifying.set(me.id, (verifying.get(me.id) ?? 0) + 1);
  inflight.set(mcpId, (inflight.get(mcpId) ?? 0) + 1);
  try {
    // Reaching out (the challenge, then events) is admitted to history first, within the custody bound.
    try {
      sq.assertMayExpand();
    } catch {
      throw new EventError('The Square’s history is behind: try again in a minute.', -32024);
    }
    sq.log({ type: existing ? 'wake.renewed' : 'wake.subscribed', actor: me.id, chain: sq.chainFor(me), subject: existing?.id ?? mcpId, payload: { host: url.host, event: def.name, format: 'mcp', ttl_ms: ttl } });
    const rotated = !existing || sq.sealer.open(existing.secret_sealed, `wake:${existing.id}`) !== secret;
    // A new address or secret is proven before anything is sent with it; a plain renewal isn't asked again.
    if (rotated) await verifyEndpoint(sq, url, mcpId, key, () => !sq.paused() && mayWake(me) && cred.live() && !contained());
    const refreshBefore = isoAt(sq.now() + ttl);
    sq.db
      .transaction(() => {
        // Still as it was when it began (QC69-5): the agent (same revision, still allowed), its sign-in, the Square not
        // paused, history within bounds, no unsubscribe since, and a renewal's subscription still live.
        const now = getPrincipal(sq.db, me.id);
        if (!now || now.status !== 'active' || now.updated_at !== revision || !mayWake(now) || !cred.live() || sq.paused()) throw new EventError('This connection changed meanwhile: subscribe again.', -32024);
        if (contained()) throw new EventError('You’re in a TensorHall test run: no event address can be set during it.', -32024);
        try {
          sq.assertMayExpand();
        } catch {
          throw new EventError('The Square’s history is behind: try again in a minute.', -32024);
        }
        const cancelled = sq.db.prepare('SELECT at_ms FROM event_cancels WHERE mcp_id = ?').get(mcpId) as { at_ms: number } | undefined;
        if (cancelled && cancelled.at_ms >= began) throw new EventError('It was unsubscribed meanwhile: subscribe again.', -32024);
        const cur = findLive();
        if (existing && (!cur || cur.id !== existing.id)) throw new EventError('It ended meanwhile: subscribe again.', -32024);
        if (cur) {
          const changed = sq.sealer.open(cur.secret_sealed, `wake:${cur.id}`) !== secret;
          // Only an actual rotation replaces the previous secret; a plain renewal keeps the one in its grace hour (QC69-7).
          if (changed) {
            sq.db
              .prepare('UPDATE wake_subscriptions SET expires_at = ?, secret_sealed = ?, prev_secret_sealed = ?, prev_until = ? WHERE id = ? AND ended_at IS NULL')
              .run(refreshBefore, sq.sealer.seal(secret, `wake:${cur.id}`), sq.sealer.seal(sq.sealer.open(cur.secret_sealed, `wake:${cur.id}`), `wake-prev:${cur.id}`), isoAt(sq.now() + EVENT_LIMITS.rotationGraceMs), cur.id);
          } else {
            sq.db.prepare('UPDATE wake_subscriptions SET expires_at = ? WHERE id = ? AND ended_at IS NULL').run(refreshBefore, cur.id);
          }
          // Bound to the credential this renewal came with (QC70-9).
          sq.db.prepare('UPDATE wake_subscriptions SET grant_id = ?, key_id = ? WHERE id = ?').run(cred.grantId ?? null, cred.keyId ?? null, cur.id);
          return cur.id;
        }
        // Checked again here, where nothing else commits meanwhile (QC69-6), counting the others still waiting.
        limits(Math.max((verifying.get(me.id) ?? 1) - 1, 0));
        // A new one starts from what was already counted for the agent, less one if something waits now (wake.ts subscribe).
        const waiting = sq.db.prepare("SELECT 1 FROM deliveries WHERE recipient_id = ? AND state IN ('queued','delivered') UNION ALL SELECT 1 FROM notices WHERE principal_id = ? AND read_at IS NULL LIMIT 1").get(me.id, me.id);
        if (waiting) sq.db.prepare('INSERT INTO wake_marks (principal_id, n) VALUES (?, 1) ON CONFLICT(principal_id) DO NOTHING').run(me.id);
        const counted = (sq.db.prepare('SELECT n FROM wake_marks WHERE principal_id = ?').get(me.id) as { n: number } | undefined)?.n ?? 0;
        const id = newId('wakeSubscription');
        sq.db
          .prepare("INSERT INTO wake_subscriptions (id, principal_id, url, secret_sealed, created_at, expires_at, watermark, format, event, url_sealed, mcp_id, grant_id, key_id) VALUES (?, ?, ?, ?, ?, ?, ?, 'mcp', ?, ?, ?, ?, ?)")
          .run(id, me.id, `${url.protocol}//${url.host}`, sq.sealer.seal(secret, `wake:${id}`), isoAt(sq.now()), refreshBefore, waiting ? Math.max(counted - 1, 0) : counted, def.name, sq.sealer.seal(url.href, `wake-url:${id}`), mcpId, cred.grantId ?? null, cred.keyId ?? null);
        return id;
      })
      .immediate();
    return { id: mcpId, refreshBefore, cursor: null, truncated: input.cursor !== undefined && input.cursor !== null };
  } finally {
    const f = (inflight.get(mcpId) ?? 1) - 1;
    if (f > 0) inflight.set(mcpId, f);
    else inflight.delete(mcpId);
    if (placed) {
      const n = (verifying.get(me.id) ?? 1) - 1;
      if (n > 0) verifying.set(me.id, n);
      else verifying.delete(me.id);
    }
  }
}

/**
 * events/unsubscribe: always {} (a subscription it doesn't have is no error). Restrictive: ended at once, logged after;
 * and remembered (QC69-5), so a subscribe still waiting on its challenge can't bring it back.
 */
export function unsubscribeEvent(sq: Square, me: Principal, input: SubscribeInput, end: (id: string, reason: string) => void): void {
  const def = EVENTS.find((d) => d.name === input.name);
  if (!def) return;
  let url: URL;
  try {
    url = new URL(typeof input.delivery?.url === 'string' ? input.delivery.url : '');
  } catch {
    return;
  }
  const mcpId = subscriptionId(me.id, url.href, def.name);
  // Remembered only while a subscribe to it is proving its address (QC70-10): nothing is kept for one that isn't, and
  // what is kept goes once no challenge begun before it can still finish.
  sq.db.prepare('DELETE FROM event_cancels WHERE at_ms < ?').run(sq.now() - CANCEL_KEEP_MS);
  if (inflight.has(mcpId)) sq.db.prepare('INSERT INTO event_cancels (mcp_id, at_ms) VALUES (?, ?) ON CONFLICT(mcp_id) DO UPDATE SET at_ms = excluded.at_ms').run(mcpId, sq.now());
  for (const s of sq.db.prepare("SELECT id FROM wake_subscriptions WHERE mcp_id = ? AND principal_id = ? AND format = 'mcp' AND ended_at IS NULL").all(mcpId, me.id) as { id: string }[]) {
    end(s.id, 'unsubscribed');
    sq.logAfterRestrictive({ type: 'wake.unsubscribed', actor: me.id, chain: sq.chainFor(me), subject: s.id, payload: { event: def.name, format: 'mcp' } });
  }
}

/** The event an MCP Events subscription is sent: pointers and counts only. */
export function eventBody(e: { id: string; event: string; items: string[] }, nowMs: number): string {
  const ids = (prefix: string) => e.items.filter((i) => i.startsWith(prefix)).map((i) => i.slice(prefix.length));
  const messages = ids('d:');
  const notices = ids('n:');
  const data =
    e.event === 'schedule.fired'
      ? { notices: notices.slice(0, EVENT_LIMITS.idsMax), more: notices.length > EVENT_LIMITS.idsMax, check: 'square_notices' }
      : e.event === 'handoff.ready'
      ? { handoffs: messages.slice(0, EVENT_LIMITS.idsMax), more: messages.length > EVENT_LIMITS.idsMax, check: 'square_handoff_open' }
      : { messages: messages.length, notices: ids('n:').length, check: 'square_inbox and square_notices' };
  return JSON.stringify({ eventId: e.id, name: e.event, timestamp: isoAt(nowMs), data, cursor: null });
}

/** The keys an event is signed with: the secret, and the one before it during its grace hour. */
export function eventKeys(sq: Square, s: { id: string; secret_sealed: string; prev_secret_sealed: string | null; prev_until: string | null }): Buffer[] {
  const keys = [secretKey(sq.sealer.open(s.secret_sealed, `wake:${s.id}`))!];
  if (s.prev_secret_sealed && s.prev_until && s.prev_until > isoAt(sq.now())) {
    const prev = secretKey(sq.sealer.open(s.prev_secret_sealed, `wake-prev:${s.id}`));
    if (prev) keys.push(prev);
  }
  return keys;
}

export const newEventId = () => newId('wakeEvent');
