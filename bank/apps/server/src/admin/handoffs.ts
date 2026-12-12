import type { Router } from 'express';
import * as z from 'zod';
import type { AppDeps } from '../deps.js';
import { closeHandoff, createHandoff, HANDOFF_LIMITS, HandoffError, handoffPack, listHandoffs } from '../handoffs.js';
import { currentPrincipal, getPrincipal, type Principal } from '../principals.js';
import { RecordError } from '../records.js';

// Operations → Handoffs (handoffs.ts): every handoff between the owner's connections and bots; the owner can hand work
// to one, see a pack as its receiver would, and close one.

const Create = z.object({
  to: z.string().max(60),
  goal: z.string().max(HANDOFF_LIMITS.goalMax),
  record_ids: z.array(z.string().max(40)).max(HANDOFF_LIMITS.records).optional(),
  questions: z.array(z.string().max(HANDOFF_LIMITS.questionMax)).max(HANDOFF_LIMITS.questions).optional(),
  project: z.string().max(80).optional(),
});

export function handoffRoutes(r: Router, deps: AppDeps): void {
  const { db } = deps;
  const guard = <T>(run: () => T): T => {
    try {
      return run();
    } catch (err) {
      if (err instanceof HandoffError) throw new RecordError(err.message, 'invalid');
      throw err;
    }
  };

  r.get('/handoffs', (req, res) => {
    const page = listHandoffs(db, { open: req.query.open === '1', limit: 100, ...(typeof req.query.before === 'string' && req.query.before ? { before: req.query.before } : {}) });
    res.json({ ...page, limits: HANDOFF_LIMITS });
  });

  r.post('/handoffs', (req, res) => {
    const b = Create.parse(req.body);
    const h = guard(() => createHandoff(db, 'owner', b));
    res.status(201).json({ id: h.id, to: h.to.name });
  });

  // The pack exactly as its receiver would get it now (without marking it taken). A ChatGPT dot reads through a
  // connection, whose limits cap it too (QC389-5): the one asked for (?via=), else the one it last came through; the
  // response names it (through), or null when the dot has been seen through none.
  r.get('/handoffs/:id/preview', async (req, res) => {
    const row = db.prepare('SELECT to_principal_id FROM handoffs WHERE id = ?').get(String(req.params.id)) as { to_principal_id: string } | undefined;
    const to = row ? getPrincipal(db, row.to_principal_id) : undefined;
    if (!to) throw new RecordError('No such handoff.', 'not_found');
    const receiver = currentPrincipal(db, to);
    // The bot that signs in through a connection: a dot itself, or a sub-bot's primary when that is a dot.
    const top = receiver.parent_id ? receiver.ceiling : receiver;
    let through: Principal | undefined;
    if (top && top.kind === 'agent' && !top.parent_id) {
      const asked = typeof req.query.via === 'string' && req.query.via ? req.query.via : undefined;
      const seen = asked ?? (db.prepare("SELECT json_extract(detail, '$.via') AS via FROM (SELECT detail FROM audit_log WHERE actor = ? ORDER BY at DESC LIMIT 500) WHERE json_extract(detail, '$.via') IS NOT NULL LIMIT 1").get(top.id) as { via: string } | undefined)?.via;
      const conn = seen ? getPrincipal(db, seen) : undefined;
      if (asked && (!conn || conn.kind === 'agent' || conn.status !== 'active' || conn.removed_at)) throw new RecordError('No active connection by that id.', 'invalid');
      if (conn && conn.kind !== 'agent' && conn.status === 'active' && !conn.removed_at) through = currentPrincipal(db, conn);
    }
    const as = !through ? receiver : receiver.parent_id && receiver.ceiling ? { ...receiver, ceiling: { ...receiver.ceiling, ceiling: through } } : { ...receiver, ceiling: through };
    const pack = await handoffPack(db, String(req.params.id), as, { vectors: deps.vectors, ...(through ? { via: through.id } : {}) });
    res.json({ ...pack, through: through ? { id: through.id, name: through.name } : null });
  });

  r.post('/handoffs/:id/close', (req, res) => {
    if (!closeHandoff(db, String(req.params.id), 'owner')) throw new RecordError('No open handoff by that id.', 'not_found');
    res.json({ ok: true });
  });
}
