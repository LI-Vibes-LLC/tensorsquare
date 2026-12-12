import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import { commitmentCounts, countCommitments, listCommitments, releaseCommitmentHold, updateCommitment, type CommitmentFilter } from '../commitments.js';
import type { AppDeps } from '../deps.js';
import { RecordError, refuseCredentials } from '../records.js';

// Commitments screen: open commitments by when they're due, done and dropped ones, and the decision
// log. The owner ticks items off, drops them, or corrects their text, who or due date.

const ListQuery = z.object({
  status: z.enum(['open', 'done', 'dropped', 'closed', 'all']).optional(),
  kind: z.enum(['commitment', 'decision']).optional(),
  project: z.string().max(80).optional(),
  due: z.coerce.number().int().min(0).max(365).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
});

const Patch = z.object({
  status: z.enum(['open', 'done', 'dropped']).optional(),
  text: z.string().trim().min(3).max(300).optional(),
  who: z.string().trim().max(80).nullable().optional(),
  due_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional(),
  /** The item's version as shown (or when the editor opened): a change since refuses the action (409). */
  expected_updated_at: z.string().min(1).max(40),
});

export function commitmentRoutes(r: Router, deps: AppDeps): void {
  const { db } = deps;

  r.get('/commitments', (req, res) => {
    const q = ListQuery.parse(req.query);
    const f: CommitmentFilter = { status: q.status ?? (q.kind === 'decision' ? 'all' : 'open'), kind: q.kind ?? 'commitment', project: q.project, dueWithinDays: q.due };
    // A page at a time, with the total, so nothing past the first page is out of reach.
    res.json({
      items: listCommitments(db, { ...f, limit: q.limit ?? 500, offset: q.offset ?? 0 }, 'owner'),
      total: countCommitments(db, f, 'owner'),
      offset: q.offset ?? 0,
      counts: commitmentCounts(db),
    });
  });

  r.patch('/commitments/:id', (req, res) => {
    const b = Patch.parse(req.body);
    refuseCredentials([b.text, b.who]);
    const { expected_updated_at, ...patch } = b;
    const out = updateCommitment(db, String(req.params.id), patch, expected_updated_at);
    if (!out) throw new RecordError('Commitment not found', 'not_found');
    if (out === 'changed') throw new RecordError('This item changed since it was shown (read again, or edited elsewhere). Look at it again, then make your change.', 'conflict');
    audit(db, { actor: 'owner', action: 'commitment.update', target: out.id, outcome: 'ok', detail: { status: out.status }, ip: req.ip ?? null });
    res.json(out);
  });

  // The owner reviewed a held item and releases it to their apps (its other restrictions stay).
  r.post('/commitments/:id/release', (req, res) => {
    const b = z.object({ expected_updated_at: z.string().min(1).max(40) }).parse(req.body);
    const id = String(req.params.id);
    const out = releaseCommitmentHold(db, id, b.expected_updated_at);
    if (out === 'not_found') throw new RecordError('Commitment not found', 'not_found');
    if (out === 'changed') throw new RecordError('This item changed since you looked; look again before releasing it.', 'conflict');
    audit(db, { actor: 'owner', action: 'commitment.release', target: id, outcome: 'ok', ip: req.ip ?? null });
    res.json({ ok: true });
  });
}