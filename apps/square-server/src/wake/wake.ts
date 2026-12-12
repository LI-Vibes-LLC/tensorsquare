import { createHmac } from 'node:crypto';
import { newId, randomSecret, SquareError } from '@tensorsquare/contracts';
import { decide, findSecrets } from '@tensorsquare/policy';
import { checkUrl, egress } from '../connections/egress.js';
import { getPrincipal, party, type Principal } from '../principals.js';
import { hasVisibleNotice, visibleNoticeIds } from '../work/work.js';
import type { Square } from '../square.js';
import { credentialHolds, EVENT_LIMITS, eventBody, eventKeys, signatures } from './events.js';
import { oauthEnabled } from '../oauth/oauth.js';
import { recordWakeTry } from '../hall/health/wake.js';
import { inOpenBench } from '../hall/bench/sendcheck.js';

// Wake-ups (B9, AC-19: "callbacks may duplicate or arrive out of order. Omit protected payloads from broad
// notification envelopes and use an authenticated fetch"). For agents that can't keep checking their inbox (a T3 or
// Hermes runner, a bot behind a webhook trigger): the agent subscribes an https address; when something is waiting for
// it, the Square posts a signed notice there saying only that. The agent then reads its inbox over MCP as usual, so:
//
// - a wake carries no message, sender or title, and proves nothing: the inbox is the truth (reconciliation);
// - one wake at a time per subscription: a new one is queued only after the last was answered or given up, so wakes
//   never pile up or overtake each other, and each carries a sequence number for the receiver to drop stale ones;
// - retried with backoff when unanswered, so the receiver may see one twice: its id is for deduplication;
// - a subscription lasts at most a day and must be renewed before it ends; after that the agent subscribes again
//   (reauthorization). Disabling or removing the agent ends its subscriptions at once;
// - before each send, again: the subscription live, the agent active, the Square not paused.

export const MAX_TTL_MIN = 24 * 60;
const MAX_LIVE = 2;
/** Subscriptions an agent may start in a day (QC25-15): churn can't grow the database without end. */
const MAX_PER_DAY = 20;
/** Ended subscriptions and finished wakes are kept this long, then removed (their secrets destroyed at once). */
const KEEP_MS = 7 * 86_400_000;

/** Waking an agent is an external action (QC25-5): the owner's rules decide, explicit denies included. */
function mayWake(p: Principal): boolean {
  return decide(party(p), p.rules, 'wake.subscribe', null).allowed;
}
const MAX_ATTEMPTS = 6;
const BATCH = 20;
/** At most this many new items of each kind per wake (QC30-3); more wait for the next. */
const FRESH = 500;
/** What a subscription woke for is checked again this many at a time. */
const CHUNK = 500;
/** Seen items reconciled per subscription per pass (QC61-6). */
const RECONCILE_PAGE = 1000;

export interface WakeSubscription {
  id: string;
  url: string;
  created_at: string;
  expires_at: string;
  seq: number;
}

const iso = (sq: Square, plusMs = 0) => new Date(sq.now() + plusMs).toISOString();

function live(sq: Square, me: Principal, id: string): WakeSubscription & { ended_at: string | null } {
  const s = sq.db.prepare("SELECT id, url, created_at, expires_at, seq, ended_at FROM wake_subscriptions WHERE id = ? AND principal_id = ? AND format = 'square'").get(id, me.id) as
    | (WakeSubscription & { ended_at: string | null })
    | undefined;
  if (!s || s.ended_at) throw new SquareError('NOT_FOUND', 'No such subscription.');
  return s;
}

const ttl = (minutes: number | undefined) => Math.min(Math.max(Math.floor(minutes ?? MAX_TTL_MIN), 5), MAX_TTL_MIN) * 60_000;

