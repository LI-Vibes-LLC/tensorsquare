import { readFilter, synthesisReadSql } from './agents.js';
import { audit } from './audit.js';
import type { DB } from './db/db.js';
import type { Playbook } from './playbooks.js';
import { currentPrincipal, type Principal } from './principals.js';
import { addEdge, canonicalProject, getRecord, getRecords, insertRecord, markPrivateContext, recordIdsIn, type RecordRow } from './records.js';
import type { EdgeBy } from './relations.js';
import { ID_PATTERN, newId, normalizeQuote, nowIso, sha256hex } from './util.js';
import { ownerAppReadSql } from './memory.js';
import { findSecrets, findSecretsAcross, TooManyToCheck } from './secrets.js';
import { INDEX_TASK, indexWorkIsCurrent, requeueIndex, storeIndex } from './botindex.js';
import { LIBRARIAN_TASK, librarianWorkIsCurrent, storeBrief } from './librarian.js';
import { afterBrief, afterDigest, BRIEF_TASK, DIGEST_TASK, digestBasis, digestSlice, replanDigest, scheduleBriefs } from './digests.js';
import { afterConflicts, conflictCheckDue, CONFLICTS_TASK, scheduleConflictChecks } from './review.js';
import { expireImports, IMPORT_TASK } from './imports.js';
import { afterCommitments, COMMIT_TASK, scheduleCommitments, validateCommitments, type CommitmentItemInput } from './commitments.js';
import { afterPeople, peopleCredential, validatePeople, type PersonInput } from './people.js';
import { afterBriefing, BRIEFING_TASK, requeueBriefing } from './briefings.js';
import { getRoute, mayTake, OWNER_CONTEXT_TASKS, type Route } from './routing.js';
import { EVAL_TASK, EvalError, evaluatedTask, isEvaluable, recordEvalOutput, withdrawCase } from './evals.js';
import { isTrialWork, noteHandout, recordMetric, recordTrialOutput, shownLength, trialBaselineGone, trialOf, withdrawTrialItem } from './lab.js';
import { afterDocPress, DOC_TASK, docRunGone, planDocResult } from './docpress.js';
import { applyDistill, distillCurrent, refreshAllDistills, refreshDistills, VOICE_TASK, VoiceError } from './voice.js';
import { aiPaused } from './settings.js';
import { holdCodeOf } from './db/migrations.js';
import { noteRunActivity, noteRunHandout, runGate } from './runs.js';
import { noteProvided, PROVIDED_LIMITS } from './provided.js';
import { followReplacements } from './workchain.js';
import { afterLearn, LEARN_TASK, learnWithdrawn, validateLessons, type LessonProposal } from './lessons.js';

export interface WorkItemRow {
  id: string;
  task: string;
  status: 'pending' | 'done' | 'cancelled';
  input_record_ids: string;
  is_fixture: 0 | 1;
  result_record_id: string | null;
  rejected_submissions: number;
  params: string | null;
  created_at: string;
  /** The playbook texts (sha256, JSON list, the last few) it was handed out under; null before any. */
  delivered_sha?: string | null;
  /** Set aside by a worker (holdWork) until then; its reason, how many times, and by whom. */
  held_until?: string | null;
  hold_reason?: string | null;
  hold_count?: number;
  held_by?: string | null;
  /** Handed out to this connection, which holds it until lease_until (WORK_LEASE); null when no one does. */
  lease_by?: string | null;
  lease_until?: string | null;
}

/**
 * How long an item handed out stays with the connection it went to. Until then no other connection is handed it (by
 * task or by id) or counts it as waiting, so two workers don't both do, and pay for, the same item. The same connection
 * asking again is handed it again and keeps it for as long again. Setting it aside, or the connection being disabled
 * or removed, ends the hold at once; otherwise it lapses and the item is offered to anyone again. A result is accepted
 * from whoever finishes first, as before: a second one gets `already_completed`, so a result that arrives after its
 * hold lapsed adds nothing twice.
 */
export const WORK_LEASE = { ms: 30 * 60_000 };

/**
 * The one rule, in SQL, for whether an item (a `work_items` row in the query) is free for the connection @lease_me at
 * @lease_now: no one holds it, the hold has lapsed, it is this connection's, or its holder is no longer an active
 * connection. With @lease_me null (no connection: the owner's own counts) every item is.
 */
const LEASE_FREE_SQL = `(@lease_me IS NULL OR work_items.lease_by IS NULL OR work_items.lease_by = @lease_me
  OR work_items.lease_until IS NULL OR work_items.lease_until <= @lease_now
  OR NOT EXISTS (SELECT 1 FROM principals lp WHERE lp.id = work_items.lease_by AND lp.status = 'active' AND lp.removed_at IS NULL))`;

export interface BatchRecord {
  record_id: string;
  title: string;
  type: string;
  source: string;
  project: string | null;
  occurred_at: string | null;
  /** Who wrote it: owner, source, ai, agent or system. */
  origin: string;
  review_state: string;
  body: string;
  truncated: boolean;
}

export interface NextWorkBatch {
  task: string;
  playbook: { task: string; version: number; sha256: string; title: string; models: string[]; effort: string; instructions: string };
  items: { work_id: string; fixture: boolean; params: Record<string, unknown> | null; records: BatchRecord[] }[];
  remaining_after_batch: number;
  /** Why nothing more goes to this connection for now: its scheduled run was stopped, or reached its limit (runs.ts). */
  run_note?: string;
  /** Until when the items are held for this connection (WORK_LEASE); absent when none were handed to a connection. */
  lease_expires_at?: string;
}

export const LIMITS = {
  titleMax: 200,
  summaryMax: 20_000,
  modelMax: 100,
  quotesMax: 20,
  quoteMin: 8,
  quoteMax: 500,
};

// Inline citations look like [rec_<26 chars>].
const CITATION_RE = new RegExp(`\\[(rec_${ID_PATTERN})\\]`, 'g');

/** Each record's fingerprint as work remembers its inputs (title, text, review state, project, type and date). */
export function inputFingerprints(db: DB, recordIds: string[]): Record<string, string> {
  return Object.fromEntries([...getRecords(db, recordIds).values()].map((r) => [r.id, inputFingerprint(r, FP_VERSION)]));
}

export function createWorkItem(db: DB, task: string, recordIds: string[], isFixture = false, params: Record<string, unknown> | null = null): string {
  const id = newId('wrk');
  const now = nowIso();
  // Remember each input as queued (title, text and review standing), so a result built on changed
  // inputs is stale; and which were confirmed, since withdrawing a confirmation is a change too (confirmationWithdrawn).
  const recs = [...getRecords(db, recordIds).values()];
  const inputFp = Object.fromEntries(recs.map((r) => [r.id, inputFingerprint(r, FP_VERSION)]));
  const confirmed = recs.filter((r) => r.review_state === 'confirmed').map((r) => r.id);
  db.prepare('INSERT INTO work_items (id, task, status, input_record_ids, is_fixture, params, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    task,
    'pending',
    JSON.stringify(recordIds),
    isFixture ? 1 : 0,
    JSON.stringify({ ...(params ?? {}), input_fp: inputFp, fp_v: FP_VERSION, confirmed_inputs: confirmed.length ? confirmed : undefined }),
    now,
    now,
  );
  return id;
}

/**
 * An input confirmed when the work was queued that no longer is: what the work may state as settled (a brief or an
 * answer marks only unconfirmed records' claims "(unconfirmed)") no longer holds. Confirming one changes nothing
 * (reviewTrust); withdrawing a confirmation does, as the trigger records_review_changed has it (migration 164).
 */
function confirmationWithdrawn(params: Record<string, unknown>, r: Pick<RecordRow, 'id' | 'review_state'>): boolean {
  const c = params.confirmed_inputs;
  return Array.isArray(c) && c.includes(r.id) && r.review_state !== 'confirmed';
}

/**
 * Version 2 adds the review state, 3 the project and type, 4 the date it happened (given to workers as occurred_at:
 * relative dates are read against it), 5 takes the review state only as standing, disputed or rejected (reviewTrust):
 * confirming a record changes nothing written from it. Older items are compared their own way. Migrations 120 and 160
 * moved stored values that still matched to the new version, so neither change re-queued anything.
 */
const FP_VERSION = 5;

/** The record fields inputFingerprint reads. */
export type FingerprintFields = Pick<RecordRow, 'title' | 'body_sha256' | 'review_state' | 'project' | 'type' | 'source_created_at'>;

/**
 * What a review state says about a record's text: unreviewed, suggested and confirmed records stand (confirming adds
 * trust, not content); a disputed or rejected one doesn't. Results written from a record change only with this, and
 * when a confirmation is withdrawn (confirmationWithdrawn; the trigger records_review_changed, migrations 160 and 164).
 */
export function reviewTrust(state: string): 'standing' | 'disputed' | 'rejected' {
  return state === 'disputed' || state === 'rejected' ? state : 'standing';
}

/** What a model is given of an input that shapes its result: title, text, review standing, project, type and date. */
function inputFingerprint(r: FingerprintFields, version: number): string {
  if (version >= 5) return sha256hex(JSON.stringify([r.title, r.body_sha256, reviewTrust(r.review_state), r.project, r.type, r.source_created_at ?? null]));
  if (version >= 4) return sha256hex(JSON.stringify([r.title, r.body_sha256, r.review_state, r.project, r.type, r.source_created_at ?? null]));
  if (version >= 3) return sha256hex(JSON.stringify([r.title, r.body_sha256, r.review_state, r.project, r.type]));
  return version >= 2 ? sha256hex(`${r.title}\n${r.body_sha256}\n${r.review_state}`) : sha256hex(`${r.title}\n${r.body_sha256}`);
}

/** What is fingerprinted of an input as queued (digests use it as their basis too). */
export function recordFingerprint(r: FingerprintFields): string {
  return inputFingerprint(r, FP_VERSION);
}

/** A stored fingerprint as the version before (4) would have taken it, for moving stored values on (migration 160). */
export function fingerprintV4(r: FingerprintFields): string {
  return inputFingerprint(r, 4);
}

/**
 * Work queued with a record as input sees it as changed, though none of its fingerprinted fields did (a Calendar event
 * cancelled or reinstated behind the owner's edit: calendar.ts): its queued fingerprint is set to one no record has, so
 * a result is accepted stale, and a scheduled synthesis is withdrawn and planned afresh. A digest part (judged by its
 * slice) is withdrawn. A briefing that has the record only as context (params.deps: a due commitment's source or reading,
 * a watch hit) gets the same in its deps_fp, so it is out of date (briefingContextChanged) and replaced, never accepted.
 */
export function markQueuedInputChanged(db: DB, recordId: string): void {
  const rows = db
    .prepare(
      `SELECT id, task, input_record_ids, params FROM work_items WHERE status = 'pending' AND (EXISTS (SELECT 1 FROM json_each(work_items.input_record_ids) WHERE value = ?)
         OR (json_valid(params) AND EXISTS (SELECT 1 FROM json_each(work_items.params, '$.deps') WHERE value = ?)))`,
    )
    .all(recordId, recordId) as { id: string; task: string; input_record_ids: string; params: string | null }[];
  const cancel = db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'input_changed', updated_at = ? WHERE id = ? AND status = 'pending'");
  for (const r of rows) {
    let p: Record<string, unknown>;
    try {
      p = r.params ? (JSON.parse(r.params) as Record<string, unknown>) : {};
    } catch {
      p = {};
    }
    if ((JSON.parse(r.input_record_ids) as string[]).includes(recordId)) {
      if (p.mode === 'part') {
        cancel.run(nowIso(), r.id);
        continue;
      }
      p.input_fp = { ...((p.input_fp ?? {}) as Record<string, string>), [recordId]: 'changed' };
      if (p.input_sha && typeof p.input_sha === 'object') p.input_sha = { ...(p.input_sha as Record<string, string>), [recordId]: 'changed' };
    }
    if (r.task === BRIEFING_TASK && Array.isArray(p.deps) && (p.deps as unknown[]).includes(recordId)) {
      // Queued before its context was fingerprinted: withdrawn (the schedule queues briefings afresh).
      if (!p.deps_fp || typeof p.deps_fp !== 'object') {
        cancel.run(nowIso(), r.id);
        continue;
      }
      p.deps_fp = { ...(p.deps_fp as Record<string, string>), [recordId]: 'changed' };
    }
    db.prepare('UPDATE work_items SET params = ? WHERE id = ?').run(JSON.stringify(p), r.id);
  }
}

