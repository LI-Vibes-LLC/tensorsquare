import { createHmac } from 'node:crypto';
import { audit } from './audit.js';
import type { DB } from './db/db.js';
import { unseal } from './google/seal.js';
import { getPrincipal } from './principals.js';
import { defaultPoster, SafeFetchError, type Poster } from './safefetch.js';
import { safeErrorText } from './secrets.js';
import { aiPaused } from './settings.js';
import { OPEN_STATES } from './runs.js';
import { newId, nowIso } from './util.js';

// Waking an agent: every route TensorBank can start an agent by goes through here, and every attempt is logged
// (Operations → Automation → Schedules → Wake-up history). A wake carries a pointer and counts, never record content:
// the agent then reads through its own tools, under its own permissions. A wake keeps one id over every attempt
// (receivers drop duplicates by it); a failed attempt is tried again after 1, 5 and 15 minutes, except where the
// receiver said not to (410, 413, a redirect).
//
// Each attempt is recorded (sending, with a claim that runs out) before it is sent, so one the service stopped in the
// middle of is found and tried again (QC383-2). Before every attempt, and before planning another, the wake must still be
// wanted: AI work not paused (it waits, attempts not used up), its connection active, its run (if any) still waiting for
// it, and its route still that connection's (a webhook moved to another connection is never called for this one:
// QC383-3). A wake no longer wanted is cancelled (QC383-4, QC383-5).
//
// Routes (each with how far it is proven: live-verified, contract-tested or untested):
//   webhook  a signed POST to an owner-supplied https address (a work trigger: T3 Code, Hermes, anything similar), when
//            work waits or, for a trigger that fires on them, when something is handed over (handoff.ready);
//   pull     nothing is sent: the agent sees the work the next time it asks.
// Embedders (TensorSquare) replace delivery with their own (setWakeDispatcher): the log, retries and run states stay.

export type WakeReason = 'schedule' | 'work-pending' | 'event' | 'test';
export type Qualification = 'live-verified' | 'contract-tested' | 'untested';

export interface Wake {
  /** The event id: the same on every attempt. */
  id: string;
  principal_id: string;
  connection: string;
  reason: WakeReason;
  schedule_id: string | null;
  run_id: string | null;
  pending: number;
  by_task: Record<string, number>;
  at: string;
  /** An MCP event (events.ts): its name and data (pointers only), and the subscription's generation it was made for. */
  event?: { name: string; data: Record<string, unknown>; generation?: string | undefined } | undefined;
}

export interface WakeTarget {
  route: string;
  /** The route's own reference: a work trigger's id for webhook. */
  ref: string | null;
}

export interface WakeOutcome {
  outcome: 'delivered' | 'failed' | 'not_sent' | 'cancelled';
  /** What the receiver answered, in a few fixed words (HTTP 202, unreachable, blocked address …). */
  status: string;
  error: string | null;
  /** Whether a failed attempt may be tried again. */
  retry: boolean;
}

export interface WakeContext {
  sealKey: () => Buffer;
  poster: Poster;
  nowMs: number;
}

export interface WakeRoute {
  kind: string;
  label: string;
  qualification: Qualification;
  /** Why this wake may not go by this route now (null: it may). Checked before every attempt. */
  refuse?(db: DB, wake: Wake, ref: string | null): string | null;
  /** Whether an attempt cut short (no answer recorded) may be sent again (default yes). */
  resendAfterCutShort?(db: DB, ref: string | null): boolean;
  send(db: DB, wake: Wake, ref: string | null, ctx: WakeContext): Promise<WakeOutcome>;
}

export const WAKE_LIMITS = {
  retryAfterSec: [60, 300, 900],
  /** How long a paused wake waits before it is looked at again (no attempt used up). */
  pausedRecheckSec: 300,
  /** An attempt not finished in this long was cut short (the service stopped): it is tried again. */
  claimSec: 120,
  timeoutMs: 10_000,
  /** Retries looked at in one go, and the time they may take, so other work isn't held up. */
  retryBatch: 20,
  retryBudgetMs: 45_000,
  keepDeliveries: 2000,
};

// Sealed fields of a work trigger (triggers.ts makes them; the webhook route reads them).
export const TRIGGER_AAD_URL = 'work-trigger-url';
export const TRIGGER_AAD_SECRET = 'work-trigger-secret';

