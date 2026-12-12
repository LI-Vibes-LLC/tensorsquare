import type { DB } from './db/db.js';
import { foldCase } from './db/db.js';
import { duplicateCount } from './duplicates.js';
import { ownerAppReadSql } from './memory.js';
import { nameKey } from './names.js';
import { MergeError, mergeEntities } from './people.js';
import { renameProject } from './projects.js';
import { getRecord, RecordError, setLifecycle, supersedeRecord } from './records.js';
import { isRelation, RELATIONS } from './relations.js';
import { nowIso, sha256hex } from './util.js';
import { createWorkItem } from './work.js';

// Graph health (Operations → Graph health): what keeps the graph from being trusted or navigated, each with a fix the
// owner can make in one click, or dismiss as fine. Read on request, never stored; dismissals are remembered.
//  - orphans: active records linked to nothing (no link, no neighbour in meaning, no topic);
//  - contradictions: records linked as contradicting, both still current, not settled; AI conflict reports in Review;
//  - likely duplicates: people or organizations, and projects, whose names differ by little;
//  - cycles: replacements or derivations that lead back to where they started;
//  - links the relation registry doesn't allow (from before it: a record linked to itself, a derivation of a source);
//  - topics gone stale long ago, or left with fewer than two current records.

export const HEALTH_LIMITS = { listMax: 50, orphanAgeMs: 86_400_000, topicStaleMs: 7 * 86_400_000, synthesisMax: 12, entitiesMax: 5000 };

export type HealthKind = 'orphan' | 'contradiction' | 'duplicate_entity' | 'duplicate_project' | 'cycle' | 'invalid_link' | 'topic';

const KINDS: HealthKind[] = ['orphan', 'contradiction', 'duplicate_entity', 'duplicate_project', 'cycle', 'invalid_link', 'topic'];

export function isHealthKind(k: string): k is HealthKind {
  return (KINDS as string[]).includes(k);
}

interface RecRef {
  id: string;
  title: string;
}

export interface HealthReport {
  generated_at: string;
  orphans: { total: number; items: (RecRef & { type: string; project: string | null; created_at: string; indexed: boolean })[] };
  contradictions: {
    total: number;
    /** a_rev, b_rev: the versions shown, which a fix is bound to. */
    items: { edge_id: string; a: RecRef; b: RecRef; a_rev: string | null; b_rev: string | null; asserted_by: string; confidence: number | null; evidence: string | null; created_at: string }[];
    /** AI conflict reports waiting in Review. */
    reports: number;
  };
  duplicates: {
    entities: { key: string; kind: string; a: { id: string; name: string; mentions: number }; b: { id: string; name: string; mentions: number }; why: string }[];
    projects: { key: string; a: { name: string; records: number }; b: { name: string; records: number }; why: string }[];
    /**
     * Pairs of records saying the same thing (Review → Duplicates, duplicates.ts): another check, of records rather
     * than names, counted here so the two numbers aren't read as disagreeing (QC001 B6).
     */
    records: number;
  };
  cycles: { key: string; rel: string; records: RecRef[]; newest_edge_id: string; fixable: boolean }[];
  invalid_links: { edge_id: string; rel: string; src: RecRef; dst: RecRef; why: string; removable: boolean }[];
  topics: { key: string; id: string; title: string; members: number; current: number; stale: boolean; since: string; synthesis_record_id: string | null; pending: boolean; why: 'stale' | 'thin' }[];
  dismissed: number;
}

function dismissedSet(db: DB, kind: HealthKind): Set<string> {
  return new Set((db.prepare('SELECT key FROM graph_health_dismissals WHERE kind = ?').all(kind) as { key: string }[]).map((d) => d.key));
}