/**
 * Tasks the schedule queues on its own (digests, briefs, contradiction checks): written from what
 * the owner hasn't rejected, and only from inputs that are all still there. Work whose inputs
 * changed that way is cancelled, not handed out or accepted, and the schedule queues it afresh.
 */
// (Checked at call time: digests.ts and review.ts import this module, so their constants aren't
// set yet while it loads.)
const isSynthesis = (task: string) => task === DIGEST_TASK || task === BRIEF_TASK || task === CONFLICTS_TASK || task === COMMIT_TASK || task === BRIEFING_TASK || task === WATCH_ANSWER;
// Doc Press reads as syntheses do: never a record the owner rejected, nor one built on such a record (QC382-3).
// A learn batch (lessons.ts) too: every corrected record still there and readable, or it is withdrawn (QC394-2).
const readsAsSynthesis = (task: string) => isSynthesis(task) || task === DOC_TASK || task === 'learn';

/**
 * The rule a work item's inputs go by: its task, except a watched question's automatic answer (an 'answer' with
 * params.watch_id), which the schedule queued on its own and so goes by the synthesis rule (never from a rejected
 * record; cancelled when an input is lost or rejected).
 */
const WATCH_ANSWER = 'answer:watch';
function ruleTask(row: { task: string; params: string | null }): string {
  if (row.task !== 'answer' || !row.params) return row.task;
  try {
    return (JSON.parse(row.params) as { watch_id?: unknown }).watch_id ? WATCH_ANSWER : row.task;
  } catch {
    return row.task;
  }
}

/**
 * Inputs an app may receive (bots never get work): not deleted, not from a source apps may not
 * read (Gmail), and not built from one (the lineage rule). Scheduled syntheses also skip rejected
 * records.
 */
function readableInputs(db: DB, ids: string[], task?: string): Map<string, RecordRow> {
  // Scheduled syntheses: also not rejected, and not built on anything rejected (agents.ts).
  const cond = task !== undefined && readsAsSynthesis(task) ? synthesisReadSql('r') : ownerAppReadSql();
  const allowed = new Set(
    (db.prepare(`SELECT r.id FROM records r WHERE r.id IN (SELECT value FROM json_each(?)) AND ${cond.sql}`).all(JSON.stringify(ids), ...cond.args) as { id: string }[]).map((r) => r.id),
  );
  const out = new Map<string, RecordRow>();
  for (const [id, r] of getRecords(db, ids)) {
    if (!allowed.has(id)) continue; // the read rule covers sources apps may not read
    out.set(id, r);
  }
  return out;
}

/** The inputs an app may receive, by id only (no bodies loaded): readableInputs' rule. */
function readableIds(db: DB, ids: string[], task?: string): Set<string> {
  const cond = task !== undefined && readsAsSynthesis(task) ? synthesisReadSql('r') : ownerAppReadSql();
  return new Set((db.prepare(`SELECT r.id FROM records r WHERE r.id IN (SELECT value FROM json_each(?)) AND ${cond.sql}`).all(JSON.stringify(ids), ...cond.args) as { id: string }[]).map((r) => r.id));
}

/**
 * The records handed out with a work item, their bodies cut to maxChars in the query (a batch never
 * holds whole long records); a digest part's record whole, for its slice. In input order.
 */
function boundedInputs(db: DB, ids: string[], allowed: Set<string>, params: Record<string, unknown>, maxChars: number): { r: RecordRow; length: number }[] {
  const cols = (db.prepare("SELECT name FROM pragma_table_info('records')").all() as { name: string }[]).map((c) => c.name).filter((n) => n !== 'body_md');
  const cut = db.prepare(`SELECT ${cols.map((n) => `r."${n}"`).join(', ')}, substr(r.body_md, 1, ?) AS body_md, length(r.body_md) AS body_len FROM records r WHERE r.id = ?`);
  const out: { r: RecordRow; length: number }[] = [];
  for (const id of ids) {
    if (!allowed.has(id)) continue;
    if (params.mode === 'part' && params.record_id === id) {
      const whole = getRecords(db, [id]).get(id);
      if (whole) {
        const part = digestSlice(params, whole);
        out.push({ r: part, length: part.body_md.length });
      }
      continue;
    }
    const row = cut.get(maxChars + 1, id) as (RecordRow & { body_len: number }) | undefined;
    if (row) out.push({ r: row, length: row.body_len });
  }
  return out;
}

/** A scheduled synthesis that lost an input (deleted, unreadable, rejected) since it was queued. */
function synthesisLostInput(row: Pick<WorkItemRow, 'task' | 'params' | 'input_record_ids'>, recs: { has(id: string): boolean }): boolean {
  // A Doc Press item too: a document without its release (or a release without its document) can't be pressed.
  return readsAsSynthesis(ruleTask(row)) && (JSON.parse(row.input_record_ids) as string[]).some((id) => !recs.has(id));
}

/**
 * Records an item shows beyond its inputs: a bot index's catalog (its writer sees their projects, tags
 * and counts) and a briefing's commitments (what they came from).
 */
function catalogDeps(row: Pick<WorkItemRow, 'task' | 'params'>): string[] {
  if (row.task !== INDEX_TASK && row.task !== BRIEFING_TASK) return [];
  const deps = itemParams(row).deps;
  return Array.isArray(deps) ? (deps as string[]) : [];
}

/**
 * Whether an item carries the owner's own words, which no record bounds: a question (an answer, asked or watched; a
 * briefing listing watches), a graph topic's title (a topic summary), a bot's purpose, brief and policy (a bot index),
 * or a memory import's guidance and target project. Their text can't be checked against a connection's limits (it
 * needs no record to name what it is about), so a limited connection never gets such an item (watches.ts listWatches
 * shows it no watches either; imports.ts refuses its imports).
 */
function carriesOwnerContext(row: Pick<WorkItemRow, 'task' | 'params'>): boolean {
  // A briefing whatever it lists: its watches, and its commitments as the owner keeps them (an owner's private one too).
  // A voice distillation: a person's own posts and the drafts written for them.
  // An evaluation item: whatever task it evaluates, it carries a playbook and parameters the owner chose (evals.ts).
  // (routing.ts OWNER_CONTEXT_TASKS: the same list, so routes never wait on a limited connection.)
  if (OWNER_CONTEXT_TASKS.has(row.task)) return true;
  return repeatsOwnerWords(row);
}

/**
 * Whether an item's result is written from the owner's own words, likely repeating them (an answer's question, a topic
 * summary's title): marked private context when stored (owner-only plus uncited-private), as briefings are.
 */
function repeatsOwnerWords(row: Pick<WorkItemRow, 'task' | 'params'>): boolean {
  return row.task === 'answer' || (row.task === 'summarize' && typeof itemParams(row).title === 'string');
}

/**
 * A briefing whose commitments came from a record that is gone or that scheduled work may no longer
 * read (deleted, rejected, Gmail no longer shared): withdrawn like a synthesis that lost an input
 * (the schedule queues it afresh), whoever asks for it.
 */
function depsLost(db: DB, row: Pick<WorkItemRow, 'task' | 'params'>): boolean {
  // A watched question's answer whose watch was stopped: nobody asks for it any more.
  if (row.task === 'answer') {
    const watch = itemParams(row).watch_id;
    return typeof watch === 'string' && !db.prepare('SELECT 1 FROM watches WHERE id = ?').get(watch);
  }
  // A Doc Press item whose run is gone or decided (the press removed): no result for it could be kept (QC375-4).
  if (row.task === DOC_TASK) return docRunGone(db, itemParams(row));
  if (row.task !== BRIEFING_TASK) return false;
  const deps = [...new Set(catalogDeps(row))];
  return deps.length > 0 && readableIds(db, deps, ruleTask(row)).size !== deps.length;
}

/** Connections the owner limited (they are never given work that carries the owner's context). */
function limitedIds(db: DB): Set<string> {
  return new Set((db.prepare("SELECT id FROM principals WHERE read_limits IS NOT NULL AND read_limits <> ''").all() as { id: string }[]).map((p) => p.id));
}

/**
 * The route an item follows: its task's, without the connections the owner limited when the item carries the owner's
 * context (a topic summary's title, say: routing.ts leaves them out for whole tasks), since they can never be given it.
 * A route left with no one is anyone's.
 */
function itemRoute(route: Route, row: Pick<WorkItemRow, 'task' | 'params'>, limited: Set<string>): Route {
  // A Model Lab trial's item (lab.ts) is for the connection the trial chose, alone; for no one once that connection is
  // limited (trial work carries the owner's evaluation): never anyone's.
  const trial = row.task === EVAL_TASK ? trialOf(itemParams(row)) : null;
  if (trial) return { ...route, workers: [limited.has(trial.worker) ? NOBODY : trial.worker] };
  if (!route.workers.length || !carriesOwnerContext(row)) return route;
  return { ...route, workers: route.workers.filter((w) => !limited.has(w)) };
}

/** A worker no connection is: a route of it alone is no one's. */
const NOBODY = '(nobody)';

/** An evaluation or trial item that can't be done as set up, withdrawn with its case (evals.ts) or trial item (lab.ts). */
function withdrawEvalItem(db: DB, workId: string): void {
  if (!withdrawTrialItem(db, workId)) withdrawCase(db, workId);
}

/** Whether a connection may read every one of these records (its owner-set limits included). */
function withinLimits(db: DB, p: Principal, ids: string[]): boolean {
  const unique = [...new Set(ids)]; // inputs and a catalog's dependencies overlap
  if (!unique.length) return true;
  const f = readFilter(p);
  const n = (db.prepare(`SELECT COUNT(*) AS n FROM records r WHERE r.id IN (SELECT value FROM json_each(?)) AND ${f.sql}`).get(JSON.stringify(unique), ...f.args) as { n: number }).n;
  return n === unique.length;
}

/**
 * An evaluation item (evals.ts) as the work it evaluates: its task is the carried playbook's, so its inputs, dependencies
 * and copied context are judged by that task's rules. Other items as they are.
 */
function judged<T extends Pick<WorkItemRow, 'task' | 'params'>>(row: T): T {
  return row.task === EVAL_TASK ? { ...row, task: evaluatedTask(itemParams(row)) } : row;
}

/**
 * Whether an evaluation item can't be done as it was set up: an input removed or restricted, a dependency lost, or an
 * input changed since the run began (judged as the evaluated task's work). Such a case is withdrawn whole (evals.ts
 * withdrawCase), never replaced: both of its outputs must come from the same inputs.
 */
function evalInvalid(db: DB, row: WorkItemRow): boolean {
  // A Model Lab trial's item whose result in use is gone or being deleted (QC373-11).
  if (trialBaselineGone(db, row.id)) return true;
  const j = judged(row);
  // A task that can't be evaluated (an evaluation queued before it was excluded, or restored from a backup).
  if (!isEvaluable(j.task)) return true;
  const ids = JSON.parse(row.input_record_ids) as string[];
  const readable = readableIds(db, ids, ruleTask(j));
  return readable.size !== new Set(ids).size || synthesisLostInput(j, readable) || depsLost(db, j) || inputsChanged(db, j);
}

function itemParams(row: Pick<WorkItemRow, 'params'>): Record<string, unknown> {
  return row.params ? (JSON.parse(row.params) as Record<string, unknown>) : {};
}

export function taskOfWorkItem(db: DB, workId: string): string | undefined {
  return (db.prepare('SELECT task FROM work_items WHERE id = ?').get(workId) as { task: string } | undefined)?.task;
}

/**
 * Pending items of a task, as a connection may know of them: for one the owner limited, only items it
 * would be handed (every input and dependency within its limits), so denied work isn't even counted.
 */
export function pendingCount(db: DB, task: string, asked?: Principal): number {
  // As the connection is now (disabled, removed or limits changed since its request was authenticated).
  const principal = asked ? currentPrincipal(db, asked) : undefined;
  if (principal && !active(principal)) return 0;
  if (principal && !mayDoTask(principal, task)) return 0;
  // AI work paused (Settings, or after a restore): nothing is offered to anyone.
  if (principal && aiPaused(db)) return 0;
  // Routed work (Operations → Workers) counts for a worker only once it may take it.
  const route = getRoute(db, task);
  const limited = limitedIds(db);
  let n = 0;
  // Items set aside (holdWork) aren't counted until their hold ends, nor items another connection holds (WORK_LEASE).
  const now = nowIso();
  const sql = `SELECT * FROM work_items WHERE task = @task AND status = 'pending' AND (held_until IS NULL OR held_until <= @lease_now) AND ${LEASE_FREE_SQL}`;
  for (const row of db.prepare(sql).iterate({ task, lease_now: now, lease_me: principal?.id ?? null }) as Iterable<WorkItemRow>) {
    if (offered(db, row, principal, route, limited)) n++;
  }
  return n;
}

