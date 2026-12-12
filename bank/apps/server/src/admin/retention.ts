import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import type { AppDeps } from '../deps.js';
import { RecordError } from '../records.js';
import { applyRetention, createRule, removeRule, restoreRecord, RETENTION_ACTIONS, RetentionError, retentionView } from '../retention.js';

// Retention (Operations): rules that archive or retire old records, what they did, and undo.

const Body = z.object({
  field: z.enum(['tag', 'source', 'type', 'project']),
  value: z.string().max(100),
  days: z.number().int(),
  action: z.enum(RETENTION_ACTIONS),
});

export function retentionRoutes(r: Router, deps: AppDeps): void {
  const { db } = deps;

  r.get('/retention', (_req, res) => {
    res.json(retentionView(db));
  });

  r.post('/retention/rules', (req, res) => {
    const b = Body.parse(req.body);
    try {
      const rule = createRule(db, b);
      audit(db, { actor: 'owner', action: 'retention.rule_create', target: rule.id, outcome: 'ok', detail: { field: b.field, days: b.days, action: b.action }, ip: req.ip ?? null });
      res.status(201).json(rule);
    } catch (err) {
      if (err instanceof RetentionError) throw new RecordError(err.message, 'invalid');
      throw err;
    }
  });

  r.delete('/retention/rules/:id', (req, res) => {
    if (!removeRule(db, String(req.params.id))) throw new RecordError('Not found', 'not_found');
    audit(db, { actor: 'owner', action: 'retention.rule_remove', target: String(req.params.id), outcome: 'ok', ip: req.ip ?? null });
    res.json({ ok: true });
  });

  /** Applies the rules now instead of at the next hour. */
  r.post('/retention/apply', (req, res) => {
    const changed = applyRetention(db);
    audit(db, { actor: 'owner', action: 'retention.apply', target: null, outcome: 'ok', detail: { changed }, ip: req.ip ?? null });
    res.json({ changed, ...retentionView(db) });
  });

  r.post('/retention/restore/:id', (req, res) => {
    if (!restoreRecord(db, String(req.params.id))) throw new RecordError('No retention action to undo', 'not_found');
    audit(db, { actor: 'owner', action: 'retention.restore', target: String(req.params.id), outcome: 'ok', ip: req.ip ?? null });
    res.json({ ok: true });
  });
}