/** The graph's health now. `fixtures`: whether fixture (demo) records count. */
export function graphHealth(db: DB, opts: { fixtures?: boolean; nowMs?: number } = {}): HealthReport {
  return db.transaction((): HealthReport => {
    const nowMs = opts.nowMs ?? Date.now();
    const fx = opts.fixtures ? '' : 'AND r.is_fixture = 0';
    const title = db.prepare('SELECT id, title FROM records WHERE id = ?');
    const ref = (id: string): RecRef => (title.get(id) as RecRef | undefined) ?? { id, title: '(missing)' };

    // Orphans: given a day to be read for meaning and linked.
    const orphanDismissed = dismissedSet(db, 'orphan');
    const orphanRows = db
      .prepare(
        `SELECT r.id, r.title, r.type, r.project, r.created_at, EXISTS (SELECT 1 FROM vector_state v WHERE v.record_id = r.id) AS indexed FROM records r
         WHERE r.lifecycle_state = 'active' ${fx} AND r.created_at <= ? AND r.type <> 'digest-part'
           AND NOT EXISTS (SELECT 1 FROM edges e WHERE e.src_id = r.id) AND NOT EXISTS (SELECT 1 FROM edges e WHERE e.dst_id = r.id)
           AND NOT EXISTS (SELECT 1 FROM record_neighbors n WHERE n.record_id = r.id) AND NOT EXISTS (SELECT 1 FROM record_neighbors n WHERE n.neighbor_id = r.id)
           AND NOT EXISTS (SELECT 1 FROM node_members m WHERE m.record_id = r.id)
         ORDER BY r.created_at DESC`,
      )
      .all(new Date(nowMs - HEALTH_LIMITS.orphanAgeMs).toISOString()) as { id: string; title: string; type: string; project: string | null; created_at: string; indexed: number }[];
    const orphans = orphanRows.filter((o) => !orphanDismissed.has(o.id));

    // Contradictions both still current and not settled.
    const contraDismissed = dismissedSet(db, 'contradiction');
    const contra = (
      db
        .prepare(
          `SELECT e.id AS edge_id, e.src_id, e.dst_id, r.current_revision_id AS a_rev, d.current_revision_id AS b_rev, e.origin, e.confidence, e.evidence, e.created_at FROM edges e JOIN records r ON r.id = e.src_id JOIN records d ON d.id = e.dst_id
           WHERE e.rel = 'contradicts' AND e.resolved_at IS NULL AND r.lifecycle_state = 'active' AND d.lifecycle_state = 'active' ${fx} ${opts.fixtures ? '' : 'AND d.is_fixture = 0'}
           ORDER BY e.created_at DESC`,
        )
        .all() as { edge_id: string; src_id: string; dst_id: string; a_rev: string | null; b_rev: string | null; origin: string; confidence: number | null; evidence: string | null; created_at: string }[]
    ).filter((c) => !contraDismissed.has(c.edge_id));
    const reports = (
      db.prepare(`SELECT COUNT(*) AS n FROM records r WHERE r.type = 'conflict-report' AND r.lifecycle_state = 'active' AND r.review_state = 'unreviewed' ${fx}`).get() as { n: number }
    ).n;

    return {
      generated_at: nowIso(),
      orphans: {
        total: orphans.length,
        items: orphans.slice(0, HEALTH_LIMITS.listMax).map((o) => ({ ...o, indexed: o.indexed === 1 })),
      },
      contradictions: {
        total: contra.length,
        items: contra.slice(0, HEALTH_LIMITS.listMax).map((c) => ({
          edge_id: c.edge_id,
          a: ref(c.src_id),
          b: ref(c.dst_id),
          a_rev: c.a_rev,
          b_rev: c.b_rev,
          asserted_by: c.origin,
          confidence: c.confidence,
          evidence: c.evidence,
          created_at: c.created_at,
        })),
        reports,
      },
      duplicates: { entities: duplicateEntities(db, opts.fixtures ?? false), projects: duplicateProjects(db, opts.fixtures ?? false), records: duplicateCount(db) },
      cycles: cycles(db, ref),
      invalid_links: invalidLinks(db, ref),
      topics: topics(db, nowMs, opts.fixtures ?? false),
      dismissed: (db.prepare('SELECT COUNT(*) AS n FROM graph_health_dismissals').get() as { n: number }).n,
    };
  })();
}