/** Whether nextWork would hand this pending item out (to `principal`, as it is now): pendingCount's rule for one row. */
function offered(db: DB, row: WorkItemRow, principal: Principal | undefined, route: ReturnType<typeof getRoute>, limited: ReturnType<typeof limitedIds>): boolean {
  if (principal && !mayTake(itemRoute(route, row, limited), principal.id, row.created_at)) return false;
  if (row.task === EVAL_TASK && trialBaselineGone(db, row.id)) return false;
  const ids = JSON.parse(row.input_record_ids) as string[];
  const readable = readableIds(db, ids, ruleTask(row));
  // Only what nextWork would hand out: not an item it would withdraw (every input gone, a scheduled synthesis or a
  // watch answer that lost or had an input rejected, a dependency lost), for anyone.
  if ((ids.length > 0 && readable.size === 0) || synthesisLostInput(row, readable) || depsLost(db, row)) return false;
  return !principal || withinItemLimits(db, principal, row, readable);
}

/**
 * Whether this one item, pending and not set aside, would be handed to the connection now (its status, task, routing,
 * limits; AI work not paused): the guided first workflow says a connection will pick its work up only then (QC403-7).
 */
export function workOfferedTo(db: DB, workId: string, asked: Principal): boolean {
  const principal = currentPrincipal(db, asked);
  const row = db
    .prepare(`SELECT * FROM work_items WHERE id = @id AND status = 'pending' AND (held_until IS NULL OR held_until <= @lease_now) AND ${LEASE_FREE_SQL}`)
    .get({ id: workId, lease_now: nowIso(), lease_me: principal.id }) as WorkItemRow | undefined;
  if (!row || !active(principal) || !mayDoTask(principal, row.task) || aiPaused(db)) return false;
  return offered(db, row, principal, getRoute(db, row.task), limitedIds(db));
}

/**
 * Whether a connection the owner limited may know of an item: only while it may read every one of its inputs (one lost
 * or denied since keeps it from it: its params may name what that input was about) and its dependencies, and the item
 * carries none of the owner's own words. A connection without limits always may.
 */
function withinItemLimits(db: DB, p: Principal, row: WorkItemRow, readable = readableIds(db, JSON.parse(row.input_record_ids) as string[], ruleTask(row))): boolean {
  if (!p.read_limits) return true;
  const ids = JSON.parse(row.input_record_ids) as string[];
  return !carriesOwnerContext(row) && readable.size === new Set(ids).size && withinLimits(db, p, [...readable, ...catalogDeps(row)]);
}

/**
 * Withdraws a pending item that lost an input (deleted, rejected, made unreadable) or a dependency. A briefing is
 * rebuilt for its own period from what is left (requeueBriefing); a schedule queues the other kinds again.
 */
function withdraw(db: DB, row: WorkItemRow): number {
  // One transaction: a rebuild that fails leaves the briefing pending, to be tried again, rather than lost.
  return db.transaction(() => {
    const n = db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'input_lost', updated_at = ? WHERE id = ? AND status = 'pending'").run(nowIso(), row.id).changes;
    if (n && row.task === BRIEFING_TASK) requeueBriefing(db, itemParams(row));
    // A learn batch's corrections go back to wait (lessons.ts), less those of records gone; its copy of them is cleared.
    if (n && row.task === LEARN_TASK) learnWithdrawn(db, row.id);
    // Its record is checked again against what is left, however long ago it changed.
    if (n && row.task === CONFLICTS_TASK) conflictCheckDue(db, itemParams(row).record_id);
    return n;
  })();
}

/**
 * Cancels a task's pending items that nextWork would withdraw for anyone (every input gone, a synthesis that lost
 * an input, a dependency lost), so the schedule can queue replacements without waiting for a worker to ask. Items
 * whose inputs changed since they were queued are replaced too (replaceChanged).
 */
export function withdrawInvalidPending(db: DB, task: string): number {
  let n = 0;
  for (const row of db.prepare("SELECT * FROM work_items WHERE task = ? AND status = 'pending'").all(task) as WorkItemRow[]) {
    const ids = JSON.parse(row.input_record_ids) as string[];
    const readable = readableIds(db, ids, ruleTask(row));
    if ((ids.length > 0 && readable.size === 0) || synthesisLostInput(row, readable) || depsLost(db, row)) n += withdraw(db, row);
    else if (inputsChanged(db, row)) (replaceChanged(db, row, { scheduling: true }), n++);
  }
  return n;
}

/**
 * Whether an input of a pending item changed since it was queued: its fingerprint (title, text, review state, project,
 * type) differs from the one remembered then. A digest's combination step also changed when its record did (its inputs
 * are the parts, but it is written for the record as it was). Inputs gone or unreadable are the lost-input checks' concern.
 */
/** Whether any input of a work item (finished or not) changed since it was queued (inputsChanged), for evals.ts. */
export function workInputsChanged(db: DB, row: Pick<WorkItemRow, 'task' | 'params' | 'input_record_ids'>): boolean {
  return inputsChanged(db, row);
}

