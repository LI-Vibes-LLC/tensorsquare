// Schedule rules (scheduler.ts) and when they next fall due, in a time zone, daylight-saving changes included.
//
// A rule is one of:
//   { type: 'interval', minutes }           every so many minutes, counted from the last run (5 minutes to a week);
//   { type: 'daily', at: 'HH:MM', days? }   at a wall-clock time, every day or on some weekdays (0 = Sunday);
//   { type: 'cron', expr }                  five fields (minute hour day-of-month month day-of-week), as cron reads them:
//                                           `*`, lists, ranges, steps, JAN-DEC and SUN-SAT names, 7 for Sunday; when both
//                                           day fields are restricted, a day matching either counts.
// Wall-clock rules are kept in the schedule's time zone. A time a spring-forward change skips runs at the same distance
// past the change (02:30 on a day clocks go from 02:00 to 03:00 runs at 03:30); a time a fall-back change repeats runs
// once, the first time.

export type ScheduleRule = { type: 'interval'; minutes: number } | { type: 'daily'; at: string; days?: number[] } | { type: 'cron'; expr: string };

export class RuleError extends Error {}

export const RULE_LIMITS = { intervalMin: 5, intervalMax: 7 * 24 * 60, exprMax: 120 };

interface CronFields {
  minutes: Set<number>;
  hours: Set<number>;
  dom: Set<number>;
  months: Set<number>;
  dow: Set<number>;
  domAny: boolean;
  dowAny: boolean;
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

function field(raw: string, min: number, max: number, names: string[] | null, label: string): { set: Set<number>; any: boolean } {
  const out = new Set<number>();
  const num = (s: string): number => {
    const up = s.toUpperCase();
    if (names) {
      const i = names.indexOf(up);
      if (i >= 0) return i + min;
    }
    if (!/^\d{1,2}$/.test(s)) throw new RuleError(`The ${label} field has "${s.slice(0, 12)}", which isn't a number${names ? ' or a name' : ''}.`);
    return Number(s);
  };
  for (const part of raw.split(',')) {
    if (!part) throw new RuleError(`The ${label} field has an empty list entry.`);
    const [range, stepText] = part.split('/') as [string, string | undefined];
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d{1,3}$/.test(stepText) || Number(stepText) < 1) throw new RuleError(`The ${label} field's step must be a whole number from 1.`);
      step = Number(stepText);
    }
    let lo: number;
    let hi: number;
    if (range === '*') {
      lo = min;
      hi = max;
    } else if (range.includes('-')) {
      const [a, b] = range.split('-') as [string, string];
      lo = num(a);
      hi = num(b);
    } else {
      lo = num(range);
      hi = stepText !== undefined ? max : lo;
    }
    // Day of week: 7 is Sunday too.
    const top = label === 'day-of-week' ? 7 : max;
    if (lo < min || hi > top || lo > hi) throw new RuleError(`The ${label} field must stay within ${min}-${top}${lo > hi ? ', low to high' : ''}.`);
    for (let v = lo; v <= hi; v += step) out.add(label === 'day-of-week' && v === 7 ? 0 : v);
  }
  return { set: out, any: raw === '*' || raw === '*/1' };
}

export function parseCron(expr: string): CronFields {
  if (expr.length > RULE_LIMITS.exprMax) throw new RuleError('That cron rule is too long.');
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new RuleError('A cron rule has five fields: minute hour day-of-month month day-of-week (e.g. "0 6 * * 1-5").');
  const [mi, ho, dm, mo, dw] = parts as [string, string, string, string, string];
  const dom = field(dm, 1, 31, null, 'day-of-month');
  const dow = field(dw, 0, 6, DAYS, 'day-of-week');
  return {
    minutes: field(mi, 0, 59, null, 'minute').set,
    hours: field(ho, 0, 23, null, 'hour').set,
    dom: dom.set,
    months: field(mo, 1, 12, MONTHS, 'month').set,
    dow: dow.set,
    domAny: dom.any,
    dowAny: dow.any,
  };
}

/** A time zone TensorBank can compute in (an IANA name, e.g. America/New_York), or null. */
export function validTimeZone(tz: string): boolean {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short' });
    formatters.set(tz, f);
  }
  return f;
}