/** Whether two strings are at most one edit (insert, delete, change or swap of neighbours) apart. */
export function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) {
    if (a.slice(i + 1) === b.slice(i + 1)) return true;
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  }
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  return long.slice(i + 1) === short.slice(i);
}

/** Why two person names (keys) are likely the same person, or null. */
function personMatch(a: string, b: string): string | null {
  const ta = a.split(' ');
  const tb = b.split(' ');
  if (ta.length >= 2 && tb.length >= 2 && ta[ta.length - 1] === tb[tb.length - 1] && ta[ta.length - 1]!.length >= 2) {
    const fa = ta[0]!;
    const fb = tb[0]!;
    if (fa === fb) return 'Same first and last name.';
    if ((fa.length === 1 && fb.startsWith(fa)) || (fb.length === 1 && fa.startsWith(fb))) return 'An initial and a first name, with the same last name.';
    if (Math.min(fa.length, fb.length) >= 3 && (fa.startsWith(fb) || fb.startsWith(fa))) return 'A short and a long first name, with the same last name.';
  }
  if (Math.min(a.length, b.length) >= 7 && withinOneEdit(a, b)) return 'The names differ by one letter.';
  return null;
}

function organizationMatch(a: string, b: string): string | null {
  const ca = a.replaceAll(' ', '');
  const cb = b.replaceAll(' ', '');
  if (ca === cb) return 'The same name, spaced differently.';
  if (Math.min(ca.length, cb.length) >= 6 && withinOneEdit(ca, cb)) return 'The names differ by one letter.';
  return null;
}

function duplicateEntities(db: DB, fixtures: boolean): HealthReport['duplicates']['entities'] {
  const dismissed = dismissedSet(db, 'duplicate_entity');
  // The most mentioned first (a bounded number: likely duplicates among rarely named people matter least).
  const rows = db
    .prepare(
      // Mentions counted in the records shown (without demo records, unless asked); one named only in demo records is left out.
      `SELECT * FROM (SELECT e.id, e.kind, e.name, (SELECT COUNT(*) FROM entity_mentions m JOIN records r ON r.id = m.record_id WHERE m.entity_id = e.id ${fixtures ? '' : 'AND r.is_fixture = 0'}) AS mentions,
           (SELECT COUNT(*) FROM entity_mentions m WHERE m.entity_id = e.id) AS total FROM entities e)
         WHERE mentions > 0 OR total = 0 ORDER BY mentions DESC, id LIMIT ?`,
    )
    .all(HEALTH_LIMITS.entitiesMax) as { id: string; kind: string; name: string; mentions: number }[];
  const aliasesOf = db.prepare('SELECT alias_key FROM entity_aliases WHERE entity_id = ?');
  const keys = new Map(rows.map((r) => [r.id, [...new Set([nameKey(r.name), ...(aliasesOf.all(r.id) as { alias_key: string }[]).map((a) => a.alias_key)])].filter(Boolean)]));
  // Compared within buckets (same kind, and a shared first or last word, or the same first letters), not every pair.
  const buckets = new Map<string, typeof rows>();
  for (const r of rows) {
    const marks = new Set<string>();
    for (const k of keys.get(r.id)!) {
      const t = k.split(' ');
      marks.add(`l:${t[t.length - 1]}`);
      marks.add(`f:${t[0]}`);
      marks.add(`p:${k.replaceAll(' ', '').slice(0, 3)}`);
    }
    for (const m of marks) {
      const key = `${r.kind}|${m}`;
      const list = buckets.get(key);
      if (list) {
        if (list.length < 200) list.push(r);
      } else buckets.set(key, [r]);
    }
  }
  const seen = new Set<string>();
  const out: HealthReport['duplicates']['entities'] = [];
  for (const list of buckets.values()) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i]!;
        const b = list[j]!;
        const key = [a.id, b.id].sort().join('|');
        if (seen.has(key) || dismissed.has(key)) continue;
        let why: string | null = null;
        for (const ka of keys.get(a.id)!) {
          for (const kb of keys.get(b.id)!) {
            why = a.kind === 'person' ? personMatch(ka, kb) : organizationMatch(ka, kb);
            if (why) break;
          }
          if (why) break;
        }
        if (!why) continue;
        seen.add(key);
        // The one more mentioned is kept (the first shown).
        const [keep, other] = a.mentions >= b.mentions ? [a, b] : [b, a];
        out.push({ key, kind: a.kind, a: { id: keep.id, name: keep.name, mentions: keep.mentions }, b: { id: other.id, name: other.name, mentions: other.mentions }, why });
        if (out.length >= HEALTH_LIMITS.listMax) return out;
      }
    }
  }
  return out;
}

