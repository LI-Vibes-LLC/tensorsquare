import type { Router } from 'express';
import * as z from 'zod';
import { audit } from '../audit.js';
import { allowReimport, deletionStatus, purgeDeletions, requestDeletion } from '../deletion.js';
import type { AppDeps } from '../deps.js';
import { DECAY_CLASSES } from '../freshness.js';
import { buildContextPack, decideProposal, packText, type Proposal } from '../context.js';
import { OWNER_APP } from '../memory.js';
import { addRecordTag, getRecord, normalizeTag, ownerEditRecord, RecordError, refuseRecordCredential, removeRecordTag, setLifecycle, setReviewState } from '../records.js';
import { findSecrets } from '../secrets.js';
import { newId, nowIso } from '../util.js';

// Library actions on many records at once (bulk), deleting (deletion.ts), freshness per record (freshness.ts), and
// saved filters (named Library searches).

const ID = z.string().regex(/^rec_[0-9a-z]{26}$/);
const BULK_MAX = 500;

const BulkBody = z.object({
  ids: z.array(ID).min(1).max(BULK_MAX),
  action: z.enum(['tag_add', 'tag_remove', 'project', 'review', 'archive', 'unarchive', 'delete', 'decay_class']),
  value: z.string().max(100).nullable().optional(),
  /** For a review: the version shown for each record (one that has moved on since is refused). */
  revisions: z.record(z.string(), z.string().max(40)).optional(),
});

// Either or both: a field left out is left as it is (two changes made at once can't undo each other).
const FreshnessBody = z
  .object({
    decay_class: z.enum(DECAY_CLASSES).nullable().optional(),
    valid_until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  })
  .refine((b) => b.decay_class !== undefined || b.valid_until !== undefined, 'Nothing to change.');

/** The Library's filter keys a saved filter may hold (as the Library's URL has them). */
const FILTER_KEYS = ['q', 'sort', 'project', 'type', 'source', 'kind', 'origin', 'review', 'tag', 'lifecycle', 'fixtures', 'stale', 'held', 'pinned', 'as_of', 'device', 'prefix'] as const;
const SavedBody = z.object({
  name: z.string().trim().min(1).max(80),
  // Any of the keys (a plain record keyed by an enum would demand all of them).
  params: z.partialRecord(z.enum(FILTER_KEYS), z.string().max(500)),
});

