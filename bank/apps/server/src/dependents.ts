import { recordReaders } from './access.js';
import { queueIndex } from './botindex.js';
import { rebuildBriefing } from './briefings.js';
import { scheduleCommitments } from './commitments.js';
import type { DB } from './db/db.js';
import { refreshBrief, replanDigest } from './digests.js';
import { queueTopicSummary } from './graphhealth.js';
import { getPrincipal } from './principals.js';
import { PROVIDED_LIMITS } from './provided.js';
import { conflictCheckDue, scheduleConflictChecks } from './review.js';
import { createWorkItem, currentWorkId } from './work.js';

// What is built on a record, and repairing it after a correction (I, docs/upkeep.md). A record's dependents are what
// derives from it or cites it (edges src -> dst: derived_from, cites), and through those, what is built on them in
// turn; plus uses outside the record graph (a bot's index, an open handoff pinning it). Each derived one can be
// refreshed on its own: the work that wrote it queued again from the records as they are now, through the same planner
// its own schedule uses. Nothing here changes the records themselves; the copies the bank can't reach (an app's or
// bot's own memory, a chat) are named.

export const DEPENDENT_LIMITS = {
  depth: 4,
  /** Dependents listed. */
  max: 200,
  /** Records looked at while walking out from the record, and edges read: the walk stops there (QC392-7). */
  visitMax: 2000,
  edgeMax: 20_000,
  refreshMax: 50,
};

/** What wrote a derived record (the task of the work it came from), and how it is refreshed. */
export type RefreshKind = 'requeue' | 'schedule' | 'none';

export interface Dependent {
  record_id: string;
  title: string;
  type: string;
  kind: string;
  project: string | null;
  stale: boolean;
  /** 1: built on the record itself; 2 and more: on something built on it. */
  depth: number;
  via: 'derived_from' | 'cites';
  /** The task that wrote it (digest, brief, answer, summarize, briefing…), or null (written by the owner, a source, a bot). */
  made_by: string | null;
  refresh: RefreshKind;
}

export interface OtherUse {
  kind: string;
  id: string;
  label: string;
  /** Refreshable from here (a bot's index), or shown only. */
  refreshable: boolean;
}

export type RefreshOutcome = 'queued' | 'scheduled' | 'queued_already' | 'current' | 'waiting' | 'not_refreshable' | 'not_found';

/** Other places a record is used, registered by the features that keep them (E's repeatable jobs, TensorSquare). */
export interface UseSource {
  name: string;
  /** For the maintenance queue: how many uses each of these records has (ids absent: none). */
  count(db: DB, ids: string[]): Map<string, number>;
  list(db: DB, id: string): OtherUse[];
  /** Weight in the maintenance queue's ranking, per use (a link counts 1). */
  weight: number;
  /** Refreshes one of its uses (by the id list gave), if it can (CQ392-2): what is refreshable is what has this. */
  refresh?(db: DB, id: string): RefreshOutcome;
}

const sources: UseSource[] = [];
export function registerUseSource(s: UseSource): void {
  const i = sources.findIndex((x) => x.name === s.name);
  if (i >= 0) sources[i] = s;
  else sources.push(s);
}
export function useSources(): readonly UseSource[] {
  return sources;
}

const live = "r.lifecycle_state NOT IN ('deleted', 'deletion_pending')";

/** How a derived record's work is refreshed, by the task that wrote it. */
function refreshKindOf(task: string | null): RefreshKind {
  if (!task) return 'none';
  if (['digest', 'brief', 'briefing', 'answer', 'summarize'].includes(task)) return 'requeue';
  if (['conflicts', 'commitments'].includes(task)) return 'schedule';
  return 'none';
}

/** The work that wrote each record (its newest enrichment), for many at once (CQ392-1: enrichments_record index). */
function producers(db: DB, ids: string[]): Map<string, { task: string; work_item_id: string }> {
  const out = new Map<string, { task: string; work_item_id: string }>();
  for (let i = 0; i < ids.length; i += 500) {
    const rows = db
      .prepare(
        `SELECT e.record_id, e.task, e.work_item_id FROM enrichments e WHERE e.record_id IN (SELECT value FROM json_each(?))
           AND e.rowid = (SELECT x.rowid FROM enrichments x WHERE x.record_id = e.record_id ORDER BY x.created_at DESC, x.rowid DESC LIMIT 1)`,
      )
      .all(JSON.stringify(ids.slice(i, i + 500))) as { record_id: string; task: string; work_item_id: string }[];
    for (const r of rows) out.set(r.record_id, { task: r.task, work_item_id: r.work_item_id });
  }
  return out;
}

