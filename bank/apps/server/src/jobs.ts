import { askEvidence } from './askq.js';
import { describeRule, type ScheduleRule } from './cron.js';
import { foldCase, type DB } from './db/db.js';
import { refreshBriefWork } from './digests.js';
import { getPrincipal } from './principals.js';
import { RecordError, recordIdsIn } from './records.js';
import { createKindSchedule, deleteSchedule, registerScheduleKind, SCHEDULE_LIMITS, type ScheduleView } from './scheduler.js';
import { findSecretsAcross } from './secrets.js';
import { newId, nowIso } from './util.js';
import type { VectorIndex } from './vectors/index.js';
import { createWorkItem, currentWorkId } from './work.js';

// "Make this repeatable" (E, docs/jobs.md): a run the owner liked (a question asked in Ask, a project's brief) kept as
// a repeatable job. A job is versioned (each change of what it does is a new version, the old ones kept) and
// parameterised (a question with {placeholders}, each with its default); it records the connections it needs, its
// completion criteria (done within so many hours) and its budget (runs a day on its schedule). It runs on its own
// schedule (scheduler.ts, kind job.run: timed and paused in Operations → Schedules), and only within the standing
// grant the owner gives it: so many runs, until a date. Reuse never carries an approval forward: what a run produces is
// unreviewed, as any new answer or brief, whatever the owner thought of the run it came from. No workflow language, no
// branching: one step, the same each time. TensorSquare's multi-agent templates are its own.

export const JOB_KIND = 'job.run';

export const JOB_LIMITS = {
  nameMax: 80,
  questionMax: 500,
  parameters: 5,
  paramValueMax: 200,
  deadlineHoursMax: 168,
  deadlineHoursDefault: 24,
  grantRunsMax: 1000,
  grantDaysMax: 366,
  jobsMax: 50,
};

export class JobError extends RecordError {}

export interface JobParameter {
  name: string;
  label: string;
  default: string;
}

export interface JobDefinition {
  kind: 'ask' | 'brief';
  /** Ask: the question, which may name {parameters}. */
  question?: string;
  /** Ask: the project its evidence is from (optional); brief: the project. */
  project?: string | null;
  parameters: JobParameter[];
  /** Connections that must be active for a run (the worker that answers, say). */
  connections: string[];
  /**
   * Set when a deleted record took the project this job was limited to (deletion.ts, QC396-3): it is refused (never run
   * over every project) until the owner gives it a project again.
   */
  scope_removed?: boolean;
  /** Done: its work done within so many hours of the run. */
  criteria: { deadline_hours: number };
}

const PARAM = /^[a-z][a-z0-9_]{0,30}$/;
const placeholders = (s: string) => [...s.matchAll(/\{([a-z][a-z0-9_]{0,30})\}/g)].map((m) => m[1]!);