/** A work trigger that fires on handoffs (triggers.ts) wakes with this event: its data names the handoffs. */
export const HANDOFF_EVENT = 'handoff.ready';

/** The handoffs a handoff wake names (pointers: id and sender's name). */
function handoffsOf(w: Wake): { handoff_id: string; from: string }[] | null {
  return w.event?.name === HANDOFF_EVENT ? ((w.event.data.handoffs as { handoff_id: string; from: string }[] | undefined) ?? []) : null;
}

/** A handoff wake's handoffs still open to its connection, as they are now (null: not a handoff wake). */
function liveHandoffs(db: DB, w: Wake): { handoff_id: string; from: string }[] | null {
  const handoffs = handoffsOf(w);
  if (!handoffs) return null;
  const open = db.prepare("SELECT 1 FROM handoffs WHERE id = ? AND to_principal_id = ? AND status = 'open'");
  return handoffs.filter((h) => open.get(h.handoff_id, w.principal_id));
}

function eventName(w: Wake): string {
  if (handoffsOf(w)) return 'tensorbank.handoff_ready';
  const reason = w.reason;
  return reason === 'test' ? 'tensorbank.test' : reason === 'work-pending' ? 'tensorbank.work_pending' : reason === 'event' ? 'tensorbank.event' : 'tensorbank.wake';
}

/** The body a webhook is sent: counts and names only (a handoff wake: the handoffs' ids and senders). */
export function wakeBody(w: Wake): Record<string, unknown> {
  const handoffs = handoffsOf(w);
  if (handoffs) return { event: eventName(w), wake_id: w.id, connection: w.connection, handoffs, at: w.at };
  return { event: eventName(w), wake_id: w.id, connection: w.connection, pending: w.pending, by_task: w.by_task, at: w.at, ...(w.schedule_id ? { schedule_id: w.schedule_id } : {}) };
}

/** Status words for an HTTP answer, and whether to try again. */
export function httpOutcome(status: number): WakeOutcome {
  if (status >= 200 && status < 300) return { outcome: 'delivered', status: `HTTP ${status}`, error: null, retry: false };
  return { outcome: 'failed', status: `HTTP ${status}`, error: `The receiver answered HTTP ${status}.`, retry: status !== 410 && status !== 413 && !(status >= 300 && status < 400) };
}

/** A failure to reach the receiver, without its address (which can be the credential itself). */
export function unreachable(err: unknown, url: string): WakeOutcome {
  if (err instanceof SafeFetchError) {
    return { outcome: 'failed', status: err.reason === 'blocked_address' ? 'blocked address' : 'unreachable', error: err.message, retry: err.reason !== 'blocked_address' && err.reason !== 'bad_url' };
  }
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    /* not a URL */
  }
  let why = safeErrorText(err).replace(/https?:\/\/\S+/g, '[url]');
  if (host) why = why.split(host).join('[host]');
  return { outcome: 'failed', status: 'unreachable', error: `The receiver could not be reached (${why.slice(0, 120)}).`, retry: true };
}

interface TriggerRow {
  url_sealed: string;
  secret_sealed: string | null;
  principal_id: string;
  enabled: number;
  kind: string;
  signing: string;
  config: string;
}

/** Standard Webhooks: v1,<base64 HMAC-SHA256 of "id.timestamp.body">, one per key, space-separated. */
export function signatures(id: string, timestamp: number, body: string, keys: Buffer[]): string {
  return keys.map((k) => `v1,${createHmac('sha256', k).update(`${id}.${timestamp}.${body}`).digest('base64')}`).join(' ');
}

/** What an agent woken through a third-party API is told: a pointer to its work, never record content. */
export function wakeText(w: Wake): string {
  const handoffs = handoffsOf(w);
  if (handoffs) {
    const n = handoffs.length;
    return `TensorBank: ${n} handoff${n === 1 ? '' : 's'} wait${n === 1 ? 's' : ''} for ${w.connection || 'you'} (${handoffs.map((h) => `${h.handoff_id} from ${h.from}`).join(', ')}). Use the TensorBank connector: read each with tensorbank_handoffs and do what it asks. (Wake ${w.id}.)`;
  }
  const tasks = Object.entries(w.by_task)
    .map(([t, n]) => `${t} ${n}`)
    .join(', ');
  const what = w.pending ? `${w.pending} item${w.pending === 1 ? '' : 's'} of AI work wait for ${w.connection || 'you'}${tasks ? ` (${tasks})` : ''}.` : `TensorBank wakes ${w.connection || 'you'}${w.reason === 'test' ? ' (a test)' : ''}.`;
  return `TensorBank: ${what} Use the TensorBank connector: call tensorbank_next_work and follow its playbook, submitting each result with tensorbank_submit_result. (Wake ${w.id}.)`;
}

