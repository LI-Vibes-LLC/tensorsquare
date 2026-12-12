import { newId, SquareError } from '@tensorsquare/contracts';
import { getSetting, type DB } from '../db.js';
import { validTimeZone, wallTime, zonedDate, zonedToUtc } from '../schedule/cron.js';

// The test budget. One admission function decides whether a test run, an analyst job
// or a judge call may start; the bench, the judge, the analyst and experiments (later rounds) all go through it. The
// decision and its ledger entry commit in one BEGIN IMMEDIATE transaction (H-8), so two callers racing for the last slot
// (the server and the worker are separate processes) admit one. Subscription agents are counted in runs, because
// providers give no per-task price; dollars apply to API routes only and are off until the owner sets a dollar budget.
// H0: no caller yet besides the tests; the owner sees the defaults and the meter.

export const BUDGET_DEFAULTS = {
  /** Tests run overnight only, in the owner's time zone: from 01:00 until 06:00. */
  windowStartHour: 1,
  windowEndHour: 6,
  runMaxTurns: 15,
  runMaxMinutes: 20,
  abTasks: 5,
  abVersions: 2,
  perVendorNight: 10,
  perNight: 30,
  perWeek: 100,
  analystNight: 3,
  judgeNight: 10,
  apiNightCents: 500,
  apiMonthCents: 2500,
} as const;

/** What an owner may raise their own numbers to (Q2; not changeable in H0). */
export const BUDGET_CEILINGS = { perNight: 60, perWeek: 300 } as const;

/** The owner's dollar budget (JSON { night_cents, month_cents }): unset, nothing that costs dollars runs. No setter in H0. */
export const DOLLAR_BUDGET = 'hall_dollar_budget';

export type AdmitKind = 'run' | 'analyst' | 'judge';
export interface AdmitInput {
  kind: AdmitKind;
  /** Whose usage it spends (the agent's vendor: "anthropic", "openai"…). */
  vendor: string;
  minutes?: number;
  /** Dollars it may cost, in cents (API routes only; 0 on a subscription). */
  cents?: number;
  /** What it is for (a run's id, later). */
  ref?: string;
  /**
   * A run only: the vendors of the other agents taking part (QC-b4-2). Each is checked for a hold and its own vendor
   * allowance, and charged a participation (an entry with ref "part:<ref>"), while the run counts once in the night's and
   * the week's totals. Every vendor a run puts to work is admitted, or none is.
   */
  also?: readonly string[];
}

/** A participation's ledger reference: the run's, marked (QC-b4-2). */
export const partRef = (ref: string) => `part:${ref}`;
export type RefusalReason = 'outside_window' | 'vendor_held' | 'vendor_night' | 'night' | 'week' | 'analyst_night' | 'judge_night' | 'no_dollar_budget' | 'dollars_night' | 'dollars_month';
export type Admission = { ok: true; id: string; night: string; week: string } | { ok: false; reason: RefusalReason; message: string };

/** The owner's time zone (Schedules), else UTC. */
export function ownerZone(db: DB): string {
  const tz = getSetting(db, 'schedule_time_zone');
  return tz && validTimeZone(tz) ? tz : 'UTC';
}

const pad = (n: number) => String(n).padStart(2, '0');
/** The Monday that starts a wall date's week. */
const mondayOf = (date: string): string => addDays(date, -((new Date(`${date}T00:00:00.000Z`).getUTCDay() + 6) % 7));