export interface WallTime {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0 = Sunday
}

/** The wall-clock time at an instant in a time zone. */
export function wallTime(ms: number, tz: string): WallTime {
  const p: Record<string, string> = {};
  for (const part of formatter(tz).formatToParts(new Date(ms))) p[part.type] = part.value;
  return { year: Number(p.year), month: Number(p.month), day: Number(p.day), hour: Number(p.hour) % 24, minute: Number(p.minute), weekday: DAYS.indexOf(String(p.weekday).slice(0, 3).toUpperCase()) };
}

/** The zone's offset from UTC at an instant, in ms (New York in winter: -5 h). */
function offsetAt(ms: number, tz: string): number {
  // Both sides to the whole minute (every zone in use is offset by whole minutes).
  const w = wallTime(ms, tz);
  const minute = Math.floor(ms / 60_000) * 60_000;
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute) - minute;
}

/**
 * The instant a wall-clock time names in a zone: the first one when a fall-back change repeats it; one shifted past the
 * change when a spring-forward change skips it.
 */
export function zonedToUtc(w: Pick<WallTime, 'year' | 'month' | 'day' | 'hour' | 'minute'>, tz: string): number {
  return zonedInstants(w, tz)[0]!;
}

/**
 * Every instant a wall-clock time names in a zone, earliest first: two when a fall-back change repeats it, one shifted
 * past the change when a spring-forward change skips it, otherwise one.
 */
export function zonedInstants(w: Pick<WallTime, 'year' | 'month' | 'day' | 'hour' | 'minute'>, tz: string): number[] {
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute);
  const before = offsetAt(asUtc - 14 * 3600_000, tz);
  const after = offsetAt(asUtc + 14 * 3600_000, tz);
  const candidates = [...new Set([asUtc - before, asUtc - after])].sort((a, b) => a - b);
  const valid = candidates.filter((c) => {
    const back = wallTime(c, tz);
    return back.year === w.year && back.month === w.month && back.day === w.day && back.hour === w.hour && back.minute === w.minute;
  });
  // Skipped by a spring-forward change: the offset in force before it puts the time that far past the change.
  return valid.length ? valid : [asUtc - before];
}

/** Checks a rule and returns it in its stored form. */
export function normalizeRule(raw: unknown): ScheduleRule {
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r !== 'object') throw new RuleError('Choose when it runs.');
  if (r.type === 'interval') {
    const m = Number(r.minutes);
    if (!Number.isInteger(m) || m < RULE_LIMITS.intervalMin || m > RULE_LIMITS.intervalMax) throw new RuleError(`Every ${RULE_LIMITS.intervalMin} minutes to every 7 days.`);
    return { type: 'interval', minutes: m };
  }
  if (r.type === 'daily') {
    const at = String(r.at ?? '');
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(at);
    if (!m) throw new RuleError('Give the time as HH:MM, 00:00 to 23:59.');
    let days: number[] | undefined;
    if (r.days !== undefined && r.days !== null) {
      if (!Array.isArray(r.days) || !r.days.length || r.days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw new RuleError('Choose at least one weekday (0 = Sunday to 6 = Saturday).');
      days = [...new Set(r.days as number[])].sort((a, b) => a - b);
      if (days.length === 7) days = undefined;
    }
    return days ? { type: 'daily', at, days } : { type: 'daily', at };
  }
  if (r.type === 'cron') {
    const expr = String(r.expr ?? '').trim().replace(/\s+/g, ' ');
    parseCron(expr);
    return { type: 'cron', expr };
  }
  throw new RuleError('Unknown kind of schedule.');
}

function asCron(rule: Exclude<ScheduleRule, { type: 'interval' }>): CronFields {
  if (rule.type === 'cron') return parseCron(rule.expr);
  const [h, m] = rule.at.split(':').map(Number) as [number, number];
  return parseCron(`${m} ${h} * * ${rule.days ? rule.days.join(',') : '*'}`);
}

function dayMatches(f: CronFields, w: { day: number; month: number; weekday: number }): boolean {
  if (!f.months.has(w.month)) return false;
  if (f.domAny && f.dowAny) return true;
  if (f.domAny) return f.dow.has(w.weekday);
  if (f.dowAny) return f.dom.has(w.day);
  return f.dom.has(w.day) || f.dow.has(w.weekday);
}

