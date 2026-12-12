import { randomInt } from 'node:crypto';
import * as z from 'zod';
import { newId, SquareError } from '@tensorsquare/contracts';
import { findSecrets } from '@tensorsquare/policy';
import { getSetting, setSetting } from '../db.js';
import { getPrincipal, type Principal } from '../principals.js';
import type { Square } from '../square.js';
import { notify } from '../work/work.js';
import { describeRule, nextDue, normalizeRule, parseCron, quietUntil, RuleError, validTimeZone, wallTime, zonedDate, type ScheduleRule } from './cron.js';

// Schedules (B21; TensorBank 0.7's scheduling, for the Square's agents). The owner sets when one of their agents is
// woken: every so many minutes, at a time of day (on chosen weekdays) or by a cron rule, in their time zone. At each run
// the agent is given a notice ("Scheduled: <name>", with the owner's own words for it), and the notice wakes it by every
// route it has: its square_wake_subscribe address, its MCP Events subscriptions (inbox.waiting, schedule.fired), or, for
// an agent that pulls, the next time it looks. The Square decides when; the run never carries anything but the owner's
// words. The rules for time (wall clock in a zone, the night the clocks change, cron's day-of-month or weekday) are
// TensorBank's own (cron.ts, an exact copy: dev/vendor-detector.sh).
//
// Each run is claimed before it happens (one transaction admits it to history, gives the notice and moves the schedule
// on: QC70-7), so none runs twice and none goes unrecorded; a run that fell due while the Square wasn't running is caught
// up once or skipped, as the schedule says. Quiet hours (the owner's, in the owner's time zone: QC70-8) hold a run until
// they end. A Square that is paused runs nothing: its runs are taken up again by the missed-run rule once it resumes.
// Anti-routines (spec, TensorHall): how many runs a day a rule makes is shown, with a warning when it is many, and a
// schedule whose agent hasn't looked at its last runs is marked idle.

export const SCHEDULE_LIMITS = {
  perSquare: 50,
  nameMax: 80,
  promptMax: 1000,
  runsPerDayMax: 96,
  jitterMaxSec: 600,
  /** Runs kept, per schedule, for the list (the daily caps are counted apart: QC70-4). */
  keepRuns: 50,
  /** More runs a day than this, and the owner is warned (a 15-minute routine runs almost 100 times a day). */
  warnRunsPerDay: 24,
  /** Unread notices of this many last runs in a row: the schedule is idle. */
  idleAfter: 3,
} as const;

export const DEFAULT_QUIET = { start: '22:00', end: '07:00' };
const TZ = 'schedule_time_zone';
const TZ_REV = 'schedule_time_zone_rev';
const QUIET = 'schedule_quiet';

export function squareTimeZone(sq: Square): string {
  const tz = getSetting(sq.db, TZ);
  return tz && validTimeZone(tz) ? tz : 'UTC';
}

/** The owner's choice of time zone and its number (bank/timezone.ts sends it numbered: QC70-12); null until chosen. */
export function chosenTimeZone(sq: Square): { time_zone: string; rev: number } | null {
  // Both in one statement (QC71-4): never a zone from before a change with the number from after it.
  const r = sq.db.prepare('SELECT (SELECT v FROM settings WHERE k = ?) AS tz, (SELECT v FROM settings WHERE k = ?) AS rev').get(TZ, TZ_REV) as { tz: string | null; rev: string | null };
  return r.tz && validTimeZone(r.tz) ? { time_zone: r.tz, rev: Number(r.rev ?? '1') } : null;
}

/**
 * The owner's zone numbered above the Bank's (QC71-5: a Bank kept past an older Square's restore holds a later number,
 * and would refuse every command): only while it is still the choice that was sent, so a stale one is never promoted.
 * Null when the owner has chosen again meanwhile (that choice is sent on its own).
 */
export function renumberTimeZone(sq: Square, sent: { time_zone: string; rev: number }, above: number): { time_zone: string; rev: number } | null {
  return sq.db
    .transaction(() => {
      const now = chosenTimeZone(sq);
      if (!now || now.time_zone !== sent.time_zone || now.rev !== sent.rev) return null;
      const rev = Math.max(now.rev, above) + 1;
      setSetting(sq.db, TZ_REV, String(rev));
      return { time_zone: now.time_zone, rev };
    })
    .immediate();
}