/** A project name as compared: no case, spacing or punctuation. */
const compactProject = (p: string) => foldCase(p).replace(/[^\p{L}\p{N}]+/gu, '');

function duplicateProjects(db: DB, fixtures: boolean): HealthReport['duplicates']['projects'] {
  const dismissed = dismissedSet(db, 'duplicate_project');
  const rows = db
    .prepare(
      `SELECT project AS name, COUNT(*) AS records FROM records WHERE project IS NOT NULL AND lifecycle_state NOT IN ('deleted', 'deletion_pending') ${fixtures ? '' : 'AND is_fixture = 0'}
       GROUP BY project ORDER BY records DESC LIMIT 2000`,
    )
    .all() as { name: string; records: number }[];
  const out: HealthReport['duplicates']['projects'] = [];
  for (let i = 0; i < rows.length && out.length < HEALTH_LIMITS.listMax; i++) {
    for (let j = i + 1; j < rows.length && out.length < HEALTH_LIMITS.listMax; j++) {
      const a = rows[i]!;
      const b = rows[j]!;
      // Names that differ only in case are one project already (records.ts canonicalProject folds case).
      if (foldCase(a.name) === foldCase(b.name)) continue;
      const ca = compactProject(a.name);
      const cb = compactProject(b.name);
      const why = ca && ca === cb ? 'The same name, spaced or punctuated differently.' : Math.min(ca.length, cb.length) >= 6 && withinOneEdit(ca, cb) ? 'The names differ by one letter.' : null;
      if (!why) continue;
      const key = JSON.stringify([a.name, b.name].sort());
      if (dismissed.has(key)) continue;
      out.push({ key, a, b, why }); // rows are by size: a has at least as many records
    }
  }
  return out;
}

/** Replacements and derivations that lead back to where they started (strongly connected, more than one record). */
function cycles(db: DB, ref: (id: string) => RecRef): HealthReport['cycles'] {
  const dismissed = dismissedSet(db, 'cycle');
  const out: HealthReport['cycles'] = [];
  for (const rel of ['supersedes', 'derived_from'] as const) {
    const edges = db.prepare('SELECT id, src_id, dst_id, created_at FROM edges WHERE rel = ? AND src_id <> dst_id').all(rel) as { id: string; src_id: string; dst_id: string; created_at: string }[];
    const next = new Map<string, string[]>();
    for (const e of edges) {
      const list = next.get(e.src_id);
      if (list) list.push(e.dst_id);
      else next.set(e.src_id, [e.dst_id]);
    }
    for (const scc of stronglyConnected(next)) {
      if (scc.length < 2) continue;
      const members = new Set(scc);
      // Bounded and stable however many records the circle holds: the relation and a hash of every member.
      const key = `${rel}:${sha256hex([...scc].sort().join('|'))}`;
      if (dismissed.has(key)) continue;
      const inside = edges.filter((e) => members.has(e.src_id) && members.has(e.dst_id)).sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.id < b.id ? 1 : -1));
      out.push({ key, rel, records: scc.slice(0, 10).map(ref), newest_edge_id: inside[0]!.id, fixable: rel === 'supersedes' });
      if (out.length >= HEALTH_LIMITS.listMax) return out;
    }
  }
  return out;
}