/**
 * Everything built on a record, nearest first: a walk outward a level at a time, through live records only (one being
 * deleted is not walked through), each record once, stopping at DEPENDENT_LIMITS (records looked at, edges read,
 * depth) with `truncated` set when it stopped early (QC392-7). The edges are read raw, up to the budget, before which
 * records they lead to are looked at: every edge read counts, one from a record being deleted too (QC393-4).
 */
export function dependentsOf(db: DB, id: string): { dependents: Dependent[]; truncated: boolean } {
  type Row = { id: string; title: string; type: string; kind: string; project: string | null; stale: number; rel: 'derived_from' | 'cites' };
  // The edges index (edges_dst: dst_id, rel) serves this, and the limit bounds what is read.
  const step = db.prepare("SELECT e.src_id AS id, e.rel FROM edges e WHERE e.dst_id IN (SELECT value FROM json_each(?)) AND e.rel IN ('derived_from', 'cites') LIMIT ?");
  const recs = db.prepare(`SELECT r.id, r.title, r.type, r.kind, r.project, r.stale FROM records r WHERE r.id IN (SELECT value FROM json_each(?)) AND ${live}`);
  const seen = new Set<string>([id]);
  const found: (Row & { depth: number })[] = [];
  let frontier = [id];
  let edges = 0;
  let truncated = false;
  for (let depth = 1; depth <= DEPENDENT_LIMITS.depth + 1 && frontier.length && !truncated; depth++) {
    const room = DEPENDENT_LIMITS.edgeMax - edges;
    const raw = step.all(JSON.stringify(frontier), room + 1) as { id: string; rel: 'derived_from' | 'cites' }[];
    if (raw.length > room) truncated = true;
    edges += Math.min(raw.length, room);
    // Past the deepest level: only whether anything is there.
    if (depth > DEPENDENT_LIMITS.depth) {
      if (raw.some((e) => !seen.has(e.id))) truncated = true;
      break;
    }
    const rel = new Map<string, 'derived_from' | 'cites'>();
    for (const e of raw.slice(0, room)) if (!seen.has(e.id) && !rel.has(e.id)) rel.set(e.id, e.rel);
    const ids = [...rel.keys()];
    const next: string[] = [];
    // The edges read are kept even when the budget ran out reading them; only the records cap stops here.
    let full = false;
    for (let i = 0; i < ids.length && !full; i += 500) {
      for (const r of recs.all(JSON.stringify(ids.slice(i, i + 500))) as Omit<Row, 'rel'>[]) {
        if (seen.size > DEPENDENT_LIMITS.visitMax) {
          truncated = full = true;
          break;
        }
        seen.add(r.id);
        found.push({ ...r, rel: rel.get(r.id)!, depth });
        next.push(r.id);
      }
    }
    frontier = next;
  }
  if (found.length > DEPENDENT_LIMITS.max) truncated = true;
  const shown = found.slice(0, DEPENDENT_LIMITS.max);
  const made = producers(
    db,
    shown.filter((r) => r.kind === 'derived').map((r) => r.id),
  );
  const dependents = shown.map((r) => {
    const task = r.kind === 'derived' ? (made.get(r.id)?.task ?? null) : null;
    return { record_id: r.id, title: r.title, type: r.type, kind: r.kind, project: r.project, stale: r.stale === 1, depth: r.depth, via: r.rel, made_by: task, refresh: refreshKindOf(task) };
  });
  return { dependents, truncated };
}

/** Uses of a record outside the record graph: every registered source's. */
export function otherUses(db: DB, id: string): OtherUse[] {
  return sources.flatMap((s) => s.list(db, id).map((u) => ({ ...u, refreshable: u.refreshable && !!s.refresh })));
}

/** One of a record's other uses refreshed, by the source that keeps it. */
export function refreshUse(db: DB, kind: string, id: string): RefreshOutcome {
  const s = sources.find((x) => x.name === kind);
  return s?.refresh ? s.refresh(db, id) : 'not_refreshable';
}

const pendingWith = (db: DB, task: string, where: string, ...args: unknown[]) => !!db.prepare(`SELECT 1 FROM work_items WHERE task = ? AND status = 'pending' AND ${where} LIMIT 1`).get(task, ...args);

/**
 * Refreshes one record built on another: the work that wrote it queued again from the records as they are now,
 * through the planner its own schedule uses (a digest planned again, a project's brief refreshed, a briefing rebuilt
 * for its period, a topic summarized again from its current members), or for the record it was about (a
 * contradiction check, a commitments reading); a question asked again with the same records. Each reports what
 * actually happened to it. Not the owner's or a bot's own records: those are edited by whoever wrote them.
 */
