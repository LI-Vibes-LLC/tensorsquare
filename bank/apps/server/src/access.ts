import type { DB } from './db/db.js';
import { getProfile } from './botindex.js';
import { listPrincipals } from './principals.js';

// The access report (Access in the sidebar): for every app and bot, what it searched for and read in
// a period, the records it read most, and anything unusual: reads it was refused, a day with far more
// reads than usual, a bot reading records tagged sensitive. Built from the audit log, which records
// every search (its query, redacted) and every read (the record).

export interface AccessAlert {
  level: 'warn' | 'info';
  connection: string;
  title: string;
  detail: string;
}

const MEMORY_ACTIONS = "('memory.search', 'memory.fetch', 'memory.save', 'memory.index', 'memory.whats_new', 'memory.commitments', 'memory.people', 'memory.watches', 'memory.context')";

export function accessReport(db: DB, days = 7, now = Date.now()) {
  const since = new Date(now - days * 86400_000).toISOString();
  const today = new Date(now).toISOString().slice(0, 10);
  const alerts: AccessAlert[] = [];
  const connections = listPrincipals(db).map((p) => {
    const totals = db
      .prepare(
        `SELECT COALESCE(SUM(action = 'memory.search'), 0) AS searches, COALESCE(SUM(action = 'memory.fetch' AND outcome = 'ok'), 0) AS reads,
           COALESCE(SUM(action = 'memory.fetch' AND outcome <> 'ok'), 0) AS denied, COALESCE(SUM(action = 'memory.save' AND outcome = 'ok'), 0) AS saves,
           COUNT(DISTINCT CASE WHEN action = 'memory.fetch' AND outcome = 'ok' THEN target END) AS distinct_records,
           COALESCE(SUM(json_extract(detail, '$.via') IS NOT NULL), 0) AS via_connection, MAX(at) AS last_at
         FROM audit_log WHERE actor = ? AND at >= ? AND action IN ${MEMORY_ACTIONS}`,
      )
      .get(p.id, since) as { searches: number; reads: number; denied: number; saves: number; distinct_records: number; via_connection: number; last_at: string | null };
    const daily = db
      .prepare(
        `SELECT substr(at, 1, 10) AS day, COALESCE(SUM(action = 'memory.fetch' AND outcome = 'ok'), 0) AS reads, COALESCE(SUM(action = 'memory.search'), 0) AS searches
         FROM audit_log WHERE actor = ? AND at >= ? AND action IN ('memory.search', 'memory.fetch') GROUP BY day ORDER BY day`,
      )
      .all(p.id, since) as { day: string; reads: number; searches: number }[];
    const top = db
      .prepare(
        `SELECT a.target AS id, r.title, COUNT(*) AS n, MAX(a.at) AS last_at FROM audit_log a LEFT JOIN records r ON r.id = a.target
         WHERE a.actor = ? AND a.at >= ? AND a.action = 'memory.fetch' AND a.outcome = 'ok' GROUP BY a.target ORDER BY n DESC, last_at DESC LIMIT 8`,
      )
      .all(p.id, since) as { id: string; title: string | null; n: number; last_at: string }[];
    const queries = db
      .prepare(
        `SELECT json_extract(detail, '$.query') AS query, json_extract(detail, '$.results') AS results, at FROM audit_log
         WHERE actor = ? AND at >= ? AND action = 'memory.search' ORDER BY id DESC LIMIT 12`,
      )
      .all(p.id, since) as { query: string | null; results: number | null; at: string }[];
    const sensitive =
      p.kind === 'agent'
        ? (
            db
              .prepare(
                `SELECT COUNT(DISTINCT a.target) AS n FROM audit_log a JOIN record_tags t ON t.record_id = a.target AND t.tag = 'sensitive'
                 WHERE a.actor = ? AND a.at >= ? AND a.action = 'memory.fetch' AND a.outcome = 'ok'`,
              )
              .get(p.id, since) as { n: number }
          ).n
        : 0;
    // Unusual: refused reads, a busy day, a bot reading sensitive records.
    if (totals.denied >= 3) {
      alerts.push({ level: 'warn', connection: p.name, title: `${p.name} was refused ${totals.denied} reads`, detail: 'It asked for records it may not read (or ids that don\'t exist). Check its activity and instructions.' });
    }
    const past = daily.filter((d) => d.day !== today);
    const avg = past.length ? past.reduce((n, d) => n + d.reads, 0) / past.length : 0;
    const now1 = daily.find((d) => d.day === today)?.reads ?? 0;
    if (now1 >= 20 && now1 >= 3 * Math.max(avg, 1)) {
      alerts.push({ level: 'warn', connection: p.name, title: `${p.name} read ${now1} records today`, detail: `About ${Math.round(avg)} a day before. A busy session, or something to look at.` });
    }
    if (sensitive) alerts.push({ level: 'info', connection: p.name, title: `${p.name} read ${sensitive} record${sensitive === 1 ? '' : 's'} tagged sensitive`, detail: 'Its policy allows it. Add sensitive to its never-readable tags if it shouldn\'t.' });
    return {
      id: p.id,
      name: p.name,
      kind: p.kind,
      status: p.status,
      /** A sub-bot: the primary bot it works under (shown under it). */
      parent_id: p.parent_id ?? null,
      platform: p.kind === 'agent' ? (getProfile(db, p.id)?.platform ?? null) : null,
      ...totals,
      sensitive_reads: sensitive,
      daily,
      top_records: top,
      recent_queries: queries,
    };
  });
  return { since, days, connections: connections.sort((a, b) => (b.last_at ?? '').localeCompare(a.last_at ?? '')), alerts };
}

/** Who read a record, and when: each connection's reads of it (newest first). */
export function recordReaders(db: DB, id: string): { id: string; name: string; kind: string; reads: number; last_at: string }[] {
  return db
    .prepare(
      `SELECT p.id, p.name, p.kind, COUNT(*) AS reads, MAX(a.at) AS last_at FROM audit_log a JOIN principals p ON p.id = a.actor
       WHERE a.action = 'memory.fetch' AND a.outcome = 'ok' AND a.target = ? GROUP BY p.id ORDER BY last_at DESC`,
    )
    .all(id) as { id: string; name: string; kind: string; reads: number; last_at: string }[];
}