/** Tarjan's algorithm, iterative (a long chain can't overflow the stack). */
export function stronglyConnected(next: Map<string, string[]>): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const out: string[][] = [];
  let counter = 0;
  for (const start of next.keys()) {
    if (index.has(start)) continue;
    const work: { v: string; i: number }[] = [{ v: start, i: 0 }];
    index.set(start, counter);
    low.set(start, counter++);
    stack.push(start);
    onStack.add(start);
    while (work.length) {
      const top = work[work.length - 1]!;
      const succ = next.get(top.v) ?? [];
      if (top.i < succ.length) {
        const w = succ[top.i++]!;
        if (!index.has(w)) {
          index.set(w, counter);
          low.set(w, counter++);
          stack.push(w);
          onStack.add(w);
          work.push({ v: w, i: 0 });
        } else if (onStack.has(w)) low.set(top.v, Math.min(low.get(top.v)!, index.get(w)!));
        continue;
      }
      work.pop();
      if (work.length) {
        const parent = work[work.length - 1]!.v;
        low.set(parent, Math.min(low.get(parent)!, low.get(top.v)!));
      }
      if (low.get(top.v) === index.get(top.v)) {
        const scc: string[] = [];
        let w: string;
        do {
          w = stack.pop()!;
          onStack.delete(w);
          scc.push(w);
        } while (w !== top.v);
        out.push(scc);
      }
    }
  }
  return out;
}

/** Links stored before the registry that it wouldn't allow now. */
function invalidLinks(db: DB, ref: (id: string) => RecRef): HealthReport['invalid_links'] {
  const dismissed = dismissedSet(db, 'invalid_link');
  const known = Object.keys(RELATIONS).map((r) => `'${r}'`).join(', ');
  const rows = db
    .prepare(
      `SELECT e.id, e.rel, e.src_id, e.dst_id, s.kind AS src_kind FROM edges e JOIN records s ON s.id = e.src_id
       WHERE e.src_id = e.dst_id OR e.rel NOT IN (${known}) OR (e.rel = 'derived_from' AND s.kind <> 'derived') LIMIT 500`,
    )
    .all() as { id: string; rel: string; src_id: string; dst_id: string; src_kind: string }[];
  return rows
    .filter((r) => !dismissed.has(r.id))
    .slice(0, HEALTH_LIMITS.listMax)
    .map((r) => {
      const why = r.src_id === r.dst_id ? 'A record linked to itself.' : !isRelation(r.rel) ? `"${r.rel}" is not a kind of link TensorBank knows.` : 'A derivation starting from a source record.';
      // One that bounds who may read the record stays (removing it would widen that); one that bounds nothing can go.
      const removable = r.src_id === r.dst_id || !isRelation(r.rel) || !RELATIONS[r.rel].lineage;
      return { edge_id: r.id, rel: r.rel, src: ref(r.src_id), dst: ref(r.dst_id), why, removable };
    });
}

