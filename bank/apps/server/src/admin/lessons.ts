import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import type { AppDeps } from '../deps.js';
import { adoptProposal, declineProposal, LESSON_LIMITS, listProposals, releaseProposals, setLessonMute, setLessonsPerDay } from '../lessons.js';
import { listPrincipals } from '../principals.js';
import { RecordError } from '../records.js';

// Review → Lessons (lessons.ts, D): what ChatGPT proposes to learn from the owner's corrections, for the owner to adopt
// (as edited), decline, or mute by whose work was corrected; and how many are shown a day.

const Adopt = z.object({
  kind: z.enum(['fact', 'preference', 'instruction']).optional(),
  text: z.string().max(LESSON_LIMITS.textMax).optional(),
  scope_kind: z.enum(['everywhere', 'project', 'agent']).optional(),
  scope_value: z.string().max(80).nullable().optional(),
});

export function lessonRoutes(r: Router, deps: AppDeps): void {
  const { db } = deps;

  r.get('/lessons', (_req, res) => {
    const bots = listPrincipals(db)
      .filter((p) => p.kind === 'agent' && p.status === 'active' && !p.removed_at && !p.parent_id)
      .map((p) => ({ id: p.id, name: p.name }));
    res.json({ ...listProposals(db), bots });
  });

  r.post('/lessons/:id/adopt', (req, res) => {
    const b = Adopt.parse(req.body);
    const record = adoptProposal(db, String(req.params.id), b);
    audit(db, { actor: 'owner', action: 'lesson.adopt', target: String(req.params.id), outcome: 'ok', detail: { record } });
    res.json({ record_id: record });
  });

  r.post('/lessons/:id/decline', (req, res) => {
    if (!declineProposal(db, String(req.params.id))) throw new RecordError('That lesson was decided already.', 'not_found');
    audit(db, { actor: 'owner', action: 'lesson.decline', target: String(req.params.id), outcome: 'ok' });
    res.json({ ok: true });
  });

  r.post('/lessons/mute', (req, res) => {
    const b = z.object({ principal_id: z.string().max(40), mute: z.boolean() }).parse(req.body);
    setLessonMute(db, b.principal_id, b.mute);
    audit(db, { actor: 'owner', action: b.mute ? 'lesson.mute' : 'lesson.unmute', target: b.principal_id, outcome: 'ok' });
    res.json({ ok: true });
  });

  r.put('/lessons/settings', (req, res) => {
    const { per_day } = z.object({ per_day: z.number().int().min(0).max(LESSON_LIMITS.perDayMax) }).parse(req.body);
    setLessonsPerDay(db, per_day);
    // A larger allowance shows waiting ones today.
    releaseProposals(db);
    res.json({ per_day });
  });
}