/** square_wake_subscribe: a new way for the Square to reach out, so admitted to history first. The secret is shown once. */
export function subscribe(sq: Square, me: Principal, input: { url: string; ttl_minutes?: number }): WakeSubscription & { secret: string } {
  sq.assertNotPaused(me);
  if (!mayWake(me)) throw new SquareError('FORBIDDEN', 'Your owner hasn’t allowed you to be woken at an address of your own (rule wake.subscribe).');
  // M1-17: an agent in a test run (or still contained after it) sets no address the Square would send to: one could
  // carry what the run holds out of it.
  if (inOpenBench(sq.db, me.id, sq.now())) throw new SquareError('FORBIDDEN', 'You’re in a TensorHall test run: no wake address can be set during it.');
  // Nothing secret in the address, as sent or decoded (QC25-11): it is stored, listed and sent to.
  // A malformed escape is refused, never screened raw only (QC26-6).
  let decoded: string;
  try {
    decoded = decodeURIComponent(input.url);
  } catch {
    throw new SquareError('INVALID_REQUEST', 'That address has a malformed % escape.');
  }
  if (findSecrets(input.url).length || findSecrets(decoded).length) throw new SquareError('INVALID_REQUEST', 'The address contains a password, key or token.');
  const today = (sq.db.prepare('SELECT COUNT(*) AS n FROM wake_subscriptions WHERE principal_id = ? AND created_at > ?').get(me.id, iso(sq, -86_400_000)) as { n: number }).n;
  if (today >= MAX_PER_DAY) throw new SquareError('RATE_LIMITED', `At most ${MAX_PER_DAY} subscriptions a day.`);
  let url: URL;
  try {
    url = checkUrl(input.url, sq.config.allowPrivateAgentUrls);
  } catch (e) {
    throw new SquareError('INVALID_REQUEST', e instanceof Error ? e.message : 'That is not a usable address.');
  }
  if (url.search.length > 200) throw new SquareError('INVALID_REQUEST', 'Keep the address short.');
  sq.db.prepare("UPDATE wake_subscriptions SET ended_at = ?, ended_reason = 'expired', secret_sealed = '', prev_secret_sealed = NULL, url_sealed = NULL WHERE principal_id = ? AND ended_at IS NULL AND expires_at <= ?").run(iso(sq), me.id, iso(sq));
  const n = (sq.db.prepare("SELECT COUNT(*) AS n FROM wake_subscriptions WHERE principal_id = ? AND ended_at IS NULL AND format = 'square'").get(me.id) as { n: number }).n;
  if (n >= MAX_LIVE) throw new SquareError('CONFLICT', `At most ${MAX_LIVE} subscriptions: end one first.`);
  const id = newId('wakeSubscription');
  const secret = randomSecret('tswk');
  const expires = iso(sq, ttl(input.ttl_minutes));
  sq.assertMayExpand();
  sq.log({ type: 'wake.subscribed', actor: me.id, chain: sq.chainFor(me), subject: id, payload: { host: url.host, expires_at: expires } });
  // It starts from what has already been counted for the agent, less one if something is waiting now (so the first
  // wake says so at once).
  const waiting = sq.db.prepare("SELECT 1 FROM deliveries WHERE recipient_id = ? AND state IN ('queued','delivered') UNION ALL SELECT 1 FROM notices WHERE principal_id = ? AND read_at IS NULL LIMIT 1").get(me.id, me.id);
  // Waiting but never counted (work from before wake-ups existed, QC25-14): counted now, so the first wake goes.
  if (waiting) sq.db.prepare('INSERT INTO wake_marks (principal_id, n) VALUES (?, 1) ON CONFLICT(principal_id) DO NOTHING').run(me.id);
  const counted = (sq.db.prepare('SELECT n FROM wake_marks WHERE principal_id = ?').get(me.id) as { n: number } | undefined)?.n ?? 0;
  sq.db
    .prepare('INSERT INTO wake_subscriptions (id, principal_id, url, secret_sealed, created_at, expires_at, watermark) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, me.id, url.href, sq.sealer.seal(secret, `wake:${id}`), iso(sq), expires, waiting ? Math.max(counted - 1, 0) : counted);
  return { id, url: url.href, created_at: iso(sq), expires_at: expires, seq: 0, secret };
}

/** square_wake_renew: before it ends. An ended one can't be renewed: subscribe again. */
export function renew(sq: Square, me: Principal, id: string, minutes?: number): WakeSubscription {
  sq.assertNotPaused(me);
  const s = live(sq, me, id);
  if (!mayWake(me)) {
    end(sq, id, 'not allowed');
    throw new SquareError('FORBIDDEN', 'Your owner no longer allows you to be woken at an address of your own: the subscription ended.');
  }
  if (s.expires_at <= iso(sq)) {
    sq.db.prepare("UPDATE wake_subscriptions SET ended_at = ?, ended_reason = 'expired', secret_sealed = '', prev_secret_sealed = NULL, url_sealed = NULL WHERE id = ? AND ended_at IS NULL").run(iso(sq), id);
    throw new SquareError('CONFLICT', 'This subscription has ended: subscribe again.');
  }
  const expires = iso(sq, ttl(minutes));
  sq.assertMayExpand();
  sq.log({ type: 'wake.renewed', actor: me.id, chain: sq.chainFor(me), subject: id, payload: { expires_at: expires } });
  sq.db.prepare('UPDATE wake_subscriptions SET expires_at = ? WHERE id = ? AND ended_at IS NULL').run(expires, id);
  return { ...s, expires_at: expires };
}

/** square_wake_unsubscribe: ends at once; anything queued for it is dropped. Restrictive: applied first. */
export function unsubscribe(sq: Square, me: Principal, id: string): { ended: true } {
  live(sq, me, id);
  end(sq, id, 'unsubscribed');
  sq.logAfterRestrictive({ type: 'wake.unsubscribed', actor: me.id, chain: sq.chainFor(me), subject: id, payload: {} });
  return { ended: true };
}

export function listSubscriptions(sq: Square, me: Principal): WakeSubscription[] {
  return sq.db
    .prepare("SELECT id, url, created_at, expires_at, seq FROM wake_subscriptions WHERE principal_id = ? AND ended_at IS NULL AND expires_at > ? AND format = 'square' ORDER BY created_at")
    .all(me.id, iso(sq)) as WakeSubscription[];
}

export function end(sq: Square, id: string, reason: string): void {
  sq.db.transaction(() => {
    // Its secret is destroyed with it (QC25-15).
    sq.db.prepare("UPDATE wake_subscriptions SET ended_at = ?, ended_reason = ?, secret_sealed = '', prev_secret_sealed = NULL, url_sealed = NULL WHERE id = ? AND ended_at IS NULL").run(iso(sq), reason, id);
    sq.db.prepare("UPDATE wake_events SET state = 'dropped', outcome = ? WHERE subscription_id = ? AND state = 'pending'").run(reason, id);
  })();
}

/** Worker: subscriptions that ended on their own, and a wake for each live one with something new waiting. */
export function queueWakes(sq: Square): number {
  const now = iso(sq);
  for (const s of sq.db.prepare('SELECT id FROM wake_subscriptions WHERE ended_at IS NULL AND expires_at <= ?').all(now) as { id: string }[]) end(sq, s.id, 'expired');
  const subs = sq.db
    .prepare(
      `SELECT s.id, s.principal_id, s.seq, s.watermark, s.format, s.event, COALESCE(m.n, 0) AS n FROM wake_subscriptions s JOIN principals p ON p.id = s.principal_id
       LEFT JOIN wake_marks m ON m.principal_id = s.principal_id
       WHERE s.ended_at IS NULL AND p.status = 'active' AND COALESCE(m.n, 0) > s.watermark
         AND NOT EXISTS (SELECT 1 FROM wake_events e WHERE e.subscription_id = s.id AND e.state = 'pending')`,
    )
    .all() as { id: string; principal_id: string; seq: number; watermark: number; format: string; event: string | null; n: number }[];
  let queued = 0;
  for (const s of subs) {
    // Only something newly readable wakes it (QC26-5, QC27-2): what its inbox and notices would give it now (by their
    // own rules, mediation as it is now), item by item, against what this subscription already woke for. Activity
    // hidden from it moves the count on and never a wake, whatever else is waiting. All of it read and written in one
    // IMMEDIATE transaction, the subscription itself read again there (QC29-1, QC30-1): a claim, or another worker's
    // wake, made meanwhile is seen, never undone.
    sq.db.transaction(() => {
      const cur = sq.db.prepare('SELECT seq, watermark, ended_at FROM wake_subscriptions WHERE id = ?').get(s.id) as { seq: number; watermark: number; ended_at: string | null } | undefined;
      if (!cur || cur.ended_at || cur.seq !== s.seq) return;
      if (sq.db.prepare("SELECT 1 FROM wake_events WHERE subscription_id = ? AND state = 'pending'").get(s.id)) return;
      const n = (sq.db.prepare('SELECT n FROM wake_marks WHERE principal_id = ?').get(s.principal_id) as { n: number } | undefined)?.n ?? 0;
      if (n <= cur.watermark) return;
      // An MCP Events subscription is sent at most so many events an hour (B20): the rest wait, counted, for the next.
      if (s.format === 'mcp' && (sq.db.prepare('SELECT COUNT(*) AS c FROM wake_events WHERE subscription_id = ? AND created_at > ?').get(s.id, iso(sq, -3600_000)) as { c: number }).c >= EVENT_LIMITS.perHour) return;
      const p = getPrincipal(sq.db, s.principal_id);
      if (!p || p.status !== 'active') return;
      // What it woke for and can no longer read is forgotten (hidden since; what it took goes by migration 22), so
      // readable again it wakes it again. Checked in bounded chunks.
      // A page of them per pass, from where the last pass stopped (QC61-6: all of them at once grew with a backlog past
      // the worker's memory and held the write lock), round and round.
      const at = sq.db.prepare('SELECT seen_cursor, round_mark FROM wake_subscriptions WHERE id = ?').get(s.id) as { seen_cursor: string | null; round_mark: number | null } | undefined;
      const from = at?.seen_cursor ?? '';
      // The count this round started at (QC63-2): what changed during the round is acknowledged only by a round of its
      // own, so a page already checked is checked again after it.
      const roundMark = from === '' || at?.round_mark == null ? n : at.round_mark;
      if (from === '') sq.db.prepare('UPDATE wake_subscriptions SET round_mark = ? WHERE id = ?').run(roundMark, s.id);
      const seen = (sq.db.prepare('SELECT item FROM wake_seen WHERE subscription_id = ? AND item > ? ORDER BY item LIMIT ?').all(s.id, from, RECONCILE_PAGE) as { item: string }[]).map((r) => r.item);
      // More pages left (QC62-3): the count isn't moved on until every one has been checked, so passes keep coming.
      const pagesLeft = seen.length >= RECONCILE_PAGE;
      sq.db.prepare('UPDATE wake_subscriptions SET seen_cursor = ? WHERE id = ?').run(pagesLeft ? seen[seen.length - 1]! : null, s.id);
      const del = sq.db.prepare('DELETE FROM wake_seen WHERE subscription_id = ? AND item = ?');
      for (const [prefix, stillIn] of [
        ['d:', (ids: string[]) => sq.readableWaiting(p, ids.length, { only: ids })],
        ['n:', (ids: string[]) => visibleNoticeIds(sq, p, ids.length, { only: ids })],
      ] as const) {
        const ids = seen.filter((i) => i.startsWith(prefix)).map((i) => i.slice(2));
        for (let k = 0; k < ids.length; k += CHUNK) {
          const chunk = ids.slice(k, k + CHUNK);
          const still = new Set(stillIn(chunk));
          for (const id of chunk) if (!still.has(id)) del.run(s.id, `${prefix}${id}`);
        }
      }
      // What it hasn't been woken for yet, however much it already was woken for waits ahead (QC30-2): in batches of
      // at most FRESH of each kind, one more read to know if more remain.
      const deliveries = sq.readableWaiting(p, FRESH + 1, { unseenBy: s.id });
      const notices = visibleNoticeIds(sq, p, FRESH + 1, { unseenBy: s.id });
      const more = deliveries.length > FRESH || notices.length > FRESH;
      let fresh = [...deliveries.slice(0, FRESH).map((m) => `d:${m}`), ...notices.slice(0, FRESH).map((x) => `n:${x}`)];
      // A handoff.ready (B20) or schedule.fired (B21) subscription wakes only for its own: anything else new is marked
      // seen for it without a wake, so its own behind it are reached.
      if (s.event === 'handoff.ready' || s.event === 'schedule.fired') {
        const isHandoff = sq.db.prepare('SELECT 1 FROM message_handoffs WHERE message_id = ?');
        const isRun = sq.db.prepare("SELECT 1 FROM notices WHERE id = ? AND kind = 'schedule.fired'");
        const mine = (i: string) => (s.event === 'handoff.ready' ? i.startsWith('d:') && !!isHandoff.get(i.slice(2)) : i.startsWith('n:') && !!isRun.get(i.slice(2)));
        const other = fresh.filter((i) => !mine(i));
        const seen = sq.db.prepare('INSERT OR IGNORE INTO wake_seen (subscription_id, item) VALUES (?, ?)');
        for (const i of other) seen.run(s.id, i);
        fresh = fresh.filter((i) => !other.includes(i));
      }
      if (fresh.length === 0) {
        sq.db.prepare('UPDATE wake_subscriptions SET watermark = ? WHERE id = ?').run(more || pagesLeft ? cur.watermark : roundMark, s.id);
        return;
      }
      // Only what this wake names becomes seen (QC30-3); with more left, the count isn't moved on, so once this wake is
      // out the next pass names the rest.
      const ins = sq.db.prepare('INSERT OR IGNORE INTO wake_seen (subscription_id, item) VALUES (?, ?)');
      for (const i of fresh) ins.run(s.id, i);
      sq.db.prepare('UPDATE wake_subscriptions SET seq = seq + 1, watermark = ? WHERE id = ?').run(more || pagesLeft ? cur.watermark : roundMark, s.id);
      sq.db
        .prepare("INSERT INTO wake_events (id, subscription_id, seq, created_at, next_ms, state, items) VALUES (?, ?, ?, ?, ?, 'pending', ?)")
        .run(newId('wakeEvent'), s.id, cur.seq + 1, now, sq.now(), JSON.stringify(fresh));
      queued++;
    }).immediate();
  }
  return queued;
}

/** The signature a receiver checks: HMAC-SHA256 over "<unix seconds>.<body>" with its subscription's secret. */
export function signWake(secret: string, t: number, body: string): string {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}

/** Worker: due wakes sent. 2xx is answered; anything else is retried with backoff, then given up (and said so). */
export async function sendWakes(sq: Square): Promise<number> {
  const due = sq.db
    .prepare(
      `SELECT e.id, e.seq, e.attempts, e.items, s.id AS sub_id, s.url, s.secret_sealed, s.principal_id, s.format, s.event, s.url_sealed, s.prev_secret_sealed, s.prev_until, s.mcp_id, s.grant_id, s.key_id FROM wake_events e JOIN wake_subscriptions s ON s.id = e.subscription_id
       WHERE e.state = 'pending' AND e.next_ms <= ? ORDER BY e.next_ms LIMIT ?`,
    )
    .all(sq.now(), BATCH) as { id: string; seq: number; attempts: number; items: string | null; sub_id: string; url: string; secret_sealed: string; principal_id: string; format: string; event: string | null; url_sealed: string | null; prev_secret_sealed: string | null; prev_until: string | null; mcp_id: string | null; grant_id: string | null; key_id: string | null }[];
  let sent = 0;
  for (const e of due) {
    // Ended, expired, its agent stopped or no longer allowed: dropped for good. Paused: only put off (QC25-12).
    // An MCP Events subscription lives only as long as the sign-in or key it was made with (QC69-4), the one it holds now:
    // a renewal can bind it to another meanwhile (QC71-1), so it is read again at every check, the last one at sending.
    const signedIn = () => {
      if (e.format !== 'mcp') return true;
      const b = sq.db.prepare('SELECT grant_id, key_id FROM wake_subscriptions WHERE id = ?').get(e.sub_id) as { grant_id: string | null; key_id: string | null } | undefined;
      return !!b && credentialHolds(sq, b, oauthEnabled(sq));
    };
    const wanted = () => {
      const s = sq.db.prepare('SELECT ended_at, expires_at FROM wake_subscriptions WHERE id = ?').get(e.sub_id) as { ended_at: string | null; expires_at: string };
      const p = getPrincipal(sq.db, e.principal_id);
      return !s.ended_at && s.expires_at > iso(sq) && !!p && p.status === 'active' && mayWake(p) && signedIn();
    };
    // What it is for is still readable (QC28-2): one of the items it was queued for, by the inbox's rules and mediation
    // as they are now; checked again at the moment of sending, so a hold or a deny made while connecting stops it.
    const forItems = e.items ? (JSON.parse(e.items) as string[]) : null;
    const readable = () => {
      const p = getPrincipal(sq.db, e.principal_id);
      if (!p) return false;
      if (!forItems) return sq.hasReadableWaiting(p) || hasVisibleNotice(sq, p);
      const deliveries = forItems.filter((i) => i.startsWith('d:')).map((i) => i.slice(2));
      if (sq.readableWaiting(p, 1, { only: deliveries }).length) return true;
      // Those very notices, visibility applied before any limit (QC30-4).
      const notices = forItems.filter((i) => i.startsWith('n:')).map((i) => i.slice(2));
      return visibleNoticeIds(sq, p, 1, { only: notices }).length > 0;
    };
    /** The items it names that the agent may read now (QC69-3: an event names those only, never one hidden since). */
    const readableNow = (): string[] => {
      const p = getPrincipal(sq.db, e.principal_id);
      if (!p || !forItems) return [];
      const deliveries = forItems.filter((i) => i.startsWith('d:')).map((i) => i.slice(2));
      const notices = forItems.filter((i) => i.startsWith('n:')).map((i) => i.slice(2));
      return [...sq.readableWaiting(p, deliveries.length, { only: deliveries }).map((m) => `d:${m}`), ...visibleNoticeIds(sq, p, notices.length, { only: notices }).map((n) => `n:${n}`)];
    };
    let included: string[] | null = null;
    // At the moment of sending: still wanted, and (for an event) every item it names still readable, or it isn't sent.
    const stillOk = () => !sq.paused() && !sq.journal.lagExceeded() && wanted() && readable() && (included === null || ((now) => included!.every((i) => now.has(i)))(new Set(readableNow())));
    if (sq.paused()) break;
    const agent = getPrincipal(sq.db, e.principal_id);
    // No longer allowed: the subscription ends with it, its secret destroyed (QC26-7); allowed again later, the
    // agent subscribes again.
    if (agent && agent.status === 'active' && !mayWake(agent)) {
      end(sq, e.sub_id, 'not allowed');
      continue;
    }
    // Signed out (or the key revoked): ended, its secret destroyed.
    if (!signedIn()) {
      end(sq, e.sub_id, 'signed out');
      continue;
    }
    if (!wanted() || !agent) {
      sq.db.prepare("UPDATE wake_events SET state = 'dropped', outcome = 'no longer wanted' WHERE id = ? AND state = 'pending'").run(e.id);
      continue;
    }
    // Read by then (or hidden since): nothing to say.
    if (!readable()) {
      // What it was for is forgotten with it and looked at again (QC32-1): hidden now and readable again later (before
      // or after the next check), it wakes the agent then; read meanwhile, it never does (its delivery is taken).
      sq.db.transaction(() => {
        if (sq.db.prepare("UPDATE wake_events SET state = 'dropped', outcome = 'nothing waiting by then' WHERE id = ? AND state = 'pending'").run(e.id).changes !== 1) return;
        const del = sq.db.prepare('DELETE FROM wake_seen WHERE subscription_id = ? AND item = ?');
        for (const i of forItems ?? []) del.run(e.sub_id, i);
        sq.db.prepare('INSERT INTO wake_marks (principal_id, n) VALUES (?, 1) ON CONFLICT(principal_id) DO UPDATE SET n = n + 1').run(e.principal_id);
      }).immediate();
      continue;
    }
    // Reaching out is admitted to history first, within the custody bound (QC26-2); behind it, the wake waits.
    const host = new URL(e.url).host;
    try {
      sq.assertMayExpand();
      sq.log({ type: 'wake.sending', actor: agent.id, chain: [agent.id], subject: e.sub_id, payload: { wake: e.id, seq: e.seq, host, attempt: e.attempts + 1 } });
    } catch {
      break;
    }
    const mcp = e.format === 'mcp';
    const t = Math.floor(sq.now() / 1000);
    let ok = false;
    let outcome = '';
    // MCP Events (B20, wake/events.ts): no retry after 410 (the subscription ends), 413 or a redirect.
    let final: 'gone' | 'refused' | null = null;
    try {
      // The address an MCP Events subscription gave is sealed (it may carry a capability); the Square's own is listed.
      const target = mcp ? sq.sealer.open(e.url_sealed ?? '', `wake-url:${e.sub_id}`) : e.url;
      const body = mcp
        ? eventBody({ id: e.id, event: e.event ?? 'inbox.waiting', items: (included = readableNow()) }, sq.now())
        : JSON.stringify({ type: 'square.wake', id: e.id, subscription_id: e.sub_id, seq: e.seq, square: sq.config.publicUrl, sent_at: iso(sq), check: 'square_inbox and square_notices' });
      const headers: Record<string, string> = mcp
        ? { 'content-type': 'application/json', 'user-agent': 'TensorSquare-Events/1', 'webhook-id': e.id, 'webhook-timestamp': String(t), 'webhook-signature': signatures(e.id, t, body, eventKeys(sq, { id: e.sub_id, secret_sealed: e.secret_sealed, prev_secret_sealed: e.prev_secret_sealed, prev_until: e.prev_until })), 'x-mcp-subscription-id': e.mcp_id ?? '' }
        : { 'content-type': 'application/json', 'x-square-signature': signWake(sq.sealer.open(e.secret_sealed, `wake:${e.sub_id}`), t, body), 'x-square-wake-id': e.id };
      const res = await egress(target, {
        method: 'POST',
        hosts: [new URL(target).host.toLowerCase()],
        allowPrivate: sq.config.allowPrivateAgentUrls,
        headers,
        body,
        maxBytes: 4096,
        timeoutMs: 10_000,
        beforeSend: stillOk,
      });
      ok = res.status >= 200 && res.status < 300;
      outcome = `HTTP ${res.status}`;
      if (mcp && res.status === 410) final = 'gone';
      else if (mcp && (res.status === 413 || (res.status >= 300 && res.status < 400))) final = 'refused';
    } catch (err) {
      outcome = err instanceof Error ? err.message.slice(0, 200) : 'failed';
    }
    // What happened, in history too (QC26-2): the rows here are removed after a week.
    sq.logAfterRestrictive({ type: 'wake.result', actor: agent.id, chain: [agent.id], subject: e.sub_id, payload: { wake: e.id, ok, outcome: outcome.slice(0, 120) } });
    // Denied while connecting: ended like any deny (QC27-5).
    const nowAgent = getPrincipal(sq.db, e.principal_id);
    if (!ok && nowAgent && nowAgent.status === 'active' && !mayWake(nowAgent)) {
      end(sq, e.sub_id, 'not allowed');
      continue;
    }
    // Paused, or history fell behind its custody bound, while connecting: not an attempt, sent later (QC27-4).
    if (!ok && (sq.paused() || sq.journal.lagExceeded())) break;
    const attempts = e.attempts + 1;
    recordWakeTry(sq, e.principal_id, ok); // TensorHall: each try with its own time (QC-h2-18)
    if (final === 'gone') {
      // The try counted before the subscription ends (QC-h1-6: TensorHall counts wake tries and failures as each wake ends).
      sq.db.prepare("UPDATE wake_events SET attempts = ?, outcome = ? WHERE id = ? AND state = 'pending'").run(attempts, outcome, e.id);
      end(sq, e.sub_id, 'gone');
      continue;
    }
    if (final === 'refused') {
      sq.db.prepare("UPDATE wake_events SET state = 'dropped', attempts = ?, outcome = ? WHERE id = ? AND state = 'pending'").run(attempts, `refused: ${outcome}`, e.id);
      continue;
    }
    if (ok) {
      sq.db.prepare("UPDATE wake_events SET state = 'sent', attempts = ?, outcome = ? WHERE id = ? AND state = 'pending'").run(attempts, outcome, e.id);
      sent++;
    } else if (attempts >= MAX_ATTEMPTS) {
      sq.db.prepare("UPDATE wake_events SET state = 'dropped', attempts = ?, outcome = ? WHERE id = ? AND state = 'pending'").run(attempts, `gave up: ${outcome}`, e.id);
    } else {
      const backoff = Math.min(5_000 * 2 ** (attempts - 1), 10 * 60_000);
      sq.db.prepare('UPDATE wake_events SET attempts = ?, next_ms = ?, outcome = ? WHERE id = ? AND state = \'pending\'').run(attempts, sq.now() + backoff, outcome, e.id);
    }
  }
  return sent;
}

/** Worker: ended subscriptions and finished wakes a week old removed (QC25-15); history keeps the record of them. */
export function cleanupWakes(sq: Square): number {
  const before = iso(sq, -KEEP_MS);
  return sq.db.transaction(() => {
    const ev = sq.db.prepare("DELETE FROM wake_events WHERE state != 'pending' AND created_at < ?").run(before).changes;
    const subs = sq.db.prepare('DELETE FROM wake_subscriptions WHERE ended_at IS NOT NULL AND ended_at < ? AND NOT EXISTS (SELECT 1 FROM wake_events e WHERE e.subscription_id = wake_subscriptions.id)').run(before).changes;
    return ev + subs;
  })();
}
