import { redactSecrets } from '@tensorsquare/policy';
import type { Square } from '../../square.js';
import { budgetMeter, ownerZone } from '../budget.js';
import { ingestBehind, measures } from '../ingest.js';
import { attentionMs, byDecision } from '../see/seen.js';
import { addDuration, newHist, stat, type Stat } from '../see/stats.js';
import { hallOn } from '../switch.js';
import { DAY } from './detectors.js';
import { runDetectors } from './findings.js';
import { hallId } from './ids.js';
import { reconcileStandingDenies } from './antijobs.js';
import { makeSuggestions, watchApplied } from '../improve/suggestions.js';

// The weekly health check: once a week, Sunday 18:00 in the owner's time zone. It reads tables only: no
// agent is asked anything, nothing leaves the Square but the note TensorBank files from the outbox. In one transaction it
// writes the report (data and its sentences) and the outbox row (kind hall_report, filed by bank/link.ts deliverSummaries
// like every outbox row). Today shows one line for it until the owner opens it. Only while the Hall is on and the Square
// isn't paused (H-9).

export const DUE = { weekday: 0, hour: 18 } as const;

/** The Sunday (a local date in the owner's zone) whose 18:00 is the latest that has passed. */
export function weekDue(now: number, tz: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', weekday: 'short', hourCycle: 'h23' })
      .formatToParts(new Date(now))
      .map((p) => [p.type, p.value]),
  ) as Record<string, string>;
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday ?? 'Sun');
  const hour = Number(parts.hour);
  const back = wd === DUE.weekday ? (hour >= DUE.hour ? 0 : 7) : (wd - DUE.weekday + 7) % 7;
  const d = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)) - back * DAY);
  return d.toISOString().slice(0, 10);
}

interface Week {
  hops: number;
  pairs: number;
  answer: Stat | null;
  waited: { items: number; median_ms: number | null; total_ms: number };
  attention: { measured: number; total_ms: number; unseen: number };
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[s.length >> 1]!;
};

function weekOf(sq: Pick<Square, 'db'>, from: number, to: number, owner: string): Week {
  const db = sq.db;
  const hist = newHist();
  let hops = 0;
  const pairs = new Set<string>();
  for (const h of db.prepare('SELECT * FROM hall_hops WHERE created_ms >= ? AND created_ms < ?').iterate(from, to) as IterableIterator<Parameters<typeof measures>[0] & { from_id: string; recipient_id: string }>) {
    hops++;
    if (h.from_id !== owner && h.recipient_id !== owner && h.from_id !== h.recipient_id) pairs.add(h.from_id < h.recipient_id ? `${h.from_id}~${h.recipient_id}` : `${h.recipient_id}~${h.from_id}`);
    if (h.kind !== 'answer') {
      const a = measures(h).answer;
      if (a !== null) addDuration(hist, a);
    }
  }
  // One per owner decision (QC-h1-10).
  const rows = byDecision(db.prepare("SELECT message_id, item, wait_from_ms, seen_ms, decided_ms FROM hall_owner_time WHERE decided_ms >= ? AND decided_ms < ? AND decision IN ('released','rejected','approved','declined')").all(from, to) as { message_id: string; item: string; wait_from_ms: number; seen_ms: number | null; decided_ms: number }[]);
  const waits = rows.map((r) => Math.max(0, r.decided_ms - r.wait_from_ms));
  const att = rows.map(attentionMs).filter((x): x is number => x !== null);
  return {
    hops,
    pairs: pairs.size,
    answer: stat(hist),
    waited: { items: rows.length, median_ms: median(waits), total_ms: waits.reduce((s, x) => s + x, 0) },
    attention: { measured: att.length, total_ms: att.reduce((s, x) => s + x, 0), unseen: rows.length - att.length },
  };
}

export interface WeeklyData {
  week: string;
  from_ms: number;
  to_ms: number;
  this_week: Week;
  last_week: Week;
  findings: { opened: { id: string; detector: string; severity: string; subject_id: string }[]; opened_n: number; closed_n: number; open_now: Record<'act' | 'watch' | 'info', number> };
  slowest: { from: string; to: string; speed: Stat }[];
  failing: { from: string; to: string; failed: number; hops: number; share: number }[];
  budget: { runs_this_week: number; per_week: number };
  /** Suggestions waiting for the owner (H6's; 0 until then). */
  suggestions_waiting: number;
  names: Record<string, string>;
}