function topics(db: DB, nowMs: number, fixtures: boolean): HealthReport['topics'] {
  const dismissed = dismissedSet(db, 'topic');
  const rows = db
    .prepare(
      `SELECT n.id, n.title, n.stale, COALESCE(n.stale_since, n.updated_at) AS stale_since, n.updated_at, n.synthesis_record_id,
         (SELECT COUNT(*) FROM node_members m WHERE m.node_id = n.id) AS members,
         (SELECT COUNT(*) FROM node_members m JOIN records r ON r.id = m.record_id WHERE m.node_id = n.id AND r.lifecycle_state = 'active') AS current,
         (SELECT COUNT(*) FROM node_members m JOIN records r ON r.id = m.record_id WHERE m.node_id = n.id AND r.is_fixture = 0) AS real,
         EXISTS (SELECT 1 FROM work_items w WHERE w.task = 'summarize' AND w.status = 'pending' AND json_extract(w.params, '$.node_id') = n.id) AS pending
       FROM nodes n ORDER BY n.updated_at`,
    )
    .all() as { real: number; id: string; title: string; stale: number; stale_since: string; updated_at: string; synthesis_record_id: string | null; members: number; current: number; pending: number }[];
  const before = new Date(nowMs - HEALTH_LIMITS.topicStaleMs).toISOString();
  const out: HealthReport['topics'] = [];
  for (const n of rows) {
    if (dismissed.has(`${n.id}:${n.updated_at}`)) continue;
    // A topic of demo records only is left out unless they are asked for (before the limit, so it hides nothing real).
    if (!fixtures && n.members > 0 && n.real === 0) continue;
    const thin = n.current < 2;
    // Stale since it went stale (stale_since), however often its records have changed after.
    const stale = n.stale === 1 && n.stale_since <= before && !n.pending;
    if (!thin && !stale) continue;
    out.push({ key: `${n.id}:${n.updated_at}`, id: n.id, title: n.title, members: n.members, current: n.current, stale: n.stale === 1, since: n.stale_since, synthesis_record_id: n.synthesis_record_id, pending: n.pending === 1, why: thin ? 'thin' : 'stale' });
    if (out.length >= HEALTH_LIMITS.listMax) break;
  }
  return out;
}

// ------------------------------------------------------------------ fixes

export type HealthFix =
  | { kind: 'orphan'; record_id: string; action: 'archive' }
  | { kind: 'contradiction'; edge_id: string; action: 'keep_a' | 'keep_b' | 'both_stand'; a_rev: string | null; b_rev: string | null }
  | { kind: 'duplicate_entity'; keep: string; merge: string; action: 'merge' }
  | { kind: 'duplicate_project'; keep: string; merge: string; action: 'merge' }
  | { kind: 'cycle'; edge_id: string; action: 'break' }
  | { kind: 'invalid_link'; edge_id: string; action: 'remove' }
  | { kind: 'topic'; node_id: string; action: 'refresh' | 'remove' };

/** Applies one fix; returns what it did, in a sentence. Refused (RecordError) if what it was about has changed. */
export function fixHealth(db: DB, fix: HealthFix): string {
  try {
    return db.transaction(() => applyFix(db, fix))();
  } catch (e) {
    if (e instanceof MergeError) throw new RecordError(e.message, 'conflict');
    throw e;
  }
}