/**
 * When a rule next falls due strictly after `afterMs` (an interval: `minutes` after `lastMs`, or after `afterMs` if it
 * never ran). Null if a cron rule names no date in the next five years (31 February, say).
 */
export function nextDue(rule: ScheduleRule, tz: string, afterMs: number, lastMs: number | null = null): number | null {
  if (rule.type === 'interval') {
    const step = rule.minutes * 60_000;
    if (lastMs === null) return afterMs + step;
    let t = lastMs + step;
    // Past due (down for a while): the next one comes after now, on the same beat.
    if (t <= afterMs) t += Math.ceil((afterMs - t + 1) / step) * step;
    return t;
  }
  const f = asCron(rule);
  const hours = [...f.hours].sort((a, b) => a - b);
  const minutes = [...f.minutes].sort((a, b) => a - b);
  const start = wallTime(afterMs, tz);
  // Walk the zone's calendar days from the day `afterMs` falls on; noon UTC keeps the date arithmetic clear of DST.
  let day = Date.UTC(start.year, start.month - 1, start.day, 12);
  for (let i = 0; i < 366 * 5 + 2; i++, day += 86400_000) {
    const d = new Date(day);
    const w = { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), weekday: d.getUTCDay() };
    if (!dayMatches(f, w)) continue;
    // Wall-clock order is instant order except within a few hours of a change: a time a change skips is moved past
    // it, and can land after a later valid time (QC383-11). So the earliest instant among the times up to three hours
    // after the first one past `afterMs` is taken.
    let best: number | null = null;
    let bestWall = 0;
    for (const h of hours) {
      for (const m of minutes) {
        const wall = h * 60 + m;
        if (best !== null && wall > bestWall + 180) return best;
        const t = zonedToUtc({ ...w, hour: h, minute: m }, tz);
        if (t > afterMs && (best === null || t < best)) {
          if (best === null) bestWall = wall;
          best = t;
        }
      }
    }
    if (best !== null) return best;
  }
  return null;
}

/** The rule in words, for the screen and the log. */
export function describeRule(rule: ScheduleRule): string {
  if (rule.type === 'interval') return rule.minutes % 60 === 0 ? `every ${rule.minutes / 60 === 1 ? 'hour' : `${rule.minutes / 60} hours`}` : `every ${rule.minutes} minutes`;
  if (rule.type === 'daily') {
    const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    return `${rule.days ? rule.days.map((d) => names[d]).join(', ') : 'daily'} at ${rule.at}`;
  }
  return `cron "${rule.expr}"`;
}

/** The wall-clock date (YYYY-MM-DD) an instant falls on in a zone. */
export function zonedDate(ms: number, tz: string): string {
  const w = wallTime(ms, tz);
  return `${w.year}-${String(w.month).padStart(2, '0')}-${String(w.day).padStart(2, '0')}`;
}

/** Whether an instant falls in quiet hours ("HH:MM" to "HH:MM", wall clock, possibly over midnight), and if so when they end. */
export function quietUntil(ms: number, tz: string, quiet: { start: string; end: string } | null): number | null {
  if (!quiet || quiet.start === quiet.end) return null;
  const toMin = (s: string) => {
    const [h, m] = s.split(':').map(Number) as [number, number];
    return h * 60 + m;
  };
  const w = wallTime(ms, tz);
  const now = w.hour * 60 + w.minute;
  const s = toMin(quiet.start);
  const e = toMin(quiet.end);
  const inside = s < e ? now >= s && now < e : now >= s || now < e;
  if (!inside) return null;
  // The first instant after now whose wall time is the end, the repeated one included (on a fall-back night the end
  // can come round a second time within the same quiet hours: QC383-10).
  const [eh, em] = quiet.end.split(':').map(Number) as [number, number];
  const day = Date.UTC(w.year, w.month - 1, w.day, 12);
  for (let i = 0; i < 3; i++) {
    const d = new Date(day + i * 86400_000);
    const hit = zonedInstants({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: eh, minute: em }, tz).find((t) => t > ms);
    if (hit !== undefined) return hit;
  }
  return null;
}