const dur = (ms: number) => {
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} h ${m % 60} min` : `${Math.round((h / 24) * 10) / 10} days`;
};
const about = (s: Stat | null) => (!s ? 'no answers' : s.median_over ? 'over 3 days' : `about ${dur(s.median_ms)}`);
const n = (v: number, one: string, many = `${one}s`) => `${v.toLocaleString('en-GB')} ${v === 1 ? one : many}`;

/** The report's words: the note TensorBank files, and what the Hall shows above the numbers. */
export function reportWords(d: WeeklyData): string {
  const nm = (id: string) => d.names[id] ?? 'an agent';
  const t = d.this_week;
  const l = d.last_week;
  const lines = [
    `# TensorHall weekly health check, week to ${d.week}`,
    '',
    `Your agents and you exchanged ${n(t.hops, 'message')} across ${n(t.pairs, 'pair')} of agents (the week before: ${n(l.hops, 'message')}). Answers took ${about(t.answer)} (median; the week before ${about(l.answer)}).`,
    '',
    t.waited.items
      ? `${n(t.waited.items, 'item')} waited for you, for a median of ${dur(t.waited.median_ms ?? 0)} (${dur(t.waited.total_ms)} in all). Your attention: ${t.attention.measured ? `about ${dur(t.attention.total_ms)} in all, measured on ${t.attention.measured}` : 'not measured'}.`
      : 'You decided nothing this week that had waited for you.',
    '',
    `Findings: ${n(d.findings.opened_n, 'new one')}, ${n(d.findings.closed_n, 'closed', 'closed')}. Open now: ${d.findings.open_now.act} to act on, ${d.findings.open_now.watch} to watch, ${d.findings.open_now.info} for information.`,
  ];
  if (d.slowest.length) lines.push('', `Slowest to answer: ${d.slowest.map((e) => `${nm(e.from)} to ${nm(e.to)} (${about(e.speed)})`).join('; ')}.`);
  if (d.failing.length) lines.push('', `Most failures: ${d.failing.map((e) => `${nm(e.from)} to ${nm(e.to)} (${e.failed} of ${e.hops})`).join('; ')}.`);
  lines.push('', `Test runs used this week: ${d.budget.runs_this_week} of ${d.budget.per_week}. Suggestions waiting: ${d.suggestions_waiting}.`);
  lines.push('', 'Numbers only, from your Square’s own record; times are estimates.');
  return redactSecrets(lines.join('\n')).body;
}

/** A wall-clock time on a local date in a time zone, as ms (DST-correct: the zone's offset at that very time). */
export function zonedMs(date: string, hour: number, tz: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const wall = Date.UTC(y, m - 1, d, hour);
  const offset = (at: number) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(at)).map((x) => [x.type, x.value])) as Record<string, string>;
    return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) - at;
  };
  const first = wall - offset(wall);
  return wall - offset(first);
}
const minusDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) - n * DAY).toISOString().slice(0, 10);

/** The week a report is named after (QC-h2-12): from the Sunday before at 18:00 to its own Sunday at 18:00, owner's zone. */
export function weekSpan(week: string, tz: string): { from: number; to: number } {
  return { from: zonedMs(minusDays(week, 7), DUE.hour, tz), to: zonedMs(week, DUE.hour, tz) };
}

/** The slowest and most failure-prone lines of [from, to), from that span's own hops. */
function edgesIn(db: Square['db'], from: number, to: number) {
  const by = new Map<string, { from: string; to: string; hops: number; failed: number; hist: ReturnType<typeof newHist> }>();
  for (const h of db.prepare("SELECT * FROM hall_hops WHERE created_ms >= ? AND created_ms < ? AND kind != 'answer'").iterate(from, to) as IterableIterator<Parameters<typeof measures>[0] & { from_id: string; recipient_id: string }>) {
    const k = `${h.from_id}>${h.recipient_id}`;
    let e = by.get(k);
    if (!e) by.set(k, (e = { from: h.from_id, to: h.recipient_id, hops: 0, failed: 0, hist: newHist() }));
    e.hops++;
    if (['failed', 'rejected', 'expired', 'declined'].includes(h.outcome)) e.failed++;
    const a = measures(h).answer;
    if (a !== null) addDuration(e.hist, a);
  }
  return [...by.values()].map((e) => ({ ...e, speed: stat(e.hist) }));
}

