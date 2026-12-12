import type { DB } from './db/db.js';
import { nowIso } from './util.js';

// The holds on project briefs written for the owner's review (J, docs/briefs.md; QC390-1). A brief written while its
// project's brief is accepted gets a row in brief_proposals, keyed by its own record: bots never read it (nor what is
// built on it, through lineage: agents.ts notHeldBriefSql) while it is held, whatever then happens to the project's
// pending pointer. Only the owner accepting it, as the project's current brief, releases it (digests.ts
// settleBriefReview). Every change of a brief's hold goes through here.

export type ProposalState = 'waiting' | 'accepted' | 'rejected' | 'retired';

/** A brief written for review: held (waiting) from now. */
export function holdProposal(db: DB, recordId: string): void {
  db.prepare(
    "INSERT INTO brief_proposals (record_id, state, created_at) VALUES (?, 'waiting', ?) ON CONFLICT (record_id) DO UPDATE SET state = 'waiting', decided_at = NULL",
  ).run(recordId, nowIso());
}

/**
 * A waiting hold decided: accepted (released), rejected or retired (kept). Only a waiting one moves: a hold already
 * decided stays as it is, and a record with no hold is left as it is.
 */
export function decideProposal(db: DB, recordId: string | null | undefined, state: Exclude<ProposalState, 'waiting'>): void {
  if (!recordId) return;
  db.prepare("UPDATE brief_proposals SET state = ?, decided_at = ? WHERE record_id = ? AND state = 'waiting'").run(state, nowIso(), recordId);
}

/** Whether a record is a brief held from bots (any state but accepted). */
export function isHeld(db: DB, recordId: string): boolean {
  return !!db.prepare("SELECT 1 FROM brief_proposals WHERE record_id = ? AND state <> 'accepted'").get(recordId);
}

/**
 * A waiting brief that is no longer anyone's to review (its project merged away or renamed into one with its own
 * brief, the redaction sweep folding its project, the accepted brief rejected): archived and retired, still held.
 */
export function retireProposal(db: DB, recordId: string | null | undefined): void {
  if (!recordId) return;
  db.prepare("UPDATE records SET lifecycle_state = 'archived', updated_at = ? WHERE id = ? AND lifecycle_state = 'active'").run(nowIso(), recordId);
  decideProposal(db, recordId, 'retired');
}

/** The project's waiting brief retired and its pointer cleared (the project's row stays). */
export function retirePending(db: DB, folded: string): void {
  const row = db.prepare('SELECT pending_record_id FROM briefs WHERE project_folded = ?').get(folded) as { pending_record_id: string | null } | undefined;
  if (!row?.pending_record_id) return;
  retireProposal(db, row.pending_record_id);
  db.prepare('UPDATE briefs SET pending_record_id = NULL, pending_basis = NULL, pending_at = NULL WHERE project_folded = ?').run(folded);
}

/** How strict a hold is: a restore keeps the stricter of two (QC391-2). Accepted is no hold. */
export const HOLD_RANK_SQL = (s: string) => `CASE ${s} WHEN 'accepted' THEN 0 WHEN 'waiting' THEN 1 ELSE 2 END`;

/**
 * Whether the project's briefs wait for the owner (QC391-3): from the owner's first acceptance until they reject the
 * project's current brief. Kept by the project, so a restore of a bank from before it can't drop it.
 */
export function reviewRequired(db: DB, folded: string): boolean {
  return !!db.prepare('SELECT 1 FROM brief_review WHERE project_folded = ?').get(folded);
}

export function requireReview(db: DB, folded: string): void {
  db.prepare('INSERT OR IGNORE INTO brief_review (project_folded, since) VALUES (?, ?)').run(folded, nowIso());
}

export function endReview(db: DB, folded: string): void {
  db.prepare('DELETE FROM brief_review WHERE project_folded = ?').run(folded);
}

/**
 * The project's review requirement follows it to another name (projects.ts moveBrief, the redaction sweep): onto a
 * project that has one already, the stricter (it stays); to no project, it goes.
 */
export function moveReview(db: DB, from: string, to: string | null): void {
  if (to === from) return;
  if (to && reviewRequired(db, from)) requireReview(db, to);
  endReview(db, from);
}
