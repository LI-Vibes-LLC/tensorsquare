import { createHash } from 'node:crypto';
import * as z from 'zod';
import { canonicalJson, newId, SquareError } from '@tensorsquare/contracts';
import { decide, findSecrets, isHuman, resolveMediation, transformFor } from '@tensorsquare/policy';
import { clean, cleanEvent } from '../backup/export.js';
import { mcpAnswerBytes, reserveAnswer } from '../uploads.js';
import { getPrincipal, party, type Principal } from '../principals.js';
import type { Square } from '../square.js';
import { artifactOf, getVersion, hasRead, listArtifacts, versionBytes, type ArtifactRef } from './artifacts.js';

// The work layer: a work item has a goal and acceptance criteria (frozen in revisions),
// an assignee who submits results and a reviewer who reviews them, independently. Results and reviews are immutable;
// the owner accepts a result, and only one reviewed against the criteria as they are now (AC-06). A late or racing
// result never replaces an accepted one (AC-05). Everything is in history; the export is readable.

export type WorkState = 'draft' | 'ready' | 'working' | 'submitted' | 'under_review' | 'changes_requested' | 'accepted' | 'canceled';

export interface Criterion {
  id: string;
  text: string;
}

export interface WorkItem {
  id: string;
  title: string;
  goal: string;
  criteria: Criterion[];
  criteria_rev: number;
  created_by: string;
  assignee_id: string | null;
  reviewer_id: string | null;
  state: WorkState;
  rev: number;
  accepted_result_id: string | null;
  accepted_note: string | null;
  created_at: string;
  updated_at: string;
}

interface WorkRow extends Omit<WorkItem, 'criteria'> {
  criteria: string;
}

export interface Result {
  id: string;
  work_id: string;
  seq: number;
  author_id: string;
  criteria_rev: number;
  artifacts: ArtifactRef[];
  summary: string;
  limitations: string[];
  digest: string;
  created_at: string;
}

export interface Finding {
  criterion_id: string;
  status: 'passed' | 'failed' | 'not_checked' | 'unavailable';
  evidence_refs: string[];
  explanation: string;
}

export interface Review {
  id: string;
  work_id: string;
  result_id: string;
  reviewer_id: string;
  criteria_rev: number;
  findings: Finding[];
  limitations: string[];
  verdict: 'passed' | 'changes_requested' | 'incomplete';
  superseded_at: string | null;
  created_at: string;
}

const fromRow = (r: WorkRow): WorkItem => ({ ...r, criteria: JSON.parse(r.criteria) as Criterion[] });

export function getWork(sq: Square, id: string): WorkItem | null {
  if (typeof id !== 'string' || !/^wrk_[0-9a-z]{26}$/.test(id)) return null;
  const r = sq.db.prepare('SELECT * FROM work_items WHERE id = ?').get(id) as WorkRow | undefined;
  return r ? fromRow(r) : null;
}

/**
 * Whether this principal takes part in the item (the owner always): anyone else gets NOT_FOUND (no existence leak). An
 * agent takes part in work another agent created only while that work, a channel between agents, is open (peerChannel,
 * broad QC2-2).
 */
export function participates(sq: Square, w: WorkItem, p: Principal): boolean {
  if (isHuman(p)) return true;
  if (w.created_by !== p.id && w.assignee_id !== p.id && w.reviewer_id !== p.id) return false;
  return peerChannel(sq, w) === null;
}

/**
 * Work an agent created is a conversation between agents (broad QC2-2): its creator's title, goal and criteria reach
 * the assignee and reviewer, and their results, artifacts and reviews reach each other and the creator. So it gets
 * what a message between them gets, in every direction, evaluated as things are now (a deny added later closes it, as
 * it stops a queued message): the writer may write to the reader (the creator asks: message.ask; the others reply:
 * message.reply), the reader may read from the writer (thread.read), and the owner's mediation for the pair would
 * deliver it. A pair whose mediation would hold a message holds the work: no agent sees it until the owner lets the pair
 * pass (Mediation) or cancels it (work content never carries a credential: noSecrets refuses it, so only the mode
 * decides). Null when open; else why not, 'grant' or 'held'. The owner's own work is the owner's decision and never
 * checked. A participant disabled or removed still counts (broad QC5-1): what it wrote (a creator's goal and criteria)
 * is in the item, so stopping it must not release work held between it and the others; held stays held until the owner
 * lets the pair pass (a removed agent's pair never can: the owner cancels it or makes new work). One not found at all
 * closes it.
 */
export function peerChannel(sq: Square, w: Pick<WorkItem, 'created_by' | 'assignee_id' | 'reviewer_id'>): 'grant' | 'held' | null {
  const creator = getPrincipal(sq.db, w.created_by);
  if (creator && isHuman(creator)) return null;
  const found = [...new Set([w.created_by, w.assignee_id, w.reviewer_id])].filter((id): id is string => !!id).map((id) => getPrincipal(sq.db, id));
  if (found.some((p) => p === null)) return 'grant';
  const people = (found as Principal[]).filter((p) => !isHuman(p));
  const pairs = people.flatMap((from) => people.filter((to) => to.id !== from.id).map((to) => [from, to] as const));
  // Every grant first: a deny anywhere refuses it, whatever else would hold it.
  if (pairs.some(([from, to]) => !sq.may(from, from.id === w.created_by ? 'message.ask' : 'message.reply', to) || !sq.mayReadFrom(to, from.id))) return 'grant';
  if (pairs.some(([from, to]) => transformFor(resolveMediation(party(from), party(to), sq.relationshipMode(from.id, to.id)).mode, '').action === 'hold')) return 'held';
  return null;
}

export function workFor(sq: Square, p: Principal, id: string): WorkItem {
  const w = getWork(sq, id);
  if (!w || !participates(sq, w, p)) throw new SquareError('NOT_FOUND', 'No such work item.');
  return w;
}

/**
 * Work items, newest first, filtered (by participant and state) before the page is cut, paged by a stable cursor
 * ("updated_at|id" of the last one shown): an older one is always reachable (QC19-21).
 */
