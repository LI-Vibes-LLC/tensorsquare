import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import type { AppDeps } from '../deps.js';
import { clearDismissals, dismissHealth, fixHealth, graphHealth, isHealthKind } from '../graphhealth.js';
import { ownerAppReadSql } from '../memory.js';
import { RELATIONS } from '../relations.js';
import { RecordError, refuseCredentials } from '../records.js';
import { newId, nowIso } from '../util.js';
import { createWorkItem } from '../work.js';

// Data for the graph visualizer (DEC-06): records as nodes; explicit links (derived_from, cites,
// relates_to, supersedes) and meaning-based neighbours (similar) as edges; topic clusters from
// the nodes table; and the positions the owner has arranged.

/** Topics sent with a graph (the newest of those with two or more of its records); clusters_total says how many there are. */
const CLUSTERS_MAX = 200;

const GraphQuery = z.object({
  project: z.string().max(80).optional(),
  fixtures: z.enum(['include', 'exclude']).optional(),
  limit: z.coerce.number().int().min(50).max(10_000).optional(),
});
const Positions = z.object({
  positions: z
    .array(z.object({ id: z.string().max(40), x: z.number().finite(), y: z.number().finite(), z: z.number().finite().optional(), pinned: z.boolean().optional() }))
    .max(10_000),
});
const Id = z.string().min(1).max(64);
const HealthFix = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('orphan'), record_id: Id, action: z.literal('archive') }),
  z.object({ kind: z.literal('contradiction'), edge_id: Id, action: z.enum(['keep_a', 'keep_b', 'both_stand']), a_rev: Id.nullable(), b_rev: Id.nullable() }),
  z.object({ kind: z.literal('duplicate_entity'), keep: Id, merge: Id, action: z.literal('merge') }),
  z.object({ kind: z.literal('duplicate_project'), keep: z.string().min(1).max(80), merge: z.string().min(1).max(80), action: z.literal('merge') }),
  z.object({ kind: z.literal('cycle'), edge_id: Id, action: z.literal('break') }),
  z.object({ kind: z.literal('invalid_link'), edge_id: Id, action: z.literal('remove') }),
  z.object({ kind: z.literal('topic'), node_id: Id, action: z.enum(['refresh', 'remove']) }),
]);
const HealthDismiss = z.object({ kind: z.string().refine(isHealthKind, 'Unknown kind of finding'), key: z.string().min(1).max(2000) });
const ClusterBody = z.object({
  title: z.string().trim().min(1).max(120),
  record_ids: z.array(z.string().max(40)).min(2).max(500),
  /** Queue a ChatGPT summary of the cluster (up to 12 records). */
  synthesize: z.boolean().optional(),
});