function applyFix(db: DB, fix: HealthFix): string {
  switch (fix.kind) {
    case 'orphan': {
      setLifecycle(db, fix.record_id, 'archived');
      return 'Archived.';
    }
    case 'contradiction': {
      const e = db.prepare("SELECT src_id, dst_id FROM edges WHERE id = ? AND rel = 'contradicts' AND resolved_at IS NULL").get(fix.edge_id) as { src_id: string; dst_id: string } | undefined;
      if (!e) throw new RecordError('That contradiction was settled or removed already.', 'not_found');
      // Decided about the versions shown: if either record has new text since, nothing changes.
      const revOf = (id: string) => getRecord(db, id)?.current_revision_id ?? null;
      if (revOf(e.src_id) !== fix.a_rev || revOf(e.dst_id) !== fix.b_rev) throw new RecordError('One of these records has new text since this was shown; look at them again.', 'conflict');
      if (fix.action === 'both_stand') {
        db.prepare('UPDATE edges SET resolved_at = ? WHERE id = ?').run(nowIso(), fix.edge_id);
        return 'Marked as both standing.';
      }
      const [keep, drop] = fix.action === 'keep_a' ? [e.src_id, e.dst_id] : [e.dst_id, e.src_id];
      for (const id of [keep, drop]) if (getRecord(db, id)?.lifecycle_state !== 'active') throw new RecordError('One of these records is no longer current; reload.', 'conflict');
      supersedeRecord(db, drop, keep, { origin: 'owner' });
      db.prepare('UPDATE edges SET resolved_at = ? WHERE id = ?').run(nowIso(), fix.edge_id);
      return 'The other record is now superseded by the one kept.';
    }
    case 'duplicate_entity': {
      if (!mergeEntities(db, fix.merge, fix.keep)) throw new RecordError('These can no longer be merged (one is gone, or they are different kinds); reload.', 'conflict');
      return 'Merged.';
    }
    case 'duplicate_project': {
      const has = db.prepare("SELECT 1 FROM records WHERE project = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending') LIMIT 1");
      if (!has.get(fix.merge) || !has.get(fix.keep)) throw new RecordError('One of these projects has no records now; reload.', 'conflict');
      try {
        const out = renameProject(db, fix.merge, fix.keep);
        return `Merged: ${out.records} record${out.records === 1 ? '' : 's'} moved.`;
      } catch (e) {
        // renameProject explains why it won't (a rule, a limit or a policy that treats them differently).
        if (e instanceof Error && !(e instanceof RecordError)) throw new RecordError(e.message, 'conflict');
        throw e;
      }
    }
    case 'cycle': {
      const e = db.prepare("SELECT src_id, dst_id FROM edges WHERE id = ? AND rel = 'supersedes'").get(fix.edge_id) as { src_id: string; dst_id: string } | undefined;
      if (!e) throw new RecordError('That link is gone already; reload.', 'not_found');
      // Only a link inside a circle: the circle still runs through it (dst leads back to src).
      const back = db
        .prepare(
          `WITH RECURSIVE ahead(id) AS (SELECT ? UNION SELECT e.dst_id FROM edges e JOIN ahead a ON e.src_id = a.id WHERE e.rel = 'supersedes')
           SELECT 1 FROM ahead WHERE id = ? LIMIT 1`,
        )
        .get(e.dst_id, e.src_id);
      if (!back) throw new RecordError('That link is no longer part of a circle; reload.', 'conflict');
      db.prepare('DELETE FROM edges WHERE id = ?').run(fix.edge_id);
      // The record it replaced is current again if nothing else replaces it.
      const still = db.prepare("SELECT 1 FROM edges WHERE dst_id = ? AND rel = 'supersedes' LIMIT 1").get(e.dst_id);
      if (!still) db.prepare("UPDATE records SET lifecycle_state = 'active', updated_at = ? WHERE id = ? AND lifecycle_state = 'superseded'").run(nowIso(), e.dst_id);
      return still ? 'The newest link in the circle was removed.' : 'The newest link in the circle was removed; the record it replaced is current again.';
    }
    case 'invalid_link': {
      const e = db.prepare('SELECT rel, src_id, dst_id FROM edges WHERE id = ?').get(fix.edge_id) as { rel: string; src_id: string; dst_id: string } | undefined;
      if (!e) throw new RecordError('That link is gone already; reload.', 'not_found');
      const removable = e.src_id === e.dst_id || !isRelation(e.rel) || !RELATIONS[e.rel].lineage;
      if (!removable) throw new RecordError('Who may read the record depends on this link, so it stays; dismiss it instead.', 'conflict');
      db.prepare('DELETE FROM edges WHERE id = ?').run(fix.edge_id);
      return 'Removed.';
    }
    case 'topic': {
      const n = db.prepare('SELECT id, title FROM nodes WHERE id = ?').get(fix.node_id) as { id: string; title: string } | undefined;
      if (!n) throw new RecordError('That topic is gone already; reload.', 'not_found');
      if (fix.action === 'remove') {
        db.prepare('DELETE FROM nodes WHERE id = ?').run(n.id);
        return 'Topic removed (its records, and any summary written for it, are kept).';
      }
      const out = queueTopicSummary(db, n.id);
      if (out === 'queued_already') return 'A new summary is already queued.';
      if (out === 'too_few') throw new RecordError('Fewer than two of its records can be sent to ChatGPT; remove the topic instead.', 'conflict');
      return 'A new summary is queued.';
    }
  }
}

