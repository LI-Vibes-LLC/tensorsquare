import type { PlanReason } from '@tensorsquare/contracts';
import { getSetting, setSetting } from '../db.js';
import type { Square } from '../square.js';
import { ASK_KEYS, ASK_MAX } from './asks.js';
import { dropAllIncoming, effectiveModel, type RouteId } from './store.js';

// What the server and the worker share about the ChatGPT plan, with no token in it (B2 consult 4). The worker publishes
// a status record (signed in or not, the sign-in's key and account, the last sign-in error and call error) each pass and
// whenever a token step changes it; the server and the card read only that record, the settings and the journal. This
// file never imports plan/tokens.ts or plan/worker.ts, and route files import this one, never the worker.

export const PLAN = {
  /** Settings keys (square.db; never a token). */
  route: 'plan.route',
  codexAck: 'plan.codex_ack',
  clientId: 'plan.client_id',
  account: 'plan.account',
  principal: 'plan.principal',
  /** Background work (not offered in this release: PLAN_BACKGROUND_OFFERED). */
  background: 'plan.background',
  tasks: 'plan.tasks',
  cap: 'plan.hourly_cap',
  modelsTriedAt: 'plan.models_tried_at',
  /** The worker's status record (no secrets): see PlanStatus. */
  status: 'plan.status',
  /** The owner's asks, and how the last ones ended (asks.ts). The model's settings are MODEL_KEYS (store.ts). */
  run: ASK_KEYS.run,
  outcomes: ASK_KEYS.outcomes,
  welcomed: 'plan.welcomed',
  signOut: 'plan.signout',
  signOutResult: 'plan.signout_result',
  /** The sign-in session: a sign-out, a route change or a restore starts a new one, and ends every attempt of the old. */
  gen: 'plan.gen',
  /** No plan call before then (ms), after a provider error or quota (QC-b2-18); and how many failures in a row. */
  retryAt: 'plan.retry_at',
  failures: 'plan.failures',
  restoredAt: 'plan.restored_at',
  prunedAt: 'plan.pruned_at',
} as const;

export const PLAN_LIMITS = {
  defaultCap: 30,
  maxCap: 300,
  uncertainHoldMs: 24 * 3600_000,
  refreshAheadMs: 5 * 60_000,
  rejectedRetries: 2,
  attemptMs: 10 * 60_000,
  /** The owner's asks waiting, at most (asks.ts). */
  queueMax: ASK_MAX,
  /** Journal rows and finished attempts kept (30 days of counts; attempts a day). */
  retentionMs: 30 * 86_400_000,
  attemptKeepMs: 86_400_000,
  modelsRetryMs: 5 * 60_000,
} as const;

/** Never plan work: ChatGPT-kind memory imports, and trial/evaluation items (routed to the worker their trial names). */
export const NEVER_TASKS = ['memory-import', 'playbook-eval'] as const;

/**
 * TensorBank's tasks the plan may do (its order): one list for the card, the PUT and the worker (rc2-30). Never
 * memory-import or evaluations.
 */
export const PLAN_TASKS: string[] = ['answer', 'briefing', 'brief', 'digest', 'commitments', 'summarize', 'voice-distill', 'bot-index', 'librarian', 'learn', 'conflicts', 'doc-press'].filter((t) => !NEVER_TASKS.includes(t as never));

/**
 * Background work (the owner's switch and ticked tasks) is not offered: the Bank records no cause for an item, so the
 * Square can't tell the owner's work from work another party made due (OS-16). The PUT refuses it and the card hides it.
 * The code is kept for when it returns, which needs the Bank's `cause` on work items first (consult W).
 */
export const PLAN_BACKGROUND_OFFERED: boolean = false;

const iso = (sq: Square) => new Date(sq.now()).toISOString();