export function buildWeekly(sq: Square, week: string): WeeklyData {
  const db = sq.db;
  const tz = ownerZone(db);
  const { from, to } = weekSpan(week, tz);
  const before = weekSpan(minusDays(week, 7), tz);
  const owner = (db.prepare('SELECT principal_id FROM owner WHERE id = 1').get() as { principal_id: string } | undefined)?.principal_id ?? '';
  const edges = edgesIn(db, from, to);
  const opened = db.prepare("SELECT id, detector, severity, subject_id FROM hall_findings WHERE first_ms >= ? AND first_ms < ? ORDER BY CASE severity WHEN 'act' THEN 0 WHEN 'watch' THEN 1 ELSE 2 END, first_ms DESC LIMIT 10").all(from, to) as WeeklyData['findings']['opened'];
  const count = (sql: string, ...a: unknown[]) => (db.prepare(sql).get(...a) as { n: number }).n;
  const openNow = { act: 0, watch: 0, info: 0 };
  for (const r of db.prepare("SELECT severity, COUNT(*) AS n FROM hall_findings WHERE state = 'open' GROUP BY severity").all() as { severity: keyof typeof openNow; n: number }[]) openNow[r.severity] = r.n;
  const names: Record<string, string> = {};
  for (const p of db.prepare('SELECT id, name FROM principals').all() as { id: string; name: string }[]) names[p.id] = p.name;
  if (owner) names[owner] = 'you';
  // The test budget as it stood at the end of that week (its own week, not the one after).
  const meter = budgetMeter(db, to - 1);
  return {
    week,
    from_ms: from,
    to_ms: to,
    this_week: weekOf(sq, from, to, owner),
    last_week: weekOf(sq, before.from, before.to, owner),
    findings: { opened, opened_n: count('SELECT COUNT(*) AS n FROM hall_findings WHERE first_ms >= ? AND first_ms < ?', from, to), closed_n: count("SELECT COUNT(*) AS n FROM hall_findings WHERE state IN ('fixed', 'dismissed') AND state_ms >= ? AND state_ms < ?", from, to), open_now: openNow },
    slowest: edges
      .filter((e) => e.speed && e.speed.n >= 3)
      .sort((a, b) => b.speed!.median_ms - a.speed!.median_ms)
      .slice(0, 3)
      .map((e) => ({ from: e.from, to: e.to, speed: e.speed! })),
    failing: edges
      .filter((e) => e.hops >= 5 && e.failed > 0)
      .sort((a, b) => b.failed / b.hops - a.failed / a.hops)
      .slice(0, 3)
      .map((e) => ({ from: e.from, to: e.to, failed: e.failed, hops: e.hops, share: Math.round((e.failed / e.hops) * 100) })),
    budget: { runs_this_week: meter.runs.this_week, per_week: meter.runs.per_week },
    suggestions_waiting: count("SELECT COUNT(*) AS n FROM hall_suggestions WHERE state = 'new'"),
    names,
  };
}

/** The week's report, when it is due and not made yet (or `force`, the tests' and the demo's). Returns its id, if made. */
export function runWeekly(sq: Square, opts: { force?: boolean } = {}): string | null {
  if (!hallOn(sq) || sq.paused()) return null;
  const week = weekDue(sq.now(), ownerZone(sq.db));
  if (sq.db.prepare('SELECT 1 FROM hall_reports WHERE week = ?').get(week)) return null;
  if (!opts.force) {
    // Not a report about nothing: some Hall activity inside the week reported, messages or not (QC-h2-13: a Square whose
    // one agent runs a schedule, or whose effects wait for the owner, has a week to report too). Activity only before or
    // after it is not enough (a4-12: a new Square's first hand-off would otherwise bring a report on the week before it).
    const { from, to } = weekSpan(week, ownerZone(sq.db));
    // Agent days are UTC days: only those wholly inside the week count (a4-rc-4), so an evening after the deadline
    // doesn't make a report for the week that just ended, nor a morning before it one for the next.
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const [d0, d1] = [day(Math.ceil(from / DAY) * DAY), day(Math.floor(to / DAY) * DAY - DAY)];
    const any = (sql: string, ...a: unknown[]) => !!sq.db.prepare(sql).get(...a);
    const active =
      any('SELECT 1 FROM hall_hops WHERE created_ms >= ? AND created_ms < ? LIMIT 1', from, to) ||
      any('SELECT 1 FROM hall_findings WHERE first_ms >= ? AND first_ms < ? LIMIT 1', from, to) ||
      // A finding closed, or a send stopped by the Square's limits, is activity too (a4-rc-5).
      any("SELECT 1 FROM hall_findings WHERE state IN ('fixed', 'dismissed') AND state_ms >= ? AND state_ms < ? LIMIT 1", from, to) ||
      any('SELECT 1 FROM hall_stops WHERE at_ms >= ? AND at_ms < ? LIMIT 1', from, to) ||
      any('SELECT 1 FROM hall_owner_time WHERE decided_ms >= ? AND decided_ms < ? LIMIT 1', from, to) ||
      any('SELECT 1 FROM hall_agent_days WHERE day >= ? AND day <= ? LIMIT 1', d0, d1);
    if (!active) return null;
    // And a record that is up to date: the report waits for the ingest to catch up.
    if (ingestBehind(sq.db)) return null;
  }
  // The findings as they stand now, so the report and the Hall say the same.
  runDetectors(sq, { force: true });
  makeSuggestions(sq);
  const data = buildWeekly(sq, week);
  const body = reportWords(data);
  const id = hallId('hrp', sq.now());
  sq.db
    .transaction(() => {
      if (sq.db.prepare('SELECT 1 FROM hall_reports WHERE week = ?').get(week)) return;
      sq.db.prepare('INSERT INTO hall_reports (id, week, from_ms, to_ms, data, body, created_ms, seen_ms) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)').run(id, week, data.from_ms, data.to_ms, JSON.stringify(data), body, sq.now());
      sq.db.prepare("INSERT OR IGNORE INTO bank_outbox (id, kind, title, body, data, created_at) VALUES (?, 'hall_report', ?, ?, ?, ?)").run(`hall_report_${week}`, `TensorHall weekly health check, week to ${week}`, body, JSON.stringify({ report: id, week }), new Date(sq.now()).toISOString());
    })
    .immediate();
  return id;
}