/** Remembers that the owner looked at a finding and it's fine (it isn't shown again). */
export function dismissHealth(db: DB, kind: HealthKind, key: string): void {
  db.prepare('INSERT OR IGNORE INTO graph_health_dismissals (kind, key, created_at) VALUES (?, ?, ?)').run(kind, key, nowIso());
}

/** Shows every dismissed finding again. */
export function clearDismissals(db: DB): number {
  return db.prepare('DELETE FROM graph_health_dismissals').run().changes;
}

/**
 * A topic's summary queued again (Graph health, and a record's Used by: dependents.ts), from its current members ChatGPT
 * may read, the most recently changed first, up to HEALTH_LIMITS.synthesisMax; never while one is queued (QC392-4).
 * A member left out that changed since the last summary keeps the topic out of date once this one is written: the
 * item is dated from that change (queued_at; work.ts clears a topic's staleness only for changes before it: QC392-5).
 */
export function queueTopicSummary(db: DB, nodeId: string): 'queued' | 'queued_already' | 'too_few' | 'not_found' {
  return db.transaction(() => {
    const n = db.prepare('SELECT id, title, synthesis_record_id, created_at FROM nodes WHERE id = ?').get(nodeId) as
      | { id: string; title: string; synthesis_record_id: string | null; created_at: string }
      | undefined;
    if (!n) return 'not_found';
    if (db.prepare("SELECT 1 FROM work_items WHERE task = 'summarize' AND status = 'pending' AND json_extract(params, '$.node_id') = ?").get(n.id)) return 'queued_already';
    // Only current records ChatGPT may read go into a summary (as for a new topic: admin/graph.ts clusters).
    const app = ownerAppReadSql();
    const members = db
      .prepare(
        `SELECT r.id, r.is_fixture FROM node_members m JOIN records r ON r.id = m.record_id WHERE m.node_id = ? AND r.lifecycle_state = 'active' AND ${app.sql} ORDER BY r.updated_at DESC LIMIT ?`,
      )
      .all(n.id, ...app.args, HEALTH_LIMITS.synthesisMax) as { id: string; is_fixture: number }[];
    if (members.length < 2) return 'too_few';
    // A member left out is up to date in the topic's summary only if a summary written for the topic took it in after
    // it last changed (its inputs, queued then): never because some later summary of other members exists (QC393-3).
    const outside = (
      db
        .prepare(
          `SELECT MIN(r.updated_at) AS at FROM node_members m JOIN records r ON r.id = m.record_id
            WHERE m.node_id = @node AND r.id NOT IN (SELECT value FROM json_each(@picked))
              AND r.updated_at > COALESCE((SELECT MAX(COALESCE(json_extract(w.params, '$.queued_at'), w.created_at)) FROM work_items w
                    WHERE w.task = 'summarize' AND w.status = 'done' AND json_extract(w.params, '$.node_id') = @node
                      AND EXISTS (SELECT 1 FROM json_each(w.input_record_ids) j WHERE j.value = r.id)), @created)`,
        )
        .get({ node: n.id, picked: JSON.stringify(members.map((m) => m.id)), created: n.created_at }) as { at: string | null }
    ).at;
    createWorkItem(db, 'summarize', members.map((m) => m.id), members.every((m) => m.is_fixture === 1), { node_id: n.id, title: n.title, ...(outside ? { queued_at: outside } : {}) });
    return 'queued';
  })();
}