export function squareQuiet(sq: Square): { start: string; end: string } | null {
  const raw = getSetting(sq.db, QUIET);
  if (raw === null) return DEFAULT_QUIET;
  if (raw === '') return null;
  try {
    const q = JSON.parse(raw) as { start: string; end: string };
    return q && /^\d\d:\d\d$/.test(q.start) && /^\d\d:\d\d$/.test(q.end) ? q : DEFAULT_QUIET;
  } catch {
    return DEFAULT_QUIET;
  }
}

const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const ScheduleSettings = z.object({
  time_zone: z.string().max(64).optional(),
  quiet: z.object({ start: HHMM, end: HHMM }).nullable().optional(),
});

interface Row {
  id: string;
  principal_id: string;
  name: string;
  prompt: string;
  rule: string;
  time_zone: string | null;
  missed: 'once' | 'skip';
  jitter_sec: number;
  runs_per_day: number | null;
  quiet: number;
  enabled: number;
  next_ms: number | null;
  last_ms: number | null;
  rev: number;
  created_at: string;
  updated_at: string;
}

export interface ScheduleView {
  id: string;
  agent_id: string;
  agent: string;
  name: string;
  prompt: string;
  rule: ScheduleRule;
  says: string;
  time_zone: string;
  missed: 'once' | 'skip';
  jitter_sec: number;
  runs_per_day: number | null;
  quiet: boolean;
  enabled: boolean;
  next_at: string | null;
  last_at: string | null;
  rev: number;
  /** About how many runs a day the rule makes, and whether that is many (anti-routines). */
  estimate_per_day: number;
  many: boolean;
  /** The agent hasn't looked at its last runs' notices (anti-routines). */
  idle: boolean;
  runs: { at: string; state: string; detail: string | null }[];
}

/** The fields, without defaults: a change keeps what it doesn't name (QC70-3); a new schedule gets the defaults. */
const Fields = {
  agent_id: z.string().min(1).max(40),
  name: z.string().trim().min(1).max(SCHEDULE_LIMITS.nameMax),
  prompt: z.string().trim().max(SCHEDULE_LIMITS.promptMax),
  rule: z.unknown(),
  time_zone: z.string().max(64).nullable(),
  missed: z.enum(['once', 'skip']),
  jitter_sec: z.number().int().min(0).max(SCHEDULE_LIMITS.jitterMaxSec),
  runs_per_day: z.number().int().min(1).max(SCHEDULE_LIMITS.runsPerDayMax).nullable(),
  quiet: z.boolean(),
  enabled: z.boolean(),
};

const Input = z.object({
  ...Fields,
  prompt: Fields.prompt.default(''),
  time_zone: Fields.time_zone.default(null),
  missed: Fields.missed.default('once'),
  jitter_sec: Fields.jitter_sec.default(0),
  runs_per_day: Fields.runs_per_day.default(null),
  quiet: Fields.quiet.default(true),
  enabled: Fields.enabled.default(true),
});

const Change = z.object({
  expected_rev: z.number().int().positive(),
  agent_id: Fields.agent_id.optional(),
  name: Fields.name.optional(),
  prompt: Fields.prompt.optional(),
  rule: Fields.rule.optional(),
  time_zone: Fields.time_zone.optional(),
  missed: Fields.missed.optional(),
  jitter_sec: Fields.jitter_sec.optional(),
  runs_per_day: Fields.runs_per_day.optional(),
  quiet: Fields.quiet.optional(),
  enabled: Fields.enabled.optional(),
});

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const r = schema.safeParse(raw);
  if (!r.success) throw new SquareError('INVALID_REQUEST', r.error.issues[0]?.message ?? 'That schedule isn’t valid.');
  return r.data;
}

function rule(raw: unknown): ScheduleRule {
  try {
    return normalizeRule(raw);
  } catch (e) {
    if (e instanceof RuleError) throw new SquareError('INVALID_REQUEST', e.message);
    throw e;
  }
}

function zone(sq: Square, tz: string | null): string {
  if (tz === null) return squareTimeZone(sq);
  if (!validTimeZone(tz)) throw new SquareError('INVALID_REQUEST', 'That isn’t a time zone (try Europe/London or America/New_York).');
  return tz;
}

function agentFor(sq: Square, id: string): Principal {
  const p = getPrincipal(sq.db, id);
  if (!p || p.kind !== 'agent' || p.status === 'removed') throw new SquareError('NOT_FOUND', 'No such agent.');
  return p;
}