/** A definition checked and normalised; refused with what is wrong. */
export function checkDefinition(db: DB, d: Partial<JobDefinition>): JobDefinition {
  if (d.kind !== 'ask' && d.kind !== 'brief') throw new JobError('A job asks a question or refreshes a project’s brief.');
  const parameters = (d.parameters ?? []).map((p) => ({ name: String(p.name ?? '').trim(), label: String(p.label ?? p.name ?? '').trim().slice(0, 60), default: String(p.default ?? '').trim() }));
  if (parameters.length > JOB_LIMITS.parameters) throw new JobError(`At most ${JOB_LIMITS.parameters} parameters.`);
  for (const p of parameters) {
    if (!PARAM.test(p.name)) throw new JobError('A parameter’s name is lower-case letters, digits and _, starting with a letter.');
    if (p.default.length > JOB_LIMITS.paramValueMax) throw new JobError(`A parameter’s value is up to ${JOB_LIMITS.paramValueMax} characters.`);
  }
  if (new Set(parameters.map((p) => p.name)).size !== parameters.length) throw new JobError('Two parameters have the same name.');
  const question = d.kind === 'ask' ? String(d.question ?? '').trim() : undefined;
  if (d.kind === 'ask') {
    if (!question || question.length < 3 || question.length > JOB_LIMITS.questionMax) throw new JobError(`The question is 3-${JOB_LIMITS.questionMax} characters.`);
    const undeclared = placeholders(question).filter((n) => !parameters.some((p) => p.name === n));
    if (undeclared.length) throw new JobError(`The question names {${undeclared[0]}}, which isn’t one of its parameters.`);
  } else if (parameters.length) throw new JobError('A brief job has no parameters: it refreshes one project’s brief.');
  const project = (d.project ?? '').toString().trim().slice(0, 80) || null;
  if (d.kind === 'brief' && !project) throw new JobError('Name the project whose brief it refreshes.');
  const connections = [...new Set(d.connections ?? [])];
  for (const c of connections) {
    const p = getPrincipal(db, c);
    if (!p || p.removed_at || p.kind === 'agent') throw new JobError('A job needs your app connections (the one that does its work), not bots.');
  }
  const deadline = d.criteria?.deadline_hours ?? JOB_LIMITS.deadlineHoursDefault;
  if (!Number.isInteger(deadline) || deadline < 1 || deadline > JOB_LIMITS.deadlineHoursMax) throw new JobError(`Done within 1-${JOB_LIMITS.deadlineHoursMax} hours.`);
  const def: JobDefinition = { kind: d.kind, ...(question !== undefined ? { question } : {}), project, parameters, connections, criteria: { deadline_hours: deadline }, ...(d.scope_removed && !project ? { scope_removed: true } : {}) };
  if (findSecretsAcross([question ?? '', project ?? '', ...parameters.flatMap((p) => [p.name, p.label, p.default])]).length) throw new JobError('A job must not contain credentials.');
  // A record named by its id is this bank's (QC396-12): an export would carry it, and a job's words are the owner's
  // own, not a citation. Records are found for each run by the question.
  if ([question ?? '', project ?? '', ...parameters.flatMap((p) => [p.name, p.label, p.default])].some((t) => recordIdsIn(t).length)) throw new JobError('Name what a job is about in words, not by record ids.');
  return def;
}

/**
 * A job's own words, all together (QC397-3): its name with its question, project and parameters, held to no
 * credentials across them and no record ids, as everything stored and shown with it.
 */
function checkJobText(name: string, def: JobDefinition): void {
  const fields = [name, def.question ?? '', def.project ?? '', ...def.parameters.flatMap((p) => [p.name, p.label, p.default])];
  if (findSecretsAcross(fields).length) throw new JobError('A job must not contain credentials (alone or across its name and question).');
  if (recordIdsIn(name).length) throw new JobError('Name what a job is about in words, not by record ids.');
}

interface JobRow {
  id: string;
  name: string;
  kind: 'ask' | 'brief';
  version: number;
  definition: string;
  schedule_id: string | null;
  created_from: string | null;
  grant_runs_left: number | null;
  grant_until: string | null;
  granted_at: string | null;
  created_at: string;
  updated_at: string;
}

const jobRow = (db: DB, id: string) => db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | undefined;

/**
 * A job made from a run: a question asked in Ask (its question and project; the connection that answered it), or a
 * project's brief. What the owner thought of that run (an answer confirmed) is not kept with it.
 */
