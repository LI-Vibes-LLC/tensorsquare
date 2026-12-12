import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import type { AppDeps } from '../deps.js';
import { listPrincipals } from '../principals.js';
import { RecordError } from '../records.js';
import {
  createProfile,
  currentGuide,
  decideGuide,
  deleteItem,
  deleteProfile,
  getItem,
  getProfile,
  guideView,
  itemView,
  listGuides,
  listItems,
  listProfiles,
  queueDistill,
  resolveAmbiguous,
  setAccess,
  updateItem,
  updateProfile,
  VOICE_LIMITS,
  VOICE_TASK,
  VoiceError,
  voiceMetrics,
} from '../voice.js';

// Voice: the owner's side of voice profiles (voice.ts): profiles and which bots may record or read them, the metrics,
// the review lane (posts close to a draft to settle, proposed guides to confirm), the items, and distilling now.

const Settings = z
  .object({
    reply_match: z.number().min(0).max(1),
    match: z.number().min(0).max(1),
    ambiguous: z.number().min(0).max(1),
    window_days: z.number().int().min(1).max(60),
    min_items: z.number().int().min(1).max(500),
    auto_distill: z.boolean(),
  })
  .partial();
const ProfileBody = z.object({
  name: z.string().max(VOICE_LIMITS.nameMax).optional(),
  description: z.string().max(VOICE_LIMITS.descriptionMax).nullable().optional(),
  channels: z.array(z.string().max(VOICE_LIMITS.channelMax)).max(VOICE_LIMITS.channels).optional(),
  paused: z.boolean().optional(),
  settings: Settings.optional(),
});
const Grant = z.object({ principal_id: z.string().max(64), role: z.enum(['writer', 'reader']) });
// expected: the list as the form loaded it. A change since (a revocation in another tab) refuses the save, so a stale form
// can't restore it (QC344-1).
const AccessBody = z.object({ access: z.array(Grant).max(50), expected: z.array(Grant).max(50) });
const ItemPatch = z.object({
  learn: z.boolean().optional(),
  note: z.string().max(VOICE_LIMITS.noteMax).nullable().optional(),
  claims_flag: z.boolean().optional(),
  exemplar: z.boolean().optional(),
  exemplar_reason: z.string().max(VOICE_LIMITS.reasonMax).nullable().optional(),
});
const ItemQuery = z.object({
  kind: z.enum(['draft', 'pair', 'original', 'rejection']).optional(),
  status: z.enum(['open', 'used', 'expired', 'active', 'ambiguous']).optional(),
  before: z.string().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
const Resolve = z.object({ draft_item_id: z.string().max(64).nullable() });
const Decide = z.object({ action: z.enum(['confirm', 'reject']), guide_md: z.string().max(VOICE_LIMITS.guideMax).optional(), rules: z.array(z.unknown()).max(VOICE_LIMITS.rulesMax).optional() });

/** A voice error as the admin API reports it. */
function voice<T>(f: () => T): T {
  try {
    return f();
  } catch (err) {
    if (!(err instanceof VoiceError)) throw err;
    throw new RecordError(err.message, err.code === 'not_found' ? 'not_found' : err.code === 'conflict' || err.code === 'paused' ? 'conflict' : 'invalid');
  }
}

export function voiceRoutes(r: Router, deps: AppDeps): void {
  const { db } = deps;
  /** Bots the owner may let record to or read a profile. */
  const bots = () =>
    listPrincipals(db)
      .filter((p) => p.kind === 'agent' && !p.removed_at)
      .map((p) => ({ id: p.id, name: p.name, status: p.status }));

  r.get('/voice', (_req, res) => {
    const pending = new Map(
      (db.prepare("SELECT json_extract(params, '$.profile_id') AS profile_id, id, created_at FROM work_items WHERE task = ? AND status = 'pending'").all(VOICE_TASK) as { profile_id: string; id: string; created_at: string }[]).map((w) => [
        w.profile_id,
        { work_id: w.id, queued_at: w.created_at },
      ]),
    );
    const proposed = new Set((db.prepare("SELECT profile_id FROM voice_guides WHERE status = 'proposed'").all() as { profile_id: string }[]).map((g) => g.profile_id));
    res.json({ profiles: listProfiles(db).map((p) => ({ ...p, distilling: pending.get(p.id) ?? null, guide_proposed: proposed.has(p.id) })), bots: bots() });
  });

  r.post('/voice', (req, res) => {
    const b = ProfileBody.parse(req.body);
    const p = voice(() => createProfile(db, b));
    audit(db, { actor: 'owner', action: 'voice.profile_create', target: p.id, outcome: 'ok', detail: { channels: p.channels.length } });
    res.status(201).json(p);
  });

  r.patch('/voice/:id', (req, res) => {
    const b = ProfileBody.parse(req.body);
    const p = voice(() => updateProfile(db, req.params.id, b));
    audit(db, { actor: 'owner', action: 'voice.profile_update', target: p.id, outcome: 'ok', detail: { paused: p.paused, fields: Object.keys(b) } });
    res.json(p);
  });

  r.put('/voice/:id/access', (req, res) => {
    const b = AccessBody.parse(req.body);
    voice(() => setAccess(db, req.params.id, b.access, b.expected));
    audit(db, { actor: 'owner', action: 'voice.access', target: req.params.id, outcome: 'ok', detail: { writers: b.access.filter((a) => a.role === 'writer').length, readers: b.access.filter((a) => a.role === 'reader').length } });
    res.json({ ok: true });
  });

  r.delete('/voice/:id', (req, res) => {
    voice(() => deleteProfile(db, req.params.id));
    audit(db, { actor: 'owner', action: 'voice.profile_delete', target: req.params.id, outcome: 'ok' });
    res.json({ ok: true });
  });

  r.get('/voice/:id/metrics', (req, res) => {
    const weeks = Math.max(1, Math.min(52, Number(req.query.weeks) || 8));
    res.json(voice(() => voiceMetrics(db, req.params.id, weeks)));
  });

  r.get('/voice/:id/items', (req, res) => {
    const q = ItemQuery.parse(req.query);
    voice(() => getProfile(db, req.params.id));
    const page = voice(() => listItems(db, req.params.id, q));
    res.json({ items: page.items.map(itemView), next: page.next });
  });

  r.get('/voice/items/:itemId', (req, res) => {
    const it = voice(() => getItem(db, req.params.itemId));
    const nearest = it.nearest_item_id ? db.prepare('SELECT * FROM voice_items WHERE id = ?').get(it.nearest_item_id) : null;
    res.json({ item: itemView(it), nearest: nearest ?? null });
  });

  r.patch('/voice/items/:itemId', (req, res) => {
    const b = ItemPatch.parse(req.body);
    const it = voice(() => updateItem(db, req.params.itemId, b));
    audit(db, { actor: 'owner', action: 'voice.item', target: it.id, outcome: 'ok', detail: { fields: Object.keys(b) } });
    res.json(itemView(it));
  });

  r.post('/voice/items/:itemId/resolve', (req, res) => {
    const b = Resolve.parse(req.body);
    const it = voice(() => resolveAmbiguous(db, req.params.itemId, b.draft_item_id));
    audit(db, { actor: 'owner', action: 'voice.resolve', target: it.id, outcome: 'ok', detail: { matched: !!b.draft_item_id } });
    res.json(itemView(it));
  });

  r.delete('/voice/items/:itemId', (req, res) => {
    voice(() => deleteItem(db, req.params.itemId));
    audit(db, { actor: 'owner', action: 'voice.item_delete', target: req.params.itemId, outcome: 'ok' });
    res.json({ ok: true });
  });

  r.get('/voice/:id/guides', (req, res) => {
    voice(() => getProfile(db, req.params.id));
    const current = currentGuide(db, req.params.id);
    res.json({ current: current ? guideView(current) : null, guides: listGuides(db, req.params.id).map(guideView) });
  });

  r.post('/voice/:id/distill', (req, res) => {
    const out = voice(() => queueDistill(db, req.params.id));
    audit(db, { actor: 'owner', action: 'voice.distill', target: req.params.id, outcome: out.work_id ? 'ok' : 'rejected', detail: { reason: out.reason ?? null } });
    if (!out.work_id) {
      const why = out.reason === 'paused' ? 'Voice learning is paused for this profile.' : out.reason?.startsWith('no new items') ? 'Nothing new to learn from since the current guide.' : `Not queued: ${out.reason ?? 'nothing to learn from'}.`;
      throw new RecordError(why, 'conflict');
    }
    res.status(202).json(out);
  });

  r.post('/voice/guides/:guideId', (req, res) => {
    const b = Decide.parse(req.body);
    const g = voice(() => decideGuide(db, req.params.guideId, b.action, { guide_md: b.guide_md, rules: b.rules }));
    audit(db, { actor: 'owner', action: `voice.guide_${b.action}`, target: g.id, outcome: 'ok', detail: { version: g.version, edited: b.guide_md !== undefined || b.rules !== undefined } });
    res.json(guideView(g));
  });
}