/** The owner's words to the agent and the name, checked for credentials (they are stored and shown to the agent). */
function noSecrets(...texts: string[]): void {
  if (texts.some((t) => findSecrets(t).length)) throw new SquareError('INVALID_REQUEST', 'That contains a password, key or token: an agent would be shown it.');
}

/**
 * About how many runs a day a rule makes, over the coming week, in a bounded number of steps (QC70-6: never by walking
 * every run): a time of day once on each of its days; a cron rule, its minutes times its hours on each day it matches.
 */
export function runsPerDay(r: ScheduleRule, tz: string, nowMs: number): number {
  if (r.type === 'interval') return Math.round((1440 / r.minutes) * 10) / 10;
  if (r.type === 'daily') return Math.round(((r.days?.length ?? 7) / 7) * 10) / 10;
  const f = parseCron(r.expr) as unknown as { minutes: Set<number>; hours: Set<number>; dom: Set<number>; months: Set<number>; dow: Set<number>; domAny: boolean; dowAny: boolean };
  let days = 0;
  for (let i = 0; i < 7; i++) {
    const w = wallTime(nowMs + i * 86_400_000, tz);
    const weekday = new Date(Date.UTC(w.year, w.month - 1, w.day)).getUTCDay();
    if (!f.months.has(w.month)) continue;
    const dom = f.dom.has(w.day);
    const dow = f.dow.has(weekday);
    if (f.domAny && f.dowAny ? true : f.domAny ? dow : f.dowAny ? dom : dom || dow) days++;
  }
  return Math.round(((days * f.minutes.size * f.hours.size) / 7) * 10) / 10;
}

const jitter = (sec: number) => (sec > 0 ? randomInt(0, sec * 1000 + 1) : 0);

function firstDue(r: ScheduleRule, tz: string, nowMs: number, jitterSec: number): number | null {
  const n = nextDue(r, tz, nowMs, null);
  return n === null ? null : n + jitter(jitterSec);
}

function view(sq: Square, s: Row): ScheduleView {
  const r = JSON.parse(s.rule) as ScheduleRule;
  const tz = s.time_zone ?? squareTimeZone(sq);
  const runs = sq.db.prepare('SELECT at, state, detail, notice_id FROM schedule_runs WHERE schedule_id = ? ORDER BY due_ms DESC, at DESC LIMIT 20').all(s.id) as { at: string; state: string; detail: string | null; notice_id: string | null }[];
  const sent = runs.filter((x) => x.state === 'sent').slice(0, SCHEDULE_LIMITS.idleAfter);
  const unread = sq.db.prepare('SELECT 1 FROM notices WHERE id = ? AND read_at IS NULL');
  const idle = sent.length >= SCHEDULE_LIMITS.idleAfter && sent.every((x) => x.notice_id && unread.get(x.notice_id));
  const estimate = runsPerDay(r, tz, sq.now());
  return {
    id: s.id,
    agent_id: s.principal_id,
    agent: getPrincipal(sq.db, s.principal_id)?.name ?? '(removed)',
    name: s.name,
    prompt: s.prompt,
    rule: r,
    says: describeRule(r),
    time_zone: tz,
    missed: s.missed,
    jitter_sec: s.jitter_sec,
    runs_per_day: s.runs_per_day,
    quiet: !!s.quiet,
    enabled: !!s.enabled,
    next_at: s.next_ms === null ? null : new Date(s.next_ms).toISOString(),
    last_at: s.last_ms === null ? null : new Date(s.last_ms).toISOString(),
    rev: s.rev,
    estimate_per_day: estimate,
    many: estimate > SCHEDULE_LIMITS.warnRunsPerDay,
    idle,
    runs: runs.map((x) => ({ at: x.at, state: x.state, detail: x.detail })),
  };
}

const getRow = (sq: Square, id: string) => sq.db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as Row | undefined;

export function listSchedules(sq: Square): { schedules: ScheduleView[]; time_zone: string; quiet: { start: string; end: string } | null } {
  const rows = sq.db.prepare('SELECT * FROM schedules ORDER BY created_at').all() as Row[];
  return { schedules: rows.map((s) => view(sq, s)), time_zone: squareTimeZone(sq), quiet: squareQuiet(sq) };
}