function inputsChanged(db: DB, row: Pick<WorkItemRow, 'task' | 'params' | 'input_record_ids'>): boolean {
  const ids = JSON.parse(row.input_record_ids) as string[];
  if (!ids.length) return false;
  const params = itemParams(row);
  if (row.task === BRIEFING_TASK && briefingContextChanged(db, params)) return true;
  // Commitment readings, project briefs and briefings are given a long record's current digest (and a brief the previous
  // brief), never a stale one: once such an input is stale (its record changed) or a digest is no longer its record's
  // digest, the work is out of date, and its schedule queues it again from current inputs. (Their fingerprints don't
  // change when they go stale.)
  // (A contradiction check reads digests too, in place of long records: one gone stale or replaced is out of date.)
  if (row.task === COMMIT_TASK || row.task === BRIEF_TASK || row.task === BRIEFING_TASK || row.task === CONFLICTS_TASK) {
    const outdated = db
      .prepare(
        // Only TensorBank's own digests and briefs, known by the task that wrote them (enrichments), not by a type the
        // owner can edit: any other record (a memory typed "digest", a summary retyped) is judged by its fingerprint.
        `SELECT 1 FROM records x JOIN enrichments en ON en.record_id = x.id AND en.task IN ('digest', 'brief')
          WHERE x.id IN (SELECT value FROM json_each(?))
            AND (x.stale = 1 OR (en.task = 'digest' AND NOT EXISTS (SELECT 1 FROM digests d WHERE d.digest_record_id = x.id)
                 -- a digest part (never one of these inputs: briefInputs leaves parts out) is not judged as a whole digest
                 AND NOT EXISTS (SELECT 1 FROM work_items pw WHERE pw.id = en.work_item_id AND json_extract(pw.params, '$.mode') = 'part'))) LIMIT 1`,
      )
      .get(JSON.stringify(ids));
    if (outdated) return true;
  }
  if (row.task === DIGEST_TASK && params.mode === 'combine' && typeof params.record_id === 'string' && typeof params.basis === 'string') {
    const src = db.prepare('SELECT title, body_sha256, review_state, project, type, source_created_at FROM records WHERE id = ?').get(params.record_id) as FingerprintFields | undefined;
    if (src && digestBasis(src) !== params.basis) return true;
    // Its inputs are the parts, so confirmed_inputs doesn't cover the record itself: the review state it was queued with
    // (and is handed out with) is what it may state as settled. Withdrawn since, it is out of date (QC345-4).
    if (src && params.review_state === 'confirmed' && src.review_state !== 'confirmed') return true;
  }
  const fp = (params.input_fp ?? {}) as Record<string, string>;
  const sha = (params.input_sha ?? {}) as Record<string, string>; // items queued before fingerprints
  const version = typeof params.fp_v === 'number' ? params.fp_v : 1;
  const now = db.prepare('SELECT id, title, body_sha256, review_state, project, type, source_created_at FROM records WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)) as Pick<
    RecordRow,
    'id' | 'title' | 'body_sha256' | 'review_state' | 'project' | 'type' | 'source_created_at'
  >[];
  return now.some((r) => {
    if (confirmationWithdrawn(params, r)) return true;
    const part = partOf(params, r.id);
    if (part) {
      // Sliced in JavaScript's string units, as the parts were planned (SQLite's substr counts characters, which differ
      // for anything outside the Basic Multilingual Plane, such as emoji).
      const body = (db.prepare('SELECT body_md FROM records WHERE id = ?').get(r.id) as { body_md: string }).body_md;
      return partChanged(part, r, body.slice(part.start, part.end), body.length);
    }
    return fp[r.id] !== undefined ? fp[r.id] !== inputFingerprint(r, version) : sha[r.id] !== undefined && sha[r.id] !== r.body_sha256;
  });
}

/**
 * A digest part is written from its slice of the record and the date the record happened (digests.ts partBasis): text
 * added or changed elsewhere in the record leaves it current, so a long session that is still growing doesn't withdraw
 * (or make stale) every part each time it is collected; only the last part, which new text extends. A new title,
 * project, review state or type is the combining step's to reflect.
 */
function partOf(params: Record<string, unknown>, recordId: string): { start: number; end: number; last: boolean; slice_sha: string; occurred_at: unknown } | null {
  if (params.mode !== 'part' || params.record_id !== recordId || typeof params.start !== 'number' || typeof params.end !== 'number' || typeof params.slice_sha !== 'string') return null;
  return { start: params.start, end: params.end, last: params.part === params.parts, slice_sha: params.slice_sha, occurred_at: params.occurred_at };
}

function partChanged(part: NonNullable<ReturnType<typeof partOf>>, r: Pick<RecordRow, 'source_created_at'>, slice: string, length: number): boolean {
  return (
    sha256hex(slice) !== part.slice_sha ||
    // Text added after the last part belongs to it (or to a new part): the record is split again.
    (part.last && length > part.end) ||
    // The date it happened, as the writer was told it (a part queued without it is out of date: migration 121 gave it to
    // every pending part still current).
    part.occurred_at === undefined ||
    (part.occurred_at ?? null) !== (r.source_created_at ?? null)
  );
}

/**
 * A briefing also shows the open commitments due soon (their text, who and date) and counts watch hits from records
 * beyond its inputs (params.deps): any of those commitments changed, completed or gone, or any of those records changed,
 * and the briefing is out of date too. (Briefings queued before these were remembered are judged by their inputs.)
 */
function briefingContextChanged(db: DB, params: Record<string, unknown>): boolean {
  const commitments = (params.commitments_fp ?? null) as Record<string, string> | null;
  if (commitments) {
    const ids = Object.keys(commitments);
    const now = new Map(
      (db.prepare('SELECT id, text, who, due_date, status, cites, private, held, source_record_id, result_record_id FROM commitments WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)) as Parameters<typeof commitmentStateHash>[0][]).map((c) => [
        c.id,
        commitmentStateHash(c),
      ]),
    );
    if (ids.some((id) => now.get(id) !== commitments[id])) return true;
  }
  // The watches it reports on: one stopped (or turned off) since must not be described as watched.
  const snapshot = (params.watch_snapshot ?? null) as { id: string }[] | null;
  if (Array.isArray(snapshot) && snapshot.length) {
    const live = db.prepare('SELECT 1 FROM watches WHERE id = ? AND active = 1');
    if (snapshot.some((w) => !live.get(w.id))) return true;
  }
  const deps = (params.deps_fp ?? null) as Record<string, string> | null;
  if (deps) {
    const rows = db.prepare('SELECT id, title, body_sha256, review_state, project, type, source_created_at FROM records WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(Object.keys(deps))) as Pick<
      RecordRow,
      'id' | 'title' | 'body_sha256' | 'review_state' | 'project' | 'type' | 'source_created_at'
    >[];
    if (rows.length !== Object.keys(deps).length || rows.some((r) => deps[r.id] !== inputFingerprint(r, FP_VERSION))) return true;
  }
  return false;
}

/**
 * What a briefing shows of a commitment, and what bounds who may read it (the records it cites, whether the owner made it
 * private): any of it changed, the briefing is out of date.
 */
export function commitmentStateHash(c: { id: string; text: string; who: string | null; due_date: string | null; status: string; cites?: string | null; private?: number | null; held?: number | null; source_record_id?: string | null; result_record_id?: string | null }): string {
  // With the records it hangs on (its source and the reading it is from now): a reread moving it changes it too.
  return sha256hex(JSON.stringify([c.text, c.who, c.due_date, c.status, c.cites ?? '[]', c.private ?? 0, c.held ?? 0, c.source_record_id ?? null, c.result_record_id ?? null]));
}

/** A work item withdrawn because its records changed names the item that replaced it; this follows the chain. */
export function currentWorkId(db: DB, id: string): string {
  return followReplacements(db, id);
}

/**
 * Replaces a pending item whose inputs changed, so no worker is handed (or has accepted) work on what they no longer
 * say. Scheduled work is withdrawn and queued afresh from the records as they are now (its params, a digest slice or
 * a basis, come from them): a digest is planned again at once, a briefing rebuilt for its own period, and briefs,
 * commitments and contradiction checks by their schedule (at once outside a schedule run). A bot index request is
 * replaced by a current one. The owner's own requests (a question asked, a topic to summarize, a watched question's
 * answer) are replaced by an item with the same question and records, in the same place in the queue, that the
 * withdrawn one names (replaced_by): a worker still holding the old one is refused and pointed to it, and the Ask
 * screen follows it. All of it in one transaction.
 */
function replaceChanged(db: DB, row: WorkItemRow, opts: { scheduling?: boolean } = {}): 'replaced' {
  return db.transaction((): 'replaced' => {
    const params = itemParams(row);
    const cancel = () => db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'input_changed', updated_at = ? WHERE id = ? AND status = 'pending'").run(nowIso(), row.id);
    const task = row.task;
    if (task === INDEX_TASK) {
      requeueIndex(db, row.id, params);
      return 'replaced';
    }
    if (task === DIGEST_TASK) {
      // Pending steps still matching the record as split now stay; parts already written from an unchanged slice are reused.
      if (typeof params.record_id === 'string') replanDigest(db, params.record_id);
      else cancel();
      return 'replaced';
    }
    // A learn batch is never copied with its corrections (one may have been edited away since: QC394-1): withdrawn, and
    // its corrections queued afresh by the schedule.
    if (task === LEARN_TASK) {
      cancel();
      learnWithdrawn(db, row.id);
      return 'replaced';
    }
    if (task === BRIEFING_TASK) {
      cancel();
      requeueBriefing(db, params);
      return 'replaced';
    }
    const scheduled: Record<string, () => unknown> = {
      [BRIEF_TASK]: () => scheduleBriefs(db),
      [COMMIT_TASK]: () => scheduleCommitments(db),
      [CONFLICTS_TASK]: () => scheduleConflictChecks(db),
    };
    if (scheduled[task]) {
      cancel();
      // A check is queued afresh for its record however long ago that changed (the schedule's window is for discovery).
      if (task === CONFLICTS_TASK) conflictCheckDue(db, params.record_id);
      if (!opts.scheduling) scheduled[task]!();
      return 'replaced';
    }
    const { input_fp: _fp, fp_v: _v, input_sha: _sha, replaced_by: _by, queued_at: _at, refreshed_from: _from, ...own } = params;
    // Its place in the queue is the old item's (created_at); what it was written from is as of now (queued_at: a topic
    // summary clears its node's staleness only for changes made before that). A topic with members beyond the summary's
    // inputs keeps the first item's time: a change to one of those wasn't taken in by refreshing the inputs.
    let queuedAt = nowIso();
    if (task === 'summarize' && typeof params.node_id === 'string') {
      const outside = db.prepare('SELECT 1 FROM node_members WHERE node_id = ? AND record_id NOT IN (SELECT value FROM json_each(?)) LIMIT 1').get(params.node_id, row.input_record_ids);
      if (outside) queuedAt = typeof params.queued_at === 'string' ? params.queued_at : row.created_at;
    }
    const next = createWorkItem(db, task, JSON.parse(row.input_record_ids) as string[], row.is_fixture === 1, { ...own, queued_at: queuedAt });
    db.prepare('UPDATE work_items SET created_at = ? WHERE id = ?').run(row.created_at, next);
    db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'input_changed', params = ?, updated_at = ? WHERE id = ? AND status = 'pending'").run(JSON.stringify({ ...params, replaced_by: next }), nowIso(), row.id);
    return 'replaced';
  })();
}
/**
 * Read-only: returns the oldest pending items for a task plus the playbook to apply. Nothing is
 * leased. With workId, only that item (e.g. a question the owner just asked).
 */
export function nextWork(db: DB, pb: Playbook, maxItems: number, opts: NextWorkOptions = {}): NextWorkBatch {
  // One write-locked transaction: the checks below and the records and catalogs returned see the same state.
  return db.transaction(() => nextWorkLocked(db, pb, maxItems, opts)).immediate();
}

export interface NextWorkOptions {
  workId?: string | undefined;
  principal?: Principal | undefined;
  /** Items this worker leaves alone (the OpenRouter worker's failed ones), skipped before the batch is cut. */
  exclude?: ((workId: string) => boolean) | undefined;
  /**
   * Whether the items handed out are held for the connection (WORK_LEASE). False for one that may not submit (no
   * work:write, QC-b1-2): it is shown what no one else holds, and holds nothing.
   */
  claim?: boolean | undefined;
  /**
   * The built-in OpenRouter worker (openrouter.ts): handed items as before the lease, with everything recorded as before,
   * but it holds none of them. It still leaves items another connection holds.
   */
  noLease?: boolean | undefined;
}

function nextWorkLocked(db: DB, pb: Playbook, maxItems: number, asked: NextWorkOptions): NextWorkBatch {
  // An item asked for by id that was replaced (its records changed) is followed to the item that replaced it.
  let opts = asked.workId ? { ...asked, workId: currentWorkId(db, asked.workId) } : asked;
  let limit = Math.max(1, Math.min(maxItems, pb.maxItems));
  expireImports(db); // an expired import must not be handed out ahead of a newer one
  // A distillation whose voice items changed (deleted, not to learn from, the profile paused) is rebuilt first.
  if (pb.task === VOICE_TASK) refreshAllDistills(db);
  // Items whose inputs have all become unreadable (deleted, or an excluded source) are cancelled.
  const cancel = db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'input_lost', updated_at = ? WHERE id = ? AND status = 'pending'");
  // Oldest first, a page at a time from a cursor, until there are enough items to hand out.
  const pick = db.prepare(
    // Ties in created_at (items queued in the same millisecond) go in the order they were queued (rowid).
    // An item a worker set aside (holdWork) is skipped until its hold ends, unless it is asked for by id; one waiting for
    // the owner (HELD_FOR_OWNER) only the owner's Return puts back (design-2). One another
    // connection holds (WORK_LEASE) is skipped until its hold lapses, asked for by id or not.
    `SELECT *, rowid AS rid FROM work_items WHERE task = @task AND status = 'pending' AND (@id IS NULL OR id = @id)
       AND (held_until IS NULL OR held_until <= @now OR (@id IS NOT NULL AND held_until <> '${HELD_FOR_OWNER}')) AND ${LEASE_FREE_SQL}
       AND (@after IS NULL OR (created_at, rowid) > (@after, @afterRid)) ORDER BY created_at, rowid LIMIT @limit`,
  );
  // A limited connection gets only work whose inputs it may read; items it may not are left for
  // others and must not keep it from the ones it may, however many there are ahead of them.
  // The connection as it is now, inside this transaction: one disabled or removed since its request was
  // authenticated gets nothing; limits changed meanwhile apply.
  const fresh = opts.principal ? currentPrincipal(db, opts.principal) : undefined;
  if (fresh && (!active(fresh) || !mayDoTask(fresh, pb.task) || aiPaused(db))) return { task: pb.task, playbook: { task: pb.task, version: pb.version, sha256: pb.sha256, title: pb.title, models: pb.models, effort: pb.effort, instructions: pb.instructions }, items: [], remaining_after_batch: 0 };
  // A scheduled run the owner stopped, or one at its item limit, gets nothing (more) for now (runs.ts).
  const gate = fresh ? runGate(db, fresh.id) : { blocked: null, remaining: null };
  if (gate.blocked) return { task: pb.task, playbook: { task: pb.task, version: pb.version, sha256: pb.sha256, title: pb.title, models: pb.models, effort: pb.effort, instructions: pb.instructions }, items: [], remaining_after_batch: 0, run_note: gate.blocked };
  if (gate.remaining !== null) limit = Math.min(limit, gate.remaining);
  const who = fresh?.read_limits ? fresh : undefined;
  // Routed work (Operations → Workers): this worker gets an item once its place on the route allows.
  const route = getRoute(db, pb.task);
  const routedFor = fresh && route.workers.length ? fresh.id : null;
  const limited = limitedIds(db);
  const pageSize = who || routedFor || opts.exclude ? Math.max(limit, 200) : limit;
  // Chosen by record ids alone; bodies are loaded (cut to size) only for the items handed out.
  let rows: { row: WorkItemRow; recs: Set<string> }[] = [];
  let after: { at: string; rid: number } | null = null;
  // Replacements are current when made, so a rescan finds none; should a rule ever disagree with its schedule, the
  // rescans stop after a few rather than holding the write lock in a loop. What counts is a replacement made here being
  // replaced again (a loop), not how many different stale items there were: six stale digests, one per page, are six
  // real replacements, and stopping at the fifth reported an empty queue with six items in it (QC333-4).
  const madeHere = new Set<string>();
  let repeats = 0;
  let replacements = 0;
  const tooManyRescans = (replaced: { row: WorkItemRow }[]): boolean => {
    for (const b of replaced) {
      if (madeHere.has(b.row.id)) repeats++;
      madeHere.add(currentWorkId(db, b.row.id));
    }
    replacements += replaced.length;
    // (However many distinct items: each is replaced once, but a bound stays on how long the write lock is held.)
    return repeats > 5 || replacements > 1000;
  };
  while (rows.length < limit) {
    const at = nowIso();
    const page = pick.all({ task: pb.task, id: opts.workId ?? null, now: at, lease_now: at, lease_me: fresh?.id ?? null, after: after?.at ?? null, afterRid: after?.rid ?? null, limit: pageSize }) as (WorkItemRow & { rid: number })[];
    if (!page.length) break;
    after = { at: page[page.length - 1]!.created_at, rid: page[page.length - 1]!.rid };
    const batch = page.map((row) => ({ row, recs: readableIds(db, JSON.parse(row.input_record_ids) as string[], ruleTask(judged(row))) }));
    // An evaluation item that can't be done as set up withdraws its case (both variants); never replaced.
    const invalidEvals = batch.filter((b) => b.row.task === EVAL_TASK && evalInvalid(db, b.row));
    for (const e of invalidEvals) withdrawEvalItem(db, e.row.id);
    // (Tasks queued without inputs, such as a memory import, have nothing to lose.) A scheduled
    // synthesis is cancelled when it loses any input; the schedule queues it again from what's there.
    const empty = batch.filter(
      (b) => invalidEvals.includes(b) || (b.recs.size === 0 && (JSON.parse(b.row.input_record_ids) as string[]).length > 0) || synthesisLostInput(b.row, b.recs) || depsLost(db, b.row),
    );
    // A bot index request whose catalog shows a record the bot can no longer see is replaced by a
    // fresh one (queued after this page, so a later page finds it), never handed out.
    const outdated = batch.filter((b) => b.row.task === INDEX_TASK && !empty.includes(b) && !indexWorkIsCurrent(db, itemParams(b.row)));
    for (const e of empty) if (!invalidEvals.includes(e)) withdraw(db, e.row);
    for (const o of outdated) requeueIndex(db, o.row.id, itemParams(o.row));
    // A Librarian brief no longer wanted (its bot turned off or removed, the request withdrawn) or written from records its
    // bot can no longer read is cancelled, never handed out (librarian.ts).
    const unwanted = batch.filter((b) => b.row.task === LIBRARIAN_TASK && !empty.includes(b) && !librarianWorkIsCurrent(db, b.row.id, JSON.parse(b.row.input_record_ids) as string[], itemParams(b.row)));
    for (const u of unwanted) db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'input_changed', updated_at = ? WHERE id = ? AND status = 'pending'").run(nowIso(), u.row.id);
    // An item whose inputs changed since it was queued (text, title, review state, project or type) is never handed
    // out as it was: it is replaced (replaceChanged), and the replacements are looked for from the start again (an owner's
    // request keeps its place in the queue, ahead of this page).
    const replaced = batch.filter((b) => !empty.includes(b) && !outdated.includes(b) && !unwanted.includes(b) && inputsChanged(db, b.row) && replaceChanged(db, b.row) === 'replaced');
    if (opts.workId && outdated.some((o) => o.row.id === opts.workId)) break;
    // The item asked for was replaced: its replacement is looked for (as many times as any rescan, no more).
    if (opts.workId && replaced.some((o) => o.row.id === opts.workId)) {
      if (tooManyRescans(replaced)) {
        console.error(JSON.stringify({ level: 'error', msg: 'work items kept being replaced; stopped looking for more this time', task: pb.task }));
        break;
      }
      opts = { ...opts, workId: currentWorkId(db, opts.workId) };
      rows = [];
      after = null;
      continue;
    }
    // A replacement may have withdrawn items picked earlier (a digest replanned as a whole): what was picked is
    // dropped and the queue looked at again from the start.
    if (replaced.length) rows = [];
    else rows.push(
      ...batch.filter(
        (b) =>
          !empty.includes(b) &&
          !outdated.includes(b) &&
          !unwanted.includes(b) &&
          !replaced.includes(b) &&
          !rows.some((x) => x.row.id === b.row.id) &&
          !opts.exclude?.(b.row.id) &&
          (!fresh || mayTake(itemRoute(route, b.row, limited), fresh.id, b.row.created_at)) &&
          (!who || (!carriesOwnerContext(b.row) && b.recs.size === new Set(JSON.parse(b.row.input_record_ids) as string[]).size && withinLimits(db, who, [...b.recs, ...catalogDeps(b.row)]))),
      ),
    );
    if (replaced.length) {
      if (tooManyRescans(replaced)) {
        console.error(JSON.stringify({ level: 'error', msg: 'work items kept being replaced; stopped looking for more this time', task: pb.task }));
        break;
      }
      after = null;
      continue;
    }
    if (page.length < pageSize && !outdated.length) break;
  }
  rows = rows.slice(0, limit);
  // Which playbook text each item goes out under: its result is accepted only under one of them (submitInTransaction).
  const deliver = db.prepare('UPDATE work_items SET delivered_sha = ? WHERE id = ?');
  // And which of its inputs go out confirmed (added to those confirmed when it was queued): a confirmation given since,
  // and withdrawn before the result comes back, is a change too (confirmationWithdrawn).
  const confirmedNow = db.prepare("SELECT r.id FROM json_each(?) j JOIN records r ON r.id = j.value WHERE r.review_state = 'confirmed'");
  const remember = db.prepare("UPDATE work_items SET params = json_set(COALESCE(params, '{}'), '$.confirmed_inputs', json(?)) WHERE id = ?");
  // Each item handed to a connection is held for it (WORK_LEASE), in this same transaction: no other connection is handed
  // it meanwhile. Asked again by the same connection, its hold starts again.
  const claims = opts.claim !== false;
  const leaseUntil = fresh && claims && !opts.noLease && rows.length ? new Date(Date.now() + WORK_LEASE.ms).toISOString() : undefined;
  // A set-aside ends when the item is taken (by id while still set aside, or after it lapsed), so returning it to the
  // queue can't end this hold (QC-b1-8, QC-b1-rc-9). Its reason, count and who set it aside stay.
  const lease = db.prepare('UPDATE work_items SET lease_by = ?, lease_until = ?, held_until = NULL WHERE id = ?');
  for (const { row } of rows) {
    if (fresh && leaseUntil) lease.run(fresh.id, leaseUntil, row.id);
    const before = row.delivered_sha ? (JSON.parse(row.delivered_sha) as string[]) : [];
    if (!before.includes(pb.sha256)) deliver.run(JSON.stringify([...before, pb.sha256].slice(-5)), row.id);
    const had = itemParams(row).confirmed_inputs;
    const known = new Set(Array.isArray(had) ? (had as string[]) : []);
    const now = (confirmedNow.all(row.input_record_ids) as { id: string }[]).map((r) => r.id);
    if (now.some((id) => !known.has(id))) remember.run(JSON.stringify([...known, ...now.filter((id) => !known.has(id))]), row.id);
  }
  const totalRecords = rows.reduce((n, r) => n + r.recs.size, 0);
  // Rough budget: ~4 chars per token, 80% of the budget for record bodies.
  // An evaluation item's records are bounded by the evaluated playbook's budget (the one it carries), as its own work's
  // would be; one item per batch (playbook-eval's max_items).
  const carriedBudget = pb.task === EVAL_TASK && rows[0] ? Number((itemParams(rows[0].row).eval as { playbook?: { token_budget?: unknown } } | undefined)?.playbook?.token_budget) : NaN;
  const budget = Number.isFinite(carriedBudget) && carriedBudget > 0 ? Math.min(carriedBudget, pb.tokenBudget) : pb.tokenBudget;
  const perRecordChars = totalRecords ? Math.floor((budget * 4 * 0.8) / totalRecords) : 0;
  const items = rows.map(({ row, recs }) => {
    const params = itemParams(row);
    delete params.input_sha; // internal bookkeeping
    delete params.input_fp;
    delete params.fp_v;
    delete params.basis; // a bot index's change detection and access dependencies
    delete params.pair_fp; // what a contradiction check compares, for knowing later which pairs it covered
    delete params.confirmed_inputs; // which inputs were confirmed when it was queued (confirmationWithdrawn)
    delete params.screen; // an audit of a screen (yield.ts): done as any other
    delete params.prev_fp; // what a bot index update may cite again, as it was (botindex.ts updatePlan)
    delete params.prev_confirmed;
    delete params.deps;
    delete params.principal_id;
    delete params.watch_snapshot; // a briefing's record of the hits it counted
    delete params.queued_at; // when a replacement was queued (its created_at keeps the place of the item it replaced)
    delete params.commitments_fp; // a briefing's record of what it showed, for change detection
    delete params.deps_fp;
    delete params.refreshed_from; // left by a refresh queued before QC392-1 (migration 195 removes them too)
    // A digest part is given its slice of the record, not the whole of it.
    const records = boundedInputs(db, JSON.parse(row.input_record_ids) as string[], recs, itemParams(row), perRecordChars).map(({ r, length }) => toBatchRecord(r, perRecordChars, length));
    return {
      work_id: row.id,
      fixture: row.is_fixture === 1,
      params: Object.keys(params).length ? params : null,
      records,
    };
  });
  // When each went to this connection and how much it was given: its result's metrics (lab.ts) time it from here.
  if (fresh) for (const it of items) noteHandout(db, it.work_id, fresh.id, it.records.reduce((n, r) => n + r.body.length, 0));
  // What each record went to, as for a search or fetch (provided.ts): a worker may keep what it was given (dependents.ts
  // outsideCopies, QC393-7). Its records, and every record its parameters name (a briefing's commitments and what they
  // came from: QC394-11), in as many calls as it takes (PROVIDED_LIMITS.idsPerCall each, none dropped).
  if (fresh) {
    for (const it of items) {
      const ids = [...new Set([...it.records.map((r) => r.record_id), ...(it.params ? recordIdsIn(JSON.stringify(it.params)) : [])])];
      for (let i = 0; i < ids.length; i += PROVIDED_LIMITS.idsPerCall) noteProvided(db, { principal: fresh, tool: 'work', ask: `${pb.task} work`, ids: ids.slice(i, i + PROVIDED_LIMITS.idsPerCall) });
    }
  }
  // Work handed out in a scheduled run: the agent has started (runs.ts).
  // Only a claiming handout (QC-b1-rc-1): a read-only preview uses none of a run's allowance and starts nothing.
  if (fresh && claims) noteRunHandout(db, fresh.id, items.map((i) => i.work_id));
  return {
    task: pb.task,
    playbook: { task: pb.task, version: pb.version, sha256: pb.sha256, title: pb.title, models: pb.models, effort: pb.effort, instructions: pb.instructions },
    items,
    // Counted as this connection may take them (routing and limits), whether or not it has limits.
    remaining_after_batch: Math.max(0, pendingCount(db, pb.task, fresh) - items.length),
    ...(leaseUntil && items.length ? { lease_expires_at: leaseUntil } : {}),
  };
}

function toBatchRecord(r: RecordRow, maxChars: number, length = r.body_md.length): BatchRecord {
  // Measured as JavaScript holds it (UTF-16 units: an emoji is two), as it is cut: `length` (from SQLite) counts
  // characters, and the body loaded may already be cut to maxChars characters, which can be up to twice as many units.
  const truncated = length > maxChars || r.body_md.length > maxChars;
  // Never between the two halves of a character outside the Basic Multilingual Plane.
  const cut = maxChars > 0 && /[\uD800-\uDBFF]/.test(r.body_md.charAt(maxChars - 1)) ? maxChars - 1 : maxChars;
  const more = Math.max(length - cut, r.body_md.length - cut, 1);
  // Cut short to fit the item: the rest is readable a part at a time with fetch (memory.ts fetchParts), by a worker
  // that may read records.
  const body = truncated ? `${r.body_md.slice(0, cut)}\n\n[... truncated, ${more} more characters; the whole record can be read in parts with fetch (id ${r.id}, then the part it names next)]` : r.body_md;
  return {
    record_id: r.id,
    title: r.title,
    type: r.type,
    source: r.source,
    project: r.project,
    occurred_at: r.source_created_at,
    origin: r.origin_kind,
    review_state: r.review_state,
    body,
    truncated,
  };
}

export interface SubmitInput {
  work_id: string;
  playbook_version: number;
  model: string;
  title: string;
  summary_md: string;
  quotes?: { record_id: string; text: string }[] | undefined;
  /** Digest task only: the project a record with none belongs to. */
  project?: string | undefined;
  /** Commitments task only: the commitments and decisions found (commitments.ts). */
  items?: unknown;
  /** Commitments task only: the people and organizations the record mentions (people.ts). */
  people?: unknown;
  /** The playbook's sha256 as tensorbank_next_work gave it (its receipt): the text the result was written under. */
  playbook_sha256?: string | undefined;
  /** Voice distillation only (voice.ts): the new guide, its rules with their evidence, and the exemplars chosen. */
  guide_md?: unknown;
  rules?: unknown;
  exemplars?: unknown;
  /** The reasoning effort the worker ran at, if it knows (Model Lab): stored only as one of lab.ts EFFORTS. */
  effort?: string | undefined;
  /** Doc Press only (docpress.ts): the section edits to the document. */
  edits?: unknown;
}

export type SubmitOutcome =
  | { status: 'accepted'; work_id: string; record_id: string; note?: string }
  | { status: 'already_completed'; work_id: string; record_id: string | null }
  | { status: 'rejected'; work_id: string; errors: string[] };

/** Whether the reported model is one the playbook recommends ("GPT-6.1 Sol" matches gpt-6.1-sol). */
export function modelMatches(pb: Pick<Playbook, 'models'>, reported: string): boolean {
  if (pb.models.length === 0) return true;
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9.]+/g, '');
  return pb.models.some((m) => norm(reported).includes(norm(m)));
}