export function listWork(sq: Square, p: Principal, opts: { state?: string; limit?: number; before?: string } = {}): { work: (WorkItem & { assignee_name: string | null; reviewer_name: string | null })[]; next_before: string | null } {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (!isHuman(p)) {
    where.push('(created_by = ? OR assignee_id = ? OR reviewer_id = ?)');
    args.push(p.id, p.id, p.id);
  }
  if (opts.state) {
    where.push('state = ?');
    args.push(opts.state);
  }
  const [at, id] = (opts.before ?? '').split('|');
  if (at && id) {
    where.push('(updated_at < ? OR (updated_at = ? AND id < ?))');
    args.push(at, at, id);
  }
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
  const rows = sq.db.prepare(`SELECT * FROM work_items ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC, id DESC LIMIT ?`).all(...args, limit) as WorkRow[];
  const last = rows[rows.length - 1];
  // With names resolved, for lists (QC21-16).
  const name = (pid: string | null) => (pid ? (getPrincipal(sq.db, pid)?.name ?? '(removed)') : null);
  // An agent's list leaves out work whose peer channel is closed (QC2-2); the cursor still follows the page as read.
  const shown = rows.map(fromRow).filter((w) => isHuman(p) || participates(sq, w, p));
  return { work: shown.map((w) => ({ ...w, assignee_name: name(w.assignee_id), reviewer_name: name(w.reviewer_id) })), next_before: rows.length === limit && last ? `${last.updated_at}|${last.id}` : null };
}

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const r = schema.safeParse(raw ?? {});
  if (!r.success) {
    const i = r.error.issues[0];
    throw new SquareError('INVALID_REQUEST', i ? `${i.path.join('.') || 'body'}: ${i.message}` : 'Invalid request');
  }
  return r.data;
}

const PRN = z.string().regex(/^prn_[0-9a-z]{26}$/);
const CriteriaInput = z.array(z.string().trim().min(1).max(500)).min(1).max(30);
const NewWork = z.object({
  title: z.string().trim().min(1).max(200),
  goal: z.string().trim().min(1).max(5000),
  criteria: CriteriaInput,
  assignee_id: PRN.nullable().default(null),
  reviewer_id: PRN.nullable().default(null),
});

function agentOrNull(sq: Square, id: string | null, what: string): string | null {
  if (!id) return null;
  const p = getPrincipal(sq.db, id);
  if (!p || p.kind !== 'agent' || p.status !== 'active') throw new SquareError('INVALID_REQUEST', `The ${what} must be one of your active agents.`);
  return p.id;
}

function noSecrets(...texts: string[]): void {
  if (findSecrets(texts.join('\n')).length) throw new SquareError('INVALID_REQUEST', 'It contains a password, key or token. Remove it first.');
}

const criteriaOf = (texts: string[]): Criterion[] => texts.map((text, i) => ({ id: `c${i + 1}`, text }));

/** Creates a work item: the owner, or an agent allowed to (rule work.create). Assignee and reviewer must differ. */
export function createWork(sq: Square, actor: Principal, raw: unknown): WorkItem {
  const b = parse(NewWork, raw);
  if (!isHuman(actor)) {
    sq.assertNotPaused(actor);
    if (!decide(party(actor), actor.rules, 'work.create', null).allowed) throw new SquareError('FORBIDDEN', 'You may not create work items.');
  }
  noSecrets(b.title, b.goal, ...b.criteria);
  const assignee = agentOrNull(sq, b.assignee_id, 'assignee');
  const reviewer = agentOrNull(sq, b.reviewer_id, 'reviewer');
  if (assignee && reviewer && assignee === reviewer) throw new SquareError('INVALID_REQUEST', 'The reviewer must be someone other than the assignee (an independent review).');
  // An agent's work for other agents gets what its messages to them get (QC2-2): grants, where a deny refuses it as it
  // refuses a message; and the owner's mediation, where a pair that holds messages holds the work (made, but no agent
  // sees it until the owner lets that pair pass, or cancels it: peerChannel, participates).
  if (!isHuman(actor) && peerChannel(sq, { created_by: actor.id, assignee_id: assignee, reviewer_id: reviewer }) === 'grant') {
    throw new SquareError('FORBIDDEN', 'You can’t give this work to them: you and they may not all write to and read from each other. Ask the owner to create it.');
  }
  const id = newId('work');
  const iso = new Date(sq.now()).toISOString();
  // Giving agents work is giving them access to it: within the custody bound, admitted first (QC21-1).
  sq.assertMayExpand();
  sq.log({ type: 'work.created', actor: actor.id, chain: sq.chainFor(actor), subject: id, payload: { title: b.title, criteria: criteriaOf(b.criteria), assignee, reviewer } });
  sq.db
    .prepare('INSERT INTO work_items (id, title, goal, criteria, criteria_rev, created_by, assignee_id, reviewer_id, state, rev, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, 1, ?, ?)')
    .run(id, b.title, b.goal, JSON.stringify(criteriaOf(b.criteria)), actor.id, assignee, reviewer, assignee ? 'ready' : 'draft', iso, iso);
  sq.db.prepare('INSERT INTO work_criteria (work_id, rev, criteria, created_at) VALUES (?, 1, ?, ?)').run(id, JSON.stringify(criteriaOf(b.criteria)), iso);
  if (assignee) notify(sq, assignee, 'work.assigned', id, `You were assigned "${b.title}".`);
  if (reviewer) notify(sq, reviewer, 'work.review_assigned', id, `You will review "${b.title}".`);
  return getWork(sq, id)!;
}

/** A transition, by expected revision: a stale screen or agent gets a CONFLICT, never a silent overwrite. */
function transition(sq: Square, w: WorkItem, expectedRev: number | undefined, set: Partial<Pick<WorkRow, 'state' | 'criteria' | 'criteria_rev' | 'assignee_id' | 'reviewer_id' | 'accepted_result_id' | 'accepted_note'>>): WorkItem {
  if (expectedRev !== undefined && expectedRev !== w.rev) throw new SquareError('CONFLICT', 'It changed since you read it: read it again.');
  const cols = Object.keys(set);
  const iso = new Date(sq.now()).toISOString();
  const changed = sq.db
    .prepare(`UPDATE work_items SET ${cols.map((c) => `${c} = ?`).join(', ')}, rev = rev + 1, updated_at = ? WHERE id = ? AND rev = ?`)
    .run(...cols.map((c) => (set as Record<string, unknown>)[c] ?? null), iso, w.id, w.rev).changes;
  if (changed !== 1) {
    // Recorded as intended, not done (QC19-19): history says so.
    sq.logAfterRestrictive({ type: 'work.transition_aborted', actor: 'system', chain: ['system'], subject: w.id, payload: { rev: w.rev } });
    throw new SquareError('CONFLICT', 'It changed meanwhile: read it again.');
  }
  return getWork(sq, w.id)!;
}

