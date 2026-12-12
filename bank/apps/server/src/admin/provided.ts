import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import type { AppDeps } from '../deps.js';
import { readableSql } from '../memory.js';
import { currentPrincipal, getPrincipal, type Principal } from '../principals.js';
import { ProvidedError, stopSharing } from '../provided.js';
import { RecordError } from '../records.js';

// Access → What was provided (provided.ts): for one app or bot, its recent calls and the records each returned, with
// each record's source and review state, and whether it may still read it. Worded "provided", never "used": what a model
// did with what it read can't be seen from here.

const Stop = z.object({ principal_id: z.string().max(60), record_id: z.string().max(60) });

interface CallRow {
  id: string;
  at: string;
  principal_id: string;
  via: string | null;
  tool: string;
  ask: string | null;
  items: number;
}

interface ItemRow {
  call_id: string;
  record_id: string;
  rank: number;
  title: string | null;
  type: string | null;
  source: string | null;
  project: string | null;
  review_state: string | null;
  lifecycle_state: string | null;
  origin_kind: string | null;
}

export function providedRoutes(r: Router, deps: AppDeps): void {
  const { db } = deps;

  r.get('/access/provided', (req, res) => {
    const pid = String(req.query.principal ?? '');
    const p = getPrincipal(db, pid);
    if (!p) throw new RecordError('No such connection.', 'not_found');
    const limit = Math.min(Math.max(Number(req.query.limit ?? 30) || 30, 1), 100);
    // A cursor of time and id, so calls sharing a time are never passed over between pages (QC386-7).
    const cursor = typeof req.query.before === 'string' ? req.query.before : '';
    const [bAt, bId] = cursor.includes('|') ? (cursor.split('|', 2) as [string, string]) : ['9999', ''];
    const calls = db
      .prepare('SELECT * FROM provided_calls WHERE principal_id = ? AND (at < ? OR (at = ? AND id < ?)) ORDER BY at DESC, id DESC LIMIT ?')
      .all(pid, bAt, bAt, bId, limit) as CallRow[];
    const items = calls.length
      ? (db
          .prepare(
            `SELECT i.call_id, i.record_id, i.rank, r.title, r.type, r.source, r.project, r.review_state, r.lifecycle_state, r.origin_kind
               FROM provided_items i LEFT JOIN records r ON r.id = i.record_id
              WHERE i.call_id IN (SELECT value FROM json_each(?)) ORDER BY i.call_id, i.rank`,
          )
          .all(JSON.stringify(calls.map((c) => c.id))) as ItemRow[])
      : [];
    // Whether it may read the record now, as each call was made: a dot through the connection it used then, bound by
    // that connection as it is now (QC386-8).
    const as = new Map<string, Principal | null>();
    const actor = (via: string | null): Principal | null => {
      const key = via ?? '';
      if (!as.has(key)) {
        // `via` is the id of the connection a dot was named through (mcp/server.ts).
        const ceiling = via ? getPrincipal(db, via) : undefined;
        as.set(key, via && !ceiling ? null : currentPrincipal(db, ceiling ? { ...p, ceiling } : p));
      }
      return as.get(key)!;
    };
    const active = (x: Principal): boolean => x.status === 'active' && !x.removed_at && (!x.ceiling || active(x.ceiling));
    // One query per way it was called (the connection itself, or a dot through a connection) for all of the page's
    // records, not one per record (CQ387-1).
    const readableSet = new Map<string, Set<string>>();
    for (const via of new Set(calls.map((c) => c.via ?? ''))) {
      const who = actor(via || null);
      const ids = [...new Set(items.filter((i) => (calls.find((c) => c.id === i.call_id)?.via ?? '') === via).map((i) => i.record_id))];
      if (!who || !active(who) || !ids.length) {
        readableSet.set(via, new Set());
        continue;
      }
      const cond = readableSql(who);
      readableSet.set(via, new Set((db.prepare(`SELECT r.id FROM records r WHERE r.id IN (SELECT value FROM json_each(?)) AND ${cond.sql}`).all(JSON.stringify(ids), ...cond.args) as { id: string }[]).map((r) => r.id)));
    }
    const readableNow = (via: string | null, id: string) => readableSet.get(via ?? '')?.has(id) ?? false;
    res.json({
      connection: { id: p.id, name: p.name, kind: p.kind },
      calls: calls.map((c) => ({
        ...c,
        via_name: c.via ? (getPrincipal(db, c.via)?.name ?? null) : null,
        records: items
          .filter((i) => i.call_id === c.id)
          .map((i) => ({
            id: i.record_id,
            rank: i.rank,
            // A record deleted since keeps only its id (its title went with it).
            title: i.lifecycle_state === 'deleted' || i.lifecycle_state === 'deletion_pending' ? null : i.title,
            type: i.type,
            source: i.source,
            project: i.project,
            review_state: i.review_state,
            lifecycle_state: i.lifecycle_state,
            origin_kind: i.origin_kind,
            readable_now: readableNow(c.via, i.record_id),
          })),
      })),
      next_before: calls.length === limit ? `${calls.at(-1)!.at}|${calls.at(-1)!.id}` : null,
    });
  });

  r.post('/access/stop-sharing', (req, res) => {
    const b = Stop.parse(req.body);
    let out;
    try {
      out = stopSharing(db, b.principal_id, b.record_id);
    } catch (err) {
      if (err instanceof ProvidedError) throw new RecordError(err.message, 'invalid');
      throw err;
    }
    audit(db, { actor: 'owner', action: 'access.stop_sharing', target: b.principal_id, outcome: 'ok', detail: { record: b.record_id, where: out.where }, ip: req.ip ?? null });
    res.json(out);
  });
}
