import type { DB } from './db/db.js';
import { useSources } from './dependents.js';
import { LINEAGE_INCOMPLETE_TAG } from './records.js';
import { nowIso } from './util.js';
import { createWorkItem, currentWorkId, HELD_FOR_OWNER } from './work.js';

// The knowledge maintenance queue (G, docs/upkeep.md): one list of what needs the owner's attention, ranked by how
// much is built on it. Contradictions found, records built on one that was deleted or naming records the bank doesn't
// have, derived records out of date, questions left unanswered, records past their valid-until date, and records not
// yet reviewed. Each is ranked by its dependents: what derives from it or cites it (a brief counting three times),
// and its other uses (a bot's index, an open handoff, repeatable jobs: dependents.ts registerUseSource). Read-only:
// acting on an item happens where it lives (Review, the record, Ask) or through dependents.ts refresh.
//
// The ranking is over every item (QC392-6): each kind's items are read as ids and dates only, all of them up to a
// safety cap (UPKEEP_LIMITS.perKind, past which the response says it is truncated), scored, sorted, and only the page
// asked for is read in full. Counts are counted, never read (QC392-8).

export const UPKEEP_KINDS = ['conflict', 'broken', 'stale', 'unanswered', 'expired', 'unreviewed'] as const;
export type UpkeepKind = (typeof UPKEEP_KINDS)[number];

export const UPKEEP_LIMITS = { perKind: 20_000, page: 50, unansweredAfterMs: 24 * 3600_000, cancelledWithinMs: 30 * 86400_000, briefWeight: 3 };

export interface UpkeepItem {
  kind: UpkeepKind;
  /** The record it is about (null for an unanswered question, which is a work item). */
  record_id: string | null;
  work_id: string | null;
  title: string;
  project: string | null;
  type: string | null;
  /** Why it is here, in a few words. */
  reason: string;
  since: string;
  /** What is built on it: records, of which briefs, and other uses (for a contradiction, those of the records it names). */
  dependents: { records: number; briefs: number; other: number };
  score: number;
  /** For a contradiction: the records it names. */
  subjects?: { id: string; title: string }[];
}

// As the review lanes count them (review.ts laneSql): fixture records too. Every predicate is parenthesised where it
// is used (QC392-2).
const LIVE = "r.lifecycle_state = 'active'";
const KIND_SQL: Record<Exclude<UpkeepKind, 'unanswered'>, string> = {
  conflict: "r.type = 'conflict-report' AND r.review_state IN ('unreviewed', 'suggested')",
  broken: 'r.lineage_blocked = 1 OR EXISTS (SELECT 1 FROM record_tags t WHERE t.record_id = r.id AND t.tag = @incomplete)',
  stale: "r.stale = 1 AND r.kind = 'derived' AND r.type <> 'digest-part'",
  expired: 'r.valid_until IS NOT NULL AND r.valid_until < @today',
  unreviewed: "r.review_state IN ('unreviewed', 'suggested') AND r.type NOT IN ('digest-part', 'conflict-report')",
};
const recordWhere = (k: Exclude<UpkeepKind, 'unanswered'>) => `(${LIVE}) AND (${KIND_SQL[k]})`;

/** The owner's questions (not a watch's) left unanswered: waiting for the owner, pending over a day, or withdrawn. */
const UNANSWERED = `(w.task = 'answer' AND json_extract(w.params, '$.watch_id') IS NULL AND json_extract(w.params, '$.replaced_by') IS NULL
  AND ((w.status = 'pending' AND (w.held_until = @owner OR w.created_at < @old))
    OR (w.status = 'cancelled' AND COALESCE(w.cancel_reason, '') NOT IN ('owner', 'replaced') AND w.updated_at > @recent)))`;

interface Ctx {
  today: string;
  incomplete: string;
  owner: string;
  old: string;
  recent: string;
}

function ctxAt(nowMs: number): Ctx {
  return {
    today: new Date(nowMs).toISOString().slice(0, 10),
    incomplete: LINEAGE_INCOMPLETE_TAG,
    owner: HELD_FOR_OWNER,
    old: new Date(nowMs - UPKEEP_LIMITS.unansweredAfterMs).toISOString(),
    recent: new Date(nowMs - UPKEEP_LIMITS.cancelledWithinMs).toISOString(),
  };
}

/** Only the named parameters a statement uses (better-sqlite3 refuses unknown ones). */
function bind(sql: string, c: Ctx): Partial<Ctx> {
  return Object.fromEntries(Object.entries(c).filter(([k]) => sql.includes(`@${k}`)));
}

function kindCount(db: DB, kind: UpkeepKind, c: Ctx): number {
  const sql = kind === 'unanswered' ? `SELECT COUNT(*) AS n FROM work_items w WHERE ${UNANSWERED}` : `SELECT COUNT(*) AS n FROM records r WHERE ${recordWhere(kind)}`;
  return (db.prepare(sql).get(bind(sql, c)) as { n: number }).n;
}

