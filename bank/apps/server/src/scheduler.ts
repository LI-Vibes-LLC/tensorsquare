import { randomInt } from 'node:crypto';
import { audit } from './audit.js';
import { describeRule, nextDue, normalizeRule, quietUntil, RuleError, validTimeZone, wallTime, zonedToUtc, type ScheduleRule } from './cron.js';
import type { DB } from './db/db.js';
import { getPrincipal } from './principals.js';
import { ENDED_STATES, OPEN_STATES, runResults, transitionRun, type RunState } from './runs.js';
import type { Poster } from './safefetch.js';
import { findSecrets, safeErrorText } from './secrets.js';
import { aiPaused, getSetting, setSetting } from './settings.js';
import { noteTriggerOutcome, pendingFor } from './triggers.js';
import { newId, nowIso } from './util.js';
import { cancelWake, deliverWake, newWake, prepareDelivery, retryWakes, sendPrepared, wakeInFlight, wakeRoutes, type Wake, type WakeOutcome } from './wake.js';
import { eventTargets } from './events.js';

export type { RunState } from './runs.js';

// One scheduler for everything time-based (Operations → Schedules). A schedule has a rule (every so many minutes, a
// time of day on some weekdays, or a cron rule) kept in a time zone (the bank's, Settings, unless it has its own), and:
//   missed      what happens to a run that fell due while TensorBank wasn't running: caught up once, or skipped;
//   jitter      up to so many seconds added to each run, so wakes don't all land on the minute;
//   quiet       whether quiet hours (Settings) hold its runs back to when they end (wakes);
//   limits      runs a day, and items an agent may take in one run.
// Schedules are stored with their next run, so they survive restarts, and each run is claimed under a lease before it
// starts, so none fires twice. Pausing a schedule stops its future runs; stopping a run ends one under way.
//
// Built-in schedules (made as the service starts: ensureSystemSchedules) do TensorBank's own time-based work: the morning
// briefing, the weekly review, queueing AI work and checking watched questions. A wake schedule wakes one connection
// through a wake route (wake.ts), and its run is followed through its states, kept apart so "sent" is never reported as
// "ran": sent → delivered (the receiver answered 2xx) → started (the agent took work) → finished, or failed, or no-show
// (no work taken in time), or stopped by the owner. A pull route sends nothing: the run waits for the agent.

export const SCHEDULE_LIMITS = {
  max: 50,
  nameMax: 60,
  jitterMaxSec: 3600,
  runsPerDayMax: 288,
  itemsPerRunMax: 500,
  noShowMin: 5,
  noShowMax: 1440,
  /** A run's claim: a run still unfinished after this is taken to have been interrupted. */
  leaseMs: 15 * 60_000,
  /** A run this late is a missed one (TensorBank wasn't running, or was busy). */
  missedGraceMs: 5 * 60_000,
  /** A started run with no new work taken or result accepted for this long has finished. */
  idleFinishMs: 30 * 60_000,
  /** One with nothing left waiting for its connection finishes sooner. */
  doneFinishMs: 5 * 60_000,
  /** Runs kept per schedule. */
  keepRuns: 200,
  /** How long a stopped run keeps work from its connection when its schedule has no next run. */
  stopBlockMs: 24 * 3600_000,
  /** Runs this recent are kept whatever the history limit (the daily limit counts them: QC383-6). */
  keepRecentMs: 2 * 86400_000,
  /** A wake still marked sent this long with no attempt to come was never delivered (the service stopped first). */
  sentOrphanMs: 5 * 60_000,
  /** Schedules started at once in a tick (a slow receiver holds up only its own). */
  concurrency: 4,
};

export class ScheduleError extends Error {}

export const SCHEDULE_SETTINGS = { timeZone: 'schedule.time_zone', quiet: 'schedule.quiet' } as const;
export const DEFAULT_QUIET = { start: '22:00', end: '07:00' };

interface ScheduleRow {
  id: string;
  kind: string;
  name: string;
  system: number;
  rule: string;
  time_zone: string | null;
  missed: 'catchup' | 'skip';
  jitter_sec: number;
  quiet: number;
  runs_per_day: number | null;
  items_per_run: number | null;
  principal_id: string | null;
  route: string | null;
  only_if_pending: number;
  no_show_minutes: number;
  enabled: number;
  next_due_at: string | null;
  next_run_at: string | null;
  last_run_at: string | null;
  last_state: string | null;
  lease_until: string | null;
  lease_token: string | null;
  last_run_id: string | null;
  created_at: string;
  updated_at: string;
}

interface RunRow {
  id: string;
  schedule_id: string;
  due_at: string;
  at: string;
  state: RunState;
  detail: string | null;
  caught_up: number;
  principal_id: string | null;
  wake_id: string | null;
  items_cap: number | null;
  items_handed: number;
  started_at: string | null;
  last_activity_at: string | null;
  finished_at: string | null;
  blocks_until: string | null;
  delivered_at: string | null;
}

// ---------------------------------------------------------------------------------------------------------------
// Bank settings: time zone and quiet hours

/** The bank's time zone (Settings): UTC until the owner chooses one. */
export function bankTimeZone(db: DB): string {
  const tz = getSetting(db, SCHEDULE_SETTINGS.timeZone);
  return tz && validTimeZone(tz) ? tz : 'UTC';
}

/** Quiet hours (wall clock in the bank's time zone), or null when off. */
export function quietHours(db: DB): { start: string; end: string } | null {
  const raw = getSetting(db, SCHEDULE_SETTINGS.quiet);
  if (raw === 'off') return null;
  if (!raw) return DEFAULT_QUIET;
  try {
    const q = JSON.parse(raw) as { start: string; end: string };
    return q && /^\d\d:\d\d$/.test(q.start) && /^\d\d:\d\d$/.test(q.end) ? q : DEFAULT_QUIET;
  } catch {
    return DEFAULT_QUIET;
  }
}

/** Sets the bank's time zone; schedules without their own are planned again in it. */
export function setBankTimeZone(db: DB, tz: string, nowMs = Date.now()): void {
  if (!validTimeZone(tz)) throw new ScheduleError('That is not a time zone TensorBank knows (use a name such as America/New_York or Europe/London).');
  db.transaction(() => {
    setSetting(db, SCHEDULE_SETTINGS.timeZone, tz);
    // Schedules in the bank's zone, and every one keeping quiet hours (those are the bank's hours: QC383-9).
    for (const s of db.prepare('SELECT * FROM schedules WHERE time_zone IS NULL OR quiet = 1').all() as ScheduleRow[]) replan(db, s, nowMs);
  })();
}