/**
 * An API's answer (a workspace agent, a Claude Code routine): tried again only when it may help without starting the
 * agent twice: no answer, a timeout (408, 425), too many requests (429) or the API's own error (5xx).
 */
export function apiOutcome(status: number, idempotent: boolean): WakeOutcome {
  if (status >= 200 && status < 300) return { outcome: 'delivered', status: `HTTP ${status}`, error: null, retry: false };
  // A 5xx can come after the run was started: tried again only where the service drops a repeat (QC385-2).
  const retry = status === 408 || status === 425 || status === 429 || (idempotent && status >= 500);
  return { outcome: 'failed', status: `HTTP ${status}`, error: `The service answered HTTP ${status}.${!retry && status >= 500 ? ' It may have started anyway, so it is not tried again.' : ''}`, retry };
}

/** For a request a repeat of which could start a second agent: a failure is retried only if it came before sending. */
function ambiguous(err: unknown, url: string): WakeOutcome {
  // A TLS failure can come after the request went out (an alert before the answer): not counted as before (QC386-3).
  const before = err instanceof SafeFetchError && ['connection_refused', 'blocked_address', 'bad_url'].includes(err.reason);
  if (before) return unreachable(err, url);
  return { outcome: 'failed', status: 'no answer', error: 'No answer came back: the routine may or may not have started, so it is not tried again.', retry: false };
}

/** The request a trigger's kind is sent as. */
function triggerRequest(t: TriggerRow, wake: Wake, key: Buffer): { url: string; headers: Record<string, string>; body: string; api: boolean } {
  const url = unseal(t.url_sealed, key, TRIGGER_AAD_URL);
  const secret = t.secret_sealed ? unseal(t.secret_sealed, key, TRIGGER_AAD_SECRET) : null;
  const config = JSON.parse(t.config || '{}') as { conversation_key?: string };
  const base = { 'content-type': 'application/json', 'user-agent': 'TensorBank-Wake/1' };
  if (t.kind === 'workspace-agent') {
    // ChatGPT workspace agents (Business, Enterprise): the same Idempotency-Key on every attempt, so a retry never
    // starts a second run.
    const body = JSON.stringify({ input: wakeText(wake), ...(config.conversation_key ? { conversation_key: config.conversation_key } : {}) });
    return { url, body, api: true, headers: { ...base, authorization: `Bearer ${secret}`, 'idempotency-key': wake.id, 'openai-beta': 'workspace_agent_runs=v1' } };
  }
  if (t.kind === 'claude-routine') {
    // Claude Code cloud scheduled tasks (routines): no idempotency key, so retried only when no session can have
    // started (apiOutcome).
    const body = JSON.stringify({ text: wakeText(wake) });
    return { url, body, api: true, headers: { ...base, authorization: `Bearer ${secret}`, 'anthropic-version': '2023-06-01' } };
  }
  const body = JSON.stringify(wakeBody(wake));
  const headers: Record<string, string> = { ...base, 'x-tensorbank-wake-id': wake.id };
  const ts = Math.floor(Date.now() / 1000);
  if (secret && t.signing === 'github') headers['x-hub-signature-256'] = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
  if (secret && t.signing === 'standard') {
    // Standard Webhooks, the secret being whsec_ and base64 of the key.
    headers['webhook-id'] = wake.id;
    headers['webhook-timestamp'] = String(ts);
    headers['webhook-signature'] = signatures(wake.id, ts, body, [Buffer.from(secret.slice(6), 'base64')]);
  }
  if (secret && t.signing === 'hermes') {
    // Hermes Agent's Generic V2: HMAC-SHA256 hex of "timestamp.body", the timestamp within five minutes.
    headers['x-webhook-timestamp'] = String(ts);
    headers['x-webhook-signature-v2'] = createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  }
  return { url, body, headers, api: false };
}

