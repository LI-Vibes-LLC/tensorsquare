import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import type { AppDeps } from '../deps.js';
import { listCommitments } from '../commitments.js';
import { dismissDuplicate, duplicateCandidates, entityDetail, listEntities, mergeEntities, MergeError, PEOPLE_LIMITS, releaseNoteHold, updateEntity } from '../people.js';
import { RecordError, refuseCredentials } from '../records.js';
import { ID_PATTERN } from '../util.js';

// People screen: who appears in the records, and for one, where, in which roles and projects, with
// whom, and their open commitments. The owner renames, adds aliases and a note, or merges duplicates.

const ListQuery = z.object({ q: z.string().max(120).optional(), kind: z.enum(['person', 'organization']).optional() });
const Patch = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  note: z.string().max(PEOPLE_LIMITS.noteMax).nullable().optional(),
  aliases: z.array(z.string().trim().min(2).max(120)).max(30).optional(),
  /** The person's version when the editor opened: a change since (a merge, another tab) refuses the save. */
  expected_updated_at: z.string().min(1).max(40),
});
// Any entity id TensorBank makes (newId: Crockford base32; ids made before migration 110 were hex, which it also matches).
const Merge = z.object({ into: z.string().regex(new RegExp(`^ent_${ID_PATTERN}$`)) });
const Release = z.object({ expected_updated_at: z.string().min(1).max(40) });
const Dismiss = z.object({ a: z.string().regex(new RegExp(`^ent_${ID_PATTERN}$`)), b: z.string().regex(new RegExp(`^ent_${ID_PATTERN}$`)) });

export function peopleRoutes(r: Router, deps: AppDeps): void {
  const { db } = deps;

  r.get('/people', (req, res) => {
    const q = ListQuery.parse(req.query);
    res.json({ entities: listEntities(db, { q: q.q, kind: q.kind, limit: 500 }, 'owner') });
  });

  // Entries that look like one person or organization (Build 4): merged with the merge below, or dismissed here.
  r.get('/people/duplicates', (_req, res) => {
    res.json({ candidates: duplicateCandidates(db) });
  });

  r.post('/people/duplicates/dismiss', (req, res) => {
    const b = Dismiss.parse(req.body);
    if (!dismissDuplicate(db, b.a, b.b)) throw new RecordError('Both must exist, and be two different entries.', 'invalid');
    audit(db, { actor: 'owner', action: 'entity.not_duplicate', target: b.a, outcome: 'ok', detail: { other: b.b }, ip: req.ip ?? null });
    res.json({ ok: true });
  });

  r.get('/people/:id', (req, res) => {
    const e = entityDetail(db, String(req.params.id), 'owner');
    if (!e) throw new RecordError('Not found', 'not_found');
    // Their commitments: those naming them as who, or mentioning them, in records they appear in.
    // Selected in the query itself (every mention, not just the detail's latest), then limited.
    const commitments = listCommitments(db, { kind: 'commitment', status: 'all', limit: 500, person: { id: e.id, names: [e.name, ...e.aliases] } }, 'owner');
    res.json({ ...e, commitments });
  });

  r.patch('/people/:id', (req, res) => {
    const b = Patch.parse(req.body);
    refuseCredentials([b.name, b.note, ...(b.aliases ?? [])]);
    const out = updateEntity(db, String(req.params.id), { name: b.name, note: b.note, aliases: b.aliases, expectedUpdatedAt: b.expected_updated_at });
    if (!out) throw new RecordError('Not found', 'not_found');
    if (out === 'changed') throw new RecordError('This person changed since you opened the editor (merged, or edited elsewhere). Your draft is kept; reload them and make your change again.', 'conflict');
    audit(db, { actor: 'owner', action: 'entity.update', target: out.id, outcome: 'ok', ip: req.ip ?? null });
    res.json(out);
  });

  // The owner reviewed a held note and releases it to their apps (its other restrictions stay).
  r.post('/people/:id/release-note', (req, res) => {
    const b = Release.parse(req.body);
    const id = String(req.params.id);
    const out = releaseNoteHold(db, id, b.expected_updated_at);
    if (out === 'not_found') throw new RecordError('Not found', 'not_found');
    if (out === 'changed') throw new RecordError('This person changed since you opened them; look again before releasing the note.', 'conflict');
    audit(db, { actor: 'owner', action: 'entity.release_note', target: id, outcome: 'ok', ip: req.ip ?? null });
    res.json({ ok: true });
  });

  r.post('/people/:id/merge', (req, res) => {
    const b = Merge.parse(req.body);
    const from = String(req.params.id);
    let merged: boolean;
    try {
      merged = mergeEntities(db, from, b.into);
    } catch (err) {
      if (err instanceof MergeError) throw new RecordError(err.message, 'invalid');
      throw err;
    }
    if (!merged) throw new RecordError('Both must exist and be the same kind (person or organization).', 'invalid');
    audit(db, { actor: 'owner', action: 'entity.merge', target: b.into, outcome: 'ok', detail: { from }, ip: req.ip ?? null });
    res.json({ ok: true, id: b.into });
  });
}