/** Sets quiet hours ("HH:MM" to "HH:MM", or null for none); wake schedules are planned again. */
export function setQuietHours(db: DB, q: { start: string; end: string } | null, nowMs = Date.now()): void {
  const ok = (s: string) => /^([01]\d|2[0-3]):([0-5]\d)$/.test(s);
  if (q && (!ok(q.start) || !ok(q.end))) throw new ScheduleError('Give quiet hours as HH:MM to HH:MM.');
  if (q && q.start === q.end) throw new ScheduleError('Quiet hours must start and end at different times.');
  db.transaction(() => {
    setSetting(db, SCHEDULE_SETTINGS.quiet, q ? JSON.stringify({ start: q.start, end: q.end }) : 'off');
    for (const s of db.prepare('SELECT * FROM schedules WHERE quiet = 1').all() as ScheduleRow[]) replan(db, s, nowMs);
  })();
}

// ---------------------------------------------------------------------------------------------------------------
// Planning

function zoneOf(db: DB, s: Pick<ScheduleRow, 'time_zone'>): string {
  return s.time_zone && validTimeZone(s.time_zone) ? s.time_zone : bankTimeZone(db);
}

/**
 * When a run due at `due` actually goes: jitter added, held back past quiet hours (wakes). Quiet hours are the bank's,
 * in the bank's zone, whatever zone the schedule's rule is kept in (QC383-9).
 */
function runTime(db: DB, s: ScheduleRow, due: number): number {
  let run = due + (s.jitter_sec > 0 ? randomInt(0, s.jitter_sec * 1000 + 1) : 0);
  if (s.quiet) {
    const until = quietUntil(run, bankTimeZone(db), quietHours(db));
    if (until !== null) run = until + (s.jitter_sec > 0 ? randomInt(0, s.jitter_sec * 1000 + 1) : 0);
  }
  return run;
}