/** Checked before anything is recorded (QC19-19): a stale revision is refused, not logged as done. */
function expectRev(w: WorkItem, expectedRev: number | undefined): void {
  if (expectedRev !== undefined && expectedRev !== w.rev) throw new SquareError('CONFLICT', 'It changed since you read it: read it again.');
}

const Change = z.object({
  expected_rev: z.number().int().positive(),
  title: z.string().trim().min(1).max(200).optional(),
  criteria: CriteriaInput.optional(),
  assignee_id: PRN.nullable().optional(),
  reviewer_id: PRN.nullable().optional(),
});

/**
 * The owner changes the criteria (a new revision: every review against the old one is superseded, AC-06) or who
 * works on or reviews it. Not once accepted: reopen first.
 */
export function changeWork(sq: Square, owner: Principal, id: string, raw: unknown): WorkItem {
  if (!isHuman(owner)) throw new SquareError('FORBIDDEN', 'Only the owner changes a work item.');
  const w = workFor(sq, owner, id);
  const b = parse(Change, raw);
  expectRev(w, b.expected_rev);
  if (w.state === 'accepted' || w.state === 'canceled') throw new SquareError('CONFLICT', `It is ${w.state}: reopen it first.`);
  const set: Parameters<typeof transition>[3] = {};
  if (b.criteria) {
    noSecrets(...b.criteria);
    set.criteria = JSON.stringify(criteriaOf(b.criteria));
    set.criteria_rev = w.criteria_rev + 1;
  }
  if (b.assignee_id !== undefined) set.assignee_id = agentOrNull(sq, b.assignee_id, 'assignee');
  if (b.reviewer_id !== undefined) set.reviewer_id = agentOrNull(sq, b.reviewer_id, 'reviewer');
  const assignee = set.assignee_id !== undefined ? set.assignee_id : w.assignee_id;
  const reviewer = set.reviewer_id !== undefined ? set.reviewer_id : w.reviewer_id;
  if (assignee && reviewer && assignee === reviewer) throw new SquareError('INVALID_REQUEST', 'The reviewer must be someone other than the assignee.');
  if (b.title) {
    noSecrets(b.title);
    (set as Record<string, unknown>).title = b.title;
  }
  // New criteria: what was reviewed against the old ones no longer counts, and the results go back for review.
  if (set.criteria_rev) set.state = w.state === 'draft' || w.state === 'ready' || w.state === 'working' ? w.state : 'submitted';
  if (w.state === 'draft' && assignee) set.state = 'ready';
  const event = { type: 'work.changed', actor: owner.id, chain: [owner.id], subject: w.id, payload: { criteria_rev: set.criteria_rev ?? w.criteria_rev, criteria: set.criteria ? JSON.parse(set.criteria) : undefined, assignee, reviewer } };
  // Giving someone a part (a new assignee or reviewer) is admitted first, within the custody bound (QC21-1); anything
  // else (taking a part away, new criteria, a title) only narrows or reframes: applied first, recorded after (QC21-2).
  const grants = (!!assignee && assignee !== w.assignee_id) || (!!reviewer && reviewer !== w.reviewer_id);
  if (grants) {
    sq.assertMayExpand();
    sq.log(event);
  }
  // The change and everything it implies commit together (QC22-2): a crash can't leave a reassignment with its old
  // controller's token still good.
  const out = sq.db.transaction(() => {
  const out = transition(sq, w, b.expected_rev, set);
  // Whoever lost their part loses any Workbench control on this item, for good: tokens move on (QC21-3).
  const lost = [w.assignee_id, w.reviewer_id].filter((x): x is string => !!x && x !== out.assignee_id && x !== out.reviewer_id && x !== out.created_by);
  for (const id of lost) {
    sq.db.prepare("UPDATE workbench_sessions SET controller_id = NULL, fencing = fencing + 1, updated_at = ? WHERE work_id = ? AND controller_id = ? AND state = 'open'").run(new Date(sq.now()).toISOString(), w.id, id);
    // And what it was told about the item but hasn't read yet is dropped (QC21-5), proposals on its artifacts
    // included (QC22-3).
    sq.db.prepare("UPDATE notices SET read_at = ? WHERE principal_id = ? AND subject = ? AND read_at IS NULL").run(new Date(sq.now()).toISOString(), id, w.id);
    sq.db
      .prepare("UPDATE notices SET read_at = ? WHERE principal_id = ? AND read_at IS NULL AND kind = 'proposal.waiting' AND subject IN (SELECT p.id FROM proposals p JOIN artifacts a ON a.id = p.target_id WHERE p.target_kind = 'artifact' AND a.work_id = ?)")
      .run(new Date(sq.now()).toISOString(), id, w.id);
  }
  if (set.criteria_rev) {
    // Each revision's criteria are kept as they were (QC19-18): old reviews are read against their own.
    sq.db.prepare('INSERT OR IGNORE INTO work_criteria (work_id, rev, criteria, created_at) VALUES (?, ?, ?, ?)').run(w.id, set.criteria_rev, set.criteria!, new Date(sq.now()).toISOString());
  }
  // New criteria, or a new reviewer: what was reviewed before no longer counts (AC-06, QC19-5).
  const reviewerChanged = set.reviewer_id !== undefined && set.reviewer_id !== w.reviewer_id;
  if (set.criteria_rev || reviewerChanged) {
    const n = sq.db.prepare('UPDATE work_reviews SET superseded_at = ? WHERE work_id = ? AND superseded_at IS NULL').run(new Date(sq.now()).toISOString(), w.id).changes;
    if (n && out.reviewer_id) notify(sq, out.reviewer_id, set.criteria_rev ? 'work.criteria_changed' : 'work.review_assigned', w.id, set.criteria_rev ? `The criteria of "${out.title}" changed: review again.` : `Review "${out.title}".`);
  }
  if (set.assignee_id && set.assignee_id !== w.assignee_id) notify(sq, set.assignee_id, 'work.assigned', w.id, `You were assigned "${out.title}".`);
  if (set.reviewer_id && set.reviewer_id !== w.reviewer_id) notify(sq, set.reviewer_id, 'work.review_assigned', w.id, `You will review "${out.title}".`);
  return out;
  })();
  if (!grants) sq.logAfterRestrictive(event);
  return out;
}