const webhookRoute: WakeRoute = {
  kind: 'webhook',
  label: 'Work trigger (webhook, ChatGPT workspace agent, Claude Code routine)',
  // Proven against stand-in receivers in the tests; a trigger is live-verified once its own receiver answered 2xx.
  qualification: 'contract-tested',
  refuse(db, wake, ref) {
    const t = ref ? (db.prepare('SELECT principal_id, enabled FROM work_triggers WHERE id = ?').get(ref) as Pick<TriggerRow, 'principal_id' | 'enabled'> | undefined) : undefined;
    if (!t) return 'The webhook this wake goes to was removed.';
    if (t.principal_id !== wake.principal_id) return 'That webhook now wakes another connection.';
    if (!t.enabled && wake.reason !== 'test') return 'That webhook is turned off.';
    // A handoff wake only while one of its handoffs still waits for this connection (taken or closed meanwhile: not sent).
    if (liveHandoffs(db, wake)?.length === 0) return 'Its handoffs were taken or closed meanwhile.';
    return null;
  },
  async send(db, wake, ref, ctx) {
    const t = db.prepare('SELECT * FROM work_triggers WHERE id = ?').get(ref) as TriggerRow | undefined;
    if (!t) return { outcome: 'cancelled', status: 'no webhook', error: 'The webhook this wake goes to was removed.', retry: false };
    // Each attempt names only the handoffs still open to it (one closed since the first attempt is left out: QC404-3).
    const live = liveHandoffs(db, wake);
    if (live?.length === 0) return { outcome: 'cancelled', status: 'not sent', error: 'Its handoffs were taken or closed meanwhile.', retry: false };
    const sent = live ? { ...wake, event: { ...wake.event!, data: { ...wake.event!.data, handoffs: live } } } : wake;
    const r = triggerRequest(t, sent, ctx.sealKey());
    const idempotent = t.kind !== 'claude-routine';
    try {
      // A webhook the owner added may go to a tailnet machine the server's configuration lists (safefetch.ts); the API
      // kinds never do.
      const res = await ctx.poster(r.url, { headers: r.headers, body: r.body, timeoutMs: WAKE_LIMITS.timeoutMs, tailnet: t.kind === 'webhook' });
      return r.api ? apiOutcome(res.status, idempotent) : httpOutcome(res.status);
    } catch (err) {
      return idempotent ? unreachable(err, r.url) : ambiguous(err, r.url);
    }
  },
  resendAfterCutShort(db, ref) {
    // A routine has no idempotency key: one cut short may have started a session, so it isn't sent again.
    const t = ref ? (db.prepare('SELECT kind FROM work_triggers WHERE id = ?').get(ref) as { kind: string } | undefined) : undefined;
    return t?.kind !== 'claude-routine';
  },
};

const pullRoute: WakeRoute = {
  kind: 'pull',
  label: 'No wake (the agent sees it next time it asks)',
  qualification: 'live-verified',
  async send() {
    return { outcome: 'not_sent', status: 'pull', error: null, retry: false };
  },
};

const routes = new Map<string, WakeRoute>([
  [webhookRoute.kind, webhookRoute],
  [pullRoute.kind, pullRoute],
]);

/** Adds a route (or replaces one of the same kind). */
export function registerWakeRoute(r: WakeRoute): void {
  routes.set(r.kind, r);
}

export function wakeRoutes(): { kind: string; label: string; qualification: Qualification }[] {
  return [...routes.values()].map((r) => ({ kind: r.kind, label: r.label, qualification: r.qualification }));
}

/** How a wake is delivered. TensorSquare routes the Bank's wakes through its own queue by replacing this. */
export interface WakeDispatcher {
  dispatch(db: DB, wake: Wake, target: WakeTarget, ctx: WakeContext): Promise<WakeOutcome>;
}

const builtIn: WakeDispatcher = {
  async dispatch(db, wake, target, ctx) {
    const r = routes.get(target.route);
    if (!r) return { outcome: 'failed', status: 'no route', error: `No wake route "${target.route.slice(0, 30)}".`, retry: false };
    return r.send(db, wake, target.ref, ctx);
  },
};
let dispatcher: WakeDispatcher = builtIn;