/** When a schedule runs next after `afterMs`: its due time (as the rule says) and run time (jitter, quiet hours). */
function plan(db: DB, s: ScheduleRow, afterMs: number, lastMs: number | null): { due: number | null; run: number | null } {
  const due = nextDue(JSON.parse(s.rule) as ScheduleRule, zoneOf(db, s), afterMs, lastMs);
  return due === null ? { due: null, run: null } : { due, run: runTime(db, s, due) };
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

/**
 * Plans a schedule's next run again (the bank's time zone or quiet hours changed). An interval keeps its beat (a time
 * zone means nothing to it): only when it actually goes is worked out again.
 */
function replan(db: DB, s: ScheduleRow, nowMs: number): void {
  const rule = JSON.parse(s.rule) as ScheduleRule;
  const p =
    rule.type === 'interval' && s.next_due_at
      ? (() => {
          const due = Math.max(Date.parse(s.next_due_at), nowMs);
          return { due, run: runTime(db, s, due) };
        })()
      : plan(db, s, nowMs, s.last_run_at ? Date.parse(s.last_run_at) : null);
  db.prepare('UPDATE schedules SET next_due_at = ?, next_run_at = ?, updated_at = ? WHERE id = ?').run(iso(p.due), iso(p.run), nowIso(), s.id);
}

// ---------------------------------------------------------------------------------------------------------------
// Kinds of schedule

export interface RunContext {
  schedule: { id: string; name: string; kind: string };
  /** When the run fell due (as the rule says), and when it actually began. */
  dueMs: number;
  nowMs: number;
  timeZone: string;
  caughtUp: boolean;
}

export interface ScheduleKind {
  kind: string;
  label: string;
  /** Does the work. A line of detail says what it came to (counts only). */
  run(db: DB, ctx: RunContext): Promise<{ state: 'finished' | 'failed' | 'skipped'; detail: string }> | { state: 'finished' | 'failed' | 'skipped'; detail: string };
}

const kinds = new Map<string, ScheduleKind>();

/** The built-in work a schedule can do (main.ts registers TensorBank's own). */
export function registerScheduleKind(k: ScheduleKind): void {
  kinds.set(k.kind, k);
}

export interface SystemSchedule {
  id: string;
  kind: string;
  name: string;
  rule: ScheduleRule;
  /** For an interval: the first run this long after the service first starts with it. */
  firstAfterMs?: number;
}

/** Makes the built-in schedules that don't exist yet (as the service starts); the owner's changes to them stay. */
export function ensureSystemSchedules(db: DB, defs: SystemSchedule[], nowMs = Date.now()): void {
  for (const d of defs) {
    const rule = normalizeRule(d.rule);
    const now = nowIso();
    const made = db
      .prepare("INSERT OR IGNORE INTO schedules (id, kind, name, system, rule, missed, created_at, updated_at) VALUES (?, ?, ?, 1, ?, 'catchup', ?, ?)")
      .run(d.id, d.kind, d.name, JSON.stringify(rule), now, now).changes;
    if (!made) continue;
    const s = db.prepare('SELECT * FROM schedules WHERE id = ?').get(d.id) as ScheduleRow;
    if (rule.type === 'interval' && d.firstAfterMs !== undefined) {
      const at = nowMs + d.firstAfterMs;
      db.prepare('UPDATE schedules SET next_due_at = ?, next_run_at = ? WHERE id = ?').run(iso(at), iso(at), d.id);
    } else replan(db, s, nowMs);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The owner's schedules (wakes)

export interface ScheduleInput {
  name?: string | undefined;
  rule?: unknown;
  time_zone?: string | null | undefined;
  missed?: 'catchup' | 'skip' | undefined;
  jitter_sec?: number | undefined;
  quiet?: boolean | undefined;
  runs_per_day?: number | null | undefined;
  items_per_run?: number | null | undefined;
  principal_id?: string | undefined;
  route?: { kind: string; ref?: string | null } | undefined;
  only_if_pending?: boolean | undefined;
  no_show_minutes?: number | undefined;
  enabled?: boolean | undefined;
}

function intIn(v: number | null | undefined, lo: number, hi: number, what: string): void {
  if (v === null || v === undefined) return;
  if (!Number.isInteger(v) || v < lo || v > hi) throw new ScheduleError(`${what} is ${lo} to ${hi}.`);
}

function checkInput(db: DB, f: ScheduleInput, wake: boolean): void {
  if (f.name !== undefined) {
    if (!f.name.trim() || f.name.length > SCHEDULE_LIMITS.nameMax) throw new ScheduleError(`Give it a name of up to ${SCHEDULE_LIMITS.nameMax} characters.`);
    if (findSecrets(f.name).length) throw new ScheduleError('Names must not contain credentials.');
  }
  if (f.time_zone !== undefined && f.time_zone !== null && !validTimeZone(f.time_zone)) throw new ScheduleError('That is not a time zone TensorBank knows.');
  if (f.missed !== undefined && f.missed !== 'catchup' && f.missed !== 'skip') throw new ScheduleError('A missed run is caught up or skipped.');
  intIn(f.jitter_sec, 0, SCHEDULE_LIMITS.jitterMaxSec, 'Jitter (seconds)');
  intIn(f.runs_per_day, 1, SCHEDULE_LIMITS.runsPerDayMax, 'Runs a day');
  intIn(f.items_per_run, 1, SCHEDULE_LIMITS.itemsPerRunMax, 'Items a run');
  intIn(f.no_show_minutes, SCHEDULE_LIMITS.noShowMin, SCHEDULE_LIMITS.noShowMax, 'The wait for the agent (minutes)');
  if (!wake && (f.principal_id !== undefined || f.route !== undefined || f.only_if_pending !== undefined || f.no_show_minutes !== undefined || f.items_per_run !== undefined)) {
    throw new ScheduleError('Only a wake schedule has a connection, a route and item limits.');
  }
  if (f.principal_id !== undefined) {
    const p = getPrincipal(db, f.principal_id);
    if (!p || p.removed_at || p.kind === 'agent') throw new ScheduleError('Choose one of your app connections (bots are woken by events, not schedules).');
  }
  if (f.route !== undefined) {
    if (!wakeRoutes().some((r) => r.kind === f.route!.kind)) throw new ScheduleError('Unknown wake route.');
    if (f.route.kind === 'webhook') {
      const t = f.route.ref ? db.prepare('SELECT principal_id FROM work_triggers WHERE id = ?').get(f.route.ref) : undefined;
      if (!t) throw new ScheduleError('Choose one of the webhooks under Operations › Workers › Wake a worker.');
    }
  }
}

function routeOf(s: Pick<ScheduleRow, 'route'>): { kind: string; ref: string | null } {
  try {
    const r = JSON.parse(s.route ?? '') as { kind?: unknown; ref?: unknown };
    return { kind: typeof r.kind === 'string' ? r.kind : 'pull', ref: typeof r.ref === 'string' ? r.ref : null };
  } catch {
    return { kind: 'pull', ref: null };
  }
}

function rule(raw: unknown): ScheduleRule {
  try {
    return normalizeRule(raw);
  } catch (err) {
    if (err instanceof RuleError) throw new ScheduleError(err.message);
    throw err;
  }
}

/** A new wake schedule: wakes one connection through a route, on a rule. */
export function createSchedule(db: DB, f: ScheduleInput & { name: string; rule: unknown; principal_id: string; route: { kind: string; ref?: string | null } }, nowMs = Date.now()): ScheduleView {
  const r = rule(f.rule);
  checkInput(db, f, true);
  if ((db.prepare('SELECT COUNT(*) AS n FROM schedules WHERE system = 0').get() as { n: number }).n >= SCHEDULE_LIMITS.max) throw new ScheduleError(`At most ${SCHEDULE_LIMITS.max} schedules.`);
  const route = routeOf({ route: JSON.stringify(f.route) });
  if (route.kind === 'webhook') {
    const t = db.prepare('SELECT principal_id FROM work_triggers WHERE id = ?').get(route.ref) as { principal_id: string };
    if (t.principal_id !== f.principal_id) throw new ScheduleError('That webhook wakes another connection; choose its own connection or another webhook.');
  }
  const id = newId('sch');
  const now = nowIso();
  db.prepare(
    `INSERT INTO schedules (id, kind, name, system, rule, time_zone, missed, jitter_sec, quiet, runs_per_day, items_per_run, principal_id, route, only_if_pending, no_show_minutes, enabled, created_at, updated_at)
     VALUES (?, 'wake', ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    f.name.trim(),
    JSON.stringify(r),
    f.time_zone ?? null,
    f.missed ?? 'catchup',
    f.jitter_sec ?? 300,
    f.quiet === false ? 0 : 1,
    f.runs_per_day ?? null,
    f.items_per_run ?? null,
    f.principal_id,
    JSON.stringify(route),
    f.only_if_pending === false ? 0 : 1,
    f.no_show_minutes ?? (route.kind === 'pull' ? 720 : 60),
    f.enabled === false ? 0 : 1,
    now,
    now,
  );
  replan(db, db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as ScheduleRow, nowMs);
  return viewOf(db, id)!;
}

/**
 * A schedule of one of the registered kinds that belongs to the owner (a repeatable job's: jobs.ts), not a built-in
 * one: no connection or route (its kind does the work), changed and paused in Operations → Schedules like any other.
 */
export function createKindSchedule(db: DB, f: Pick<ScheduleInput, 'time_zone' | 'missed' | 'jitter_sec' | 'quiet' | 'runs_per_day' | 'enabled'> & { kind: string; name: string; rule: unknown }, nowMs = Date.now()): ScheduleView {
  if (!kinds.has(f.kind)) throw new ScheduleError('That kind of schedule is not available.');
  const r = rule(f.rule);
  checkInput(db, { ...f, name: f.name }, false);
  if ((db.prepare('SELECT COUNT(*) AS n FROM schedules WHERE system = 0').get() as { n: number }).n >= SCHEDULE_LIMITS.max) throw new ScheduleError(`At most ${SCHEDULE_LIMITS.max} schedules.`);
  const id = newId('sch');
  const now = nowIso();
  db.prepare(
    `INSERT INTO schedules (id, kind, name, system, rule, time_zone, missed, jitter_sec, quiet, runs_per_day, enabled, created_at, updated_at)
     VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, f.kind, f.name.trim(), JSON.stringify(r), f.time_zone ?? null, f.missed ?? 'skip', f.jitter_sec ?? 300, f.quiet === false ? 0 : 1, f.runs_per_day ?? null, f.enabled === false ? 0 : 1, now, now);
  replan(db, db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as ScheduleRow, nowMs);
  return viewOf(db, id)!;
}

/** Changes a schedule (a built-in one: only when and how it runs, and whether it is on). */
export function updateSchedule(db: DB, id: string, f: ScheduleInput, nowMs = Date.now()): ScheduleView | null {
  const s = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as ScheduleRow | undefined;
  if (!s) return null;
  if (s.system && f.name !== undefined && f.name.trim() !== s.name) throw new ScheduleError("A built-in schedule's name can't be changed.");
  checkInput(db, f, s.kind === 'wake');
  const r = f.rule !== undefined ? rule(f.rule) : (JSON.parse(s.rule) as ScheduleRule);
  const route = f.route !== undefined ? routeOf({ route: JSON.stringify(f.route) }) : routeOf(s);
  const principal = f.principal_id ?? s.principal_id;
  if (s.kind === 'wake' && route.kind === 'webhook') {
    const t = db.prepare('SELECT principal_id FROM work_triggers WHERE id = ?').get(route.ref) as { principal_id: string } | undefined;
    if (!t || t.principal_id !== principal) throw new ScheduleError('That webhook wakes another connection; choose its own connection or another webhook.');
  }
  const pick = <T>(v: T | undefined, old: T): T => (v === undefined ? old : v);
  const wasEnabled = s.enabled === 1;
  const enabled = f.enabled === undefined ? wasEnabled : f.enabled;
  db.prepare(
    `UPDATE schedules SET name = ?, rule = ?, time_zone = ?, missed = ?, jitter_sec = ?, quiet = ?, runs_per_day = ?, items_per_run = ?, principal_id = ?, route = ?,
       only_if_pending = ?, no_show_minutes = ?, enabled = ?, updated_at = ? WHERE id = ?`,
  ).run(
    f.name !== undefined && !s.system ? f.name.trim() : s.name,
    JSON.stringify(r),
    f.time_zone === undefined ? s.time_zone : f.time_zone,
    pick(f.missed, s.missed),
    pick(f.jitter_sec, s.jitter_sec),
    f.quiet === undefined ? s.quiet : f.quiet ? 1 : 0,
    f.runs_per_day === undefined ? s.runs_per_day : f.runs_per_day,
    f.items_per_run === undefined ? s.items_per_run : f.items_per_run,
    s.kind === 'wake' ? principal : null,
    s.kind === 'wake' ? JSON.stringify(route) : null,
    f.only_if_pending === undefined ? s.only_if_pending : f.only_if_pending ? 1 : 0,
    pick(f.no_show_minutes, s.no_show_minutes),
    enabled ? 1 : 0,
    nowIso(),
    id,
  );
  const fresh = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as ScheduleRow;
  // Planned again when when it runs changed, or when it is turned back on (from now: a paused schedule's missed runs
  // aren't caught up).
  const changed = f.rule !== undefined || f.time_zone !== undefined || f.jitter_sec !== undefined || f.quiet !== undefined;
  if (changed || (!wasEnabled && enabled)) {
    const p = plan(db, fresh, nowMs, !wasEnabled && enabled ? null : fresh.last_run_at ? Date.parse(fresh.last_run_at) : null);
    db.prepare('UPDATE schedules SET next_due_at = ?, next_run_at = ? WHERE id = ?').run(iso(p.due), iso(p.run), id);
  }
  return viewOf(db, id);
}

export function deleteSchedule(db: DB, id: string): boolean {
  const s = db.prepare('SELECT system FROM schedules WHERE id = ?').get(id) as { system: number } | undefined;
  if (!s) return false;
  if (s.system) throw new ScheduleError("A built-in schedule can be paused, not removed.");
  return db.transaction(() => {
    // Its wakes still to be sent or retried are called off with it (QC383-5).
    for (const r of db.prepare('SELECT wake_id FROM schedule_runs WHERE schedule_id = ? AND wake_id IS NOT NULL').all(id) as { wake_id: string }[]) cancelWake(db, r.wake_id, 'Its schedule was removed.');
    return db.prepare('DELETE FROM schedules WHERE id = ?').run(id).changes > 0;
  })();
}

// ---------------------------------------------------------------------------------------------------------------
// Running

export interface TickContext {
  sealKey: () => Buffer;
  playbooksDir: string;
  poster?: Poster | undefined;
  nowMs?: number | undefined;
}

function insertRun(db: DB, s: ScheduleRow, r: { dueMs: number; nowMs: number; state: RunState; detail: string | null; caughtUp: boolean; principal_id?: string | null; items_cap?: number | null }): string {
  const id = newId('run');
  db.prepare(
    'INSERT INTO schedule_runs (id, schedule_id, due_at, at, state, detail, caught_up, principal_id, items_cap, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    id,
    s.id,
    new Date(r.dueMs).toISOString(),
    new Date(r.nowMs).toISOString(),
    r.state,
    r.detail,
    r.caughtUp ? 1 : 0,
    r.principal_id ?? null,
    r.items_cap ?? null,
    (ENDED_STATES as readonly string[]).includes(r.state) ? new Date(r.nowMs).toISOString() : null,
  );
  // The schedule's summary follows this run as it goes on (QC383-14).
  db.prepare('UPDATE schedules SET last_run_id = ? WHERE id = ?').run(id, s.id);
  return id;
}

/** A wake schedule's run: wakes its connection (if there is work for it), through its route. */
async function runWake(db: DB, s: ScheduleRow, due: number, now: number, caughtUp: boolean, ctx: TickContext): Promise<{ state: RunState; detail: string }> {
  const base = { dueMs: due, nowMs: now, caughtUp, principal_id: s.principal_id };
  if (aiPaused(db)) {
    insertRun(db, s, { ...base, state: 'skipped', detail: 'AI work is paused (Settings): no agent is woken.' });
    return { state: 'skipped', detail: 'AI work is paused.' };
  }
  const p = s.principal_id ? pendingFor(db, ctx.playbooksDir, s.principal_id) : null;
  if (!p) {
    insertRun(db, s, { ...base, state: 'failed', detail: 'Its connection is disabled or was removed.' });
    return { state: 'failed', detail: 'Connection disabled or removed.' };
  }
  if (s.only_if_pending && p.pending === 0) {
    insertRun(db, s, { ...base, state: 'skipped', detail: `Nothing was waiting for ${p.name}.` });
    return { state: 'skipped', detail: 'Nothing waiting.' };
  }
  // One run at a time for a connection: one still under way isn't joined by another.
  const open = db.prepare(`SELECT at FROM schedule_runs WHERE principal_id = ? AND state IN (${OPEN_STATES.map(() => '?').join(', ')}) ORDER BY at DESC LIMIT 1`).get(s.principal_id, ...OPEN_STATES) as { at: string } | undefined;
  if (open) {
    insertRun(db, s, { ...base, state: 'skipped', detail: `A run for ${p.name} that began ${open.at.slice(0, 16).replace('T', ' ')} UTC is still under way.` });
    return { state: 'skipped', detail: 'A run is still under way.' };
  }
  const route = routeOf(s);
  const runId = insertRun(db, s, { ...base, state: route.kind === 'pull' ? 'waiting' : 'sent', detail: route.kind === 'pull' ? `Waiting for ${p.name} to ask for work (nothing is sent on this route).` : null, items_cap: s.items_per_run });
  const wake = newWake({ principal_id: s.principal_id!, connection: p.name, reason: 'schedule', schedule_id: s.id, run_id: runId, pending: p.pending, by_task: p.by_task, at: new Date(now).toISOString() });
  db.prepare('UPDATE schedule_runs SET wake_id = ? WHERE id = ?').run(wake.id, runId);
  if (route.kind === 'pull') return { state: 'waiting', detail: 'Waiting for the agent.' };
  if (route.kind === 'mcp-events') {
    // One delivery per schedule.fired subscription of the connection, each recorded, checked and retried on its own
    // (QC384-3, -6, -7); the run follows the best of them.
    const targets = eventTargets(db, s.principal_id!, s.id);
    if (!targets.length) {
      transitionRun(db, runId, ['sent'], 'failed', `${p.name} has no live schedule.fired subscription (ask it to subscribe again).`, Date.now());
      return { state: 'failed', detail: 'No subscription.' };
    }
    const data = { schedule_id: s.id, schedule: s.name, run_id: runId, pending: p.pending, by_task: p.by_task };
    // Every delivery recorded before any is sent (one transaction), so a restart in the middle leaves the rest to the
    // retry loop instead of losing them (QC385-4); each is then sent with its claim renewed as it goes (sendPrepared).
    const prepared = db.transaction(() =>
      targets.map((t) => {
        const w: Wake = { ...wake, event: { name: 'schedule.fired', data, generation: t.generation } };
        const target = { route: 'mcp-events', ref: t.ref };
        return { w, target, ...prepareDelivery(db, w, target, Date.now()) };
      }),
    )();
    const outs: WakeOutcome[] = [];
    for (const x of prepared) outs.push(x.id ? await sendPrepared(db, x.id, x.w, x.target, { sealKey: ctx.sealKey, poster: ctx.poster, nowMs: ctx.nowMs ?? Date.now() }) : x.out!);
    return followWake(db, wake, outs.find((o) => o.outcome === 'delivered') ?? outs.find((o) => o.retry) ?? outs[0]!, null, Date.now());
  }
  const out = await deliverWake(db, wake, { route: route.kind, ref: route.ref }, { sealKey: ctx.sealKey, poster: ctx.poster, nowMs: now });
  return followWake(db, wake, out, route.kind === 'webhook' ? route.ref : null, Date.now());
}

/** A wake's run follows what became of the wake (its first attempt, or a retry). Only a run still at "sent" moves. */
function followWake(db: DB, wake: Wake, out: WakeOutcome, triggerId: string | null, nowMs: number): { state: RunState; detail: string } {
  if (triggerId && out.outcome !== 'cancelled') noteTriggerOutcome(db, triggerId, out, nowMs);
  if (!wake.run_id) return { state: out.outcome === 'delivered' ? 'delivered' : 'failed', detail: out.status };
  if (out.outcome === 'delivered') {
    // Its no-show wait counts from now, not from when the run began (QC383-13).
    transitionRun(db, wake.run_id, ['sent'], 'delivered', `Delivered (${out.status}).`, nowMs, { delivered_at: new Date(nowMs).toISOString() });
    return { state: 'delivered', detail: out.status };
  }
  if (wakeInFlight(db, wake.id)) {
    db.prepare("UPDATE schedule_runs SET detail = ? WHERE id = ? AND state = 'sent'").run(`Not delivered yet (${out.status}); trying again.`, wake.run_id);
    return { state: 'sent', detail: out.status };
  }
  const why = out.outcome === 'cancelled' && out.error ? `The wake was not sent (${out.error.replace(/\.$/, '')}).` : `The wake was not delivered (${out.status}).`;
  transitionRun(db, wake.run_id, ['sent'], 'failed', why, nowMs);
  return { state: 'failed', detail: out.status };
}

/** Claims a schedule's run (a lease), so no other check starts it too. Returns the lease token, or null. */
function claim(db: DB, id: string, nowMs: number, due: boolean): { s: ScheduleRow; token: string } | null {
  return db
    .transaction(() => {
      const s = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as ScheduleRow | undefined;
      if (!s) return null;
      if (due && (!s.enabled || !s.next_run_at || Date.parse(s.next_run_at) > nowMs)) return null;
      if (s.lease_until && Date.parse(s.lease_until) > nowMs) return null;
      const token = newId('lse');
      db.prepare('UPDATE schedules SET lease_until = ?, lease_token = ? WHERE id = ?').run(new Date(nowMs + SCHEDULE_LIMITS.leaseMs).toISOString(), token, id);
      return { s, token };
    })
    .immediate();
}

/** The start of the calendar day an instant falls on, in a zone (midnight, or the first instant after it). */
function startOfDay(ms: number, tz: string): number {
  const w = wallTime(ms, tz);
  return zonedToUtc({ year: w.year, month: w.month, day: w.day, hour: 0, minute: 0 }, tz);
}

/** Runs (not skipped) since the start of today in the schedule's zone: "a day" is the calendar day there (QC383-7). */
function runsToday(db: DB, s: Pick<ScheduleRow, 'id' | 'time_zone'>, nowMs: number): number {
  const since = new Date(startOfDay(nowMs, zoneOf(db, s))).toISOString();
  return (db.prepare("SELECT COUNT(*) AS n FROM schedule_runs WHERE schedule_id = ? AND at >= ? AND state <> 'skipped'").get(s.id, since) as { n: number }).n;
}

/**
 * Runs one schedule now: due (its time came: missed runs, quiet hours and the daily limit apply) or asked for by the
 * owner (Run now). Returns the run's state, or null if it couldn't be claimed (already running).
 */
async function execute(db: DB, id: string, ctx: TickContext, manual: boolean): Promise<{ state: RunState; detail: string } | null> {
  const now = ctx.nowMs ?? Date.now();
  const c = claim(db, id, now, !manual);
  if (!c) return null;
  const { s, token } = c;
  const dueMs = s.next_due_at ? Date.parse(s.next_due_at) : now;
  const runAt = s.next_run_at ? Date.parse(s.next_run_at) : now;
  const tz = zoneOf(db, s);
  let outcome: { state: RunState; detail: string };
  let ran = true;
  try {
    const late = !manual && now - runAt > SCHEDULE_LIMITS.missedGraceMs;
    const quietEnd = !manual && s.quiet ? quietUntil(now, bankTimeZone(db), quietHours(db)) : null;
    if (quietEnd !== null) {
      // Quiet hours began after it was planned: held back to their end (nothing recorded; it runs then).
      db.prepare('UPDATE schedules SET next_run_at = ?, lease_until = NULL, lease_token = NULL WHERE id = ? AND lease_token = ?').run(iso(quietEnd), s.id, token);
      return null;
    }
    if (late && s.missed === 'skip') {
      insertRun(db, s, { dueMs, nowMs: now, state: 'skipped', detail: 'Missed while TensorBank was not running; this schedule skips missed runs.', caughtUp: false, principal_id: s.principal_id });
      outcome = { state: 'skipped', detail: 'Missed.' };
      ran = false;
    } else if (!manual && s.runs_per_day !== null && runsToday(db, s, now) >= s.runs_per_day) {
      insertRun(db, s, { dueMs, nowMs: now, state: 'skipped', detail: `Its limit of ${s.runs_per_day} run${s.runs_per_day === 1 ? '' : 's'} a day is reached.`, caughtUp: false, principal_id: s.principal_id });
      outcome = { state: 'skipped', detail: 'Daily limit reached.' };
      ran = false;
    } else if (s.kind === 'wake') {
      outcome = await runWake(db, s, manual ? now : dueMs, now, late, ctx);
    } else {
      const k = kinds.get(s.kind);
      const runId = insertRun(db, s, { dueMs: manual ? now : dueMs, nowMs: now, state: 'running', detail: manual ? 'Run now (by the owner).' : late ? 'Caught up (missed while TensorBank was not running).' : null, caughtUp: late });
      if (!k) {
        transitionRun(db, runId, ['running'], 'failed', 'This kind of schedule is not available.', now);
        outcome = { state: 'failed', detail: 'Unknown kind.' };
      } else {
        try {
          const r = await k.run(db, { schedule: { id: s.id, name: s.name, kind: s.kind }, dueMs: manual ? now : dueMs, nowMs: now, timeZone: tz, caughtUp: late });
          transitionRun(db, runId, ['running'], r.state, r.detail, Date.now());
          outcome = r;
        } catch (err) {
          const why = safeErrorText(err).slice(0, 200);
          transitionRun(db, runId, ['running'], 'failed', `It failed (${why}).`, Date.now());
          outcome = { state: 'failed', detail: why };
        }
      }
    }
  } catch (err) {
    outcome = { state: 'failed', detail: safeErrorText(err).slice(0, 200) };
    console.error(JSON.stringify({ level: 'error', msg: 'schedule run failed', schedule: s.id, error: outcome.detail }));
  }
  // Planned from now: runs missed while TensorBank was down come to one (caught up) or none (skipped). A Run now leaves
  // the next planned run where it was.
  const fresh = db.prepare('SELECT * FROM schedules WHERE id = ?').get(s.id) as ScheduleRow | undefined;
  if (fresh && fresh.lease_token === token) {
    const p = manual ? { due: fresh.next_due_at ? Date.parse(fresh.next_due_at) : null, run: fresh.next_run_at ? Date.parse(fresh.next_run_at) : null } : plan(db, fresh, now, now);
    db.prepare('UPDATE schedules SET last_run_at = ?, last_state = ?, next_due_at = ?, next_run_at = ?, lease_until = NULL, lease_token = NULL WHERE id = ?').run(
      ran || manual ? new Date(now).toISOString() : fresh.last_run_at,
      outcome.state,
      iso(p.due),
      iso(p.run),
      s.id,
    );
  }
  return outcome;
}

/** Owner: runs a schedule now, whatever its plan (its next planned run stays). */
export async function runScheduleNow(db: DB, id: string, ctx: TickContext): Promise<{ state: RunState; detail: string } | null> {
  if (!db.prepare('SELECT 1 FROM schedules WHERE id = ?').get(id)) throw new ScheduleError('No such schedule.');
  return execute(db, id, ctx, true);
}

/**
 * Moves runs under way along: wakes nobody took up become no-shows (counted from delivery), started runs that went quiet
 * have finished, a wake left at "sent" with no attempt to come failed, and a job cut short by a restart failed.
 */
export function progressRuns(db: DB, playbooksDir: string, nowMs = Date.now()): number {
  let n = 0;
  const open = db
    .prepare(
      `SELECT r.*, s.no_show_minutes FROM schedule_runs r JOIN schedules s ON s.id = r.schedule_id
        WHERE r.state IN ('sent', 'delivered', 'waiting', 'started', 'running')`,
    )
    .all() as (RunRow & { no_show_minutes: number })[];
  for (const r of open) {
    const at = Date.parse(r.at);
    if (r.state === 'running') {
      if (nowMs - at > SCHEDULE_LIMITS.leaseMs && transitionRun(db, r.id, ['running'], 'failed', 'Interrupted (TensorBank stopped while it ran).', nowMs)) n++;
      continue;
    }
    if (r.state === 'sent') {
      // Its wake no longer has an attempt to come (the service stopped before the first was recorded, say): it was never
      // delivered (QC383-2).
      if (nowMs - at > SCHEDULE_LIMITS.sentOrphanMs && (!r.wake_id || !wakeInFlight(db, r.wake_id))) {
        const delivered = r.wake_id && db.prepare("SELECT 1 FROM wake_deliveries WHERE wake_id = ? AND outcome = 'delivered'").get(r.wake_id);
        if (delivered) transitionRun(db, r.id, ['sent'], 'delivered', 'Delivered.', nowMs, { delivered_at: new Date(nowMs).toISOString() });
        else if (transitionRun(db, r.id, ['sent'], 'failed', 'The wake was not delivered (no attempt was left to make).', nowMs)) n++;
      }
      continue;
    }
    if (r.state === 'delivered' || r.state === 'waiting') {
      const from = r.state === 'delivered' ? Date.parse(r.delivered_at ?? r.at) : at;
      if (nowMs - from > r.no_show_minutes * 60_000 && transitionRun(db, r.id, [r.state], 'no_show', `No work was taken within ${r.no_show_minutes} minutes of the ${r.state === 'waiting' ? 'run' : 'wake being delivered'}.`, nowMs)) n++;
      continue;
    }
    // Started: finished once nothing new happened for a while (sooner when nothing is left waiting for it). Results are
    // counted for the work this run handed out only (QC383-12).
    const last = Date.parse(r.last_activity_at ?? r.started_at ?? r.at);
    const left = r.principal_id ? (pendingFor(db, playbooksDir, r.principal_id)?.pending ?? 0) : 0;
    if (nowMs - last > SCHEDULE_LIMITS.idleFinishMs || (left === 0 && nowMs - last > SCHEDULE_LIMITS.doneFinishMs)) {
      const accepted = r.principal_id ? runResults(db, r.id, r.principal_id) : 0;
      const why = left === 0 ? 'nothing left waiting' : `no activity for ${Math.round(SCHEDULE_LIMITS.idleFinishMs / 60_000)} minutes`;
      if (transitionRun(db, r.id, ['started'], 'finished', `${r.items_handed} item${r.items_handed === 1 ? '' : 's'} handed out, ${accepted} result${accepted === 1 ? '' : 's'} accepted (${why}).`, nowMs)) n++;
    }
  }
  return n;
}

/** Owner: stops a run under way. Its connection is given no more work until the schedule's next run. */
export function stopRun(db: DB, runId: string, nowMs = Date.now()): RunView {
  const r = db.prepare('SELECT * FROM schedule_runs WHERE id = ?').get(runId) as RunRow | undefined;
  if (!r) throw new ScheduleError('No such run.');
  if (!(OPEN_STATES as readonly string[]).includes(r.state)) throw new ScheduleError(r.state === 'running' ? "TensorBank's own jobs finish in moments; this one can't be stopped." : 'This run has already ended.');
  // Until the schedule's next run after now: while a due run is still being sent, the schedule's next_run_at is still
  // the one under way, so the next one is worked out from its rule (QC384-15).
  const s = db.prepare('SELECT * FROM schedules WHERE id = ?').get(r.schedule_id) as ScheduleRow | undefined;
  const planned = s?.next_run_at ? Date.parse(s.next_run_at) : NaN;
  const next = Number.isFinite(planned) && planned > nowMs ? planned : s ? (plan(db, s, nowMs, nowMs).run ?? Infinity) : Infinity;
  const until = Math.min(next, nowMs + SCHEDULE_LIMITS.stopBlockMs);
  db.transaction(() => {
    if (!transitionRun(db, runId, OPEN_STATES, 'stopped', `Stopped by the owner after ${r.items_handed} item${r.items_handed === 1 ? '' : 's'} were handed out. An agent already working may still finish what it took.`, nowMs, { blocks_until: new Date(until).toISOString() })) {
      throw new ScheduleError('This run has already ended.');
    }
    // Its wake's attempts still to come are called off, one in flight included (it stays cancelled when it returns).
    if (r.wake_id) cancelWake(db, r.wake_id, 'Its run was stopped.');
  })();
  return runView(db, runId)!;
}

/** Owner: lets a stopped run's connection take work again now. */
export function releaseRun(db: DB, runId: string): RunView {
  const r = db.prepare('SELECT state FROM schedule_runs WHERE id = ?').get(runId) as { state: string } | undefined;
  if (!r) throw new ScheduleError('No such run.');
  db.prepare('UPDATE schedule_runs SET blocks_until = NULL WHERE id = ?').run(runId);
  return runView(db, runId)!;
}

/** Old runs go: each schedule keeps its latest few hundred, and every run of the last two days (QC383-6). */
export function pruneRuns(db: DB, nowMs = Date.now()): number {
  let n = 0;
  const recent = new Date(nowMs - SCHEDULE_LIMITS.keepRecentMs).toISOString();
  for (const { id } of db.prepare('SELECT id FROM schedules').all() as { id: string }[]) {
    n += db
      .prepare(
        `DELETE FROM schedule_runs WHERE schedule_id = ? AND id NOT IN (SELECT id FROM schedule_runs WHERE schedule_id = ? ORDER BY at DESC LIMIT ?)
           AND at < ? AND blocks_until IS NULL AND state NOT IN (${OPEN_STATES.map(() => '?').join(', ')})`,
      )
      .run(id, id, SCHEDULE_LIMITS.keepRuns, recent, ...OPEN_STATES).changes;
  }
  return n;
}

/** Runs the due schedules a few at a time: one slow receiver holds up only its own (QC383-16). */
async function runDue(db: DB, ctx: TickContext): Promise<number> {
  const due = db.prepare('SELECT id FROM schedules WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at').all(new Date(ctx.nowMs ?? Date.now()).toISOString()) as { id: string }[];
  let ran = 0;
  let next = 0;
  const worker = async () => {
    while (next < due.length) {
      const { id } = due[next++]!;
      // The clock as each one starts (a slow one before it doesn't make it look late).
      if (await execute(db, id, { ...ctx, nowMs: ctx.nowMs ?? Date.now() }, false)) ran++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(SCHEDULE_LIMITS.concurrency, due.length) }, worker));
  return ran;
}

let ticking = false;

/** The scheduler's minute: runs moved along, then every schedule whose time has come. Wake retries go separately (retryTick). */
export async function tick(db: DB, ctx: TickContext): Promise<number> {
  if (ticking) return 0;
  ticking = true;
  try {
    progressRuns(db, ctx.playbooksDir, ctx.nowMs ?? Date.now());
    return await runDue(db, ctx);
  } finally {
    ticking = false;
  }
}

/** Wake retries, apart from the schedules (so a slow receiver can't make a schedule late), each run following its wake. */
export async function retryTick(db: DB, ctx: TickContext): Promise<number> {
  return retryWakes(db, { sealKey: ctx.sealKey, poster: ctx.poster, nowMs: ctx.nowMs ?? Date.now() }, (wake, out) => {
    const ref = db.prepare('SELECT route, route_ref FROM wake_deliveries WHERE wake_id = ? ORDER BY attempt DESC LIMIT 1').get(wake.id) as { route: string; route_ref: string | null } | undefined;
    followWake(db, wake, out, ref?.route === 'webhook' ? ref.route_ref : null, Date.now());
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Views

export interface ScheduleView {
  id: string;
  kind: string;
  kind_label: string;
  name: string;
  system: boolean;
  rule: ScheduleRule;
  rule_text: string;
  time_zone: string;
  own_time_zone: string | null;
  missed: 'catchup' | 'skip';
  jitter_sec: number;
  quiet: boolean;
  runs_per_day: number | null;
  items_per_run: number | null;
  principal_id: string | null;
  connection: string | null;
  route: { kind: string; ref: string | null } | null;
  route_label: string | null;
  route_qualification: string | null;
  only_if_pending: boolean;
  no_show_minutes: number;
  enabled: boolean;
  next_due_at: string | null;
  next_run_at: string | null;
  last_run_at: string | null;
  last_state: string | null;
  runs_today: number;
  open_run: RunView | null;
}

export interface RunView {
  id: string;
  schedule_id: string;
  due_at: string;
  at: string;
  state: RunState;
  detail: string | null;
  caught_up: boolean;
  connection: string | null;
  items_cap: number | null;
  items_handed: number;
  started_at: string | null;
  finished_at: string | null;
  blocking: boolean;
  deliveries: { attempt: number; at: string; status: string | null; outcome: string }[];
}

function runView(db: DB, id: string, nowMs = Date.now()): RunView | null {
  const r = db.prepare('SELECT r.*, p.name AS connection FROM schedule_runs r LEFT JOIN principals p ON p.id = r.principal_id WHERE r.id = ?').get(id) as (RunRow & { connection: string | null }) | undefined;
  if (!r) return null;
  const deliveries = r.wake_id ? (db.prepare('SELECT attempt, at, status, outcome FROM wake_deliveries WHERE wake_id = ? ORDER BY attempt').all(r.wake_id) as RunView['deliveries']) : [];
  return {
    id: r.id,
    schedule_id: r.schedule_id,
    due_at: r.due_at,
    at: r.at,
    state: r.state,
    detail: r.detail,
    caught_up: r.caught_up === 1,
    connection: r.connection,
    items_cap: r.items_cap,
    items_handed: r.items_handed,
    started_at: r.started_at,
    finished_at: r.finished_at,
    blocking: !!r.blocks_until && Date.parse(r.blocks_until) > nowMs,
    deliveries,
  };
}

const KIND_LABELS: Record<string, string> = { wake: 'Wake an agent' };

function viewOf(db: DB, id: string, nowMs = Date.now()): ScheduleView | null {
  const s = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as ScheduleRow | undefined;
  if (!s) return null;
  const r = JSON.parse(s.rule) as ScheduleRule;
  const route = s.kind === 'wake' ? routeOf(s) : null;
  const info = route ? wakeRoutes().find((x) => x.kind === route.kind) : undefined;
  const p = s.principal_id ? getPrincipal(db, s.principal_id) : undefined;
  const open = s.kind === 'wake' ? (db.prepare(`SELECT id FROM schedule_runs WHERE schedule_id = ? AND state IN (${OPEN_STATES.map(() => '?').join(', ')}) ORDER BY at DESC LIMIT 1`).get(s.id, ...OPEN_STATES) as { id: string } | undefined) : undefined;
  return {
    id: s.id,
    kind: s.kind,
    kind_label: kinds.get(s.kind)?.label ?? KIND_LABELS[s.kind] ?? s.kind,
    name: s.name,
    system: s.system === 1,
    rule: r,
    rule_text: describeRule(r),
    time_zone: zoneOf(db, s),
    own_time_zone: s.time_zone,
    missed: s.missed,
    jitter_sec: s.jitter_sec,
    quiet: s.quiet === 1,
    runs_per_day: s.runs_per_day,
    items_per_run: s.items_per_run,
    principal_id: s.principal_id,
    connection: p && !p.removed_at ? p.name : null,
    route,
    route_label: info?.label ?? null,
    route_qualification: info?.qualification ?? null,
    only_if_pending: s.only_if_pending === 1,
    no_show_minutes: s.no_show_minutes,
    enabled: s.enabled === 1,
    next_due_at: s.next_due_at,
    next_run_at: s.next_run_at,
    last_run_at: s.last_run_at,
    // As its latest run is now, not as it was when the run began (QC383-14).
    last_state: (s.last_run_id ? (db.prepare('SELECT state FROM schedule_runs WHERE id = ?').get(s.last_run_id) as { state: string } | undefined)?.state : undefined) ?? s.last_state,
    runs_today: runsToday(db, s, nowMs),
    open_run: open ? runView(db, open.id, nowMs) : null,
  };
}

export function listSchedules(db: DB): ScheduleView[] {
  return (db.prepare('SELECT id FROM schedules ORDER BY system DESC, name').all() as { id: string }[]).map((r) => viewOf(db, r.id)!);
}

export function getSchedule(db: DB, id: string): ScheduleView | null {
  return viewOf(db, id);
}

export function listRuns(db: DB, scheduleId: string, limit = 50): RunView[] {
  return (db.prepare('SELECT id FROM schedule_runs WHERE schedule_id = ? ORDER BY at DESC, rowid DESC LIMIT ?').all(scheduleId, Math.min(Math.max(limit, 1), 200)) as { id: string }[]).map((r) => runView(db, r.id)!);
}

/** Audit helper for the admin routes. */
export function auditSchedule(db: DB, action: string, target: string, detail: Record<string, unknown>, ip: string | null): void {
  audit(db, { actor: 'owner', action: `schedule.${action}`, target, outcome: 'ok', detail, ip });
}
