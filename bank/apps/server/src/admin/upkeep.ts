import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import type { AppDeps } from '../deps.js';
import { dependentsOf, DEPENDENT_LIMITS, otherUses, outsideCopies, refreshDependent, refreshUse, type RefreshOutcome } from '../dependents.js';
import { getRecord, RecordError } from '../records.js';
import { askAgain, UPKEEP_KINDS, upkeepQueue } from '../upkeep.js';

// Review → Maintenance (upkeep.ts, G) and a record's "Used by" (dependents.ts, I): what needs attention, ranked by
// what is built on it, and what is built on a record, with a refresh for each.

// Any offset: past the end is an empty page (QC393-6).
const Page = z.object({ kind: z.enum(UPKEEP_KINDS).optional(), offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional() });
const Refresh = z.object({
  record_ids: z.array(z.string().max(40)).max(DEPENDENT_LIMITS.refreshMax).optional(),
  uses: z.array(z.object({ kind: z.string().max(30), id: z.string().max(40) })).max(DEPENDENT_LIMITS.refreshMax).optional(),
  /** The record itself (one out of date, from the maintenance queue). */
  self: z.boolean().optional(),
});

export function upkeepRoutes(r: Router, deps: AppDeps): void {
  const { db } = deps;

  r.get('/upkeep', (req, res) => {
    const q = Page.parse(req.query);
    res.json(upkeepQueue(db, { kind: q.kind, offset: q.offset ?? 0 }));
  });

  r.post('/upkeep/ask-again', (req, res) => {
    const { work_id } = z.object({ work_id: z.string().max(40) }).parse(req.body);
    const out = askAgain(db, work_id);
    if (!out.queued) throw new RecordError(out.reason ?? 'It can’t be asked again.', 'conflict');
    audit(db, { actor: 'owner', action: 'ask.again', target: work_id, outcome: 'ok', detail: { work: out.queued } });
    res.json(out);
  });

  r.get('/records/:id/dependents', (req, res) => {
    const id = String(req.params.id);
    const rec = getRecord(db, id);
    if (!rec || rec.lifecycle_state === 'deletion_pending' || rec.lifecycle_state === 'deleted') throw new RecordError('Record not found', 'not_found');
    res.json({ ...dependentsOf(db, id), other_uses: otherUses(db, id), outside_copies: outsideCopies(db, id) });
  });

  // Refresh what is built on a record: only what is listed as built on it (or the record itself), each on its own.
  r.post('/records/:id/dependents/refresh', (req, res) => {
    const id = String(req.params.id);
    const b = Refresh.parse(req.body);
    const rec = getRecord(db, id);
    if (!rec || rec.lifecycle_state === 'deletion_pending' || rec.lifecycle_state === 'deleted') throw new RecordError('Record not found', 'not_found');
    const listed = new Set(dependentsOf(db, id).dependents.map((d) => d.record_id));
    const uses = new Set(otherUses(db, id).map((u) => `${u.kind}\n${u.id}`));
    const results: { id: string; kind?: string; result: RefreshOutcome }[] = [];
    if (b.self) results.push({ id, result: refreshDependent(db, id) });
    for (const d of b.record_ids ?? []) results.push({ id: d, result: listed.has(d) ? refreshDependent(db, d) : 'not_found' });
    for (const u of b.uses ?? []) results.push({ id: u.id, kind: u.kind, result: uses.has(`${u.kind}\n${u.id}`) ? refreshUse(db, u.kind, u.id) : 'not_found' });
    audit(db, { actor: 'owner', action: 'record.refresh_dependents', target: id, outcome: 'ok', detail: { queued: results.filter((x) => x.result === 'queued' || x.result === 'scheduled').length, asked: results.length } });
    res.json({ results });
  });
}