export function setWakeDispatcher(d: WakeDispatcher | null): void {
  dispatcher = d ?? builtIn;
}

export function newWake(p: Omit<Wake, 'id' | 'at'> & { at?: string }): Wake {
  return { id: newId('wak'), at: p.at ?? nowIso(), ...p };
}

/**
 * Whether the wake may still go now: null if so; else why not, and whether it only waits (AI work paused) or is no
 * longer wanted at all.
 */
function stillWanted(db: DB, wake: Wake, target: WakeTarget): { why: string; waits: boolean } | null {
  if (wake.reason !== 'test' && aiPaused(db)) return { why: 'AI work is paused.', waits: true };
  const p = getPrincipal(db, wake.principal_id);
  if (!p || p.removed_at || p.status !== 'active') return { why: 'Its connection is disabled or was removed.', waits: false };
  if (wake.run_id) {
    // While its run is still going (one subscriber's delivery doesn't end another's retries: QC385-3).
    const run = db.prepare('SELECT state FROM schedule_runs WHERE id = ?').get(wake.run_id) as { state: string } | undefined;
    if (!run) return { why: 'Its schedule was removed.', waits: false };
    if (!(OPEN_STATES as readonly string[]).includes(run.state)) return { why: run.state === 'stopped' ? 'Its run was stopped.' : 'Its run has ended.', waits: false };
  }
  const why = routes.get(target.route)?.refuse?.(db, wake, target.ref) ?? null;
  return why ? { why, waits: false } : null;
}

interface DeliveryRow {
  id: string;
  wake_id: string;
  route: string;
  route_ref: string | null;
  attempt: number;
  outcome: string;
  status: string | null;
  payload: string;
}

/** A placeholder for a first attempt held back while AI work was paused (never sent). */
const HELD = 'held (paused)';
/**
 * The status of an attempt recorded but not yet handed to its route: one cut short in that state was never sent, so it is
 * sent again even on a route that never resends one cut short mid-send (a Claude Code routine: QC405-1).
 */
const PREPARED = 'prepared';