/** A light candidate: what the ranking needs. */
interface Light {
  kind: UpkeepKind;
  id: string;
  since: string;
  /** A contradiction's subjects (the records it cites). */
  subjects?: string[];
}

function lights(db: DB, kind: UpkeepKind, c: Ctx): Light[] {
  if (kind === 'unanswered') {
    const sql = `SELECT w.id, CASE WHEN w.status = 'cancelled' THEN w.updated_at ELSE w.created_at END AS since FROM work_items w WHERE ${UNANSWERED} LIMIT ${UPKEEP_LIMITS.perKind}`;
    return (db.prepare(sql).all(bind(sql, c)) as { id: string; since: string }[]).map((r) => ({ kind, id: r.id, since: r.since }));
  }
  const sql = `SELECT r.id, r.updated_at AS since FROM records r WHERE ${recordWhere(kind)} LIMIT ${UPKEEP_LIMITS.perKind}`;
  const rows = (db.prepare(sql).all(bind(sql, c)) as { id: string; since: string }[]).map((r): Light => ({ kind, id: r.id, since: r.since }));
  if (kind === 'conflict') {
    const cited = db.prepare("SELECT e.dst_id AS id FROM edges e JOIN records r ON r.id = e.dst_id WHERE e.src_id = ? AND e.rel = 'cites' AND r.lifecycle_state NOT IN ('deleted', 'deletion_pending') LIMIT 10");
    for (const r of rows) r.subjects = (cited.all(r.id) as { id: string }[]).map((x) => x.id);
  }
  return rows;
}

type Counts = { records: number; briefs: number; other: number; score: number };

/** What is built on each record, by kind (direct dependents; briefs; other uses), for ranking. */
function dependentCounts(db: DB, ids: string[]): Map<string, Counts> {
  const out = new Map<string, Counts>();
  const edges = db.prepare(
    `SELECT e.dst_id AS id, COUNT(DISTINCT e.src_id) AS n, COUNT(DISTINCT CASE WHEN s.type = 'brief' THEN s.id END) AS briefs
       FROM edges e JOIN records s ON s.id = e.src_id
      WHERE e.rel IN ('derived_from', 'cites') AND s.lifecycle_state NOT IN ('deleted', 'deletion_pending') AND e.dst_id IN (SELECT value FROM json_each(?))
      GROUP BY e.dst_id`,
  );
  for (let i = 0; i < ids.length; i += 500) {
    for (const r of edges.all(JSON.stringify(ids.slice(i, i + 500))) as { id: string; n: number; briefs: number }[]) {
      out.set(r.id, { records: r.n, briefs: r.briefs, other: 0, score: r.n + (UPKEEP_LIMITS.briefWeight - 1) * r.briefs });
    }
  }
  // Each use source once, for every candidate (CQ393-1): a bot's index lists much of the bank, read once per request.
  for (const s of useSources()) {
    for (const [id, n] of s.count(db, ids)) {
      const cur = out.get(id) ?? { records: 0, briefs: 0, other: 0, score: 0 };
      out.set(id, { ...cur, other: cur.other + n, score: cur.score + s.weight * n });
    }
  }
  return out;
}

const NONE: Counts = { records: 0, briefs: 0, other: 0, score: 0 };

/** The page's items read in full. */
function details(db: DB, page: (Light & { d: Counts })[]): UpkeepItem[] {
  const rec = db.prepare('SELECT id, title, project, type, lineage_blocked, valid_until FROM records WHERE id = ?');
  const work = db.prepare("SELECT id, json_extract(params, '$.question') AS question, json_extract(params, '$.project') AS project, status, held_until, cancel_reason FROM work_items WHERE id = ?");
  const title = db.prepare('SELECT title FROM records WHERE id = ?');
  return page.map((l): UpkeepItem => {
    const dependents = { records: l.d.records, briefs: l.d.briefs, other: l.d.other };
    if (l.kind === 'unanswered') {
      const w = work.get(l.id) as { id: string; question: string | null; project: string | null; status: string; held_until: string | null; cancel_reason: string | null };
      const reason =
        w.status === 'cancelled'
          ? `Withdrawn (${(w.cancel_reason ?? 'unknown').replace(/_/g, ' ')}).`
          : w.held_until === HELD_FOR_OWNER
            ? 'Set aside by the worker; it waits for you.'
            : 'Waiting for an answer for over a day.';
      return { kind: l.kind, record_id: null, work_id: w.id, title: w.question ?? '(a question)', project: w.project, type: null, reason, since: l.since, dependents, score: l.d.score };
    }
    const r = rec.get(l.id) as { id: string; title: string; project: string | null; type: string; lineage_blocked: number; valid_until: string | null };
    const reason =
      l.kind === 'conflict'
        ? 'A contradiction ChatGPT found, not yet resolved.'
        : l.kind === 'broken'
          ? r.lineage_blocked === 1
            ? 'Built on a record that was deleted.'
            : 'Names records the bank doesn’t have.'
          : l.kind === 'stale'
            ? 'Written from records that changed since.'
            : l.kind === 'expired'
              ? `Valid until ${r.valid_until}.`
              : 'Not reviewed yet.';
    return {
      kind: l.kind,
      record_id: r.id,
      work_id: null,
      title: r.title,
      project: r.project,
      type: r.type,
      reason,
      since: l.since,
      dependents,
      score: l.d.score,
      ...(l.subjects ? { subjects: l.subjects.map((id) => ({ id, title: (title.get(id) as { title: string }).title })) } : {}),
    };
  });
}