export function libraryRoutes(r: Router, deps: AppDeps): void {
  const { db, config } = deps;
  /** Purges in the background, right after a request (and hourly from main.ts). */
  // A batch at a time (purgeDeletions takes 200), yielding between, until no untried deletion is left: a bulk
  // deletion of 500 is purged within moments, not over the next hours.
  const purgeSoon = (): void => {
    setImmediate(() => {
      try {
        const r = purgeDeletions(db, config);
        deps.vectors?.nudge();
        if (r.done > 0 && db.prepare("SELECT 1 FROM deletions WHERE status = 'pending' LIMIT 1").get()) purgeSoon();
      } catch {
        // retried by the hourly purge
      }
    });
  };

  // The Library's tag finder: the facet lists the 50 commonest, so a rare tag is found by name (QC001 B3).
  r.get('/tags', (req, res) => {
    const q = z.object({ q: z.string().trim().max(100).optional() }).parse(req.query);
    const like = `%${(q.q ?? '').toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const tags = db
      .prepare(
        `SELECT t.tag AS value, COUNT(*) AS count FROM record_tags t JOIN records r ON r.id = t.record_id
          WHERE t.tag LIKE ? ESCAPE '\\' AND r.lifecycle_state NOT IN ('deleted', 'deletion_pending')
          GROUP BY t.tag ORDER BY (t.tag = ?) DESC, count DESC, t.tag LIMIT 50`,
      )
      .all(like, (q.q ?? '').toLowerCase()) as { value: string; count: number }[];
    res.json({ tags });
  });

  r.post('/records/:id/delete', (req, res) => {
    const id = ID.parse(req.params.id);
    if (!getRecord(db, id)) throw new RecordError('Record not found', 'not_found');
    requestDeletion(db, [id], req.ip ?? null);
    purgeSoon();
    res.json({ ok: true });
  });

  r.post('/records/:id/allow-reimport', (req, res) => {
    const id = ID.parse(req.params.id);
    if (!allowReimport(db, id)) throw new RecordError('Only a deleted record collected from a source can be let back in.', 'invalid');
    audit(db, { actor: 'owner', action: 'record.allow_reimport', target: id, outcome: 'ok', ip: req.ip ?? null });
    res.json({ ok: true });
  });

  r.get('/deletions', (req, res) => {
    const q = z.object({ offset: z.coerce.number().int().min(0).max(10_000_000).optional(), limit: z.coerce.number().int().min(1).max(200).optional() }).parse(req.query);
    res.json({ ...deletionStatus(db, q), backup_keep: config.backupKeep });
  });

  r.post('/records/:id/freshness', (req, res) => {
    const id = ID.parse(req.params.id);
    const b = FreshnessBody.parse(req.body);
    const sets = [
      ...(b.decay_class !== undefined ? [['decay_class', b.decay_class] as const] : []),
      ...(b.valid_until !== undefined ? [['valid_until', b.valid_until] as const] : []),
    ];
    const changed = db
      .prepare(`UPDATE records SET ${sets.map(([c]) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')`)
      .run(...sets.map(([, v]) => v), nowIso(), id).changes;
    if (!changed) throw new RecordError('Record not found', 'not_found');
    audit(db, { actor: 'owner', action: 'record.freshness', target: id, outcome: 'ok', detail: { ...b }, ip: req.ip ?? null });
    res.json({ ok: true });
  });

  r.post('/records/bulk', (req, res) => {
    const b = BulkBody.parse(req.body);
    const value = b.value?.trim() ?? null;
    if (value && findSecrets(value).length) throw new RecordError('That value looks like a credential.', 'invalid');
    const ids = [...new Set(b.ids)];
    if (b.action === 'delete') {
      const n = requestDeletion(db, ids, req.ip ?? null);
      purgeSoon();
      return res.json({ done: n, failed: ids.length - n, errors: [] });
    }
    let done = 0;
    const errors: string[] = [];
    for (const id of ids) {
      try {
        const rec = getRecord(db, id);
        if (!rec || rec.lifecycle_state === 'deleted') throw new RecordError('Record not found', 'not_found');
        switch (b.action) {
          case 'tag_add': {
            const tag = normalizeTag(value ?? '');
            if (!tag) throw new RecordError('Not a tag.', 'invalid');
            // With the record as it stands: a tag completing a credential its text begins is refused (QC415-1).
            db.transaction(() => {
              addRecordTag(db, id, tag, 'owner');
              refuseRecordCredential(db, id);
            })();
            break;
          }
          case 'tag_remove': {
            const tag = normalizeTag(value ?? '');
            if (!tag) throw new RecordError('Not a tag.', 'invalid');
            // Only that tag: every other one keeps its origin (a source can still withdraw its own).
            removeRecordTag(db, id, tag);
            break;
          }
          case 'project':
            ownerEditRecord(db, id, { project: value || null, projectChosen: true });
            break;
          case 'review':
            if (!value || !['unreviewed', 'confirmed', 'disputed', 'rejected'].includes(value)) throw new RecordError('Not a review state.', 'invalid');
            setReviewState(db, id, value as 'unreviewed' | 'confirmed' | 'disputed' | 'rejected', b.revisions?.[id]);
            break;
          case 'archive':
          case 'unarchive':
            setLifecycle(db, id, b.action === 'archive' ? 'archived' : 'active');
            break;
          case 'decay_class':
            if (value && !(DECAY_CLASSES as readonly string[]).includes(value)) throw new RecordError('Not a freshness class.', 'invalid');
            if (!db.prepare("UPDATE records SET decay_class = ?, updated_at = ? WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')").run(value || null, nowIso(), id).changes) {
              throw new RecordError('Record is being deleted', 'conflict');
            }
            break;
        }
        done++;
      } catch (err) {
        // By position, never echoing the id or the value.
        errors.push(`Record ${ids.indexOf(id) + 1}: ${err instanceof RecordError ? err.message : 'could not be changed'}`);
      }
    }
    audit(db, { actor: 'owner', action: 'records.bulk', outcome: errors.length ? 'error' : 'ok', detail: { action: b.action, done, failed: errors.length }, ip: req.ip ?? null });
    deps.vectors?.nudge();
    res.json({ done, failed: errors.length, errors: errors.slice(0, 20) });
  });

  // Metadata proposals from apps and bots (tensorbank_propose_metadata): decided here, never applied by themselves.
  r.get('/proposals', (_req, res) => {
    const rows = db
      .prepare(
        "SELECT m.id, m.record_id, m.payload, m.created_at, r.title, p.name AS proposed_by FROM metadata_proposals m JOIN records r ON r.id = m.record_id LEFT JOIN principals p ON p.id = m.principal_id WHERE m.status = 'pending' AND r.lifecycle_state NOT IN ('deleted', 'deletion_pending') ORDER BY m.created_at LIMIT 200",
      )
      .all() as { id: string; record_id: string; payload: string; created_at: string; title: string; proposed_by: string | null }[];
    // Related records with their titles (the owner sees every record).
    const titleOf = db.prepare('SELECT title FROM records WHERE id = ?');
    res.json({
      proposals: rows.map((r) => {
        const payload = JSON.parse(r.payload) as Proposal;
        const related = (payload.related ?? []).map((x) => ({ ...x, title: (titleOf.get(x.record_id) as { title: string } | undefined)?.title ?? null }));
        return { ...r, payload: { ...payload, related } };
      }),
    });
  });

  r.post('/proposals/:id', (req, res) => {
    const id = z.string().regex(/^mdp_[0-9a-z]{26}$/).parse(req.params.id);
    const b = z.object({ accept: z.boolean() }).parse(req.body);
    if (!decideProposal(db, id, b.accept)) throw new RecordError('That proposal was already decided.', 'not_found');
    audit(db, { actor: 'owner', action: b.accept ? 'proposal.accept' : 'proposal.reject', target: id, outcome: 'ok', ip: req.ip ?? null });
    deps.vectors?.nudge();
    res.json({ ok: true });
  });

  // A context pack as the owner's apps would get it (Ask → Context pack): to see what a task would be given.
  r.post('/context-pack', async (req, res) => {
    const b = z
      .object({ task: z.string().trim().min(1).max(500), project: z.string().max(80).optional(), as_of: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), max_chars: z.number().int().min(1000).max(60_000).optional() })
      .parse(req.body);
    const pack = await buildContextPack(db, OWNER_APP, b, deps.vectors);
    res.json({ pack, text: packText(pack) });
  });

  r.get('/saved-filters', (_req, res) => {
    const rows = db.prepare('SELECT id, name, params, created_at FROM saved_filters ORDER BY name COLLATE NOCASE').all() as { id: string; name: string; params: string; created_at: string }[];
    res.json({ filters: rows.map((f) => ({ ...f, params: JSON.parse(f.params) as Record<string, string> })) });
  });

  r.post('/saved-filters', (req, res) => {
    const b = SavedBody.parse(req.body);
    if (findSecrets(`${b.name}\n${Object.values(b.params).join('\n')}`).length) throw new RecordError('A saved filter must not hold a credential.', 'invalid');
    if ((db.prepare('SELECT COUNT(*) AS n FROM saved_filters').get() as { n: number }).n >= 100) throw new RecordError('At most 100 saved filters.', 'invalid');
    const id = newId('flt');
    db.prepare('INSERT INTO saved_filters (id, name, params, created_at) VALUES (?, ?, ?, ?)').run(id, b.name, JSON.stringify(b.params), nowIso());
    res.status(201).json({ id, name: b.name, params: b.params });
  });

  r.delete('/saved-filters/:id', (req, res) => {
    const id = z.string().regex(/^flt_[0-9a-z]{26}$/).parse(req.params.id);
    if (!db.prepare('DELETE FROM saved_filters WHERE id = ?').run(id).changes) throw new RecordError('No such filter.', 'not_found');
    res.json({ ok: true });
  });
}