export function planGen(sq: Square): number {
  const n = Number(getSetting(sq.db, PLAN.gen) ?? '0');
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

export function retryAt(sq: Square): number {
  const n = Number(getSetting(sq.db, PLAN.retryAt) ?? '');
  return Number.isFinite(n) ? n : 0;
}

export function hourlyCap(sq: Square): number {
  const n = Number(getSetting(sq.db, PLAN.cap) ?? PLAN_LIMITS.defaultCap);
  return Number.isInteger(n) && n >= 1 && n <= PLAN_LIMITS.maxCap ? n : PLAN_LIMITS.defaultCap;
}

export function callsLastHour(sq: Square): number {
  return (sq.db.prepare('SELECT COUNT(*) AS n FROM plan_calls WHERE started_at > ?').get(new Date(sq.now() - 3600_000).toISOString()) as { n: number }).n;
}

// ---- the worker's status record ----

export interface PlanErrorNote {
  state: PlanReason;
  detail: string;
  at: string;
  /** The sign-in attempt it ended, when one did: a newer attempt hides it. */
  attempt?: string;
}

/** What the worker knows and the server may show: never a token, never anything a token could be rebuilt from. */
export interface PlanStatus {
  /** No token set; one waiting for the owner to confirm its account; or a confirmed sign-in. */
  signin: 'no' | 'confirm' | 'yes';
  /** The sign-in's key (route, user, workspace, hashed), route and account label, while signed in or confirming. */
  key: string | null;
  route: RouteId | null;
  account: string | null;
  /** Why the last sign-in step failed (an exchange, an import, a device poll, a refresh OpenAI refused). */
  signin_error: PlanErrorNote | null;
  /** Why the last plan call or refresh failed, while it matters (a wait after it: see blocker). */
  call_error: PlanErrorNote | null;
}

const NO_STATUS: PlanStatus = { signin: 'no', key: null, route: null, account: null, signin_error: null, call_error: null };

export function readStatus(sq: Square): PlanStatus {
  try {
    const v = JSON.parse(getSetting(sq.db, PLAN.status) ?? 'null') as Partial<PlanStatus> | null;
    return v && typeof v === 'object' ? { ...NO_STATUS, ...v } : { ...NO_STATUS };
  } catch {
    return { ...NO_STATUS };
  }
}

/** Changes the record's named fields only, in one write-locked transaction. Written by the worker (and a restore). */
export function writeStatus(sq: Square, patch: Partial<PlanStatus>): void {
  sq.db.transaction(() => setSetting(sq.db, PLAN.status, JSON.stringify({ ...readStatus(sq), ...patch }))).immediate();
}

/** A note for the record: a reason from the shared table, its detail cut short, and when. */
export function note(sq: Square, state: PlanReason, detail = ''): PlanErrorNote {
  return { state, detail: detail.slice(0, 200), at: iso(sq) };
}

/**
 * A new sign-in session (sign-out asked, another route chosen, a restore): every attempt of the old one ends, and its
 * staged hand-offs are removed, so nothing it started can sign the Square back in (QC-b2-23).
 */
export function endAttempts(sq: Square, why: 'cancelled' | 'restored'): void {
  sq.db.transaction(() => {
    setSetting(sq.db, PLAN.gen, String(planGen(sq) + 1));
    sq.db.prepare("UPDATE plan_attempts SET state = 'cancelled', error = ?, verifier_sealed = NULL, device_sealed = NULL WHERE state NOT IN ('done', 'failed', 'expired', 'cancelled')").run(why);
  })();
  dropAllIncoming(sq);
}

/**
 * After a restore (A3 wires this beside intakeAfterRestore, before processes start): the restored Square holds no
 * tokens (secrets/plan/ isn't carried), and nothing of the old session may act. Every attempt goes, with its sealed grant;
 * calls in flight or answered are failed:restored (their leases were the old Bank's) and their replies dropped; the
 * owner's asks and their outcomes, the locks and any wait are cleared, and the status record says signed out
 * (QC-b2-25, QC-b2-26). Idempotent.
 */
export function planAfterRestore(sq: Square, at = iso(sq)): void {
  sq.db.transaction(() => {
    setSetting(sq.db, PLAN.gen, String(planGen(sq) + 1));
    sq.db.prepare('DELETE FROM plan_attempts').run();
    sq.db.prepare("UPDATE plan_calls SET state = 'failed', error = 'restored', reply_sealed = NULL, finished_at = COALESCE(finished_at, ?) WHERE state IN ('calling', 'answered')").run(at);
    sq.db.prepare('DELETE FROM plan_lock').run();
    setSetting(sq.db, PLAN.run, '[]');
    setSetting(sq.db, PLAN.outcomes, '[]');
    setSetting(sq.db, PLAN.signOut, '0');
    setSetting(sq.db, PLAN.retryAt, '');
    setSetting(sq.db, PLAN.status, JSON.stringify(NO_STATUS));
    setSetting(sq.db, PLAN.signOutResult, 'null');
    setSetting(sq.db, PLAN.restoredAt, at);
  })();
  try {
    dropAllIncoming(sq);
  } catch {
    // no plan folder: nothing staged
  }
}

// ---- the one reason the plan can't work now ----

export interface Blocker {
  state: PlanReason;
  detail: string;
  at: string | null;
}

/**
 * The one reason the plan can't work now, or null (consult 3 U; consult 4): the worker's readiness and the card's
 * state both read this. It reads the status record, the settings and the journal only: never a token file, never a
 * call out. Signed out: the last sign-in error, whatever its reason, until a newer attempt starts; else signed out. An
 * account waiting for the owner: confirm. Otherwise the newest reason still true wins: a call error while its wait lasts,
 * a model OpenAI refused, no model known, the hourly cap as it is now.
 */
export function blocker(sq: Square): Blocker | null {
  const s = readStatus(sq);
  if (s.signin === 'no') {
    // Shown until the owner starts another attempt: the newest attempt is the one that failed, or none is newer.
    const newest = sq.db.prepare('SELECT id, created_ms, state, error FROM plan_attempts WHERE gen = ? ORDER BY created_ms DESC, rowid DESC LIMIT 1').get(planGen(sq)) as { id: string; created_ms: number; state: string; error: string | null } | undefined;
    const e = s.signin_error;
    if (e && (!newest || (e.attempt ? newest.id === e.attempt : newest.created_ms <= Date.parse(e.at)))) return { state: e.state, detail: e.detail, at: e.at };
    // The owner cancelled the newest sign-in, at OpenAI (the callback notes it on the attempt: rc5-6) or on the card (rc6-13).
    if ((newest?.state === 'failed' || newest?.state === 'cancelled') && newest.error === 'cancelled') return { state: 'cancelled', detail: '', at: null };
    return { state: 'signed_out', detail: '', at: null };
  }
  if (s.signin === 'confirm') return { state: 'confirm', detail: '', at: null };
  const found: Blocker[] = [];
  // A wait after a call error lasts until its time, under that error's own reason (no list of which ones count: consult 4).
  if (retryAt(sq) > sq.now()) found.push(s.call_error ?? { state: 'unavailable', detail: '', at: null });
  const em = effectiveModel(sq);
  if (em.refused) found.push({ state: 'model_refused', detail: `Your ChatGPT plan doesn’t offer ${em.model}: choose another model.`, at: em.refusedAt });
  if (!em.model) found.push({ state: 'no_model', detail: 'Choose a model for your ChatGPT plan.', at: null });
  if (callsLastHour(sq) >= hourlyCap(sq)) found.push({ state: 'cap', detail: '', at: (sq.db.prepare('SELECT MAX(started_at) AS at FROM plan_calls').get() as { at: string | null }).at });
  // The newest first; one with no time sorts last.
  found.sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''));
  return found[0] ?? null;
}