/** A new schedule: the owner's, recorded in history first (a new way an agent is set to work). */
export function createSchedule(sq: Square, owner: Principal, raw: unknown): ScheduleView {
  const b = parse(Input, raw);
  const agent = agentFor(sq, b.agent_id);
  noSecrets(b.name, b.prompt);
  const r = rule(b.rule);
  const tz = zone(sq, b.time_zone);
  if ((sq.db.prepare('SELECT COUNT(*) AS n FROM schedules').get() as { n: number }).n >= SCHEDULE_LIMITS.perSquare) throw new SquareError('CONFLICT', `At most ${SCHEDULE_LIMITS.perSquare} schedules.`);
  const id = newId('schedule');
  const iso = new Date(sq.now()).toISOString();
  sq.assertMayExpand();
  sq.log({ type: 'schedule.created', actor: owner.id, chain: [owner.id], subject: id, payload: { agent: agent.id, name: b.name, rule: r, time_zone: b.time_zone, enabled: b.enabled } });
  sq.db
    .prepare('INSERT INTO schedules (id, principal_id, name, prompt, rule, time_zone, missed, jitter_sec, runs_per_day, quiet, enabled, next_ms, last_ms, rev, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?)')
    .run(id, agent.id, b.name, b.prompt, JSON.stringify(r), b.time_zone, b.missed, b.jitter_sec, b.runs_per_day, b.quiet ? 1 : 0, b.enabled ? 1 : 0, b.enabled ? firstDue(r, tz, sq.now(), b.jitter_sec) : null, iso, iso);
  return view(sq, getRow(sq, id)!);
}

/**
 * A change (by expected revision): its timetable, words, limits, or paused and resumed (from its next time after now).
 * Read, planned and written in one IMMEDIATE transaction (QC70-5), so a run the worker claimed meanwhile is never planned
 * again. Only stopping it (or renaming it) applies first; anything that leaves it running is admitted to history first
 * (QC70-13: more often, other words, another agent, a cap raised, quiet hours off add work).
 */
export function updateSchedule(sq: Square, owner: Principal, id: string, raw: unknown): ScheduleView {
  const b = parse(Change, raw);
  if (b.agent_id !== undefined) agentFor(sq, b.agent_id);
  noSecrets(b.name ?? '', b.prompt ?? '');
  const newRule = b.rule !== undefined ? rule(b.rule) : null;
  if (b.time_zone !== undefined) zone(sq, b.time_zone);
  const restrictive = sq.db
    .transaction(() => {
      const s = getRow(sq, id);
      if (!s) throw new SquareError('NOT_FOUND', 'No such schedule.');
      if (s.rev !== b.expected_rev) throw new SquareError('CONFLICT', 'It changed since you read it: read it again.');
      const r = newRule ?? (JSON.parse(s.rule) as ScheduleRule);
      const tzSet = b.time_zone !== undefined ? b.time_zone : s.time_zone;
      const tz = zone(sq, tzSet);
      const enabled = b.enabled ?? !!s.enabled;
      const jitterSec = b.jitter_sec ?? s.jitter_sec;
      const timing = newRule !== null || b.time_zone !== undefined || b.jitter_sec !== undefined || (enabled && !s.enabled);
      const next = !enabled ? null : timing ? firstDue(r, tz, sq.now(), jitterSec) : s.next_ms;
      const named = Object.keys(b).filter((k) => k !== 'expected_rev' && k !== 'name');
      // TensorHall H8 (QC-h6-1): lowering the runs-a-day cap (or setting one where there was none) narrows too, like a
      // pause: it takes effect even when history can't be written, and is logged after. Anything that widens is logged
      // first, as before.
      const capLowered = b.runs_per_day !== undefined && b.runs_per_day !== null && (s.runs_per_day === null || b.runs_per_day <= s.runs_per_day);
      const onlyNarrows = named.every((k) => (k === 'runs_per_day' && capLowered) || (k === 'enabled' && (!enabled || !!s.enabled)));
      const onlyStops = !enabled || named.length === 0 || onlyNarrows;
      const event = { actor: owner.id, chain: [owner.id], subject: id, payload: { agent: b.agent_id ?? s.principal_id, enabled, rule: r, changed: named } };
      if (!onlyStops) {
        sq.assertMayExpand();
        sq.log({ type: 'schedule.changed', ...event });
      }
      sq.db
        .prepare('UPDATE schedules SET principal_id = ?, name = ?, prompt = ?, rule = ?, time_zone = ?, missed = ?, jitter_sec = ?, runs_per_day = ?, quiet = ?, enabled = ?, next_ms = ?, rev = rev + 1, updated_at = ? WHERE id = ?')
        .run(
          b.agent_id ?? s.principal_id,
          b.name ?? s.name,
          b.prompt ?? s.prompt,
          JSON.stringify(r),
          tzSet,
          b.missed ?? s.missed,
          jitterSec,
          b.runs_per_day !== undefined ? b.runs_per_day : s.runs_per_day,
          (b.quiet ?? !!s.quiet) ? 1 : 0,
          enabled ? 1 : 0,
          next,
          new Date(sq.now()).toISOString(),
          id,
        );
      return onlyStops ? event : null;
    })
    .immediate();
  if (restrictive) sq.logAfterRestrictive({ type: 'schedule.changed', ...restrictive });
  return view(sq, getRow(sq, id)!);
}