/** The assignee starts (or resumes after changes were requested). */
export function startWork(sq: Square, agent: Principal, id: string, expectedRev?: number): WorkItem {
  const w = workFor(sq, agent, id);
  sq.assertNotPaused(agent);
  if (w.assignee_id !== agent.id) throw new SquareError('FORBIDDEN', 'Only its assignee starts it.');
  if (!['ready', 'changes_requested', 'working'].includes(w.state)) throw new SquareError('CONFLICT', `It is ${w.state}.`);
  if (w.state === 'working') return w;
  expectRev(w, expectedRev);
  sq.log({ type: 'work.started', actor: agent.id, chain: sq.chainFor(agent), subject: w.id, payload: {} });
  return transition(sq, w, expectedRev, { state: 'working' });
}

const Submit = z.object({
  artifacts: z.array(z.object({ artifact_id: z.string(), version_id: z.string() })).max(50),
  summary: z.string().trim().min(1).max(10_000),
  limitations: z.array(z.string().trim().min(1).max(1000)).max(30).default([]),
  criteria_rev: z.number().int().positive(),
  idempotency_key: z.string().min(1).max(100).optional(),
});

export function getResult(sq: Square, id: string): Result | null {
  if (typeof id !== 'string' || !/^res_[0-9a-z]{26}$/.test(id)) return null;
  const r = sq.db.prepare('SELECT * FROM work_results WHERE id = ?').get(id) as (Omit<Result, 'artifacts' | 'limitations'> & { artifacts: string; limitations: string }) | undefined;
  if (!r) return null;
  // Its idempotency key (a hash) is never part of a view (QC19-6).
  const { idempotency_key: _key, ...rest } = r as typeof r & { idempotency_key?: unknown };
  return { ...rest, artifacts: JSON.parse(r.artifacts) as ArtifactRef[], limitations: JSON.parse(r.limitations) as string[] };
}

/**
 * The assignee submits a result: the exact artifact versions (by id and hash), against the criteria revision it was
 * made for. Immutable; a retry with the same idempotency key returns the same result. After acceptance a result is
 * kept but changes nothing (AC-05).
 */
