import { SquareError } from '@tensorsquare/contracts';
import { getSetting, setSetting, type DB } from '../../db.js';
import type { Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import { ingestBehind } from '../ingest.js';
import { hallOn } from '../switch.js';
import { DAY, detectAll, findingKey, type Found } from './detectors.js';
import { gather } from './gather.js';
import { hallId } from './ids.js';
import { thresholds } from './thresholds.js';
import { pruneWakeTries } from './wake.js';
import { pruneScheduleRuns } from '../improve/measure.js';

// Findings (hall_findings): the detectors' results kept one row per detector and subject. A run (from the
// `hall` worker loop, at most every RUN_EVERY_MS, only while the Hall is on and the Square isn't paused: H-9) opens what
// is new, refreshes what is still there, and marks what is gone as fixed. The owner snoozes one (it comes back after
// SNOOZE_DAYS if it is still there), dismisses one (it stays dismissed while it lasts) or reopens one; each is in history
// (H-12). Nothing here changes anything outside the Hall: a finding only points (suggestions come with H6).

export const RUN_EVERY_MS = 15 * 60_000;
export const SNOOZE_DAYS = 30;
const LAST_RUN = 'hall_detect_at';

export interface FindingRow {
  id: string;
  key: string;
  detector: string;
  severity: 'info' | 'watch' | 'act';
  subject_kind: string;
  subject_id: string;
  evidence: Record<string, unknown>;
  first_ms: number;
  last_ms: number;
  state: 'open' | 'snoozed' | 'dismissed' | 'fixed';
  snooze_until_ms: number | null;
  state_ms: number;
  suggestion_id: string | null;
}

type Raw = Omit<FindingRow, 'evidence'> & { evidence: string };
const parse = (r: Raw): FindingRow => ({ ...r, evidence: JSON.parse(r.evidence) as Record<string, unknown> });

/** Findings one run writes at most (the most severe first), and old closed ones let go per run: the bound matrix's rows. */
export const FINDINGS_MAX = 1000;
const SEV_ORDER = { act: 0, watch: 1, info: 2 } as const;

/** Writes one run's results (pure of the detectors: tests call it with found lists of their own). */
export function applyFindings(db: DB, now: number, all: Found[]): { opened: number; fixed: number; seen: number } {
  const found = all.length > FINDINGS_MAX ? [...all].sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity]).slice(0, FINDINGS_MAX) : all;
  return db
    .transaction(() => {
      let opened = 0;
      const keys = new Set<string>();
      const get = db.prepare('SELECT * FROM hall_findings WHERE key = ?');
      for (const x of found) {
        const key = findingKey(x);
        keys.add(key);
        const ev = JSON.stringify(x.evidence);
        const cur = get.get(key) as Raw | undefined;
        if (!cur) {
          db.prepare("INSERT INTO hall_findings (id, key, detector, severity, subject_kind, subject_id, evidence, first_ms, last_ms, state, snooze_until_ms, state_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, ?)").run(hallId('hfd', now), key, x.detector, x.severity, x.subject_kind, x.subject_id, ev, now, now, now);
          opened++;
          continue;
        }
        // A fixed one back, or a snooze ended: open again. A dismissed one stays dismissed.
        const reopen = cur.state === 'fixed' || (cur.state === 'snoozed' && (cur.snooze_until_ms ?? 0) <= now);
        if (reopen) opened++;
        db.prepare('UPDATE hall_findings SET evidence = ?, severity = ?, last_ms = ?, state = ?, snooze_until_ms = ?, state_ms = ? WHERE id = ?').run(
          ev,
          x.severity,
          now,
          reopen ? 'open' : cur.state,
          reopen ? null : cur.snooze_until_ms,
          reopen ? now : cur.state_ms,
          cur.id,
        );
      }
      let fixed = 0;
      for (const r of db.prepare("SELECT id, key FROM hall_findings WHERE state IN ('open', 'snoozed') LIMIT ?").all(FINDINGS_MAX * 2) as { id: string; key: string }[]) {
        if (keys.has(r.key)) continue;
        db.prepare("UPDATE hall_findings SET state = 'fixed', snooze_until_ms = NULL, state_ms = ? WHERE id = ?").run(now, r.id);
        fixed++;
      }
      // Fixed and dismissed ones long gone are let go (a year), so the table stays bounded.
      db.prepare("DELETE FROM hall_findings WHERE id IN (SELECT id FROM hall_findings WHERE state IN ('fixed', 'dismissed') AND last_ms < ? LIMIT ?)").run(now - 365 * DAY, FINDINGS_MAX);
      return { opened, fixed, seen: found.length };
    })
    .immediate();
}

/** One run of every detector, when due (or `force`), while the Hall is on and the Square isn't paused. */
export function runDetectors(sq: Square, opts: { force?: boolean } = {}): { ran: boolean; opened: number; fixed: number; seen: number } {
  const now = sq.now();
  if (!hallOn(sq) || sq.paused()) return { ran: false, opened: 0, fixed: 0, seen: 0 };
  // Not on a record still being built (a large Square's first passes): the findings would be about part of it.
  if (!opts.force && ingestBehind(sq.db)) return { ran: false, opened: 0, fixed: 0, seen: 0 };
  const last = Number(getSetting(sq.db, LAST_RUN) ?? '0');
  if (!opts.force && now - last < RUN_EVERY_MS && now >= last) return { ran: false, opened: 0, fixed: 0, seen: 0 };
  pruneWakeTries(sq.db, now);
  pruneScheduleRuns(sq.db, now);
  const t = thresholds(sq.db);
  const out = applyFindings(sq.db, now, detectAll(gather(sq, t), t));
  setSetting(sq.db, LAST_RUN, String(now));
  return { ran: true, ...out };
}