export function deleteSchedule(sq: Square, owner: Principal, id: string): { deleted: true } {
  if (!getRow(sq, id)) throw new SquareError('NOT_FOUND', 'No such schedule.');
  sq.db.transaction(() => {
    sq.db.prepare('DELETE FROM schedule_runs WHERE schedule_id = ?').run(id);
    sq.db.prepare('DELETE FROM schedule_days WHERE schedule_id = ?').run(id);
    // Its instructions not yet read go with it (broad QC2-3; work.ts noticeVisible hides any left).
    sq.db.prepare("DELETE FROM notices WHERE kind = 'schedule.fired' AND subject = ? AND read_at IS NULL").run(id);
    sq.db.prepare('DELETE FROM schedules WHERE id = ?').run(id);
  })();
  sq.logAfterRestrictive({ type: 'schedule.deleted', actor: owner.id, chain: [owner.id], subject: id, payload: {} });
  return { deleted: true };
}

/** The minutes of the day quiet hours cover, as quietUntil reads them (equal ends cover none). */
function quietMinutes(q: { start: string; end: string } | null): Set<number> {
  const out = new Set<number>();
  if (!q || q.start === q.end) return out;
  const toMin = (t: string) => {
    const [h, m] = t.split(':').map(Number) as [number, number];
    return h * 60 + m;
  };
  const e = toMin(q.end);
  for (let m = toMin(q.start); m !== e; m = (m + 1) % 1440) out.add(m);
  return out;
}

/** Whether a change of quiet hours gives back any minute that was quiet (QC71-2: shortened, moved or emptied). */
function quietShrinks(from: { start: string; end: string } | null, to: { start: string; end: string } | null): boolean {
  const next = quietMinutes(to);
  for (const m of quietMinutes(from)) if (!next.has(m)) return true;
  return false;
}

/**
 * The owner's time zone and quiet hours; schedules on the Square's zone are timed again from now. Adding quiet hours
 * applies first; changing the zone or giving back any quiet minute (more runs at more hours) is admitted first (QC70-13,
 * QC71-2: against the quiet hours it replaces, checked again under the write lock).
 */
export function setScheduleSettings(sq: Square, owner: Principal, raw: unknown): { time_zone: string; quiet: { start: string; end: string } | null } {
  const b = parse(ScheduleSettings, raw);
  if (b.time_zone !== undefined && !validTimeZone(b.time_zone)) throw new SquareError('INVALID_REQUEST', 'That isn’t a time zone (try Europe/London or America/New_York).');
  const widens = b.time_zone !== undefined || (b.quiet !== undefined && quietShrinks(squareQuiet(sq), b.quiet));
  const event = { actor: owner.id, chain: [owner.id], subject: null, payload: { time_zone: b.time_zone ?? squareTimeZone(sq), quiet: b.quiet === undefined ? squareQuiet(sq) : b.quiet } };
  if (widens) {
    sq.assertMayExpand();
    sq.log({ type: 'schedule.settings', ...event });
  }
  sq.db
    .transaction(() => {
      if (b.time_zone !== undefined) {
        setSetting(sq.db, TZ, b.time_zone);
        // Numbered, with the zone, so the Bank never takes an older one after a newer (QC70-12).
        setSetting(sq.db, TZ_REV, String(Number(getSetting(sq.db, TZ_REV) ?? '0') + 1));
      }
      if (b.quiet !== undefined) {
        // Classified as narrowing, but another change meanwhile made it give minutes back: not applied unadmitted.
        if (!widens && quietShrinks(squareQuiet(sq), b.quiet)) throw new SquareError('CONFLICT', 'Quiet hours changed meanwhile: look again and try once more.');
        setSetting(sq.db, QUIET, b.quiet === null ? '' : JSON.stringify(b.quiet));
      }
      if (b.time_zone !== undefined) {
        for (const s of sq.db.prepare('SELECT * FROM schedules WHERE time_zone IS NULL AND enabled = 1').all() as Row[]) {
          sq.db.prepare('UPDATE schedules SET next_ms = ?, rev = rev + 1 WHERE id = ?').run(firstDue(JSON.parse(s.rule) as ScheduleRule, b.time_zone, sq.now(), s.jitter_sec), s.id);
        }
      }
    })
    .immediate();
  if (!widens) sq.logAfterRestrictive({ type: 'schedule.settings', ...event });
  return { time_zone: squareTimeZone(sq), quiet: squareQuiet(sq) };
}