/** A wall date moved by whole days. */
function addDays(date: string, days: number): string {
  const t = Date.parse(`${date}T00:00:00.000Z`) + days * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

export interface NightInfo {
  /** The local date the night's window falls on (the window is inside one date: 01:00 to 06:00). */
  night: string;
  /** The Monday that starts its week (local dates). */
  week: string;
  open: boolean;
  /** When the next window opens (ms): this one's start while it is open. */
  nextOpenMs: number;
  /** When the current or next window closes (ms). */
  closesMs: number;
  tz: string;
}

/** Where `now` falls against the night window in a zone. */
export function nightOf(now: number, tz: string): NightInfo {
  const w = wallTime(now, tz);
  const date = zonedDate(now, tz);
  const at = (d: string, hour: number) => {
    const [year, month, day] = d.split('-').map(Number) as [number, number, number];
    return zonedToUtc({ year, month, day, hour, minute: 0 }, tz);
  };
  const open = w.hour >= BUDGET_DEFAULTS.windowStartHour && w.hour < BUDGET_DEFAULTS.windowEndHour;
  const nightDate = w.hour < BUDGET_DEFAULTS.windowEndHour ? date : addDays(date, 1);
  const monday = mondayOf(nightDate);
  return {
    night: nightDate,
    week: monday,
    open,
    nextOpenMs: at(nightDate, BUDGET_DEFAULTS.windowStartHour),
    closesMs: at(nightDate, BUDGET_DEFAULTS.windowEndHour),
    tz,
  };
}

function dollarBudget(db: DB): { night_cents: number; month_cents: number } | null {
  const raw = getSetting(db, DOLLAR_BUDGET);
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { night_cents?: unknown; month_cents?: unknown };
    const ok = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 0;
    return ok(v.night_cents) && ok(v.month_cents) ? { night_cents: v.night_cents as number, month_cents: v.month_cents as number } : null;
  } catch {
    return null;
  }
}

/** A vendor as the ledger and the holds key it. */
export const normVendor = (v: string) => (v.trim().toLowerCase().slice(0, 40) || 'unknown');

const refuse = (reason: RefusalReason, message: string): Admission => ({ ok: false, reason, message });

/**
 * Admits a run, an analyst job or a judge call, or says why not. The checks and the ledger entry are one IMMEDIATE
 * transaction: what it counted is what it commits against. `during` (tests) runs after the counts are read, before the
 * entry is written.
 */