/** The Hall's detectors and weekly check, from the `hall` worker loop (each does nothing until due). */
export function runHealth(sq: Square): { detected: boolean; report: string | null } {
  const d = runDetectors(sq);
  // H6: cards for what was found, and the watch on applied ones, after each detector run.
  if (d.ran) {
    // QC-b1-3: anti-jobs for all agents bind agents added before they did (a bounded batch each run).
    reconcileStandingDenies(sq);
    makeSuggestions(sq);
    watchApplied(sq);
  }
  const report = runWeekly(sq);
  return { detected: d.ran, report };
}

export interface ReportSummary {
  id: string;
  week: string;
  created_ms: number;
  seen: boolean;
}

export function listReports(sq: Pick<Square, 'db'>, before?: string): { reports: ReportSummary[]; next: string | null } {
  // A page of 60, newest week first; the cursor is the last week shown (QC-h2-19).
  const rows = ((before ? sq.db.prepare('SELECT id, week, created_ms, seen_ms FROM hall_reports WHERE week < ? ORDER BY week DESC LIMIT 61').all(before) : sq.db.prepare('SELECT id, week, created_ms, seen_ms FROM hall_reports ORDER BY week DESC LIMIT 61').all()) as { id: string; week: string; created_ms: number; seen_ms: number | null }[]).map((r) => ({ id: r.id, week: r.week, created_ms: r.created_ms, seen: r.seen_ms !== null }));
  return { reports: rows.slice(0, 60), next: rows.length > 60 ? rows[59]!.week : null };
}

export function getReport(sq: Pick<Square, 'db'>, id: string): (ReportSummary & { data: WeeklyData; body: string }) | null {
  const r = sq.db.prepare('SELECT * FROM hall_reports WHERE id = ?').get(id) as { id: string; week: string; created_ms: number; seen_ms: number | null; data: string; body: string } | undefined;
  return r ? { id: r.id, week: r.week, created_ms: r.created_ms, seen: r.seen_ms !== null, data: JSON.parse(r.data) as WeeklyData, body: r.body } : null;
}

/** The owner opened it: Today's line for it goes. A view, not a change to anything, so it isn't in history. */
export function markReportSeen(sq: Pick<Square, 'db' | 'now'>, id: string): boolean {
  return sq.db.prepare('UPDATE hall_reports SET seen_ms = ? WHERE id = ? AND seen_ms IS NULL').run(sq.now(), id).changes > 0;
}

/** Today's one line: the newest report not opened yet, while the Hall is on. */
export function hallToday(sq: Square): { report: { id: string; week: string; act: number; watch: number } } | undefined {
  if (!hallOn(sq)) return undefined;
  const r = sq.db.prepare('SELECT id, week, data FROM hall_reports WHERE seen_ms IS NULL ORDER BY week DESC LIMIT 1').get() as { id: string; week: string; data: string } | undefined;
  if (!r) return undefined;
  const d = JSON.parse(r.data) as WeeklyData;
  return { report: { id: r.id, week: r.week, act: d.findings.open_now.act, watch: d.findings.open_now.watch } };
}