type RunState = 'sent' | 'skipped' | 'missed';

function record(sq: Square, s: Row, dueMs: number, state: RunState, detail: string | null, noticeId: string | null): void {
  sq.db.prepare('INSERT INTO schedule_runs (id, schedule_id, due_ms, at, state, detail, notice_id) VALUES (?, ?, ?, ?, ?, ?, ?)').run(newId('scheduleRun'), s.id, dueMs, new Date(sq.now()).toISOString(), state, detail, noticeId);
  // Only the last few are kept for the list; history keeps every run.
  sq.db.prepare('DELETE FROM schedule_runs WHERE schedule_id = ? AND id NOT IN (SELECT id FROM schedule_runs WHERE schedule_id = ? ORDER BY due_ms DESC, at DESC LIMIT ?)').run(s.id, s.id, SCHEDULE_LIMITS.keepRuns);
}

/**
 * Whether the agent is reached only by A2A push, with no wake address of its own (broad QC2-4). A2A carries its messages,
 * not a schedule's notice (it has no operation to read one), so such a run waits until it reads square_notices over MCP.
 * Whether to carry scheduled runs over A2A as well is the owner's decision still open; until then it is said, not hidden.
 */
export function a2aOnly(sq: Square, agent: Principal): boolean {
  if (agent.reachability.length === 0 || !agent.reachability.every((r) => r === 'a2a_push')) return false;
  return !sq.db.prepare('SELECT 1 FROM wake_subscriptions WHERE principal_id = ? AND ended_at IS NULL AND expires_at > ?').get(agent.id, new Date(sq.now()).toISOString());
}
export const A2A_ONLY_NOTE = 'It is reached over A2A, which doesn’t carry scheduled runs: it sees this only when it reads square_notices.';

/**
 * One run, inside the caller's IMMEDIATE transaction: admitted to history first (QC70-7), then the notice that wakes the
 * agent, or why not. A daily cap counts the runs given on the day they are given, in the schedule's zone, kept apart from
 * the list's history (QC70-4).
 */