export function jobFrom(db: DB, from: { kind: 'ask'; work_id: string } | { kind: 'brief'; project: string }): { name: string; definition: JobDefinition; created_from: string } {
  if (from.kind === 'brief') {
    const def = checkDefinition(db, { kind: 'brief', project: from.project, parameters: [], connections: [] });
    return { name: `Brief: ${def.project}`.slice(0, JOB_LIMITS.nameMax), definition: def, created_from: JSON.stringify({ kind: 'brief', project: def.project }) };
  }
  const w = db.prepare("SELECT id, params FROM work_items WHERE id = ? AND task = 'answer'").get(currentWorkId(db, from.work_id)) as { id: string; params: string | null } | undefined;
  if (!w) throw new JobError('No such question.', 'not_found');
  const p = (w.params ? JSON.parse(w.params) : {}) as { question?: string; project?: string | null };
  const answeredBy = (db.prepare("SELECT e.principal_id FROM work_items wi JOIN enrichments e ON e.record_id = wi.result_record_id WHERE wi.id = ? LIMIT 1").get(w.id) as { principal_id: string } | undefined)?.principal_id;
  const connections = answeredBy && getPrincipal(db, answeredBy)?.kind !== 'agent' ? [answeredBy] : [];
  const def = checkDefinition(db, { kind: 'ask', question: p.question ?? '', project: p.project ?? null, parameters: [], connections });
  return { name: `Ask: ${def.question!.slice(0, 60)}`.slice(0, JOB_LIMITS.nameMax), definition: def, created_from: JSON.stringify({ kind: 'ask', work_id: w.id }) };
}

/** Saves a job (version 1) with its own schedule (weekly by default; no grant yet, so it runs only once given one). */
export function createJob(db: DB, f: { name: string; definition: Partial<JobDefinition>; created_from?: string | null; rule?: unknown }): string {
  return db.transaction(() => {
    if ((db.prepare('SELECT COUNT(*) AS n FROM jobs').get() as { n: number }).n >= JOB_LIMITS.jobsMax) throw new JobError(`At most ${JOB_LIMITS.jobsMax} repeatable jobs.`);
    const name = f.name.trim().slice(0, JOB_LIMITS.nameMax);
    if (!name) throw new JobError('Give the job a name.');
    const def = checkDefinition(db, f.definition);
    checkJobText(name, def);
    const id = newId('job');
    const now = nowIso();
    const schedule = createKindSchedule(db, { kind: JOB_KIND, name: scheduleName(name), rule: f.rule ?? { type: 'daily', at: '08:00', days: [1] } });
    db.prepare('INSERT INTO jobs (id, name, kind, version, definition, schedule_id, created_from, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)').run(
      id,
      name,
      def.kind,
      JSON.stringify(def),
      schedule.id,
      f.created_from ?? null,
      now,
      now,
    );
    db.prepare('INSERT INTO job_versions (job_id, version, definition, created_at) VALUES (?, 1, ?, ?)').run(id, JSON.stringify(def), now);
    return id;
  })();
}

/**
 * A job brought in from a package (packages.ts, K): every version checked as it would have been saved and kept as it
 * was, not replayed as the owner's edits (a suspension a deleted project left stays: QC400-15). All or nothing (QC400-14):
 * a version refused leaves no job. No connections (none are here), grant or runs; its own schedule as a new job's.
 */
export interface JobImport {
  name: string;
  defs: { def: JobDefinition; at: string }[];
}

/**
 * What importJob would write, worked out without writing anything (CQ401-1): the preview counts by it, and the import
 * writes by it. Refused (JobError) as it would be. How many jobs there may be is checked as it is written.
 */
export function planJobImport(db: DB, f: { name: string; kind: string; versions: { definition: Partial<JobDefinition>; created_at?: string }[] }): JobImport {
  const name = f.name.trim().slice(0, JOB_LIMITS.nameMax);
  if (!name) throw new JobError('Give the job a name.');
  if (f.kind !== 'ask' && f.kind !== 'brief') throw new JobError('A job asks a question or refreshes a project’s brief.');
  if (!f.versions.length) throw new JobError('A job has at least one version.');
  const defs = f.versions.map((v) => {
    const def = checkDefinition(db, { ...v.definition, kind: f.kind as JobDefinition['kind'], connections: [] });
    checkJobText(name, def);
    return { def, at: v.created_at && !Number.isNaN(Date.parse(v.created_at)) ? new Date(v.created_at).toISOString() : nowIso() };
  });
  return { name, defs };
}