function normalizeText(s: string): string {
  return normalizeQuote(s);
}

/**
 * Validates a result against its work item and stores it as an unreviewed derived record. Reading
 * the inputs, checking them and writing the result happen in one immediate transaction, so a
 * source change from another process can't land in between unnoticed.
 */
export function submitResult(db: DB, pb: Playbook, principal: Principal, input: SubmitInput, ip?: string): SubmitOutcome {
  return db
    .transaction(() => {
      // The connection as it is now: one disabled or removed since authenticating can't submit.
      const fresh = currentPrincipal(db, principal);
      if (!active(fresh)) return { status: 'rejected' as const, work_id: input.work_id, errors: ['This connection is disabled.'] };
      return submitInTransaction(db, pb, fresh, input, ip);
    })
    .immediate();
}

/**
 * Whether a connection may do this kind of work at all: a memory import is ChatGPT recalling what it knows of the
 * owner, so only a ChatGPT connection may (not Claude Code, Codex or OpenRouter, working unattended or not).
 */
export const HOLD_LIMITS = { holdMs: 24 * 3600_000, maxHolds: 3, reasonMax: 300 };

/**
 * The order a worker asking for any work (task "auto") is given it in: what the owner is waiting for first (an answer,
 * a briefing, a brief), then what those are built from, background checks last. Tasks not named here come after.
 */