function fire(sq: Square, s: Row, dueMs: number, tz: string, manual: boolean, actor: string): RunState {
  const agent = getPrincipal(sq.db, s.principal_id);
  const outcome = (state: RunState, detail: string | null) => {
    sq.log({ type: 'schedule.fired', actor, chain: [actor], subject: s.id, payload: { agent: s.principal_id, state, manual, ...(detail ? { detail } : {}) } });
    return state;
  };
  if (!agent || agent.status !== 'active') {
    const why = 'Its agent is disabled or removed.';
    outcome('skipped', why);
    record(sq, s, dueMs, 'skipped', why, null);
    return 'skipped';
  }
  const day = zonedDate(sq.now(), tz);
  if (!manual && s.runs_per_day !== null) {
    const done = (sq.db.prepare('SELECT n FROM schedule_days WHERE schedule_id = ? AND day = ?').get(s.id, day) as { n: number } | undefined)?.n ?? 0;
    if (done >= s.runs_per_day) {
      const why = `Its ${s.runs_per_day} runs a day were done.`;
      outcome('skipped', why);
      record(sq, s, dueMs, 'skipped', why, null);
      return 'skipped';
    }
  }
  // Said, not hidden (broad QC2-4): an agent reached only over A2A, with no wake address of its own, isn't woken by it.
  const detail = [manual ? 'Run now.' : null, a2aOnly(sq, agent) ? A2A_ONLY_NOTE : null].filter((x): x is string => x !== null).join(' ') || null;
  outcome('sent', detail);
  notify(sq, agent.id, 'schedule.fired', s.id, `Scheduled: ${s.name}.${s.prompt ? ` ${s.prompt}` : ' Check square_inbox and square_notices.'}`);
  const noticeId = (sq.db.prepare("SELECT id FROM notices WHERE principal_id = ? AND kind = 'schedule.fired' AND subject = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(agent.id, s.id) as { id: string }).id;
  record(sq, s, dueMs, 'sent', detail, noticeId);
  sq.db.prepare('INSERT INTO schedule_days (schedule_id, day, n) VALUES (?, ?, 1) ON CONFLICT(schedule_id, day) DO UPDATE SET n = n + 1').run(s.id, day);
  sq.db.prepare('DELETE FROM schedule_days WHERE schedule_id = ? AND day < ?').run(s.id, zonedDate(sq.now() - 3 * 86_400_000, tz));
  return 'sent';
}

/** Run now (the owner): at once, whatever its timetable; its next planned run stays. */
export function runScheduleNow(sq: Square, owner: Principal, id: string): { state: RunState } {
  sq.assertNotPaused(owner);
  if (!getRow(sq, id)) throw new SquareError('NOT_FOUND', 'No such schedule.');
  sq.assertMayExpand();
  const state = sq.db
    .transaction(() => {
      const s = getRow(sq, id);
      if (!s) throw new SquareError('NOT_FOUND', 'No such schedule.');
      return fire(sq, s, sq.now(), s.time_zone ?? squareTimeZone(sq), true, owner.id);
    })
    .immediate();
  return { state };
}

/**
 * Worker: due schedules run. Each claimed in one IMMEDIATE transaction that admits it to history, gives its notice and
 * moves it on, so none runs twice and none runs unrecorded, whichever process gets there. Paused, nothing runs (and
 * nothing moves on: the missed-run rule takes them up after).
 */
export function runSchedules(sq: Square): number {
  if (sq.paused()) return 0;
  const due = sq.db.prepare('SELECT id FROM schedules WHERE enabled = 1 AND next_ms IS NOT NULL AND next_ms <= ? ORDER BY next_ms LIMIT 50').all(sq.now()) as { id: string }[];
  let ran = 0;
  for (const { id } of due) {
    // History within its bound: a run that can't be recorded waits.
    if (sq.journal.lagExceeded()) break;
    let state: RunState | null;
    try {
      state = sq.db
        .transaction(() => {
          const s = getRow(sq, id);
          if (!s || !s.enabled || s.next_ms === null || s.next_ms > sq.now() || sq.paused()) return null;
          const tz = s.time_zone ?? squareTimeZone(sq);
          const r = JSON.parse(s.rule) as ScheduleRule;
          const now = sq.now();
          // Quiet hours: the owner's, in the owner's zone (QC70-8); held until they end (no run used up).
          const quietEnd = s.quiet ? quietUntil(now, squareTimeZone(sq), squareQuiet(sq)) : null;
          if (quietEnd !== null) {
            sq.db.prepare('UPDATE schedules SET next_ms = ? WHERE id = ?').run(quietEnd + jitter(Math.min(s.jitter_sec, 300)), s.id);
            return null;
          }
          const dueMs = s.next_ms;
          // More than one run fell due meanwhile (the Square was stopped or paused): caught up once, or skipped.
          const after = nextDue(r, tz, dueMs, dueMs);
          const late = after !== null && after <= now;
          let st: RunState;
          if (late && s.missed === 'skip') {
            sq.log({ type: 'schedule.fired', actor: 'system', chain: ['system'], subject: s.id, payload: { agent: s.principal_id, state: 'missed', manual: false } });
            record(sq, s, dueMs, 'missed', 'It fell due while the Square wasn’t running.', null);
            st = 'missed';
          } else {
            st = fire(sq, s, dueMs, tz, false, 'system');
          }
          const next = nextDue(r, tz, now, now);
          sq.db.prepare('UPDATE schedules SET next_ms = ?, last_ms = ? WHERE id = ?').run(next === null ? null : next + jitter(s.jitter_sec), now, s.id);
          return st;
        })
        .immediate();
    } catch {
      // History couldn't take it: nothing happened, it is tried again on the next pass.
      break;
    }
    if (state === 'sent') ran++;
  }
  return ran;
}