export function admit(db: DB, input: AdmitInput, opts: { now: number; tz?: string; during?: () => void }): Admission {
  const vendor = normVendor(input.vendor);
  // A cost or a time that isn't a finite amount from 0 is refused outright; a part of a cent counts as a whole one, so a
  // positive cost is never taken as free (QC-h0-8, H-13).
  const amount = (v: number | undefined, what: string) => {
    const n = v ?? 0;
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > Number.MAX_SAFE_INTEGER) throw new SquareError('INVALID_REQUEST', `${what} must be a finite amount from 0.`);
    return Math.ceil(n);
  };
  const minutes = amount(input.minutes, 'minutes');
  const cents = amount(input.cents, 'cents');
  return db
    .transaction((): Admission => {
      const n = nightOf(opts.now, opts.tz ?? ownerZone(db));
      if (!n.open) return refuse('outside_window', 'Tests run overnight only, from 01:00 until 06:00 in your time zone.');
      const hold = db.prepare('SELECT until_ms FROM hall_budget_holds WHERE vendor = ? AND until_ms > ?').get(vendor, opts.now) as { until_ms: number } | undefined;
      if (hold) return refuse('vendor_held', 'This vendor said it was at a rate or usage limit: its tests wait until the next night.');
      const sum = (col: string, where: string, ...args: unknown[]) => (db.prepare(`SELECT COALESCE(SUM(${col}), 0) AS n FROM hall_budget_days WHERE ${where}`).get(...args) as { n: number }).n;
      const others = input.kind === 'run' ? [...new Set((input.also ?? []).map(normVendor))].filter((v) => v !== vendor) : [];
      if (input.kind === 'run') {
        // A vendor's night: the runs it led and those it took part in.
        const vendorRuns = (v: string) => sum('runs', 'night = ? AND vendor = ?', n.night, v) + participations(db, n.night, v);
        if (vendorRuns(vendor) >= BUDGET_DEFAULTS.perVendorNight) return refuse('vendor_night', `${BUDGET_DEFAULTS.perVendorNight} test runs a night for one vendor: this vendor’s are used up tonight.`);
        for (const v of others) {
          if (db.prepare('SELECT 1 FROM hall_budget_holds WHERE vendor = ? AND until_ms > ?').get(v, opts.now)) return refuse('vendor_held', 'An agent taking part is with a vendor that said it was at a rate or usage limit: this run waits until the next night.');
          if (vendorRuns(v) >= BUDGET_DEFAULTS.perVendorNight) return refuse('vendor_night', `${BUDGET_DEFAULTS.perVendorNight} test runs a night for one vendor: the vendor of an agent taking part has used its up tonight.`);
        }
        if (sum('runs', 'night = ?', n.night) >= BUDGET_DEFAULTS.perNight) return refuse('night', `${BUDGET_DEFAULTS.perNight} test runs a night: tonight’s are used up.`);
        if (sum('runs', 'week = ?', n.week) >= BUDGET_DEFAULTS.perWeek) return refuse('week', `${BUDGET_DEFAULTS.perWeek} test runs a week: this week’s are used up.`);
      } else if (input.kind === 'analyst') {
        if (sum('analyst_jobs', 'night = ?', n.night) >= BUDGET_DEFAULTS.analystNight) return refuse('analyst_night', `${BUDGET_DEFAULTS.analystNight} analyst jobs a night: tonight’s are used up.`);
      } else if (sum('judge_calls', 'night = ?', n.night) >= BUDGET_DEFAULTS.judgeNight) {
        return refuse('judge_night', `${BUDGET_DEFAULTS.judgeNight} judge calls a night: tonight’s are used up.`);
      }
      if (cents > 0) {
        const dollars = dollarBudget(db);
        if (!dollars) return refuse('no_dollar_budget', 'This would cost dollars, and you haven’t set a dollar budget: nothing that costs dollars runs.');
        if (sum('cents', 'night = ?', n.night) + cents > dollars.night_cents) return refuse('dollars_night', 'Tonight’s dollar budget would be passed.');
        if (sum('cents', 'night LIKE ?', `${n.night.slice(0, 7)}-%`) + cents > dollars.month_cents) return refuse('dollars_month', 'This month’s dollar budget would be passed.');
      }
      opts.during?.();
      const id = newId('hallBudget');
      db.prepare('INSERT INTO hall_budget_entries (id, kind, vendor, night, week, at_ms, minutes, cents, ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, input.kind, vendor, n.night, n.week, opts.now, minutes, cents, input.ref ?? null);
      const col = input.kind === 'run' ? 'runs' : input.kind === 'analyst' ? 'analyst_jobs' : 'judge_calls';
      db.prepare(
        `INSERT INTO hall_budget_days (night, vendor, week, ${col}, minutes, cents) VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT(night, vendor) DO UPDATE SET ${col} = ${col} + 1, minutes = minutes + excluded.minutes, cents = cents + excluded.cents`,
      ).run(n.night, vendor, n.week, minutes, cents);
      // Each other vendor's participation: in the ledger (counted against that vendor's night), never in the run totals.
      const part = db.prepare("INSERT INTO hall_budget_entries (id, kind, vendor, night, week, at_ms, minutes, cents, ref) VALUES (?, 'run', ?, ?, ?, ?, ?, 0, ?)");
      for (const v of others) part.run(newId('hallBudget'), v, n.night, n.week, opts.now, minutes, partRef(input.ref ?? id));
      return { ok: true, id, night: n.night, week: n.week };
    })
    .immediate();
}

/** Runs a vendor took part in tonight without leading them (QC-b4-2): its participation entries (the night's index). */
export function participations(db: DB, night: string, vendor: string): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM hall_budget_entries WHERE night = ? AND vendor = ? AND kind = 'run' AND ref LIKE 'part:%'").get(night, vendor) as { n: number }).n;
}

/** A rate-limit or usage-limit signal: that vendor's tests wait until the next night's window. */
export function holdVendor(db: DB, vendor: string, reason: 'rate_limit' | 'usage_limit', opts: { now: number; tz?: string }): number {
  const n = nightOf(opts.now, opts.tz ?? ownerZone(db));
  // The next night's window from the signal's time (QC-h0-9): while a window is open, the one after it; otherwise the one
  // nightOf already names next (a daytime signal waits only until tonight's).
  const next = n.open ? nightOf(n.closesMs + 60_000, n.tz).nextOpenMs : n.nextOpenMs;
  db.prepare('INSERT INTO hall_budget_holds (vendor, until_ms, reason, set_ms) VALUES (?, ?, ?, ?) ON CONFLICT(vendor) DO UPDATE SET until_ms = MAX(until_ms, excluded.until_ms), reason = excluded.reason, set_ms = excluded.set_ms').run(
    normVendor(vendor),
    next,
    reason,
    opts.now,
  );
  return next;
}