export function refreshDependent(db: DB, id: string): RefreshOutcome {
  return db.transaction((): RefreshOutcome => {
    if (!db.prepare(`SELECT 1 FROM records r WHERE r.id = ? AND ${live}`).get(id)) return 'not_found';
    const made = producers(db, [id]).get(id);
    if (!made) return 'not_refreshable';
    const w = db.prepare('SELECT * FROM work_items WHERE id = ?').get(made.work_item_id) as { id: string; task: string; input_record_ids: string; params: string | null; is_fixture: number } | undefined;
    if (!w) return 'not_refreshable';
    const params = (w.params ? JSON.parse(w.params) : {}) as Record<string, unknown>;
    const rid = typeof params.record_id === 'string' ? params.record_id : null;
    switch (made.task) {
      case 'digest':
        if (!rid) return 'not_refreshable';
        // Digest work queued already is left as it is (QC393-5): planning again would withdraw a step a worker may be
        // writing. One whose record changed since is replaced by work.ts as it is handed out.
        if (pendingWith(db, 'digest', "json_extract(params, '$.record_id') = ?", rid)) return 'queued_already';
        return replanDigest(db, rid).length ? 'queued' : 'current';
      case 'brief': {
        if (typeof params.project !== 'string') return 'not_refreshable';
        const r = refreshBrief(db, params.project);
        return r === 'queued' || r === 'queued_already' || r === 'waiting' || r === 'current' ? r : 'not_refreshable';
      }
      case 'briefing': {
        const r = rebuildBriefing(db, params);
        return r === 'queued_already' ? r : r ? 'queued' : 'current';
      }
      case 'conflicts':
        if (!rid) return 'not_refreshable';
        if (pendingWith(db, 'conflicts', "json_extract(params, '$.record_id') = ?", rid)) return 'queued_already';
        conflictCheckDue(db, rid);
        // Due now, checked by the schedule (a few an hour: the check needs its neighbours as they are then).
        return scheduleConflictChecks(db).length && pendingWith(db, 'conflicts', "json_extract(params, '$.record_id') = ?", rid) ? 'queued' : 'scheduled';
      case 'commitments': {
        if (!rid) return 'not_refreshable';
        if (pendingWith(db, 'commitments', "json_extract(params, '$.record_id') = ?", rid)) return 'queued_already';
        return scheduleCommitments(db, { only: rid }).length ? 'queued' : 'current';
      }
      case 'summarize': {
        // A topic's summary through the topic's own planner (QC392-4, 5); a summary of chosen records asked again.
        if (typeof params.node_id === 'string') {
          const r = queueTopicSummary(db, params.node_id);
          return r === 'queued' || r === 'queued_already' ? r : 'not_refreshable';
        }
        return askAgainFrom(db, w, (inputs) => pendingWith(db, 'summarize', "input_record_ids = ? AND json_extract(params, '$.node_id') IS NULL", JSON.stringify(inputs)));
      }
      case 'answer': {
        const q = typeof params.question === 'string' ? params.question : null;
        return askAgainFrom(db, w, () => pendingWith(db, 'answer', "json_extract(params, '$.question') IS ? AND json_extract(params, '$.project') IS ?", q, typeof params.project === 'string' ? params.project : null));
      }
      default:
        return 'not_refreshable';
    }
  })();
}

/**
 * The owner's request (a question, a summary of chosen records) asked again as its own item, from where it stands now
 * (one replaced follows to its replacement) with its records still in the bank; the answered one stays as it was. Its
 * parameters are the request's own: nothing about the record it refreshes goes to the worker (QC392-1).
 */
function askAgainFrom(db: DB, w: { id: string; task: string }, alreadyQueued: (inputs: string[]) => boolean): RefreshOutcome {
  const cur = db.prepare('SELECT * FROM work_items WHERE id = ?').get(currentWorkId(db, w.id)) as { id: string; status: string; input_record_ids: string; params: string | null; is_fixture: number };
  if (cur.status === 'pending') return 'queued_already';
  const { input_fp: _fp, fp_v: _v, input_sha: _sha, replaced_by: _by, queued_at: _at, refreshed_from: _from, ...own } = (cur.params ? JSON.parse(cur.params) : {}) as Record<string, unknown>;
  const inputs = (JSON.parse(cur.input_record_ids) as string[]).filter((x) => !!db.prepare(`SELECT 1 FROM records r WHERE r.id = ? AND ${live}`).get(x));
  if (!inputs.length) return 'not_refreshable';
  if (alreadyQueued(inputs)) return 'queued_already';
  createWorkItem(db, w.task, inputs, cur.is_fixture === 1, own);
  return 'queued';
}

/**
 * Copies the bank can't remove: who has read the record (an app or bot may keep what it read in its own memory or a
 * chat), and whatever the host adds (TensorSquare, in Square mode, supplies its own history's terms: setOutsideCopiesNotice).
 */