export interface FindingsPage {
  findings: FindingRow[];
  counts: Record<'open' | 'snoozed' | 'dismissed' | 'fixed', number>;
  open_by_severity: Record<'info' | 'watch' | 'act', number>;
  /** Names for the ids in the evidence: agents, people, schedules. */
  names: Record<string, string>;
  next: string | null;
  checked_at: string | null;
}

const RANK = "CASE severity WHEN 'act' THEN 0 WHEN 'watch' THEN 1 ELSE 2 END";
const SEV_RANK = { act: 0, watch: 1, info: 2 } as const;
const cursorOf = (f: FindingRow) => `${SEV_RANK[f.severity]}.${f.last_ms}.${f.id}`;

export function listFindings(sq: Pick<Square, 'db'>, q: { state?: FindingRow['state']; subject?: string; limit?: number; before?: string }): FindingsPage {
  const db = sq.db;
  const limit = Math.min(100, Math.max(1, q.limit ?? 50));
  const where: string[] = [];
  const args: unknown[] = [];
  if (q.state) {
    where.push('state = ?');
    args.push(q.state);
  }
  if (q.subject) {
    // A subject id, or one an evidence names (an agent on an edge, a pair, a loop).
    where.push('(subject_id = ? OR instr(subject_id, ?) > 0 OR instr(evidence, ?) > 0)');
    args.push(q.subject, q.subject, `"${q.subject}"`);
  }
  if (q.before) {
    // The cursor is the last row's place in the whole order: severity, last seen (newest first), id (QC-h2-19).
    const [r, l, i] = q.before.split('.');
    where.push(`((${RANK}) > ? OR ((${RANK}) = ? AND last_ms < ?) OR ((${RANK}) = ? AND last_ms = ? AND id < ?))`);
    args.push(Number(r), Number(r), Number(l), Number(r), Number(l), i ?? '');
  }
  const rows = (db.prepare(`SELECT * FROM hall_findings ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${RANK}, last_ms DESC, id DESC LIMIT ?`).all(...args, limit + 1) as Raw[]).map(parse);
  const counts = { open: 0, snoozed: 0, dismissed: 0, fixed: 0 };
  for (const r of db.prepare('SELECT state, COUNT(*) AS n FROM hall_findings GROUP BY state').all() as { state: keyof typeof counts; n: number }[]) counts[r.state] = r.n;
  const sev = { info: 0, watch: 0, act: 0 };
  for (const r of db.prepare("SELECT severity, COUNT(*) AS n FROM hall_findings WHERE state = 'open' GROUP BY severity").all() as { severity: keyof typeof sev; n: number }[]) sev[r.severity] = r.n;
  const names: Record<string, string> = {};
  for (const p of db.prepare('SELECT id, name FROM principals').all() as { id: string; name: string }[]) names[p.id] = p.name;
  for (const s of db.prepare('SELECT id, name FROM schedules').all() as { id: string; name: string }[]) names[s.id] = s.name;
  const at = getSetting(db, LAST_RUN);
  return {
    findings: rows.slice(0, limit),
    counts,
    open_by_severity: sev,
    names,
    next: rows.length > limit ? cursorOf(rows[limit - 1]!) : null,
    checked_at: at ? new Date(Number(at)).toISOString() : null,
  };
}

/** The owner's three actions on a finding, each in history. */
export function actOnFinding(sq: Square, owner: Principal, id: string, act: 'snooze' | 'dismiss' | 'reopen'): FindingRow {
  return sq.db
    .transaction(() => {
      const cur = sq.db.prepare('SELECT * FROM hall_findings WHERE id = ?').get(id) as Raw | undefined;
      if (!cur) throw new SquareError('NOT_FOUND', 'There is no such finding.');
      if (act === 'reopen' && cur.state === 'fixed') throw new SquareError('CONFLICT', 'It isn’t there any more: the Hall opens it again if it comes back.');
      const now = sq.now();
      const state = act === 'snooze' ? 'snoozed' : act === 'dismiss' ? 'dismissed' : 'open';
      sq.log({ type: `hall.finding_${act === 'snooze' ? 'snoozed' : act === 'dismiss' ? 'dismissed' : 'reopened'}`, actor: owner.id, chain: [owner.id], subject: null, payload: { finding: id, detector: cur.detector } });
      sq.db.prepare('UPDATE hall_findings SET state = ?, snooze_until_ms = ?, state_ms = ? WHERE id = ?').run(state, act === 'snooze' ? now + SNOOZE_DAYS * DAY : null, now, id);
      return parse(sq.db.prepare('SELECT * FROM hall_findings WHERE id = ?').get(id) as Raw);
    })
    .immediate();
}