export interface BudgetMeter {
  tz: string;
  window: { start: string; end: string; open: boolean; next_open: string; closes: string };
  night: string;
  week: string;
  runs: { tonight: number; per_night: number; this_week: number; per_week: number };
  vendors: { vendor: string; tonight: number; per_vendor_night: number }[];
  analyst: { tonight: number; per_night: number };
  judge: { tonight: number; per_night: number };
  dollars: { set: boolean; night_cents: number | null; month_cents: number | null };
  holds: { vendor: string; until: string; reason: string }[];
  defaults: typeof BUDGET_DEFAULTS;
  ceilings: typeof BUDGET_CEILINGS;
}

/** "Test runs used this week", and the rest of the budget as it stands. */
export function budgetMeter(db: DB, now: number): BudgetMeter {
  const n = nightOf(now, ownerZone(db));
  // "This week" is the calendar week of today, in the owner's zone (QC-h0-10): on a Sunday afternoon, still this week,
  // though the next night's window already belongs to the next.
  const week = mondayOf(zonedDate(now, n.tz));
  const sum = (col: string, where: string, ...args: unknown[]) => (db.prepare(`SELECT COALESCE(SUM(${col}), 0) AS n FROM hall_budget_days WHERE ${where}`).get(...args) as { n: number }).n;
  const dollars = dollarBudget(db);
  const iso = (ms: number) => new Date(ms).toISOString();
  return {
    tz: n.tz,
    window: { start: `${pad(BUDGET_DEFAULTS.windowStartHour)}:00`, end: `${pad(BUDGET_DEFAULTS.windowEndHour)}:00`, open: n.open, next_open: iso(n.nextOpenMs), closes: iso(n.closesMs) },
    night: n.night,
    week,
    runs: { tonight: sum('runs', 'night = ?', n.night), per_night: BUDGET_DEFAULTS.perNight, this_week: sum('runs', 'week = ?', week), per_week: BUDGET_DEFAULTS.perWeek },
    // A vendor's runs tonight: those it led and those it took part in (QC-b4-2), as admit() counts them.
    vendors: (() => {
      const by = new Map<string, number>();
      for (const v of db.prepare('SELECT vendor, runs FROM hall_budget_days WHERE night = ? AND runs > 0').all(n.night) as { vendor: string; runs: number }[]) by.set(v.vendor, v.runs);
      for (const v of db.prepare("SELECT vendor, COUNT(*) AS n FROM hall_budget_entries WHERE night = ? AND kind = 'run' AND ref LIKE 'part:%' GROUP BY vendor").all(n.night) as { vendor: string; n: number }[]) by.set(v.vendor, (by.get(v.vendor) ?? 0) + v.n);
      return [...by.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([vendor, tonight]) => ({ vendor, tonight, per_vendor_night: BUDGET_DEFAULTS.perVendorNight }));
    })(),
    analyst: { tonight: sum('analyst_jobs', 'night = ?', n.night), per_night: BUDGET_DEFAULTS.analystNight },
    judge: { tonight: sum('judge_calls', 'night = ?', n.night), per_night: BUDGET_DEFAULTS.judgeNight },
    dollars: { set: !!dollars, night_cents: dollars?.night_cents ?? null, month_cents: dollars?.month_cents ?? null },
    holds: (db.prepare('SELECT vendor, until_ms, reason FROM hall_budget_holds WHERE until_ms > ? ORDER BY vendor').all(now) as { vendor: string; until_ms: number; reason: string }[]).map((h) => ({
      vendor: h.vendor,
      until: iso(h.until_ms),
      reason: h.reason,
    })),
    defaults: BUDGET_DEFAULTS,
    ceilings: BUDGET_CEILINGS,
  };
}