export function graphRoutes(r: Router, deps: AppDeps): void {
  const { db } = deps;

  r.get('/graph', (req, res) => {
    const q = GraphQuery.parse(req.query);
    const cond = ["r.lifecycle_state = 'active'"];
    const args: unknown[] = [];
    if (q.project) {
      cond.push(q.project === '(none)' ? 'r.project IS NULL' : 'r.project = ?');
      if (q.project !== '(none)') args.push(q.project);
    }
    if (q.fixtures === 'exclude') cond.push('r.is_fixture = 0');
    const limit = q.limit ?? 4000;
    const nodes = db
      .prepare(
        `SELECT r.id, r.title, r.kind, r.type, r.project, r.source, r.origin_kind AS origin, r.review_state AS review, r.stale, r.pinned, r.is_fixture AS fixture,
           COALESCE(r.source_created_at, r.created_at) AS created, r.updated_at AS updated, length(r.body_md) AS chars,
           p.x, p.y, p.z, p.pinned AS fixed
         FROM records r LEFT JOIN graph_positions p ON p.record_id = r.id
         WHERE ${cond.join(' AND ')} ORDER BY r.pinned DESC, r.updated_at DESC LIMIT ?`,
      )
      .all(...args, limit) as { id: string }[];
    // Filter edges in memory: both tables are small next to the records, and a Set lookup beats
    // SQLite's json_each IN-lists by orders of magnitude at thousands of nodes.
    const inGraph = new Set(nodes.map((n) => n.id));
    // Each with who asserted it (o: owner, source, ai, agent, system).
    const edges: { s: string; t: string; rel: string; w: number; o?: string }[] = [];
    for (const e of db.prepare('SELECT src_id AS s, dst_id AS t, rel, origin AS o FROM edges').iterate() as Iterable<{ s: string; t: string; rel: string; o: string }>) {
      if (inGraph.has(e.s) && inGraph.has(e.t)) edges.push({ ...e, w: 1 });
    }
    // Neighbour lists are per record; draw each similar pair once, keeping the higher similarity.
    const similar = new Map<string, { s: string; t: string; rel: string; w: number }>();
    for (const n of db.prepare('SELECT record_id AS a, neighbor_id AS b, sim FROM record_neighbors').iterate() as Iterable<{ a: string; b: string; sim: number }>) {
      if (!inGraph.has(n.a) || !inGraph.has(n.b)) continue;
      const [s, t] = n.a < n.b ? [n.a, n.b] : [n.b, n.a];
      const key = `${s}|${t}`;
      const prev = similar.get(key);
      if (!prev || prev.w < n.sim) similar.set(key, { s, t, rel: 'similar', w: n.sim });
    }
    edges.push(...similar.values());
    // Topics as this graph shows them: their members among its records, and only topics with at least two there, chosen
    // before the limit (newest first), so another project's topics can't crowd this one's out.
    const members = new Map<string, string[]>();
    for (const m of db.prepare('SELECT node_id, record_id FROM node_members').iterate() as Iterable<{ node_id: string; record_id: string }>) {
      if (!inGraph.has(m.record_id)) continue;
      const list = members.get(m.node_id);
      if (list) list.push(m.record_id);
      else members.set(m.node_id, [m.record_id]);
    }
    const shown = (db.prepare('SELECT id, title, kind, stale, synthesis_record_id, created_at FROM nodes ORDER BY created_at DESC').all() as { id: string }[]).filter(
      (c) => (members.get(c.id)?.length ?? 0) >= 2,
    );
    const clusters = shown.slice(0, CLUSTERS_MAX).map((c) => ({ ...c, members: members.get(c.id)! }));
    const total = (db.prepare(`SELECT COUNT(*) AS n FROM records r WHERE ${cond.join(' AND ')}`).get(...args) as { n: number }).n;
    res.json({ nodes, edges, clusters, clusters_total: shown.length, total, truncated: total > nodes.length, generated_at: nowIso() });
  });

  /** The relation registry: each kind of link, what it means and the rules it keeps. */
  r.get('/graph/relations', (_req, res) => {
    res.json({ relations: RELATIONS });
  });

  r.get('/graph/health', (req, res) => {
    res.json(graphHealth(db, { fixtures: req.query.fixtures === 'include' }));
  });

  r.post('/graph/health/fix', (req, res) => {
    const fix = HealthFix.parse(req.body);
    const done = fixHealth(db, fix);
    audit(db, { actor: 'owner', action: 'graph.health_fix', target: 'record_id' in fix ? fix.record_id : 'edge_id' in fix ? fix.edge_id : 'node_id' in fix ? fix.node_id : fix.kind === 'duplicate_entity' ? fix.merge : null, outcome: 'ok', detail: { kind: fix.kind, action: fix.action }, ip: req.ip ?? null });
    if (fix.kind === 'orphan' || fix.kind === 'contradiction' || fix.kind === 'duplicate_project') deps.vectors?.nudge();
    res.json({ done });
  });

  r.post('/graph/health/dismiss', (req, res) => {
    const b = HealthDismiss.parse(req.body);
    dismissHealth(db, b.kind as Parameters<typeof dismissHealth>[1], b.key);
    res.json({ ok: true });
  });

  r.delete('/graph/health/dismissals', (req, res) => {
    const cleared = clearDismissals(db);
    audit(db, { actor: 'owner', action: 'graph.health_undismiss', outcome: 'ok', detail: { cleared }, ip: req.ip ?? null });
    res.json({ cleared });
  });

  r.put('/graph/positions', (req, res) => {
    const b = Positions.parse(req.body);
    const up = db.prepare(
      `INSERT INTO graph_positions (record_id, x, y, z, pinned, updated_at) SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM records WHERE id = ?)
       ON CONFLICT(record_id) DO UPDATE SET x = excluded.x, y = excluded.y, z = excluded.z, pinned = excluded.pinned, updated_at = excluded.updated_at`,
    );
    const now = nowIso();
    const saved = db.transaction(() => b.positions.reduce((n, p) => n + up.run(p.id, p.x, p.y, p.z ?? null, p.pinned ? 1 : 0, now, p.id).changes, 0))();
    res.json({ saved });
  });

  r.delete('/graph/positions', (req, res) => {
    const cleared = db.prepare('DELETE FROM graph_positions').run().changes;
    audit(db, { actor: 'owner', action: 'graph.reset_layout', outcome: 'ok', detail: { cleared }, ip: req.ip ?? null });
    res.json({ cleared });
  });

  /** A lasso selection becomes a topic node; optionally ChatGPT writes its synthesis. */
  r.post('/graph/clusters', (req, res) => {
    const b = ClusterBody.parse(req.body);
    refuseCredentials([b.title]); // stored and, with a synthesis, sent to ChatGPT
    const ids = [...new Set(b.record_ids)];
    const found = db.prepare("SELECT id, is_fixture, source FROM records WHERE id IN (SELECT value FROM json_each(?)) AND lifecycle_state = 'active'").all(JSON.stringify(ids)) as {
      id: string;
      is_fixture: number;
      source: string;
    }[];
    if (found.length < 2) throw new RecordError('Select at least two active records', 'invalid');
    // Only records ChatGPT may read (source and lineage) go into a synthesis; check before writing anything.
    const appCond = ownerAppReadSql();
    const appReadable = new Set(
      (db.prepare(`SELECT r.id FROM records r WHERE r.id IN (SELECT value FROM json_each(?)) AND ${appCond.sql}`).all(JSON.stringify(found.map((f) => f.id)), ...appCond.args) as { id: string }[]).map(
        (r) => r.id,
      ),
    );
    const synthMembers = b.synthesize ? found.filter((f) => appReadable.has(f.id)).slice(0, 12) : [];
    if (b.synthesize && synthMembers.length === 0) throw new RecordError('None of these records can be sent to ChatGPT', 'invalid');
    const id = newId('nod');
    const now = nowIso();
    // Topic, members and the optional synthesis request are created together or not at all.
    const workId = db.transaction((): string | null => {
      db.prepare("INSERT INTO nodes (id, title, kind, created_at, updated_at) VALUES (?, ?, 'topic', ?, ?)").run(id, b.title, now, now);
      const ins = db.prepare("INSERT INTO node_members (node_id, record_id, added_by, created_at) VALUES (?, ?, 'owner', ?)");
      for (const f of found) ins.run(id, f.id, now);
      if (!b.synthesize) return null;
      return createWorkItem(db, 'summarize', synthMembers.map((m) => m.id), synthMembers.every((m) => m.is_fixture === 1), { node_id: id, title: b.title });
    })();
    audit(db, { actor: 'owner', action: 'graph.cluster', target: id, outcome: 'ok', detail: { members: found.length, work_id: workId }, ip: req.ip ?? null });
    res.status(201).json({ id, title: b.title, members: found.map((f) => f.id), work_id: workId });
  });
}
