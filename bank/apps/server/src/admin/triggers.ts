import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import type { AppDeps } from '../deps.js';
import { sealKey } from '../google/index.js';
import { RecordError } from '../records.js';
import { createTrigger, deleteTrigger, listTriggers, testTrigger, TRIGGER_KINDS, TriggerError, updateTrigger } from '../triggers.js';

// Operations → Workers → Wake a worker: webhooks called when work waits for a connection, or something is handed to it
// (triggers.ts).

const Create = z.object({
  name: z.string().max(60),
  kind: z.enum(['webhook', 'workspace-agent', 'claude-routine']).optional(),
  fires_on: z.enum(['work', 'handoffs']).optional(),
  url: z.string().max(2000).optional(),
  signing: z.enum(['github', 'standard', 'hermes', 'none']).optional(),
  secret: z.string().max(500).optional(),
  trigger_id: z.string().max(120).optional(),
  conversation_key: z.string().max(200).optional(),
  principal_id: z.string().max(60),
  cooldown_minutes: z.number().int().optional(),
});
const Update = z.object({
  name: z.string().max(60).optional(),
  principal_id: z.string().max(60).optional(),
  cooldown_minutes: z.number().int().optional(),
  enabled: z.boolean().optional(),
});

export function triggerRoutes(r: Router, deps: AppDeps): void {
  const { db, config } = deps;
  // A stand-in fetch only when one was given (tests); otherwise the guarded sender, which checks what the name resolves
  // to as it connects (QC385-1).
  const opts = () => ({ sealKey: () => sealKey(config), playbooksDir: config.playbooksDir, ...(deps.fetch ? { fetchImpl: deps.fetch } : {}) });
  const guard = <T>(run: () => T): T => {
    try {
      return run();
    } catch (err) {
      if (err instanceof TriggerError) throw new RecordError(err.message, 'invalid');
      throw err;
    }
  };

  r.get('/triggers', (_req, res) => {
    res.json({ triggers: listTriggers(db), kinds: TRIGGER_KINDS });
  });

  r.post('/triggers', (req, res) => {
    const b = Create.parse(req.body);
    const t = guard(() => createTrigger(db, sealKey(config), b));
    audit(db, { actor: 'owner', action: 'trigger.create', target: t.id, outcome: 'ok', detail: { name: t.name, kind: t.kind, fires_on: t.fires_on, signing: t.signing, signed: t.signed, principal: t.principal_id }, ip: req.ip ?? null });
    res.status(201).json(t);
  });

  r.put('/triggers/:id', (req, res) => {
    const b = Update.parse(req.body);
    const t = guard(() => updateTrigger(db, String(req.params.id), b));
    if (!t) throw new RecordError('No such trigger.', 'not_found');
    audit(db, { actor: 'owner', action: 'trigger.update', target: t.id, outcome: 'ok', detail: { enabled: t.enabled, cooldown_minutes: t.cooldown_minutes, principal: t.principal_id }, ip: req.ip ?? null });
    res.json(t);
  });

  r.delete('/triggers/:id', (req, res) => {
    if (!deleteTrigger(db, String(req.params.id))) throw new RecordError('No such trigger.', 'not_found');
    audit(db, { actor: 'owner', action: 'trigger.delete', target: String(req.params.id), outcome: 'ok', ip: req.ip ?? null });
    res.json({ ok: true });
  });

  r.post('/triggers/:id/test', async (req, res) => {
    const out = await testTrigger(db, String(req.params.id), opts());
    if (!out) throw new RecordError('No such trigger.', 'not_found');
    res.json(out);
  });
}