/**
 * The queue, ranked: most built on first, then by kind (contradictions, broken links, out of date, unanswered,
 * expired, unreviewed), then the oldest, then by id (a stable order, so pages don't overlap). One kind only if asked; a
 * page at a time.
 */
export function upkeepQueue(db: DB, opts: { kind?: UpkeepKind | undefined; offset?: number; limit?: number; nowMs?: number } = {}): {
  items: UpkeepItem[];
  total: number;
  counts: Record<UpkeepKind, number>;
  /** More items of some kind than the queue ranks (UPKEEP_LIMITS.perKind): those past it aren't listed. */
  truncated: boolean;
} {
  const c = ctxAt(opts.nowMs ?? Date.now());
  return db.transaction(() => {
    const counts = Object.fromEntries(UPKEEP_KINDS.map((k) => [k, kindCount(db, k, c)])) as Record<UpkeepKind, number>;
    const kinds = opts.kind ? [opts.kind] : [...UPKEEP_KINDS];
    const list = kinds.flatMap((k) => lights(db, k, c));
    const ids = [...new Set(list.flatMap((l) => (l.kind === 'unanswered' ? [] : [l.id, ...(l.subjects ?? [])])))];
    const deps = dependentCounts(db, ids);
    const scored = list.map((l) => {
      // A contradiction matters as much as what is built on the records it names.
      const d =
        l.kind === 'conflict'
          ? (l.subjects ?? []).reduce<Counts>((a, s) => {
              const x = deps.get(s) ?? NONE;
              return { records: a.records + x.records, briefs: a.briefs + x.briefs, other: a.other + x.other, score: a.score + x.score };
            }, NONE)
          : l.kind === 'unanswered'
            ? NONE
            : (deps.get(l.id) ?? NONE);
      return { ...l, d };
    });
    const order = (k: UpkeepKind) => UPKEEP_KINDS.indexOf(k);
    scored.sort((a, b) => b.d.score - a.d.score || order(a.kind) - order(b.kind) || (a.since < b.since ? -1 : a.since > b.since ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const offset = Math.max(0, opts.offset ?? 0);
    const limit = Math.min(Math.max(opts.limit ?? UPKEEP_LIMITS.page, 1), 200);
    const truncated = kinds.some((k) => counts[k] > UPKEEP_LIMITS.perKind);
    // The total is what can be paged through: every item, or the ranked ones when some kind is past the cap.
    return { items: details(db, scored.slice(offset, offset + limit)), total: scored.length, counts, truncated };
  })();
}

/**
 * An unanswered question asked again: the same question and records (those still in the bank), queued now. Refused
 * for one that is answered, already waiting in the queue, or was the owner's to withdraw.
 */
export function askAgain(db: DB, workId: string): { queued: string | null; reason?: string } {
  return db.transaction(() => {
    const w = db.prepare("SELECT * FROM work_items WHERE id = ? AND task = 'answer'").get(currentWorkId(db, workId)) as
      | { id: string; status: string; held_until: string | null; cancel_reason: string | null; input_record_ids: string; params: string | null; is_fixture: number; created_at: string }
      | undefined;
    if (!w) return { queued: null, reason: 'No such question.' };
    if (w.status === 'done') return { queued: null, reason: 'It has an answer.' };
    if (w.status === 'pending' && w.held_until !== HELD_FOR_OWNER) return { queued: null, reason: 'It is waiting in the queue already.' };
    if (w.cancel_reason === 'owner') return { queued: null, reason: 'You withdrew it; ask it again in Ask.' };
    const params = (w.params ? JSON.parse(w.params) : {}) as Record<string, unknown>;
    const { input_fp: _fp, fp_v: _v, input_sha: _sha, replaced_by: _by, queued_at: _at, refreshed_from: _from, ...own } = params;
    const inputs = (JSON.parse(w.input_record_ids) as string[]).filter((x) => !!db.prepare("SELECT 1 FROM records WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')").get(x));
    if (!inputs.length) return { queued: null, reason: 'None of its records are left; ask it again in Ask.' };
    const next = createWorkItem(db, 'answer', inputs, w.is_fixture === 1, own);
    // The old one points to the new (the Ask screen follows it), and a held one is let go.
    db.prepare("UPDATE work_items SET status = CASE WHEN status = 'pending' THEN 'cancelled' ELSE status END, cancel_reason = COALESCE(cancel_reason, 'replaced'), params = ?, updated_at = ? WHERE id = ?").run(
      JSON.stringify({ ...params, replaced_by: next }),
      nowIso(),
      w.id,
    );
    return { queued: next };
  })();
}
