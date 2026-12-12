import type { Router } from 'express';
import * as z from 'zod';
import { compareBriefs } from '../briefdiff.js';
import { commitmentCounts, listCommitments } from '../commitments.js';
import type { AppDeps } from '../deps.js';
import { briefsBotsRead, briefStatus, refreshBrief } from '../digests.js';
import { RecordError, setReviewState } from '../records.js';
import { setSetting, SETTING_KEYS } from '../settings.js';
import { listWatches } from '../watches.js';

// A project's hub (Projects → a project): its current-state brief, what's open and decided, who is
// involved, what's being watched, and a timeline of its records by month.

const Query = z.object({ name: z.string().min(1).max(80) });
const Review = z.object({ name: z.string().min(1).max(80), record_id: z.string().max(40), decision: z.enum(['accept', 'reject']), revision_id: z.string().max(60).nullable().optional() });

export function hubRoutes(r: Router, deps: AppDeps): void {
  const { db } = deps;

  r.get('/projects/hub', (req, res) => {
    const { name } = Query.parse(req.query);
    const live = "r.lifecycle_state = 'active'";
    const counts = db
      .prepare(
        `SELECT COUNT(*) AS records, COALESCE(SUM(kind = 'source'), 0) AS sources, COALESCE(SUM(kind = 'derived'), 0) AS derived,
           COALESCE(SUM(origin_kind IN ('ai', 'agent') AND review_state IN ('unreviewed', 'suggested')), 0) AS needs_review,
           MIN(COALESCE(source_created_at, created_at)) AS earliest_at, MAX(COALESCE(source_modified_at, source_created_at, created_at)) AS latest_at
         FROM records r WHERE ${live} AND tb_fold(r.project) IS tb_fold(?)`,
      )
      .get(name) as Record<string, number | string | null>;
    // Not one the owner rejected (QC341-3): the hub then shows none until its replacement is written. J: the current
    // brief (accepted or not yet), and a newer one waiting for the owner, compared section by section.
    const brief = db
      .prepare(
        "SELECT r.id, r.title, r.body_md, r.updated_at, r.stale, r.current_revision_id AS revision_id FROM briefs b JOIN records r ON r.id = b.brief_record_id WHERE b.project_folded = tb_fold(?) AND r.lifecycle_state = 'active' AND r.review_state <> 'rejected'",
      )
      .get(name) as { id: string; title: string; body_md: string; updated_at: string; stale: number; revision_id: string | null } | undefined;
    const status = briefStatus(db, name);
    const pendingRow = status.pending_record_id
      ? (db.prepare('SELECT id, title, body_md, created_at, stale, current_revision_id AS revision_id FROM records WHERE id = ?').get(status.pending_record_id) as
          | { id: string; title: string; body_md: string; created_at: string; stale: number; revision_id: string | null }
          | undefined)
      : undefined;
    const pending = pendingRow ? { ...pendingRow, comparison: brief ? compareBriefs(brief.body_md, pendingRow.body_md) : null } : null;
    // The timeline: source records (and answers, briefs, digests) by when they happened, newest first.
    const timeline = db
      .prepare(
        `SELECT r.id, r.title, r.kind, r.type, r.source, r.review_state, COALESCE(r.source_modified_at, r.source_created_at, r.created_at) AS at
         FROM records r WHERE ${live} AND tb_fold(r.project) IS tb_fold(?) AND r.type NOT IN ('digest-part', 'commitments') ORDER BY at DESC LIMIT 120`,
      )
      .all(name);
    const people = db
      .prepare(
        `SELECT e.id, e.name, e.kind, COUNT(*) AS mentions, group_concat(DISTINCT m.role) AS roles
         FROM entity_mentions m JOIN entities e ON e.id = m.entity_id JOIN records r ON r.id = m.record_id
         WHERE ${live} AND tb_fold(r.project) IS tb_fold(?)
           -- Not from a reading the owner rejected or is deleting (as people.ts mentionFilter).
           AND (m.result_record_id IS NULL OR EXISTS (SELECT 1 FROM records rr0 WHERE rr0.id = m.result_record_id AND rr0.review_state <> 'rejected' AND rr0.lifecycle_state NOT IN ('deleted', 'deletion_pending')))
         GROUP BY e.id ORDER BY mentions DESC LIMIT 16`,
      )
      .all(name);
    const sources = db.prepare(`SELECT source, COUNT(*) AS n FROM records r WHERE ${live} AND tb_fold(r.project) IS tb_fold(?) GROUP BY source ORDER BY n DESC`).all(name);
    res.json({
      project: name,
      counts,
      brief: brief ? { ...brief, accepted: !!status.accepted_at } : null,
      pending_brief: pending,
      brief_status: { ...status, bots_read: briefsBotsRead(db) },
      open: listCommitments(db, { kind: 'commitment', status: 'open', project: name, limit: 50 }, 'owner'),
      decisions: listCommitments(db, { kind: 'decision', status: 'all', project: name, limit: 30 }, 'owner'),
      people,
      watches: listWatches(db).filter((w) => w.project && w.project.toLowerCase() === name.toLowerCase()),
      sources,
      timeline,
      all_counts: commitmentCounts(db),
    });
  });

  // Accept or reject a project's brief (J): the current one (accepting it starts the review of newer ones) or the one
  // waiting. As a confirmation anywhere: of the version the owner read (revision_id), through setReviewState, whose
  // hook (digests.ts settleBriefReview) moves the project's brief.
  r.post('/projects/brief/review', (req, res) => {
    const b = Review.parse(req.body);
    const row = db.prepare('SELECT project FROM briefs WHERE project_folded = tb_fold(?) AND (brief_record_id = ? OR pending_record_id = ?)').get(b.name, b.record_id, b.record_id);
    if (!row) throw new RecordError('That is not this project’s brief, or a newer one waiting for you.', 'not_found');
    // Archived or replaced since the page was opened (QC390-5): look again (settleBriefReview never promotes one either).
    if (!db.prepare("SELECT 1 FROM records WHERE id = ? AND lifecycle_state = 'active'").get(b.record_id)) {
      throw new RecordError('This brief was archived or replaced since you opened the page; look at it again.', 'conflict');
    }
    setReviewState(db, b.record_id, b.decision === 'accept' ? 'confirmed' : 'rejected', b.revision_id);
    res.json({ ok: true, status: briefStatus(db, b.name) });
  });

  // Refresh now: queued if anything it is written from changed, whenever the last one was written.
  r.post('/projects/brief/refresh', (req, res) => {
    const { name } = Query.parse(req.body);
    res.json({ result: refreshBrief(db, name) });
  });

  r.get('/brief-settings', (_req, res) => {
    res.json({ bots_read: briefsBotsRead(db) });
  });

  r.put('/brief-settings', (req, res) => {
    const { bots_read } = z.object({ bots_read: z.enum(['accepted', 'newest']) }).parse(req.body);
    setSetting(db, SETTING_KEYS.briefsBotsRead, bots_read === 'newest' ? 'newest' : null);
    res.json({ bots_read: briefsBotsRead(db) });
  });
}