// (A function, not a constant: these names come from modules that import this one, not yet set while it loads.)
export function taskPriority(): string[] {
  return ['answer', IMPORT_TASK, BRIEFING_TASK, BRIEF_TASK, DIGEST_TASK, COMMIT_TASK, 'summarize', VOICE_TASK, INDEX_TASK, LIBRARIAN_TASK, CONFLICTS_TASK, EVAL_TASK];
}

/** The first task (by taskPriority) with work this connection may take now, or null. */
export function nextTask(db: DB, available: string[], principal: Principal): string | null {
  const order = taskPriority();
  const rank = (t: string) => (order.indexOf(t) < 0 ? order.length : order.indexOf(t));
  for (const t of [...available].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))) {
    if (mayDoTask(principal, t) && pendingCount(db, t, principal) > 0) return t;
  }
  return null;
}

/**
 * Every record a work item puts before a worker: its inputs, and any its params name (a catalog's records, what a
 * previous index cites, the record it is about). What a worker writes about the item may quote any of them.
 */
export function workRecords(row: Pick<WorkItemRow, 'input_record_ids' | 'params'>): string[] {
  return [...new Set([...(JSON.parse(row.input_record_ids) as string[]), ...recordIdsIn(row.params ?? '')])];
}

/** Whether any of these records is gone: deleted, being deleted, or no longer there at all. */
export function anyRecordGone(db: DB, ids: string[]): boolean {
  if (!ids.length) return false;
  const live = (db.prepare("SELECT COUNT(*) AS n FROM records WHERE id IN (SELECT value FROM json_each(?)) AND lifecycle_state NOT IN ('deleted', 'deletion_pending')").get(JSON.stringify(ids)) as { n: number }).n;
  return live < new Set(ids).size;
}

/**
 * Whether anything the owner can delete was deleted at or after this time: a record (a deletion request, by any path),
 * a voice profile or a voice item. What a worker writes after such a deletion may quote what went, which no scrub that
 * already ran would reach, so it isn't kept (holdWork, yield.ts reportRun).
 */
export function deletedSince(db: DB, sinceIso: string): boolean {
  return !!(
    db.prepare('SELECT 1 FROM deletions WHERE requested_at >= ? LIMIT 1').get(sinceIso) ||
    db.prepare("SELECT 1 FROM audit_log WHERE action IN ('record.delete', 'voice.profile_delete', 'voice.item_delete') AND at >= ? LIMIT 1").get(sinceIso)
  );
}

/** Why a worker sets an item aside, counted by the yield report (yield.ts). */
export const HOLD_CODES = ['too_long', 'duplicate', 'status_unknown', 'wrong_project', 'unreadable', 'other'] as const;
export type HoldCode = (typeof HOLD_CODES)[number];

/** Far enough ahead that the item waits for the owner (Operations → Work queue → Return to queue). */
export const HELD_FOR_OWNER = '9999-12-31T00:00:00.000Z';

/**
 * A worker sets aside an item it can't do well (its source cut short, already covered by another result, unclear):
 * it leaves the queue for a day, so the items behind it don't wait, and the third time it waits for the owner. The reason
 * is kept for the owner (Operations → Work queue), who can put it back (returnWork). Nothing is withdrawn or lost.
 */
export function holdWork(
  db: DB,
  asked: Principal,
  workId: string,
  reason: string,
  nowMs = Date.now(),
  code?: HoldCode,
): { status: 'held'; work_id: string; held_until: string; needs_owner: boolean } | { status: 'rejected'; error: string } {
  const why = reason.trim().slice(0, HOLD_LIMITS.reasonMax);
  // Why, as one of a few codes the yield report counts: the worker's, or read from its reason.
  const kind: HoldCode = code && (HOLD_CODES as readonly string[]).includes(code) ? code : (holdCodeOf(why) as HoldCode);
  if (!why) return { status: 'rejected', error: 'Say why it is set aside, in a sentence.' };
  // Kept and shown to the owner: never a credential.
  if (findSecrets(why).length) return { status: 'rejected', error: 'The reason must not contain a password, key or token.' };
  return db
    .transaction(() => {
      const p = currentPrincipal(db, asked);
      // Not one another connection holds now (WORK_LEASE): only the connection doing it may set it aside.
      const row = db
        // Nor one waiting for the owner: its reason and count are the owner's to see until they return it (verify-12).
        .prepare(`SELECT * FROM work_items WHERE id = @id AND status = 'pending' AND (held_until IS NULL OR held_until <> '${HELD_FOR_OWNER}') AND ${LEASE_FREE_SQL}`)
        .get({ id: workId, lease_now: nowIso(), lease_me: p.id }) as WorkItemRow | undefined;
      // The same answer whatever the reason (missing, done, another worker's routed or held item): it never says which.
      const refuse = { status: 'rejected' as const, error: 'That is not pending work this connection can do.' };
      // Bots never do AI work (they aren't given the work scopes); refused here too.
      if (!row || p.kind === 'agent' || !active(p) || !mayDoTask(p, row.task) || aiPaused(db)) return refuse;
      if (!mayTake(itemRoute(getRoute(db, row.task), row, limitedIds(db)), p.id, row.created_at)) return refuse;
      // Only an item it could be handed: a connection the owner limited can't set aside (or learn of) one it may not read.
      if (!withinItemLimits(db, p, row)) return refuse;
      // Nor one whose records went since it was handed out (any connection): its reason, which may quote them, would keep
      // what a purge removed. Every input must still be readable, and every record its params name still there.
      const ids = JSON.parse(row.input_record_ids) as string[];
      if (readableIds(db, ids, ruleTask(row)).size !== new Set(ids).size || anyRecordGone(db, workRecords(row))) return refuse;
      // Nor after anything was deleted since this connection was last handed it (voice material and records its params
      // no longer name included): the worker fetches it again, as it is now, first.
      const handed = (db.prepare("SELECT MAX(at) AS at FROM audit_log WHERE actor = ? AND action = 'work.next' AND instr(detail, ?) > 0").get(p.id, workId) as { at: string | null }).at;
      if (deletedSince(db, handed ?? row.created_at)) {
        return { status: 'rejected' as const, error: 'Something was deleted since this item was handed out. Fetch it again with tensorbank_next_work, then set it aside if you still need to.' };
      }
      const count = (row.hold_count ?? 0) + 1;
      const needsOwner = count >= HOLD_LIMITS.maxHolds;
      const until = needsOwner ? HELD_FOR_OWNER : new Date(nowMs + HOLD_LIMITS.holdMs).toISOString();
      // Set aside, it is no longer this connection's: when the hold ends it goes to whoever asks (its lease ends here).
      db.prepare('UPDATE work_items SET held_until = ?, hold_reason = ?, hold_code = ?, hold_count = ?, held_by = ?, lease_by = NULL, lease_until = NULL, updated_at = ? WHERE id = ?').run(until, why, kind, count, p.id, nowIso(), workId);
      db.prepare('INSERT INTO work_holds (work_item_id, task, principal_id, code, at) VALUES (?, ?, ?, ?, ?)').run(workId, row.task, p.id, kind, nowIso());
      audit(db, { actor: p.id, action: 'work.hold', target: workId, outcome: 'ok', detail: { task: row.task, holds: count, needs_owner: needsOwner, code: kind } });
      return { status: 'held' as const, work_id: workId, held_until: until, needs_owner: needsOwner };
    })
    .immediate();
}

/** The owner puts a set-aside item back in the queue (its count of holds starts again). Returns whether it was held. */
export function returnWork(db: DB, workId: string): boolean {
  // Only a set-aside still in force: one that lapsed or was taken since is no longer the owner's to return (QC-b1-rc-9).
  return db.prepare("UPDATE work_items SET held_until = NULL, hold_count = 0, updated_at = ? WHERE id = ? AND status = 'pending' AND held_until > ?").run(nowIso(), workId, nowIso()).changes > 0;
}

export function mayDoTask(p: Pick<Principal, 'kind'>, task: string): boolean {
  return task !== IMPORT_TASK || p.kind === 'chatgpt';
}

/** Whether a connection (and the one a dot is named through) is active and not removed. */
function active(p: Principal): boolean {
  return p.status === 'active' && !p.removed_at && (!p.ceiling || active(p.ceiling));
}