const insertRow = (db: DB, wake: Wake, target: WakeTarget, n: number, nowMs: number, outcome: string, extra: { status?: string | null; error?: string | null; next?: string | null; lease?: string | null } = {}): string => {
  const id = newId('wkd');
  db.prepare(
    'INSERT INTO wake_deliveries (id, wake_id, route, route_ref, principal_id, run_id, reason, attempt, at, status, outcome, error, next_attempt_at, lease_until, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(id, wake.id, target.route, target.ref, wake.principal_id, wake.run_id, wake.reason, n, new Date(nowMs).toISOString(), extra.status ?? null, outcome, extra.error ?? null, extra.next ?? null, extra.lease ?? null, JSON.stringify(wake));
  return id;
};

/**
 * One attempt: recorded as sending (claimed), sent, then recorded as it came out: delivered, failed for good, or to be
 * tried again (if the wake is still wanted then). An attempt cancelled while it was in flight stays cancelled.
 */
async function attempt(db: DB, rowId: string, wake: Wake, target: WakeTarget, n: number, ctx: WakeContext): Promise<WakeOutcome> {
  let out: WakeOutcome;
  // From here it may reach the receiver: no longer merely prepared.
  db.prepare("UPDATE wake_deliveries SET status = NULL WHERE id = ? AND outcome = 'sending' AND status = ?").run(rowId, PREPARED);
  try {
    out = await dispatcher.dispatch(db, wake, target, ctx);
  } catch (err) {
    out = { outcome: 'failed', status: 'error', error: `The wake could not be sent (${safeErrorText(err).slice(0, 120)}).`, retry: true };
  }
  const unwanted = out.outcome === 'failed' && out.retry ? stillWanted(db, wake, target) : null;
  // Paused meanwhile: still tried again later (the retry waits out the pause); no longer wanted: cancelled.
  const again = out.outcome === 'failed' && out.retry && n <= WAKE_LIMITS.retryAfterSec.length && wake.reason !== 'test' && (!unwanted || unwanted.waits);
  const nextAt = again ? new Date(ctx.nowMs + WAKE_LIMITS.retryAfterSec[n - 1]! * 1000).toISOString() : null;
  const outcome = out.outcome === 'failed' ? (again ? 'retrying' : unwanted && !unwanted.waits ? 'cancelled' : n > 1 ? 'gave_up' : 'failed') : out.outcome;
  const changed = db
    .prepare("UPDATE wake_deliveries SET status = ?, outcome = ?, error = ?, next_attempt_at = ?, lease_until = NULL WHERE id = ? AND outcome = 'sending'")
    .run(out.status.slice(0, 60), outcome, (unwanted && !unwanted.waits ? unwanted.why : out.error)?.slice(0, 300) ?? null, nextAt, rowId).changes;
  audit(db, { actor: 'system', action: 'wake.send', target: wake.id, outcome: out.outcome === 'delivered' || out.outcome === 'not_sent' ? 'ok' : 'error', detail: { route: target.route, reason: wake.reason, attempt: n, status: out.status, connection: wake.principal_id } });
  if (!changed) return { outcome: 'cancelled', status: out.status, error: 'Cancelled while it was being sent.', retry: false };
  if (outcome === 'cancelled') return { outcome: 'cancelled', status: out.status, error: unwanted?.why ?? null, retry: false };
  return again ? out : { ...out, retry: false };
}

/**
 * Records a wake's first attempt, ready to send (or held while AI work is paused, or cancelled if no longer wanted).
 * Called inside the caller's transaction, it commits with whatever the caller records (an event's checkpoint: QC384-11):
 * once committed, the attempt is either sent now (sendPrepared) or found by retryWakes when its claim runs out.
 */
export function prepareDelivery(db: DB, wake: Wake, target: WakeTarget, nowMs = Date.now()): { id: string | null; out: WakeOutcome | null } {
  const unwanted = stillWanted(db, wake, target);
  if (unwanted) {
    if (unwanted.waits) {
      insertRow(db, wake, target, 1, nowMs, 'retrying', { status: HELD, error: unwanted.why, next: new Date(nowMs + WAKE_LIMITS.pausedRecheckSec * 1000).toISOString() });
      return { id: null, out: { outcome: 'failed', status: HELD, error: unwanted.why, retry: true } };
    }
    insertRow(db, wake, target, 1, nowMs, 'cancelled', { status: 'not sent', error: unwanted.why });
    return { id: null, out: { outcome: 'cancelled', status: 'not sent', error: unwanted.why, retry: false } };
  }
  return { id: insertRow(db, wake, target, 1, nowMs, 'sending', { status: PREPARED, lease: new Date(nowMs + WAKE_LIMITS.claimSec * 1000).toISOString() }), out: null };
}

/**
 * Sends a prepared first attempt. Its claim is renewed first, from now: one that waited behind others (a batch, a
 * fan-out) and was taken by the retry loop meanwhile is not sent a second time (QC385-4, QC385-7).
 */
export async function sendPrepared(db: DB, rowId: string, wake: Wake, target: WakeTarget, ctx: Partial<WakeContext> & { sealKey: () => Buffer }): Promise<WakeOutcome> {
  const nowMs = ctx.nowMs ?? Date.now();
  const mine = db.prepare("UPDATE wake_deliveries SET lease_until = ? WHERE id = ? AND outcome = 'sending'").run(new Date(Date.now() + WAKE_LIMITS.claimSec * 1000).toISOString(), rowId).changes;
  if (!mine) return { outcome: 'cancelled', status: 'not sent', error: 'Taken over or cancelled before it was sent.', retry: false };
  // Still wanted, as things are now: a pause or a stop since it was prepared (while others ahead of it were being
  // sent) holds it back or calls it off, unsent (QC386-4).
  const unwanted = stillWanted(db, wake, target);
  if (unwanted?.waits) {
    db.prepare("UPDATE wake_deliveries SET outcome = 'retrying', status = ?, error = ?, next_attempt_at = ?, lease_until = NULL WHERE id = ? AND outcome = 'sending'").run(HELD, unwanted.why, new Date(Date.now() + WAKE_LIMITS.pausedRecheckSec * 1000).toISOString(), rowId);
    return { outcome: 'failed', status: HELD, error: unwanted.why, retry: true };
  }
  if (unwanted) {
    db.prepare("UPDATE wake_deliveries SET outcome = 'cancelled', status = 'not sent', error = ?, lease_until = NULL WHERE id = ? AND outcome = 'sending'").run(unwanted.why, rowId);
    return { outcome: 'cancelled', status: 'not sent', error: unwanted.why, retry: false };
  }
  return attempt(db, rowId, wake, target, 1, { poster: ctx.poster ?? defaultPoster, nowMs, sealKey: ctx.sealKey });
}

/** Sends a wake (its first attempt), logged; a failure that may be retried is tried again later (retryWakes). */
export async function deliverWake(db: DB, wake: Wake, target: WakeTarget, ctx: Partial<WakeContext> & { sealKey: () => Buffer }): Promise<WakeOutcome> {
  const p = prepareDelivery(db, wake, target, ctx.nowMs ?? Date.now());
  if (!p.id) return p.out!;
  return sendPrepared(db, p.id, wake, target, ctx);
}

/** Calls off the attempts still to come to one route reference (a subscription removed: QC384-10). */
export function cancelRef(db: DB, route: string, ref: string, why: string): number {
  return db.prepare("UPDATE wake_deliveries SET outcome = 'cancelled', error = ?, next_attempt_at = NULL, lease_until = NULL WHERE route = ? AND route_ref = ? AND outcome IN ('retrying', 'sending')").run(why, route, ref).changes;
}

/** Calls off a wake's waiting attempts (its run was stopped, its schedule removed). */
export function cancelWake(db: DB, wakeId: string, why: string): number {
  return db.prepare("UPDATE wake_deliveries SET outcome = 'cancelled', error = ?, next_attempt_at = NULL, lease_until = NULL WHERE wake_id = ? AND outcome IN ('retrying', 'sending')").run(why, wakeId).changes;
}

/**
 * Tries again the wakes whose attempt is due, and the ones cut short (an attempt still "sending" past its claim: the
 * service stopped while it was out). Each is claimed (the earlier row closed and the new attempt recorded, in one
 * transaction) before it is sent, so two checks never send it twice. A few at a time, within a time budget, so other
 * work isn't held up (QC383-16). `onOutcome` hears each result (a scheduled run's state follows its wake).
 */
let retrying = false;

export async function retryWakes(db: DB, ctx: Partial<WakeContext> & { sealKey: () => Buffer }, onOutcome?: (wake: Wake, out: WakeOutcome) => void): Promise<number> {
  if (retrying) return 0;
  retrying = true;
  try {
    const start = Date.now();
    const nowMs = ctx.nowMs ?? Date.now();
    const at = new Date(nowMs).toISOString();
    const due = db
      .prepare(
        `SELECT id, wake_id, route, route_ref, attempt, outcome, status, payload FROM wake_deliveries
          WHERE (outcome = 'retrying' AND next_attempt_at <= @at) OR (outcome = 'sending' AND lease_until <= @at)
          ORDER BY COALESCE(next_attempt_at, lease_until) LIMIT @n`,
      )
      .all({ at, n: WAKE_LIMITS.retryBatch }) as DeliveryRow[];
    let n = 0;
    for (const d of due) {
      if (Date.now() - start > WAKE_LIMITS.retryBudgetMs) break;
      const wake = JSON.parse(d.payload) as Wake;
      const target = { route: d.route, ref: d.route_ref };
      const unwanted = stillWanted(db, wake, target);
      const cutShort = d.outcome === 'sending';
      // The attempt this one follows: a first attempt held back while paused was never tried, so it is still attempt 1.
      const held = d.outcome === 'retrying' && d.status === HELD;
      const next = held ? d.attempt : d.attempt + 1;
      // Judged first: a route whose cut-short attempt may already have started the agent is never sent again, paused or not.
      // One never handed to its route (still prepared) was not sent at all: it goes again whatever the route (QC405-1).
      const noResend = cutShort && d.status !== PREPARED && routes.get(d.route)?.resendAfterCutShort?.(db, d.route_ref) === false;
      if (unwanted?.waits && !noResend) {
        // Paused still: looked at again later, nothing used up (the attempt row keeps what it came to).
        db.prepare("UPDATE wake_deliveries SET outcome = 'retrying', next_attempt_at = ?, lease_until = NULL WHERE id = ? AND outcome = ? AND (outcome <> 'sending' OR lease_until <= ?)").run(new Date(nowMs + WAKE_LIMITS.pausedRecheckSec * 1000).toISOString(), d.id, d.outcome, at);
        continue;
      }
      if (unwanted || noResend || next > WAKE_LIMITS.retryAfterSec.length + 1) {
        const why = unwanted?.why ?? (noResend ? 'It was cut short; it may or may not have started, so it is not sent again.' : cutShort ? 'It was cut short too many times.' : null);
        db.prepare(`UPDATE wake_deliveries SET outcome = ?, error = COALESCE(?, error), next_attempt_at = NULL, lease_until = NULL WHERE id = ? AND outcome = ? AND (outcome <> 'sending' OR lease_until <= ?)`).run(unwanted ? 'cancelled' : 'gave_up', why, d.id, d.outcome, at);
        onOutcome?.(wake, { outcome: unwanted ? 'cancelled' : 'failed', status: 'not sent', error: why, retry: false });
        continue;
      }
      const claimed = db
        .transaction(() => {
          // The earlier row closed (a held placeholder simply goes: it was never an attempt).
          // One cut short only while its claim is still run out: a sender that renewed it meanwhile keeps it (QC385-4).
          const closed = held
            ? db.prepare("DELETE FROM wake_deliveries WHERE id = ? AND outcome = 'retrying'").run(d.id).changes
            : db
                .prepare(`UPDATE wake_deliveries SET outcome = 'failed', error = COALESCE(error, ?), next_attempt_at = NULL, lease_until = NULL WHERE id = ? AND outcome = ? AND (? = 0 OR lease_until <= ?)`)
                .run(cutShort ? 'Cut short (TensorBank stopped while it was being sent).' : null, d.id, d.outcome, cutShort ? 1 : 0, at).changes;
          if (!closed) return null;
          return insertRow(db, wake, target, next, nowMs, 'sending', { status: PREPARED, lease: new Date(nowMs + WAKE_LIMITS.claimSec * 1000).toISOString() });
        })
        .immediate();
      if (!claimed) continue;
      const out = await attempt(db, claimed, wake, target, next, { poster: ctx.poster ?? defaultPoster, nowMs, sealKey: ctx.sealKey });
      onOutcome?.(wake, out);
      n++;
    }
    return n;
  } finally {
    retrying = false;
  }
}

export interface DeliveryView {
  id: string;
  wake_id: string;
  route: string;
  connection: string | null;
  reason: string;
  attempt: number;
  at: string;
  status: string | null;
  outcome: string;
  error: string | null;
  next_attempt_at: string | null;
}

/** The delivery log, newest first. */
export function listDeliveries(db: DB, opts: { limit?: number; scheduleId?: string } = {}): DeliveryView[] {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const rows = db
    .prepare(
      `SELECT d.id, d.wake_id, d.route, p.name AS connection, d.reason, d.attempt, d.at, d.status, d.outcome, d.error, d.next_attempt_at
         FROM wake_deliveries d LEFT JOIN principals p ON p.id = d.principal_id
        WHERE (@sid IS NULL OR d.run_id IN (SELECT id FROM schedule_runs WHERE schedule_id = @sid))
        ORDER BY d.at DESC, d.attempt DESC LIMIT @limit`,
    )
    .all({ sid: opts.scheduleId ?? null, limit }) as DeliveryView[];
  return rows;
}

/** Whether a wake has an attempt still to come (sending, or waiting to be retried). */
export function wakeInFlight(db: DB, wakeId: string): boolean {
  return !!db.prepare("SELECT 1 FROM wake_deliveries WHERE wake_id = ? AND outcome IN ('sending', 'retrying') LIMIT 1").get(wakeId);
}

/** Old delivery entries go (the newest few thousand are kept). */
export function pruneDeliveries(db: DB): number {
  const cut = db.prepare('SELECT at FROM wake_deliveries ORDER BY at DESC LIMIT 1 OFFSET ?').get(WAKE_LIMITS.keepDeliveries) as { at: string } | undefined;
  if (!cut) return 0;
  return db.prepare("DELETE FROM wake_deliveries WHERE at <= ? AND outcome NOT IN ('retrying', 'sending')").run(cut.at).changes;
}