export function importJob(db: DB, plan: JobImport): string {
  return db.transaction(() => {
    if ((db.prepare('SELECT COUNT(*) AS n FROM jobs').get() as { n: number }).n >= JOB_LIMITS.jobsMax) throw new JobError(`At most ${JOB_LIMITS.jobsMax} repeatable jobs.`);
    const { name, defs } = plan;
    const id = newId('job');
    const now = nowIso();
    const last = defs[defs.length - 1]!.def;
    const schedule = createKindSchedule(db, { kind: JOB_KIND, name: scheduleName(name), rule: { type: 'daily', at: '08:00', days: [1] } });
    db.prepare('INSERT INTO jobs (id, name, kind, version, definition, schedule_id, created_from, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      id,
      name,
      last.kind,
      defs.length,
      JSON.stringify(last),
      schedule.id,
      JSON.stringify({ kind: 'package' }),
      defs[0]!.at,
      now,
    );
    const ver = db.prepare('INSERT INTO job_versions (job_id, version, definition, created_at) VALUES (?, ?, ?, ?)');
    defs.forEach((d, i) => ver.run(id, i + 1, JSON.stringify(d.def), d.at));
    return id;
  })();
}

/** Changes a job: its name, or what it does (a new version; the old kept). Its kind stays. */
export function updateJob(db: DB, id: string, f: { name?: string; definition?: Partial<JobDefinition> }): void {
  db.transaction(() => {
    const j = jobRow(db, id);
    if (!j) throw new JobError('No such job.', 'not_found');
    const now = nowIso();
    const name = f.name !== undefined ? f.name.trim().slice(0, JOB_LIMITS.nameMax) : j.name;
    if (!name) throw new JobError('Give the job a name.');
    let def = JSON.parse(j.definition) as JobDefinition;
    if (f.definition) {
      // Giving it a project (or none, deliberately) is the owner's choice of scope: a scope a deletion took is restored by it.
      const merged = { ...def, ...f.definition, kind: j.kind };
      if ('project' in f.definition) merged.scope_removed = false;
      def = checkDefinition(db, merged);
    }
    // The name and definition as they will be, together (QC397-3).
    checkJobText(name, def);
    if (name !== j.name) {
      db.prepare('UPDATE jobs SET name = ?, updated_at = ? WHERE id = ?').run(name, now, id);
      // Its schedule's name follows, unless the owner named it themselves (CQ397-3).
      if (j.schedule_id) db.prepare('UPDATE schedules SET name = ? WHERE id = ? AND name = ?').run(scheduleName(name), j.schedule_id, scheduleName(j.name));
    }
    if (JSON.stringify(def) !== j.definition) {
      db.prepare('UPDATE jobs SET version = version + 1, definition = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(def), now, id);
      db.prepare('INSERT INTO job_versions (job_id, version, definition, created_at) VALUES (?, ?, ?, ?)').run(id, j.version + 1, JSON.stringify(def), now);
    }
  })();
}

/** The name a job's own schedule is given. */
const scheduleName = (jobName: string) => `Job: ${jobName}`.slice(0, SCHEDULE_LIMITS.nameMax);

/** The standing grant a job runs within: so many runs, until a date (inclusive, the bank's day as UTC). */
export function setJobGrant(db: DB, id: string, grant: { runs: number; until: string } | null, nowMs = Date.now()): void {
  if (!jobRow(db, id)) throw new JobError('No such job.', 'not_found');
  if (!grant) {
    db.prepare('UPDATE jobs SET grant_runs_left = NULL, grant_until = NULL, granted_at = NULL, updated_at = ? WHERE id = ?').run(nowIso(), id);
    return;
  }
  if (!Number.isInteger(grant.runs) || grant.runs < 1 || grant.runs > JOB_LIMITS.grantRunsMax) throw new JobError(`Allow 1-${JOB_LIMITS.grantRunsMax} runs.`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(grant.until)) throw new JobError('Give the last day as YYYY-MM-DD.');
  const end = Date.parse(`${grant.until}T23:59:59.999Z`);
  if (!Number.isFinite(end) || end < nowMs || end > nowMs + JOB_LIMITS.grantDaysMax * 86400_000) throw new JobError(`The grant ends within ${JOB_LIMITS.grantDaysMax} days from today.`);
  db.prepare('UPDATE jobs SET grant_runs_left = ?, grant_until = ?, granted_at = ?, updated_at = ? WHERE id = ?').run(grant.runs, new Date(end).toISOString(), nowIso(), nowIso(), id);
}

export function deleteJob(db: DB, id: string): boolean {
  return db.transaction(() => {
    const j = jobRow(db, id);
    if (!j) return false;
    db.prepare('DELETE FROM jobs WHERE id = ?').run(id);
    if (j.schedule_id) deleteSchedule(db, j.schedule_id);
    return true;
  })();
}

export type JobRunState = 'queued' | 'met' | 'missed' | 'refused' | 'skipped';

function recordRun(db: DB, j: JobRow, state: JobRunState, detail: string, nowMs: number, work: string | null = null, deadlineHours = 0): JobRunState {
  db.prepare('INSERT INTO job_runs (id, job_id, version, work_id, state, detail, due_by, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    newId('jrn'),
    j.id,
    j.version,
    work,
    state,
    detail,
    work ? new Date(nowMs + deadlineHours * 3600_000).toISOString() : null,
    new Date(nowMs).toISOString(),
    state === 'queued' ? null : new Date(nowMs).toISOString(),
  );
  return state;
}

/**
 * Why a job may not run now, read as it is now (its grant, its connections, its scope), or null when it may. Checked
 * before the run starts and again in the transaction that queues its work (QC396-2), with the time then.
 */
function refusal(db: DB, j: JobRow, def: JobDefinition, nowMs: number): string | null {
  if (j.grant_runs_left === null || j.grant_until === null) return 'No standing grant: allow it some runs first.';
  if (j.grant_runs_left <= 0) return 'Its grant is used up.';
  if (Date.parse(j.grant_until) < nowMs) return 'Its grant has ended.';
  if (def.scope_removed) return 'Its project was removed with a deleted record: give it a project again.';
  if (def.kind === 'ask' && !def.question) return 'Its question was removed with a deleted record.';
  for (const c of def.connections) {
    const p = getPrincipal(db, c);
    if (!p || p.status !== 'active' || p.removed_at) return `${p?.name ?? 'A connection it needs'} is not active.`;
  }
  return null;
}

/**
 * One run of a job: refused without a standing grant (none, used up, past its day), with a connection it needs not
 * active, or with its scope or question taken by a deletion; skipped while its last run is still open, or when there
 * is nothing to do (no records match the question, the brief is up to date). Otherwise its work is queued (an answer
 * from evidence found now, a brief refresh), and the grant is a run less: the work, the debit and the run's record in
 * one transaction, which reads the job again (its definition unchanged since the run began, QC396-4; no other run
 * open, QC396-7). Parameter values given (Run now) are used for that run only.
 */
export async function runJob(db: DB, vectors: VectorIndex | undefined, id: string, opts: { values?: Record<string, string>; nowMs?: number } = {}): Promise<{ state: JobRunState; detail: string }> {
  const at = () => opts.nowMs ?? Date.now();
  const j = jobRow(db, id);
  if (!j) return { state: 'refused', detail: 'The job is gone.' };
  const def = JSON.parse(j.definition) as JobDefinition;
  const done = (state: JobRunState, detail: string) => ({ state: recordRun(db, j, state, detail, at()), detail });
  // Its last run as it stands now (done or withdrawn since the last hourly pass: QC397-8), before asking if one is open.
  progressJobRuns(db, at(), id);
  const first = refusal(db, j, def, at());
  if (first) return done('refused', first);
  if (db.prepare("SELECT 1 FROM job_runs WHERE job_id = ? AND state = 'queued'").get(id)) return done('skipped', 'Its last run is still open.');
  /** The commit: everything read again as it is now, then the work queued, debited and recorded together. */
  const commit = (queue: () => { work_id: string | null; skipped?: string }) =>
    db.transaction(() => {
      const now = jobRow(db, id);
      // Deleted meanwhile: refused, and nothing recorded against a job that is gone (QC397-12).
      if (!now) return { state: 'refused' as const, detail: 'The job was removed meanwhile.' };
      if (now.definition !== j.definition || now.version !== j.version) return done('refused', 'It changed meanwhile (edited, or a deletion took some of its words).');
      progressJobRuns(db, at(), id);
      const why = refusal(db, now, JSON.parse(now.definition) as JobDefinition, at());
      if (why) return done('refused', why);
      if (db.prepare("SELECT 1 FROM job_runs WHERE job_id = ? AND state = 'queued'").get(id)) return done('skipped', 'Its last run is still open.');
      const q = queue();
      if (!q.work_id) return done('skipped', q.skipped ?? 'Nothing to do.');
      if (db.prepare('UPDATE jobs SET grant_runs_left = grant_runs_left - 1 WHERE id = ? AND grant_runs_left > 0').run(id).changes !== 1) throw new JobError('Its grant changed meanwhile.', 'conflict');
      const detail = `Queued; done if written within ${def.criteria.deadline_hours} hours.`;
      return { state: recordRun(db, j, 'queued', detail, at(), q.work_id, def.criteria.deadline_hours), detail };
    })();
  if (def.kind === 'brief') {
    // The brief planned, debited and recorded in one transaction (QC396-8).
    return commit(() => {
      const r = refreshBriefWork(db, def.project!, at());
      if (r.work_id) return { work_id: r.work_id };
      return { work_id: null, skipped: r.plan === 'current' ? 'The brief is up to date.' : r.plan === 'waiting' ? 'Waiting for the project’s digests.' : r.plan === 'queued_already' ? 'A brief is already queued.' : 'Not enough records for a brief.' };
    });
  }
  const values = Object.fromEntries(def.parameters.map((p) => [p.name, (opts.values?.[p.name] ?? p.default).slice(0, JOB_LIMITS.paramValueMax)]));
  const question = def.question!.replace(/\{([a-z][a-z0-9_]{0,30})\}/g, (m, n: string) => values[n] ?? m).trim();
  // As Ask checks what it stores and sends: the question and project together (QC396-1), and no record ids.
  if (findSecretsAcross([question, def.project ?? '']).length) return done('refused', 'Its question and project, as filled in, would contain credentials.');
  if (recordIdsIn(question).length) return done('refused', 'Its question, as filled in, names a record by its id.');
  const { evidence } = await askEvidence(db, vectors, question, def.project ?? null);
  return commit(() => {
    if (!evidence.length) return { work_id: null, skipped: 'No records match its question now.' };
    return { work_id: createWorkItem(db, 'answer', evidence.map((e) => e.id), evidence.every((e) => e.is_fixture === 1), { question, project: def.project ?? null }) };
  });
}

/**
 * Open runs judged against their criteria (hourly, and when the jobs are listed): met when their work is done (the
 * item it became, if replaced) by the deadline; missed when it was withdrawn, or isn't done by then.
 */
export function progressJobRuns(db: DB, nowMs = Date.now(), jobId?: string): number {
  let n = 0;
  const finish = db.prepare('UPDATE job_runs SET state = ?, detail = ?, finished_at = ? WHERE id = ? AND state = ?');
  const open = jobId ? db.prepare("SELECT id, work_id, due_by FROM job_runs WHERE state = 'queued' AND job_id = ?").all(jobId) : db.prepare("SELECT id, work_id, due_by FROM job_runs WHERE state = 'queued'").all();
  for (const r of open as { id: string; work_id: string; due_by: string }[]) {
    // When it was done (completed_at: a later change, such as a purge scrubbing it, moves updated_at only: QC396-13).
    const w = db.prepare('SELECT status, COALESCE(completed_at, updated_at) AS done_at, cancel_reason FROM work_items WHERE id = ?').get(currentWorkId(db, r.work_id)) as { status: string; done_at: string; cancel_reason: string | null } | undefined;
    const at = new Date(nowMs).toISOString();
    if (w?.status === 'done') n += finish.run(w.done_at <= r.due_by ? 'met' : 'missed', w.done_at <= r.due_by ? 'Done in time.' : 'Done, but after its deadline.', w.done_at, r.id, 'queued').changes;
    else if (!w || w.status === 'cancelled') n += finish.run('missed', `Withdrawn (${(w?.cancel_reason ?? 'gone').replace(/_/g, ' ')}).`, at, r.id, 'queued').changes;
    else if (Date.parse(r.due_by) < nowMs) n += finish.run('missed', 'Not done by its deadline.', at, r.id, 'queued').changes;
  }
  return n;
}

export interface JobView {
  id: string;
  name: string;
  kind: 'ask' | 'brief';
  version: number;
  definition: JobDefinition;
  connections: { id: string; name: string; active: boolean }[];
  schedule: Pick<ScheduleView, 'id' | 'rule_text' | 'enabled' | 'next_run_at'> | null;
  grant: { runs_left: number; until: string; granted_at: string } | null;
  runs: { id: string; version: number; state: JobRunState; detail: string | null; work_id: string | null; result_record_id: string | null; due_by: string | null; started_at: string; finished_at: string | null }[];
  version_count: number;
  versions: { version: number; created_at: string }[];
  created_at: string;
}

export function listJobs(db: DB): JobView[] {
  progressJobRuns(db);
  const seen = new Map<string, ReturnType<typeof getPrincipal>>();
  const principal = (c: string) => {
    if (!seen.has(c)) seen.set(c, getPrincipal(db, c));
    return seen.get(c);
  };
  return (db.prepare('SELECT * FROM jobs ORDER BY created_at DESC').all() as JobRow[]).map((j) => {
    const def = JSON.parse(j.definition) as JobDefinition;
    // What the screen shows of its schedule, read directly (CQ397-2: not a whole schedule view per job).
    const sr = j.schedule_id ? (db.prepare('SELECT id, rule, enabled, next_run_at FROM schedules WHERE id = ?').get(j.schedule_id) as { id: string; rule: string; enabled: number; next_run_at: string | null } | undefined) : undefined;
    const s = sr ? { id: sr.id, rule_text: describeRule(JSON.parse(sr.rule) as ScheduleRule), enabled: sr.enabled === 1, next_run_at: sr.next_run_at } : null;
    return {
      id: j.id,
      name: j.name,
      kind: j.kind,
      version: j.version,
      definition: def,
      connections: def.connections.map((c) => {
        const p = principal(c);
        return { id: c, name: p?.name ?? 'a removed connection', active: !!p && p.status === 'active' && !p.removed_at };
      }),
      schedule: s,
      grant: j.grant_runs_left !== null && j.grant_until ? { runs_left: j.grant_runs_left, until: j.grant_until, granted_at: j.granted_at! } : null,
      runs: (db.prepare('SELECT id, version, state, detail, work_id, due_by, started_at, finished_at FROM job_runs WHERE job_id = ? ORDER BY started_at DESC LIMIT 10').all(j.id) as Omit<JobView['runs'][number], 'result_record_id'>[]).map((r) => ({
        ...r,
        // What it wrote, when it was done (the item it became, if replaced: CQ396-3).
        result_record_id: r.work_id ? ((db.prepare('SELECT result_record_id FROM work_items WHERE id = ?').get(currentWorkId(db, r.work_id)) as { result_record_id: string | null } | undefined)?.result_record_id ?? null) : null,
      })),
      version_count: j.version,
      versions: db.prepare('SELECT version, created_at FROM job_versions WHERE job_id = ? ORDER BY version DESC LIMIT 10').all(j.id) as JobView['versions'],
      created_at: j.created_at,
    };
  });
}

/**
 * A job as a file to keep or move (its definition and every version; not its grant, runs or schedule, which are this
 * bank's): connections by name, since another bank's ids differ.
 */
export function exportJob(db: DB, id: string): Record<string, unknown> {
  const j = jobRow(db, id);
  if (!j) throw new JobError('No such job.', 'not_found');
  // This bank's record ids never leave in it (QC396-12): a job saved before they were refused has each one replaced.
  // Every string that names a record, in any spelling recordIdsIn reads (an escaped underscore, an entity, a JSON
  // escape), is replaced whole (QC397-5): nothing of this bank's ids is left to decode.
  const portable = <T>(v: T): T => {
    const walk = (x: unknown): unknown =>
      typeof x === 'string' ? (recordIdsIn(x).length ? '[removed: it named a record]' : x) : Array.isArray(x) ? x.map(walk) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, val]) => [k, walk(val)])) : x;
    return walk(v) as T;
  };
  const named = (d: JobDefinition) => portable({ ...d, connections: d.connections.map((c) => getPrincipal(db, c)?.name ?? null).filter(Boolean) });
  return {
    format: 'tensorbank-job',
    format_version: 1,
    name: portable(j.name),
    kind: j.kind,
    version: j.version,
    definition: named(JSON.parse(j.definition) as JobDefinition),
    versions: (db.prepare('SELECT version, definition, created_at FROM job_versions WHERE job_id = ? ORDER BY version').all(id) as { version: number; definition: string; created_at: string }[]).map((v) => ({
      version: v.version,
      created_at: v.created_at,
      definition: named(JSON.parse(v.definition) as JobDefinition),
    })),
  };
}