function submitInTransaction(db: DB, pb: Playbook, principal: Principal, input: SubmitInput, ip?: string): SubmitOutcome {
  const item = db.prepare('SELECT * FROM work_items WHERE id = ?').get(input.work_id) as WorkItemRow | undefined;
  // Echo the work id only if it looks like one (a pasted credential must not reach the audit log).
  const workRef = /^wrk_[0-9a-z]{26}$/.test(input.work_id) ? input.work_id : '(not a work id)';
  const record = (outcome: 'accepted' | 'rejected' | 'duplicate', errors?: string[]) => {
    if (!item) return;
    db.prepare('INSERT INTO work_submissions (id, work_item_id, principal_id, outcome, errors, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      newId('sub'),
      item.id,
      principal.id,
      outcome,
      errors ? JSON.stringify(errors) : null,
      nowIso(),
    );
    // An accepted result's metrics (Model Lab): the model and effort reported (the model checked by now, as accepted),
    // how long since this connection was handed the item, what it wrote, and how often it was refused first.
    if (outcome === 'accepted') {
      recordMetric(db, {
        work_id: item.id,
        task: judged(item).task,
        eval: item.task === EVAL_TASK,
        principal_id: principal.id,
        model: input.model.trim(),
        effort: input.effort,
        // What it wrote as shown (its title and text), as a trial's sides are measured (QC368-7).
        output_chars: shownLength(input.title.trim(), input.summary_md.trim()),
        rejections: item.rejected_submissions,
      });
      noteRunActivity(db, principal.id, item.id);
    }
  };
  const reject = (errors: string[]): SubmitOutcome => {
    if (item) {
      record('rejected', errors);
      db.prepare('UPDATE work_items SET rejected_submissions = rejected_submissions + 1, updated_at = ? WHERE id = ?').run(nowIso(), item.id);
    }
    audit(db, { actor: principal.id, action: 'work.submit', target: workRef, outcome: 'rejected', detail: { errors }, ip: ip ?? null });
    return { status: 'rejected', work_id: workRef, errors };
  };

  if (!item) return reject(['Unknown work_id. Call tensorbank_next_work to get current work items.']);
  if (item.task !== pb.task) return reject([`Work item belongs to task "${item.task}", not "${pb.task}".`]);
  if (item.status === 'done') {
    // An evaluation, a voice distillation or a bot's index keeps its result elsewhere (eval_outputs, voice_guides,
    // bot_indexes): a retry of the one accepted is told so, as for any work, never refused.
    if (item.task === EVAL_TASK || item.task === VOICE_TASK || item.task === INDEX_TASK || item.task === LIBRARIAN_TASK) {
      const kept = (
        item.task === INDEX_TASK
          ? db.prepare('SELECT id FROM bot_indexes WHERE work_item_id = ?').get(item.id)
          : item.task === LIBRARIAN_TASK
          ? db.prepare("SELECT id FROM librarian_requests WHERE work_item_id = ? AND status = 'ready'").get(item.id)
          : item.task === EVAL_TASK
          ? db.prepare("SELECT run_id AS id FROM eval_outputs WHERE work_id = ? AND status = 'done' UNION ALL SELECT trial_id FROM lab_outputs WHERE work_id = ? AND status = 'done'").get(item.id, item.id)
          : db.prepare('SELECT id FROM voice_guides WHERE work_id = ?').get(item.id)
      ) as { id: string } | undefined;
      if (!kept || principal.read_limits) return reject(['This work item is no longer pending. Call tensorbank_next_work for current work.']);
      record('duplicate');
      return { status: 'already_completed', work_id: item.id, record_id: kept.id };
    }
    // Its result is named only to a connection that may read it (limits tightened since, say).
    const rf = readFilter(currentPrincipal(db, principal));
    const visible = !!item.result_record_id && !!db.prepare(`SELECT 1 FROM records r WHERE r.id = ? AND ${rf.sql}`).get(item.result_record_id, ...rf.args);
    if (!visible) return reject(['This work item is no longer pending. Call tensorbank_next_work for current work.']);
    record('duplicate');
    return { status: 'already_completed', work_id: item.id, record_id: item.result_record_id };
  }
  if (item.status !== 'pending') {
    const by = currentWorkId(db, item.id);
    return reject([
      by !== item.id
        ? `Records this work item was given changed, so it was replaced by work item ${by}. Call tensorbank_next_work with work_id ${by} to get them as they are now, then submit for that item.`
        : 'This work item was cancelled.',
    ]);
  }
  if (!mayTake(itemRoute(getRoute(db, item.task), item, limitedIds(db)), principal.id, item.created_at)) return reject(['This work is routed to another worker for now (Operations → Workers). Call tensorbank_next_work for work that is yours.']);

  const errors: string[] = [];
  if (input.playbook_version !== pb.version) {
    errors.push(`playbook_version ${input.playbook_version} is stale; the current version is ${pb.version}. Call tensorbank_next_work again and follow the current playbook.`);
  } else {
    // The same version number, another text (a promotion, a revert, a repository update since it was handed out): the
    // receipt says which text the result follows; without one, the item must have gone out under the current text only
    // (handed out under two, it can't be told which one a result followed).
    const delivered = item.delivered_sha ? (JSON.parse(item.delivered_sha) as string[]) : [];
    const stale = input.playbook_sha256 !== undefined ? input.playbook_sha256 !== pb.sha256 : delivered.length > 0 && (delivered.length > 1 || delivered[0] !== pb.sha256);
    if (stale) errors.push('The playbook was replaced after this item was handed out. Call tensorbank_next_work again, follow the current playbook, and submit with its playbook_sha256.');
  }
  const title = input.title.trim();
  if (!title || title.length > LIMITS.titleMax) errors.push(`title must be 1-${LIMITS.titleMax} characters.`);
  const model = input.model.trim();
  if (!model || model.length > LIMITS.modelMax) errors.push(`model must be 1-${LIMITS.modelMax} characters.`);
  const summary = input.summary_md.trim();
  if (!summary || summary.length > LIMITS.summaryMax) errors.push(`summary_md must be 1-${LIMITS.summaryMax} characters.`);
  if (input.project !== undefined && input.project.trim().length > 80) errors.push('project must be at most 80 characters.');
  // Everything submitted is stored or echoed, so a credential anywhere refuses the result: the title and text read
  // together as the record holds them (nothing between them: a name in one, its value in the other), and the rest.
  // And each field with each other one, in either order (the model name before the title, say: the record and its
  // enrichment are shown together, QC364-1).
  let across: string[];
  try {
    across = findSecretsAcross([title, model, summary, input.project ?? '', ...(input.quotes ?? []).map((q) => q.text)]);
  } catch (err) {
    if (err instanceof TooManyToCheck) return reject(['The result has too many quotes to check for credentials at once; send fewer.']);
    throw err;
  }
  const secrets = [
    ...new Set([...findSecrets(`${title}\n${summary}`), ...findSecrets([title, model, summary, input.project ?? '', ...(input.quotes ?? []).map((q) => q.text)].join('\n')), ...across]),
  ];
  if (secrets.length) return reject([`The result contains ${secrets.join(' and ')}. Remove it and submit again.`]);

  if (pb.task === VOICE_TASK) {
    // A voice distillation is built from voice items, not records: its evidence is the items it was given (voice.ts
    // applyDistill checks every id), and its result is a proposed guide kept with the profile for the owner to confirm.
    if (errors.length) return reject(errors);
    if (principal.read_limits) return reject(["This connection is limited by the owner and may not read voice material. Leave it for another connection."]);
    // Every string of the guide, its rules and exemplars, as sent (before any check can quote one back): a credential
    // anywhere refuses it.
    const leaves = (v: unknown): string[] => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(leaves) : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...leaves(x)]) : []);
    const found = findSecrets(leaves([input.guide_md, input.rules, input.exemplars]).join('\n'));
    if (found.length) return reject([`The guide contains ${found.join(' and ')}. Remove it and submit again.`]);
    if (!distillCurrent(db, itemParams(item))) {
      refreshDistills(db, String(itemParams(item).profile_id ?? ''));
      return reject(['The voice items this work item was given have changed since (one deleted or excluded, the profile paused or its guide decided), so it was withdrawn. Call tensorbank_next_work for current work.']);
    }
    let stored: ReturnType<typeof applyDistill>;
    try {
      stored = applyDistill(db, itemParams(item), { guide_md: input.guide_md, rules: input.rules, exemplars: input.exemplars }, { work_id: item.id, model, summary_md: summary, principal_id: principal.id });
    } catch (err) {
      if (!(err instanceof VoiceError)) throw err;
      if (err.code === 'not_found' || err.code === 'conflict') {
        // The profile is gone or its guide changed: this item is withdrawn (the profile's next distillation starts afresh).
        db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'invalid', updated_at = ? WHERE id = ?").run(nowIso(), item.id);
      }
      return reject([err.message]);
    }
    db.prepare("UPDATE work_items SET status = 'done', completed_at = ?, updated_at = ? WHERE id = ?").run(nowIso(), nowIso(), item.id);
    record('accepted');
    audit(db, { actor: principal.id, action: 'work.submit', target: item.id, outcome: 'ok', detail: { voice_guide: stored.guide_id, version: stored.version, model, playbook_version: pb.version }, ip: ip ?? null });
    return { status: 'accepted', work_id: item.id, record_id: stored.guide_id, note: `Proposed ${stored.profile}'s voice guide v${stored.version}; the owner confirms it in TensorBank.` };
  }

  if (pb.task === EVAL_TASK) {
    // An evaluation's output is kept with its run (evals.ts) for the owner to compare, never as a record.
    if (errors.length) return reject(errors);
    if (principal.read_limits) return reject(['This connection is limited by the owner and may not do evaluation work. Leave it for another connection.']);
    // Written from inputs as they were handed out: one removed or restricted since withdraws the item (its output too); one
    // changed replaces it, as any work.
    if (evalInvalid(db, item)) {
      withdrawEvalItem(db, item.id);
      return reject(['Records this evaluation item was given have since changed, been removed or been restricted, so the case was withdrawn from the evaluation. Call tensorbank_next_work for current work.']);
    }
    // A Model Lab trial's item keeps its output with the trial (lab.ts), an evaluation's with its run.
    const trial = isTrialWork(db, item.id);
    let kept: { id: string; detail: Record<string, unknown> };
    try {
      const { work_id: _w, playbook_version: _v, model: _m, effort: _e, ...output } = input;
      if (trial) {
        const t = recordTrialOutput(db, item.id, { ...output, title, summary_md: summary }, { model, principal_id: principal.id });
        kept = { id: t.trial_id, detail: { lab_trial: t.trial_id } };
      } else {
        const r = recordEvalOutput(db, item.id, { ...output, title, summary_md: summary }, { model, principal_id: principal.id });
        kept = { id: r.run_id, detail: { eval_run: r.run_id, variant: r.variant } };
      }
    } catch (err) {
      if (!(err instanceof EvalError)) throw err;
      if (err.code !== 'invalid') db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'invalid', updated_at = ? WHERE id = ?").run(nowIso(), item.id);
      return reject([err.message]);
    }
    db.prepare("UPDATE work_items SET status = 'done', completed_at = ?, updated_at = ? WHERE id = ?").run(nowIso(), nowIso(), item.id);
    record('accepted');
    audit(db, { actor: principal.id, action: 'work.submit', target: item.id, outcome: 'ok', detail: { ...kept.detail, model, playbook_version: pb.version }, ip: ip ?? null });
    return { status: 'accepted', work_id: item.id, record_id: kept.id, note: trial ? "Kept for the owner's Model Lab trial (not saved as a record)." : "Kept for the owner's evaluation (not saved as a record)." };
  }

  // Only inputs an app may still read count (a record deleted since queuing can't be cited).
  const records = readableInputs(db, JSON.parse(item.input_record_ids) as string[], ruleTask(item));
  if (synthesisLostInput(item, records) || depsLost(db, item)) {
    // Built on something since removed, made unreadable or rejected: not stored, and queued afresh.
    withdraw(db, item);
    return reject(['Records this work item was given have since been removed, rejected or restricted, so it was withdrawn. Call tensorbank_next_work for current work.']);
  }
  // Written from records that changed since the item was queued (text, title, review state, project or type): not
  // stored. The item is replaced now (replaceChanged): scheduled work is queued afresh, the owner's own request by an
  // item with the same question, which the worker is pointed to.
  if (inputsChanged(db, item)) {
    replaceChanged(db, item);
    const by = currentWorkId(db, item.id);
    return reject([
      by !== item.id
        ? `Records this work item was given changed after it was queued (text, title, review state, project or type), so it was replaced by work item ${by}. Call tensorbank_next_work with work_id ${by} to get them as they are now, then submit for that item.`
        : 'Records this work item was given changed after it was queued (text, title, review state, project or type), so it was withdrawn and queued afresh from them as they are now. Call tensorbank_next_work for the current item.',
    ]);
  }
  const inputIds = [...records.keys()];
  if (principal.read_limits && (carriesOwnerContext(item) || !withinLimits(db, principal, [...inputIds, ...catalogDeps(item)]))) {
    return reject(["This connection is limited by the owner and may not read some of this work item's records. Leave it for another connection."]);
  }
  const inputSet = new Set(inputIds);
  // Citations count in the title too: each must be one of the inputs, and each is a dependency. A bot index update may
  // also cite what the index it updates cited, unchanged since (botindex.ts updatePlan; indexWorkIsCurrent checks them).
  const carried = pb.task === INDEX_TASK && itemParams(item).prev_fp && typeof itemParams(item).prev_fp === 'object' ? Object.keys(itemParams(item).prev_fp as object) : [];
  const citable = new Set([...inputIds, ...carried]);
  const cited = new Set([...summary.matchAll(CITATION_RE)].map((m) => m[1]!));
  if (cited.size === 0) errors.push('summary_md must cite its sources inline as [rec_...] using record_id values from the work item.');
  for (const m of title.matchAll(CITATION_RE)) cited.add(m[1]!);
  for (const id of cited) if (!citable.has(id)) errors.push(`Citation [${id}] is not one of this work item's records.`);
  // A record named by its bare id must be one of the item's records (or, for a bot index, its catalog) too:
  // accepted or refused alike whether or not such a record exists, so a result can't probe for hidden ones.
  // Also the records the inputs themselves cite (an input's text naming one; whoever may read the input may read it).
  // Every stored field counts: commitments' and people's text, who, why, role and organization too (quotes are
  // checked against the inputs verbatim below).
  const citedByInputs = inputIds.length
    ? (db.prepare(`SELECT DISTINCT dst_id FROM edges WHERE rel = 'cites' AND src_id IN (${inputIds.map(() => '?').join(', ')})`).all(...inputIds) as { dst_id: string }[]).map((e) => e.dst_id)
    : [];
  const allowedBare = new Set([...inputIds, ...catalogDeps(item), ...citedByInputs]);
  const structured = JSON.stringify([
    input.project ?? '',
    ...(Array.isArray(input.items) ? (input.items as Record<string, unknown>[]).map((x) => [x?.text, x?.who, x?.why, x?.due_date]) : []),
    ...(Array.isArray(input.people) ? (input.people as Record<string, unknown>[]).map((x) => [x?.name, x?.role, x?.organization]) : []),
  ]);
  if (recordIdsIn(`${title}\n${summary}\n${structured}`).some((other) => !allowedBare.has(other) && !cited.has(other))) errors.push("A record id in the result is not one of this work item's records.");
  const quotes = input.quotes ?? [];
  if (quotes.length > LIMITS.quotesMax) errors.push(`At most ${LIMITS.quotesMax} quotes are allowed.`);
  for (const [i, q] of quotes.slice(0, LIMITS.quotesMax).entries()) {
    const src = inputSet.has(q.record_id) ? records.get(q.record_id) : undefined;
    const text = normalizeText(q.text);
    if (!src) errors.push(`quotes[${i}].record_id is not one of this work item's records.`);
    else if (text.length < LIMITS.quoteMin || text.length > LIMITS.quoteMax) errors.push(`quotes[${i}] must be ${LIMITS.quoteMin}-${LIMITS.quoteMax} characters.`);
    // A digest part quotes its own slice (what it was given), not the rest of the record.
    else if (!normalizeText(digestSlice(itemParams(item), src).body_md).includes(text)) errors.push(`quotes[${i}] does not appear verbatim in ${q.record_id}${itemParams(item).mode === 'part' ? ' (in the part you were given)' : ''}.`);
  }
  let commitmentItems: CommitmentItemInput[] = [];
  let people: PersonInput[] = [];
  if (pb.task === COMMIT_TASK) {
    const v = validateCommitments(input.items, records);
    errors.push(...v.errors);
    commitmentItems = v.items;
    const pv = validatePeople(input.people, records);
    errors.push(...pv.errors);
    people = pv.people;
    // As stored: entries for one entity become one mention (people.ts peopleCredential, QC337-2).
    const recordId = itemParams(item).record_id;
    const joined = pv.errors.length ? [] : peopleCredential(db, people, typeof recordId === 'string' ? recordId : null);
    if (joined.length) errors.push(`Combined by person, the people list contains ${joined.join(' and ')}. Leave credentials out.`);
  }
  // A learn result (lessons.ts): the lessons in its summary, each checked; kept as proposals for the owner, never adopted.
  let lessons: LessonProposal[] = [];
  if (pb.task === LEARN_TASK) {
    const v = validateLessons(db, summary, inputIds);
    errors.push(...v.errors);
    lessons = v.proposals;
  }
  // A Doc Press result (docpress.ts): its edits against the document it was given (as it is now: a change since
  // replaced the item above) and the release's commits; TensorBank applies them.
  let docPlan: { text: string; changed: string[] } | null = null;
  if (pb.task === DOC_TASK) {
    const docId = (itemParams(item).document as { record_id?: unknown } | undefined)?.record_id;
    const plan = planDocResult(db, itemParams(item), typeof docId === 'string' ? records.get(docId)?.body_md : undefined, input.edits, [title, model, summary]);
    errors.push(...plan.errors);
    if (plan.text !== undefined) docPlan = { text: plan.text, changed: plan.changed ?? [] };
  }
  if (errors.length) return reject(errors);

  if (pb.task === INDEX_TASK) {
    // Written for a profile, access or catalog that has changed since (indexWorkIsCurrent): not stored, and asked for again.
    if (!indexWorkIsCurrent(db, itemParams(item))) {
      requeueIndex(db, item.id, itemParams(item));
      return reject(["The bot's brief, access or catalog changed after this index was asked for, so it was asked for again. Call tensorbank_next_work for the current request."]);
    }
    // A bot's index is kept apart from records (botindex.ts), so only that bot can read it.
    const stored = storeIndex(db, { id: item.id, input_record_ids: item.input_record_ids, params: itemParams(item) }, { title, body_md: summary, model, playbook_version: pb.version });
    if (!stored.ok) {
      db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'invalid', updated_at = ? WHERE id = ?").run(nowIso(), item.id);
      return reject([stored.error]);
    }
    db.prepare("UPDATE work_items SET status = 'done', completed_at = ?, updated_at = ? WHERE id = ?").run(nowIso(), nowIso(), item.id);
    record('accepted');
    audit(db, { actor: principal.id, action: 'work.submit', target: item.id, outcome: 'ok', detail: { index_id: stored.index_id, model, playbook_version: pb.version }, ip: ip ?? null });
    return { status: 'accepted', work_id: item.id, record_id: stored.index_id, note: `This is ${stored.bot}'s index; only ${stored.bot} can read it.` };
  }

  if (pb.task === LIBRARIAN_TASK) {
    // A brief is kept apart from records (librarian.ts), so only the bot that asked can read it.
    const stored = storeBrief(db, { id: item.id, input_record_ids: item.input_record_ids, params: itemParams(item) }, { title, body_md: summary, model, playbook_version: pb.version, cited: [...cited] });
    if (!stored.ok) {
      // Only work no longer wanted is cancelled; a result the writer can correct leaves it waiting (QC409-3).
      if (!stored.retry) db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'invalid', updated_at = ? WHERE id = ?").run(nowIso(), item.id);
      return reject([stored.error]);
    }
    db.prepare("UPDATE work_items SET status = 'done', completed_at = ?, updated_at = ? WHERE id = ?").run(nowIso(), nowIso(), item.id);
    record('accepted');
    audit(db, { actor: principal.id, action: 'work.submit', target: item.id, outcome: 'ok', detail: { request_id: stored.request_id, model, playbook_version: pb.version }, ip: ip ?? null });
    return { status: 'accepted', work_id: item.id, record_id: stored.request_id, note: `This is a brief for ${stored.bot}; only ${stored.bot} can read it.` };
  }

  const projects = new Set([...records.values()].map((r) => r.project));
  // The result is stale from the start if an input changed after it was queued (the model may
  // have read either version) or was itself already stale.
  const params = itemParams(item);
  const queuedFp = (params.input_fp ?? {}) as Record<string, string>;
  const queuedSha = (params.input_sha ?? {}) as Record<string, string>; // items queued before fingerprints
  const fpVersion = typeof params.fp_v === 'number' ? params.fp_v : 1;
  const changed = (r: RecordRow) => {
    if (confirmationWithdrawn(params, r)) return true;
    const part = partOf(params, r.id);
    if (part) return partChanged(part, r, r.body_md.slice(part.start, part.end), r.body_md.length);
    return queuedFp[r.id] !== undefined ? queuedFp[r.id] !== inputFingerprint(r, fpVersion) : queuedSha[r.id] !== undefined && queuedSha[r.id] !== r.body_sha256;
  };
  // An input that was queued but can no longer be read (deleted, purged, fixtures cleared) changed
  // too: the model may have used it.
  const queuedIds = JSON.parse(item.input_record_ids) as string[];
  const lostInput = queuedIds.some((qid) => !records.has(qid));
  // An input's own staleness, or a change since it was queued. (Not staleness further up, through what a source input
  // cites: the dependency triggers mark existing results when that changes, and a result written now is current against
  // its inputs as they are; holding it stale would have the schedules rewrite it for as long as that upstream stays
  // stale. QC360-3, accepted.)
  const staleInputs = lostInput || [...records.values()].some((r) => r.stale === 1 || changed(r));
  // What the result is: a summary, a digest (or one part of one), a project brief, an answer.
  let resultType = pb.task === 'summarize' ? 'summary' : pb.task;
  let resultProject = projects.size === 1 ? [...projects][0]! : null;
  let resultDate: string | null = null;
  if (pb.task === DIGEST_TASK) {
    if (params.mode === 'part') resultType = 'digest-part';
    // A digest belongs to its record's project; for a record with none (a session started outside
    // a project folder), the project the writer recognised.
    const source = typeof params.record_id === 'string' ? getRecord(db, params.record_id) : undefined;
    resultProject = source?.project ?? (params.mode !== 'part' && input.project?.trim() ? canonicalProject(db, input.project.trim()) : null);
    // It describes the record as of its last change, not the day it was written.
    if (source) resultDate = source.source_modified_at ?? source.source_created_at ?? source.created_at;
  }
  if (pb.task === BRIEF_TASK && typeof params.project === 'string') resultProject = params.project;
  if (pb.task === CONFLICTS_TASK) resultType = 'conflict-report';
  if (pb.task === DOC_TASK) resultType = 'change-brief';
  if (pb.task === COMMIT_TASK) {
    resultType = 'commitments';
    const source = typeof params.record_id === 'string' ? getRecord(db, params.record_id) : undefined;
    resultProject = source?.project ?? resultProject;
  }
  const recordId = (() => {
    const id = insertRecord(db, {
      kind: 'derived',
      type: resultType,
      title,
      project: resultProject,
      source: principal.kind,
      bodyMd: summary,
      originKind: principal.kind === 'agent' ? 'agent' : 'ai',
      originPrincipalId: principal.id,
      actor: principal.id,
      reviewState: 'unreviewed',
      isFixture: item.is_fixture === 1,
      sourceCreatedAt: resultDate,
    });
    // The result depends on every input it was given, including any that became unreadable since
    // (it may hold what they said): those edges keep it as restricted as they are (lineage). An
    // input that no longer exists at all leaves nothing to check against, so the result is blocked.
    const existing = getRecords(db, queuedIds);
    // That the result was made from its inputs is TensorBank's own record; what else it cites, the worker's inference.
    const worker: EdgeBy = { origin: principal.kind === 'agent' ? 'agent' : 'ai', principalId: principal.id };
    for (const src of queuedIds) if (existing.has(src)) addEdge(db, id, src, 'derived_from', { origin: 'system' });
    for (const src of cited) addEdge(db, id, src, 'cites', worker);
    // Any other record the result names by its bare id (echoed from an input's text) is a dependency too.
    for (const other of recordIdsIn(`${title}\n${summary}`)) if (other !== id && !cited.has(other) && getRecord(db, other)) addEdge(db, id, other, 'cites', worker);
    if (queuedIds.some((q) => !existing.has(q))) db.prepare('UPDATE records SET lineage_blocked = 1 WHERE id = ?').run(id);
    if (staleInputs) db.prepare('UPDATE records SET stale = 1 WHERE id = ?').run(id);
    db.prepare(
      'INSERT INTO enrichments (id, record_id, task, playbook_version, playbook_sha256, model_reported, principal_id, work_item_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(newId('enr'), id, pb.task, pb.version, pb.sha256, model, principal.id, item.id, nowIso());
    db.prepare("UPDATE work_items SET status = 'done', result_record_id = ?, completed_at = ?, updated_at = ? WHERE id = ?").run(id, nowIso(), nowIso(), item.id);
    // Whether it found anything, for the yield report (yield.ts): a check with no contradictions, a reading with no items
    // and no people.
    const empty = pb.task === CONFLICTS_TASK ? /^no contradictions\b/i.test(title.trim()) : pb.task === COMMIT_TASK ? commitmentItems.length === 0 && people.length === 0 : null;
    if (empty !== null) db.prepare('UPDATE work_items SET result_empty = ? WHERE id = ?').run(empty ? 1 : 0, item.id);
    // A synthesis requested for a graph topic becomes that topic's summary.
    const nodeId = params.node_id;
    // A node changed since the work was queued (members added, a member edited) keeps its staleness:
    // this summary was written from the older membership.
    if (typeof nodeId === 'string') {
      db.prepare(
        'UPDATE nodes SET synthesis_record_id = @id, stale = CASE WHEN @stale = 1 THEN 1 WHEN updated_at >= @queued THEN stale ELSE 0 END, updated_at = @now WHERE id = @node',
      ).run({ id, stale: staleInputs ? 1 : 0, queued: typeof params.queued_at === 'string' ? params.queued_at : item.created_at, now: nowIso(), node: nodeId });
    }
    if (pb.task === DIGEST_TASK) afterDigest(db, params, id);
    if (pb.task === BRIEF_TASK) afterBrief(db, params, id);
    if (pb.task === LEARN_TASK) afterLearn(db, params, item.id, id, lessons, inputIds);
    if (pb.task === CONFLICTS_TASK) afterConflicts(db, params, title, id);
    if (pb.task === BRIEFING_TASK) afterBriefing(db, params, id);
    if (pb.task === DOC_TASK && docPlan) afterDocPress(db, params, id, docPlan, principal, model, { version: pb.version, sha256: pb.sha256 }, item.id);
    // An answer (to a question the owner asked or watches) repeats the owner's question, as its title if nothing else, and
    // a topic summary its title: for the owner's own apps only, and not for one the owner limited (private context: the
    // owner's words can't be checked against its limits).
    if (repeatsOwnerWords(item)) markPrivateContext(db, id);
    if (pb.task === COMMIT_TASK) {
      afterCommitments(db, params, id, commitmentItems);
      if (typeof params.record_id === 'string') afterPeople(db, params.record_id, id, people);
    }
    record('accepted');
    return id;
  })();
  const offModel = !modelMatches(pb, model);
  audit(db, {
    actor: principal.id,
    action: 'work.submit',
    target: item.id,
    outcome: 'ok',
    detail: { record_id: recordId, model, playbook_version: pb.version, ...(offModel ? { recommended_models: pb.models } : {}) },
    ip: ip ?? null,
  });
  return offModel
    ? { status: 'accepted', work_id: item.id, record_id: recordId, note: `This playbook is tuned for ${pb.models.join(' or ')}; the result was saved and marked as made by ${model}.` }
    : { status: 'accepted', work_id: item.id, record_id: recordId };
}