export interface OutsideCopies {
  readers: { id: string; name: string; kind: string; last_at: string }[];
  notes: string[];
}
type CopiesNotice = (db: DB, recordId: string) => string[];
let copiesNotice: CopiesNotice = () => [
  'Apps and bots that read it may keep what they read in their own memory or chat history. TensorBank can’t remove those copies: ask in each one.',
];
export function setOutsideCopiesNotice(fn: CopiesNotice): void {
  copiesNotice = fn;
}
export function outsideCopies(db: DB, id: string): OutsideCopies {
  // Who fetched it (the audit log), and who was given it any other way TensorBank records: a search's snippet, a context
  // pack, AI work handed out (provided.ts, kept PROVIDED_LIMITS.keepDays: QC393-7).
  const byId = new Map(recordReaders(db, id).map((r) => [r.id, { id: r.id, name: r.name, kind: r.kind, last_at: r.last_at }]));
  for (const p of db
    .prepare('SELECT c.principal_id AS id, p.name, p.kind, MAX(c.at) AS last_at FROM provided_items i JOIN provided_calls c ON c.id = i.call_id JOIN principals p ON p.id = c.principal_id WHERE i.record_id = ? GROUP BY c.principal_id')
    .all(id) as { id: string; name: string; kind: string; last_at: string }[]) {
    const cur = byId.get(p.id);
    if (!cur || p.last_at > cur.last_at) byId.set(p.id, p);
  }
  const readers = [...byId.values()].sort((a, b) => (a.last_at < b.last_at ? 1 : -1));
  return { readers, notes: readers.length ? [...copiesNotice(db, id), `What it was given is known for the last ${PROVIDED_LIMITS.keepDays} days; anything given before that isn't listed.`] : [] };
}

// Uses outside the record graph that TensorBank itself keeps.
registerUseSource({
  name: 'bot-index',
  weight: 1,
  count: (db, ids) =>
    new Map(
      (
        db
          .prepare(
            `SELECT j.value AS id, COUNT(DISTINCT b.principal_id) AS n FROM bot_indexes b, json_each(b.input_ids) j
              WHERE b.created_at = (SELECT MAX(created_at) FROM bot_indexes y WHERE y.principal_id = b.principal_id)
                AND j.value IN (SELECT value FROM json_each(?)) GROUP BY j.value`,
          )
          .all(JSON.stringify(ids)) as { id: string; n: number }[]
      ).map((r) => [r.id, r.n]),
    ),
  list: (db, id) =>
    (
      db
        .prepare(
          `SELECT DISTINCT b.principal_id FROM bot_indexes b, json_each(b.input_ids) j WHERE j.value = ?
             AND b.created_at = (SELECT MAX(created_at) FROM bot_indexes y WHERE y.principal_id = b.principal_id)`,
        )
        .all(id) as { principal_id: string }[]
    ).flatMap((r) => {
      const p = getPrincipal(db, r.principal_id);
      return p && p.status === 'active' && !p.removed_at ? [{ kind: 'bot-index', id: p.id, label: `${p.name}'s index`, refreshable: true }] : [];
    }),
  refresh: (db, id) => {
    const p = getPrincipal(db, id);
    if (!p || p.status !== 'active' || p.removed_at) return 'not_found';
    return queueIndex(db, p, 'a record it uses changed') ? 'queued' : 'queued_already';
  },
});
registerUseSource({
  name: 'handoff',
  weight: 2,
  count: (db, ids) =>
    new Map(
      (
        db
          .prepare(`SELECT j.value AS id, COUNT(*) AS n FROM handoffs h, json_each(h.record_ids) j WHERE h.status <> 'closed' AND j.value IN (SELECT value FROM json_each(?)) GROUP BY j.value`)
          .all(JSON.stringify(ids)) as { id: string; n: number }[]
      ).map((r) => [r.id, r.n]),
    ),
  list: (db, id) =>
    (
      db.prepare(`SELECT h.id, h.goal, h.to_principal_id FROM handoffs h, json_each(h.record_ids) j WHERE h.status <> 'closed' AND j.value = ? ORDER BY h.created_at DESC LIMIT 20`).all(id) as {
        id: string;
        goal: string;
        to_principal_id: string;
      }[]
    ).map((h) => ({
      kind: 'handoff',
      id: h.id,
      // The receiver sees the record as handed over, marked changed since: a handoff isn't rewritten.
      label: `Handoff to ${getPrincipal(db, h.to_principal_id)?.name ?? 'a removed connection'}: ${h.goal.slice(0, 80)}`,
      refreshable: false,
    })),
});