/** The schedule kind every job's schedule is (main.ts registers it with the vector index). */
export function jobScheduleRun(db: DB, vectors: VectorIndex | undefined, scheduleId: string): Promise<{ state: 'finished' | 'failed' | 'skipped'; detail: string }> | { state: 'skipped'; detail: string } {
  const j = db.prepare('SELECT id FROM jobs WHERE schedule_id = ?').get(scheduleId) as { id: string } | undefined;
  if (!j) return { state: 'skipped', detail: 'No job uses this schedule any more.' };
  return runJob(db, vectors, j.id).then((r) => ({ state: r.state === 'queued' ? 'finished' : r.state === 'refused' ? 'failed' : 'skipped', detail: r.detail }));
}

/** Registers the schedule kind every job's schedule is (main.ts, with the vector index; the test fixtures, without). */
export function registerJobKind(vectors: VectorIndex | undefined): void {
  registerScheduleKind({ kind: JOB_KIND, label: 'Repeatable job', run: (db, ctx) => jobScheduleRun(db, vectors, ctx.schedule.id) });
}

/** Finished runs past their keeping go (hourly, CQ396-2): each job keeps its last 100 and any from the last 180 days. */
export function pruneJobRuns(db: DB, nowMs = Date.now()): number {
  return db
    .prepare(
      `DELETE FROM job_runs WHERE state <> 'queued' AND started_at < ?
         AND id NOT IN (SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY job_id ORDER BY started_at DESC) AS n FROM job_runs) WHERE n <= 100)`,
    )
    .run(new Date(nowMs - 180 * 86400_000).toISOString()).changes;
}

/**
 * A project renamed or merged (projects.ts renameProject): jobs limited to it follow it, as a new version (QC396-10).
 * Moved to no project, a job's scope is gone: it is suspended (scope_removed) and its grant withdrawn, never left to
 * run over every project.
 */
export function moveJobProject(db: DB, from: string, to: string | null): void {
  const folded = foldCase;
  for (const j of db.prepare('SELECT id, version, definition FROM jobs').all() as { id: string; version: number; definition: string }[]) {
    const d = JSON.parse(j.definition) as JobDefinition;
    if (!d.project || folded(d.project) !== folded(from)) continue;
    const next: JobDefinition = to ? { ...d, project: to } : { ...d, project: null, scope_removed: true };
    if (to && d.project === to) continue;
    const now = nowIso();
    db.prepare('UPDATE jobs SET version = version + 1, definition = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(next), now, j.id);
    db.prepare('INSERT INTO job_versions (job_id, version, definition, created_at) VALUES (?, ?, ?, ?)').run(j.id, j.version + 1, JSON.stringify(next), now);
    if (!to) db.prepare('UPDATE jobs SET grant_runs_left = NULL, grant_until = NULL, granted_at = NULL WHERE id = ?').run(j.id);
  }
}