export function submitResult(sq: Square, agent: Principal, id: string, raw: unknown): { result: Result; work: WorkItem; duplicate: boolean } {
  const w = workFor(sq, agent, id);
  sq.assertNotPaused(agent);
  if (w.assignee_id !== agent.id) throw new SquareError('FORBIDDEN', 'Only its assignee submits results.');
  const b = parse(Submit, raw);
  noSecrets(b.summary, ...b.limitations);
  const digestInput = { artifacts: b.artifacts, summary: b.summary, limitations: b.limitations, criteria_rev: b.criteria_rev };
  const digest = createHash('sha256').update(canonicalJson(digestInput)).digest('hex');
  // Kept only as a hash (QC19-6): a key is the agent's, never shown or exported as it was sent.
  const idem = b.idempotency_key ? createHash('sha256').update(b.idempotency_key).digest('hex') : null;
  if (idem) {
    const have = sq.db.prepare('SELECT id, digest FROM work_results WHERE work_id = ? AND author_id = ? AND idempotency_key = ?').get(w.id, agent.id, idem) as { id: string; digest: string } | undefined;
    if (have) {
      if (have.digest !== digest) throw new SquareError('CONFLICT', 'That idempotency key was used for a different result.');
      return { result: getResult(sq, have.id)!, work: getWork(sq, w.id)!, duplicate: true };
    }
  }
  if (b.criteria_rev !== w.criteria_rev) throw new SquareError('CONFLICT', `The criteria are at revision ${w.criteria_rev} now: read them again.`);
  const refs: ArtifactRef[] = b.artifacts.map((a) => {
    const v = getVersion(sq, a.version_id);
    const art = v ? artifactOf(sq, v.artifact_id) : null;
    if (!v || !art || art.id !== a.artifact_id || art.work_id !== w.id || v.proposed) throw new SquareError('INVALID_REQUEST', 'A result names versions of this work item’s own artifacts.');
    return { artifact_id: art.id, version_id: v.id, sha256: v.sha256 };
  });
  const rid = newId('result');
  const iso = new Date(sq.now()).toISOString();
  sq.log({ type: 'work.result_submitted', actor: agent.id, chain: sq.chainFor(agent), subject: w.id, payload: { result: rid, artifacts: refs, criteria_rev: w.criteria_rev, digest } });
  const late = w.state === 'accepted' || w.state === 'canceled';
  sq.db
    .transaction(() => {
      const seq = ((sq.db.prepare('SELECT MAX(seq) AS s FROM work_results WHERE work_id = ?').get(w.id) as { s: number | null }).s ?? 0) + 1;
      sq.db
        .prepare('INSERT INTO work_results (id, work_id, seq, author_id, criteria_rev, artifacts, summary, limitations, idempotency_key, digest, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(rid, w.id, seq, agent.id, w.criteria_rev, JSON.stringify(refs), b.summary, JSON.stringify(b.limitations), idem, digest, iso);
      if (!late) sq.db.prepare('UPDATE work_items SET state = ?, rev = rev + 1, updated_at = ? WHERE id = ?').run(w.reviewer_id ? 'under_review' : 'submitted', iso, w.id);
    })
    .immediate();
  if (!late && w.reviewer_id) notify(sq, w.reviewer_id, 'work.result_to_review', w.id, `A result of "${w.title}" is ready for your review.`);
  return { result: getResult(sq, rid)!, work: getWork(sq, w.id)!, duplicate: false };
}

const ReviewInput = z.object({
  result_id: z.string(),
  criteria_rev: z.number().int().positive(),
  findings: z.array(z.object({ criterion_id: z.string().max(10), status: z.enum(['passed', 'failed', 'not_checked', 'unavailable']), evidence_refs: z.array(z.string().max(100)).max(20).default([]), explanation: z.string().trim().max(5000).default('') })).max(30),
  limitations: z.array(z.string().trim().min(1).max(1000)).max(30).default([]),
});

/**
 * The reviewer reviews a result, against the criteria revision now in force, one finding per criterion. Independent:
 * never the result's author, and only after reading every artifact version it names (the reviewer inspects the
 * bytes, not the builder's summary). A failed criterion requests changes; a criterion not checked or unavailable
 * leaves the review incomplete. No later review outvotes a failure: each stands as written.
 */
export function submitReview(sq: Square, agent: Principal, id: string, raw: unknown): { review: Review; work: WorkItem } {
  const w = workFor(sq, agent, id);
  sq.assertNotPaused(agent);
  if (w.reviewer_id !== agent.id) throw new SquareError('FORBIDDEN', 'Only its reviewer reviews it.');
  const b = parse(ReviewInput, raw);
  const r = getResult(sq, b.result_id);
  if (!r || r.work_id !== w.id) throw new SquareError('NOT_FOUND', 'No such result.');
  if (r.author_id === agent.id) throw new SquareError('FORBIDDEN', 'A result is reviewed by someone other than its author.');
  if (b.criteria_rev !== w.criteria_rev || r.criteria_rev !== w.criteria_rev) throw new SquareError('CONFLICT', `The criteria are at revision ${w.criteria_rev}: that result or review is for another one.`);
  const unread = r.artifacts.filter((a) => !hasRead(sq, agent.id, a.version_id));
  if (unread.length) throw new SquareError('CONFLICT', `Read every artifact version first (square_artifact_get): ${unread.length} not read yet.`);
  const ids = new Set(w.criteria.map((c) => c.id));
  const byId = new Map(b.findings.map((f) => [f.criterion_id, f]));
  if (b.findings.some((f) => !ids.has(f.criterion_id)) || byId.size !== b.findings.length) throw new SquareError('INVALID_REQUEST', 'One finding per criterion, by its id.');
  const findings: Finding[] = w.criteria.map((c) => byId.get(c.id) ?? { criterion_id: c.id, status: 'not_checked', evidence_refs: [], explanation: 'Not addressed by the review.' });
  noSecrets(...findings.map((f) => f.explanation), ...findings.flatMap((f) => f.evidence_refs), ...b.limitations);
  // A review is bounded as a whole (QC20-9): every view of the item carries it.
  if (JSON.stringify({ findings, limitations: b.limitations }).length > 32_000) throw new SquareError('PAYLOAD_TOO_LARGE', 'A review is at most 32 KB of findings and limitations.');
  const verdict: Review['verdict'] = findings.some((f) => f.status === 'failed') ? 'changes_requested' : findings.every((f) => f.status === 'passed') ? 'passed' : 'incomplete';
  const rvid = newId('review');
  const iso = new Date(sq.now()).toISOString();
  sq.log({ type: 'work.reviewed', actor: agent.id, chain: sq.chainFor(agent), subject: w.id, payload: { review: rvid, result: r.id, criteria_rev: w.criteria_rev, verdict, findings: findings.map((f) => ({ criterion_id: f.criterion_id, status: f.status })) } });
  sq.db
    .transaction(() => {
      sq.db.prepare('INSERT INTO work_reviews (id, work_id, result_id, reviewer_id, criteria_rev, findings, limitations, verdict, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(rvid, w.id, r.id, agent.id, w.criteria_rev, JSON.stringify(findings), JSON.stringify(b.limitations), verdict, iso);
      if (w.state === 'under_review' || w.state === 'submitted') sq.db.prepare('UPDATE work_items SET state = ?, rev = rev + 1, updated_at = ? WHERE id = ?').run(verdict === 'changes_requested' ? 'changes_requested' : 'under_review', iso, w.id);
    })
    .immediate();
  if (w.assignee_id && verdict === 'changes_requested') notify(sq, w.assignee_id, 'work.changes_requested', w.id, `Changes were requested on "${w.title}".`);
  return { review: getReview(sq, rvid)!, work: getWork(sq, w.id)! };
}

export function getReview(sq: Square, id: string): Review | null {
  const r = sq.db.prepare('SELECT * FROM work_reviews WHERE id = ?').get(id) as (Omit<Review, 'findings' | 'limitations'> & { findings: string; limitations: string }) | undefined;
  return r ? { ...r, findings: JSON.parse(r.findings) as Finding[], limitations: JSON.parse(r.limitations) as string[] } : null;
}

const Accept = z.object({ result_id: z.string(), expected_rev: z.number().int().positive(), without_review: z.string().trim().min(1).max(500).optional() });

/**
 * The owner accepts a result: one reviewed by its independent reviewer, passing every criterion of the revision in
 * force, not superseded (AC-06); or, saying why, without such a review (recorded as such). By expected revision, so a
 * racing result can't be accepted unseen, and an accepted result is never replaced by a later one (AC-05).
 */
export function acceptResult(sq: Square, owner: Principal, id: string, raw: unknown): WorkItem {
  if (!isHuman(owner)) throw new SquareError('FORBIDDEN', 'Only the owner accepts results.');
  const w = workFor(sq, owner, id);
  const b = parse(Accept, raw);
  expectRev(w, b.expected_rev);
  if (b.without_review) noSecrets(b.without_review);
  const r = getResult(sq, b.result_id);
  if (!r || r.work_id !== w.id) throw new SquareError('NOT_FOUND', 'No such result.');
  if (w.state === 'accepted' || w.state === 'canceled') throw new SquareError('CONFLICT', `It is already ${w.state}.`);
  if (r.criteria_rev !== w.criteria_rev) throw new SquareError('CONFLICT', 'That result was made for earlier criteria.');
  const passing = sq.db.prepare("SELECT id FROM work_reviews WHERE result_id = ? AND criteria_rev = ? AND verdict = 'passed' AND superseded_at IS NULL AND reviewer_id != ? AND reviewer_id = ? ORDER BY created_at DESC LIMIT 1").get(r.id, w.criteria_rev, r.author_id, w.reviewer_id ?? '') as { id: string } | undefined;
  const failing = sq.db.prepare("SELECT id FROM work_reviews WHERE result_id = ? AND criteria_rev = ? AND verdict = 'changes_requested' AND superseded_at IS NULL").get(r.id, w.criteria_rev) as { id: string } | undefined;
  if (!b.without_review) {
    if (failing) throw new SquareError('CONFLICT', 'Its review found a failed criterion: a passing review elsewhere doesn’t outvote it.');
    if (!passing) throw new SquareError('CONFLICT', 'It hasn’t passed an independent review against the current criteria.');
  }
  sq.assertMayExpand();
  sq.log({ type: 'work.accepted', actor: owner.id, chain: [owner.id], subject: w.id, payload: { result: r.id, review: passing?.id ?? null, without_review: b.without_review ?? null, criteria_rev: w.criteria_rev } });
  const out = transition(sq, w, b.expected_rev, { state: 'accepted', accepted_result_id: r.id, accepted_note: b.without_review ? `Accepted without a passing review: ${b.without_review}` : null });
  if (w.assignee_id) notify(sq, w.assignee_id, 'work.accepted', w.id, `Your result for "${w.title}" was accepted.`);
  return out;
}

/** Cancel (restrictive, at once) or reopen (accepted or canceled back to work: the accepted result stays recorded). */
export function setWorkState(sq: Square, owner: Principal, id: string, to: 'canceled' | 'reopen', expectedRev: number): WorkItem {
  if (!isHuman(owner)) throw new SquareError('FORBIDDEN', 'Only the owner does that.');
  const w = workFor(sq, owner, id);
  if (to === 'canceled') {
    if (w.state === 'canceled') return w;
    const out = transition(sq, w, expectedRev, { state: 'canceled' });
    sq.db.prepare("UPDATE workbench_sessions SET state = 'closed', updated_at = ? WHERE work_id = ? AND state = 'open'").run(new Date(sq.now()).toISOString(), w.id);
    sq.logAfterRestrictive({ type: 'work.canceled', actor: owner.id, chain: [owner.id], subject: w.id, payload: {} });
    return out;
  }
  if (w.state !== 'accepted' && w.state !== 'canceled') throw new SquareError('CONFLICT', `It is ${w.state}.`);
  expectRev(w, expectedRev);
  sq.log({ type: 'work.reopened', actor: owner.id, chain: [owner.id], subject: w.id, payload: { was: w.state, accepted_result: w.accepted_result_id } });
  return transition(sq, w, expectedRev, { state: w.assignee_id ? 'ready' : 'draft' });
}

// Notices: what an agent is told about its work and its proposals (square_notices).

export function notify(sq: Square, principalId: string, kind: string, subject: string, text: string): void {
  sq.db.prepare('INSERT INTO notices (id, principal_id, kind, subject, text, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(newId('notice'), principalId, kind, subject, text, new Date(sq.now()).toISOString());
}

type NoticeRow = { id: string; kind: string; subject: string; text: string; created_at: string };

/**
 * The notices given now, oldest first, and marked read: only those given (broad QC5-4). One hidden for a while (its work
 * held by the owner's mediation, or its channel refused) stays unread and comes once it may be read; one withdrawn for
 * good (its work or schedule gone, or the agent no longer taking part) is marked read with them, never given. Visibility
 * is applied before the limit, page by page, as visibleNoticeIds does: hidden ones never crowd out readable ones.
 */
export function takeNotices(sq: Square, p: Principal, limit = 50): NoticeRow[] {
  const page = sq.db.prepare('SELECT id, kind, subject, text, created_at FROM notices WHERE principal_id = ? AND read_at IS NULL ORDER BY created_at, id LIMIT ? OFFSET ?');
  const PAGE = 200;
  const shown: NoticeRow[] = [];
  const gone: string[] = [];
  for (let offset = 0; shown.length < limit; offset += PAGE) {
    const rows = page.all(p.id, PAGE, offset) as NoticeRow[];
    for (const r of rows) {
      if (shown.length >= limit) break;
      const fate = noticeFate(sq, p, r);
      if (fate === 'show') shown.push(r);
      else if (fate === 'gone') gone.push(r.id);
    }
    if (rows.length < PAGE) break;
  }
  // Room for the answer before anything is marked read (QC65-5): with none, they stay unread for the next call.
  if (!reserveAnswer(mcpAnswerBytes({ notices: shown }))) throw new SquareError('RATE_LIMITED', 'Too many answers being sent: try again in a moment.', { retryAfterSec: 2 });
  const iso = new Date(sq.now()).toISOString();
  const mark = sq.db.prepare('UPDATE notices SET read_at = ? WHERE id = ? AND read_at IS NULL');
  sq.db.transaction(() => {
    for (const r of shown) mark.run(iso, r.id);
    for (const id of gone) mark.run(iso, id);
  })();
  return shown;
}

/**
 * Whether a notice is given now ('show'), later ('wait': its channel is held or refused for now, broad QC5-4) or never
 * ('gone'). A notice about a work item is given only to someone still taking part in it (QC21-5), and so is one about a
 * proposal waiting on one of its artifacts (QC22-3). A proposal's decision goes to its author; one an agent made (the
 * assignee, whose reason it may carry) only while the work between them is open (broad QC5-2).
 */
function noticeFate(sq: Square, p: Principal, r: { kind: string; subject: string }): 'show' | 'wait' | 'gone' {
  const inWork = (workId: string | null | undefined): 'show' | 'wait' | 'gone' => {
    const w = workId ? getWork(sq, workId) : null;
    if (!w) return 'gone';
    if (isHuman(p)) return 'show';
    if (w.created_by !== p.id && w.assignee_id !== p.id && w.reviewer_id !== p.id) return 'gone';
    return peerChannel(sq, w) === null ? 'show' : 'wait';
  };
  if (r.kind === 'proposal.waiting') {
    const at = sq.db.prepare("SELECT a.work_id FROM proposals p JOIN artifacts a ON a.id = p.target_id WHERE p.id = ? AND p.target_kind = 'artifact'").get(r.subject) as { work_id: string } | undefined;
    return inWork(at?.work_id);
  }
  if (r.kind === 'proposal.accepted' || r.kind === 'proposal.rejected' || r.kind === 'proposal.superseded') {
    const d = sq.db.prepare("SELECT p.decided_by, a.work_id FROM proposals p JOIN artifacts a ON a.id = p.target_id WHERE p.id = ? AND p.target_kind = 'artifact'").get(r.subject) as { decided_by: string | null; work_id: string } | undefined;
    // A message's proposal, or one the owner decided: the owner's word, given as before.
    const decider = d?.decided_by ? getPrincipal(sq.db, d.decided_by) : null;
    if (!d || !decider || isHuman(decider)) return 'show';
    return inWork(d.work_id);
  }
  // A schedule's instruction only while that schedule is there and still for this agent (broad QC2-3): one deleted, or
  // moved to another agent, is withdrawn.
  if (r.kind === 'schedule.fired') return sq.db.prepare('SELECT 1 FROM schedules WHERE id = ? AND principal_id = ?').get(r.subject, p.id) ? 'show' : 'gone';
  if (!r.kind.startsWith('work.')) return 'show';
  return inWork(r.subject);
}

const noticeVisible = (sq: Square, p: Principal, r: { kind: string; subject: string }): boolean => noticeFate(sq, p, r) === 'show';

/** Whether square_notices would give the agent anything now, changing nothing (a wake-up's test, QC26-5). */
export function hasVisibleNotice(sq: Square, p: Principal): boolean {
  return visibleNoticeIds(sq, p, 1).length > 0;
}

/**
 * The unread notices square_notices would give the agent now (ids), changing nothing (QC27-2). Visibility is applied
 * before the limit (QC28-4): page by page, so notices it may no longer see never hide one it may. `only` and
 * `unseenBy` narrow it as readableWaiting's do (QC30-2, QC30-4).
 */
export function visibleNoticeIds(sq: Square, p: Principal, limit = 200, opts: { only?: string[]; unseenBy?: string } = {}): string[] {
  const only = opts.only;
  if (only && only.length === 0) return [];
  const narrow =
    (only ? ` AND id IN (${only.map(() => '?').join(',')})` : '') +
    (opts.unseenBy ? " AND NOT EXISTS (SELECT 1 FROM wake_seen w WHERE w.subscription_id = ? AND w.item = 'n:' || notices.id)" : '');
  const page = sq.db.prepare(`SELECT id, kind, subject FROM notices WHERE principal_id = ? AND read_at IS NULL${narrow} ORDER BY created_at, id LIMIT ? OFFSET ?`);
  const PAGE = 200;
  const out: string[] = [];
  for (let offset = 0; out.length < limit; offset += PAGE) {
    const rows = page.all(p.id, ...(only ?? []), ...(opts.unseenBy ? [opts.unseenBy] : []), PAGE, offset) as { id: string; kind: string; subject: string }[];
    for (const r of rows) {
      if (!noticeVisible(sq, p, r)) continue;
      out.push(r.id);
      if (out.length >= limit) break;
    }
    if (rows.length < PAGE) break;
  }
  return out;
}

// Views and the export

export function workView(sq: Square, viewer: Principal, w: WorkItem, opts: { all?: boolean } = {}) {
  // Bounded (QC20-9): the newest results and reviews, with how many there are in all (the export has every one).
  const results = (sq.db.prepare('SELECT id FROM (SELECT id, seq FROM work_results WHERE work_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq').all(w.id, opts.all ? 1_000_000 : 30) as { id: string }[]).map((x) => getResult(sq, x.id)!);
  const reviews = (sq.db.prepare('SELECT id FROM (SELECT id, created_at FROM work_reviews WHERE work_id = ? ORDER BY created_at DESC LIMIT ?) ORDER BY created_at').all(w.id, opts.all ? 1_000_000 : 60) as { id: string }[]).map((x) => getReview(sq, x.id)!);
  const totals = {
    results: (sq.db.prepare('SELECT COUNT(*) AS n FROM work_results WHERE work_id = ?').get(w.id) as { n: number }).n,
    reviews: (sq.db.prepare('SELECT COUNT(*) AS n FROM work_reviews WHERE work_id = ?').get(w.id) as { n: number }).n,
  };
  const name = (id: string | null) => (id ? (getPrincipal(sq.db, id)?.name ?? '(removed)') : null);
  return {
    ...w,
    assignee_name: name(w.assignee_id),
    reviewer_name: name(w.reviewer_id),
    created_by_name: name(w.created_by),
    artifacts: listArtifacts(sq, w.id, opts.all ? undefined : 30),
    totals,
    results,
    reviews,
    // Every revision's criteria as they were: a result or review is read against its own (QC19-18).
    criteria_history: Object.fromEntries((sq.db.prepare('SELECT rev, criteria FROM work_criteria WHERE work_id = ? ORDER BY rev').all(w.id) as { rev: number; criteria: string }[]).map((x) => [x.rev, JSON.parse(x.criteria) as Criterion[]])),
    you: isHuman(viewer) ? 'owner' : w.assignee_id === viewer.id ? 'assignee' : w.reviewer_id === viewer.id ? 'reviewer' : 'creator',
  };
}

/**
 * The readable export (AC-01): the item, every result, artifact version (metadata and hash; text content inline),
 * review, proposal and Workbench event, and its history events. No credential is ever part of any of these.
 */
/** The most one work item's export may hold in memory (QC65-8): well inside the server's 300 MB. */
const WORK_EXPORT_MAX = 64 * 1024 * 1024;

export function exportWork(sq: Square, owner: Principal, id: string) {
  if (!isHuman(owner)) throw new SquareError('FORBIDDEN', 'Only the owner exports.');
  const w = workFor(sq, owner, id);
  // Every section bounded before any is read (QC66-4: reviews, results, criteria, artifact notes and proposals too, not
  // only contents and Workbench details), from their stored sizes: past WORK_EXPORT_MAX, the full export has it.
  const one = (sql: string) => (sq.db.prepare(sql).get(w.id) as { n: number | null }).n ?? 0;
  const stored =
    one("SELECT SUM(length(findings) + length(COALESCE(limitations, ''))) AS n FROM work_reviews WHERE work_id = ?") +
    one("SELECT SUM(length(COALESCE(summary, '')) + length(COALESCE(limitations, '')) + length(COALESCE(artifacts, ''))) AS n FROM work_results WHERE work_id = ?") +
    one('SELECT SUM(length(criteria)) AS n FROM work_criteria WHERE work_id = ?') +
    one("SELECT SUM(length(COALESCE(v.note, '')) + 200) AS n FROM artifact_versions v JOIN artifacts a ON a.id = v.artifact_id WHERE a.work_id = ?") +
    one("SELECT SUM(length(COALESCE(p.body, '')) + length(COALESCE(p.note, ''))) AS n FROM proposals p JOIN artifacts a ON a.id = p.target_id AND p.target_kind = 'artifact' WHERE a.work_id = ?");
  if (stored > WORK_EXPORT_MAX) throw new SquareError('PAYLOAD_TOO_LARGE', 'This work item is too large to export on its own: use Backup → Export, which includes it.');
  const view = workView(sq, owner, w, { all: true });
  const artifactIds = view.artifacts.map((a) => a.id);
  const proposals = artifactIds.length ? (sq.db.prepare(`SELECT * FROM proposals WHERE target_kind = 'artifact' AND target_id IN (${artifactIds.map(() => '?').join(',')}) ORDER BY created_at`).all(...artifactIds) as { id: string }[]) : [];
  const sessions = sq.db.prepare('SELECT * FROM workbench_sessions WHERE work_id = ? ORDER BY created_at').all(w.id) as { id: string }[];
  // Built whole in memory, so bounded before anything is read (QC65-8): the versions' bytes as they'll be written (base64
  // at most 4/3) and the Workbench events, against WORK_EXPORT_MAX. Past it, the full Square export (which streams) has it.
  const versionTotal = view.artifacts.reduce((n, a) => n + a.versions.reduce((m, v) => m + v.size, 0), 0);
  const eventBytes = sessions.length ? (sq.db.prepare(`SELECT COALESCE(SUM(length(detail)), 0) AS n FROM workbench_events WHERE session_id IN (${sessions.map(() => '?').join(',')})`).get(...sessions.map((x) => x.id)) as { n: number }).n : 0;
  const tooLarge = () => new SquareError('PAYLOAD_TOO_LARGE', 'This work item is too large to export on its own: use Backup → Export, which includes it.');
  const measured = stored + Math.ceil(versionTotal / 3) * 4 + eventBytes;
  if (measured > WORK_EXPORT_MAX) throw tooLarge();
  const events = sessions.flatMap((s) => sq.db.prepare('SELECT * FROM workbench_events WHERE session_id = ? ORDER BY seq').all(s.id) as unknown[]);
  // Every version's bytes, checked against its hash (QC19-15): text inline, files as base64; a missing or changed one
  // is named as such, never silently left out.
  const content = view.artifacts.flatMap((a) =>
    a.versions.map((v) => {
      try {
        const bytes = versionBytes(sq, v);
        // Text inline only if it is exactly UTF-8; otherwise the exact bytes (QC20-15).
        let utf8 = v.media_type.startsWith('text/') || v.media_type === 'application/json';
        if (utf8) {
          try {
            new TextDecoder('utf-8', { fatal: true }).decode(bytes);
          } catch {
            utf8 = false;
          }
        }
        // Bytes holding a credential are left out, named as such with their hash (QC55-1), as the full export does.
        if (findSecrets(utf8 ? bytes.toString('utf8') : bytes.toString('latin1')).length > 0) return { version_id: v.id, sha256: v.sha256, omitted: 'It contains a password, key or token, so it isn’t exported.' };
        return utf8 ? { version_id: v.id, sha256: v.sha256, text: bytes.toString('utf8') } : { version_id: v.id, sha256: v.sha256, base64: bytes.toString('base64') };
      } catch (e) {
        return { version_id: v.id, sha256: v.sha256, unavailable: (e as Error).message };
      }
    }),
  );
  // History about the item, its artifacts, versions, proposals and sessions: every page of it still retained, within what
  // is left of the bound (QC67-3: an item read often gathers many events of its own, which the sizes above don't see).
  // Cleaned copies are made of it below, so it may take at most half of what is left.
  const subjects = [w.id, ...artifactIds, ...view.artifacts.flatMap((a) => a.versions.map((v) => v.id)), ...proposals.map((p) => p.id), ...sessions.map((s) => s.id)];
  const history: unknown[] = [];
  const historyRoom = Math.floor((WORK_EXPORT_MAX - measured) / 2);
  let historyBytes = 0;
  for (const subject of subjects) {
    let before: number | undefined;
    for (;;) {
      const page = sq.journal.list({ subject, limit: 200, ...(before !== undefined ? { beforeSeq: before } : {}) });
      for (const e of page) historyBytes += Buffer.byteLength(JSON.stringify(e));
      if (historyBytes > historyRoom) throw tooLarge();
      history.push(...page);
      if (page.length < 200) break;
      before = Math.min(...page.map((e) => e.seq));
    }
  }
  history.sort((x, y) => (x as { seq: number }).seq - (y as { seq: number }).seq);
  const oldest = (history[0] as { seq: number } | undefined)?.seq ?? null;
  // Everything else screened by the current detector (QC55-1: saved before it grew, or history), counted.
  const counter = { n: 0 };
  const out = clean({ work: view, proposals, workbench: { sessions, events }, history: history.map((e) => cleanEvent(e, counter)) }, counter) as { work: typeof view; proposals: typeof proposals; workbench: { sessions: typeof sessions; events: typeof events }; history: typeof history };
  sq.log({ type: 'work.exported', actor: owner.id, chain: [owner.id], subject: w.id, payload: { results: view.results.length, reviews: view.reviews.length, versions: content.length, events: history.length, redactions: counter.n } });
  return {
    format: 'tensorsquare-work-export/1',
    exported_at: new Date(sq.now()).toISOString(),
    work: out.work,
    content,
    proposals: out.proposals,
    workbench: out.workbench,
    history: out.history,
    redactions: counter.n,
    // History older than the retention period is condensed into a summary (in TensorBank): said, not hidden.
    history_note: `History is kept ${sq.config.retentionDays} days in full; older events are in their summaries.${oldest !== null ? ` Oldest event here: #${oldest}.` : ''}`,
  };
}
