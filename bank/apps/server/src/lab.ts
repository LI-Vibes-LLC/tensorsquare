// Model Lab: how fast, how costly and how good each model is at TensorBank's AI work.
//
// Metrics. Every accepted result records the model and effort its worker reported, how long it took from the moment
// the item was handed to that worker to its submission, how much it was given and wrote, and how often it was refused
// first (work_metrics). Token use is known where TensorBank sees it: every OpenRouter call (openrouter_calls, exact),
// and a whole run of Claude Code or Codex that a PC or server worker reports (worker_usage; tensorbank work:usage),
// shared evenly among the results it submitted then. ChatGPT reports none, so its results have speed, size and quality
// only.
//
// Trials. Recent finished work of a task is done again by another model (through OpenRouter, with the model and effort
// chosen, or by one connection the owner picks: the work waits for that connection alone) under the playbook in use,
// as playbook-eval work, so nothing it writes is saved as a record and it goes nowhere evaluation work doesn't. The
// owner compares each new result with the one produced in use, blind (A and B, sides drawn at random, revealed once
// judged), next to the speed and token use of both.
import { randomInt } from 'node:crypto';
import type { DB } from './db/db.js';
import { caseParams, carried, checkedOutput, currentPlaybook, EVAL_TASK, EvalError, evaluableTasks } from './evals.js';
import { getPrincipal } from './principals.js';
import { openRouterWorker, validModel } from './routing.js';
import { findSecrets, findSecretsBetween, TooManyToCheck } from './secrets.js';
import { newId, nowIso } from './util.js';
import { anyRecordGone, createWorkItem, workInputsChanged } from './work.js';

export const LAB_LIMITS = {
  trialMax: 12,
  trialDefault: 6,
  labelMax: 80,
  noteMax: 500,
  trialsKept: 20,
  /** How far back the metrics look, at most (days). */
  daysMax: 365,
  /** Results read for the metrics at once. */
  metricRows: 20_000,
  /** Metrics and run usage are kept this long (days); hand-outs of finished work two days. */
  keepDays: 400,
  /** The most a run may report (tokens), and spend (USD). */
  tokensMax: 1e10,
  costMax: 10_000,
};

export class LabError extends Error {
  constructor(
    message: string,
    readonly code: 'not_found' | 'invalid' | 'conflict' = 'invalid',
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Effort

/** Reasoning efforts as the lab names them (what OpenAI's and Anthropic's settings and OpenRouter call them). */
export const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
/** The efforts OpenRouter takes (reasoning.effort). */
export const OPENROUTER_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const;

/**
 * An effort a worker reported, as one of EFFORTS ("Extra High" and "x-high" are xhigh), or null for anything else: only
 * one of these few words is ever stored, so nothing a worker sends in this field is kept as it sent it.
 */
export function normalizeEffort(v: unknown): (typeof EFFORTS)[number] | null {
  if (typeof v !== 'string' || v.length > 40) return null;
  const s = v.trim().toLowerCase().replace(/[\s_]+/g, '-');
  const alias: Record<string, (typeof EFFORTS)[number]> = { 'extra-high': 'xhigh', 'x-high': 'xhigh', extrahigh: 'xhigh', 'very-high': 'xhigh', med: 'medium', maximum: 'max', min: 'minimal' };
  const e = alias[s] ?? s;
  return (EFFORTS as readonly string[]).includes(e) ? (e as (typeof EFFORTS)[number]) : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Metrics: recorded as work goes out and comes back (work.ts)

/** An item handed to a connection now (nextWork), with the characters of the records it was given. */
export function noteHandout(db: DB, workId: string, principalId: string, chars: number): void {
  db.prepare('INSERT INTO work_handouts (work_id, principal_id, at, chars) VALUES (?, ?, ?, ?) ON CONFLICT (work_id, principal_id) DO UPDATE SET at = excluded.at, chars = excluded.chars').run(
    workId,
    principalId,
    nowIso(),
    Math.max(0, Math.round(chars)),
  );
}

/** Seconds since the item was last handed to this connection, and what it was given then (null if it never was). */
export function sinceHandout(db: DB, workId: string, principalId: string): { seconds: number; chars: number; at: string } | null {
  const h = db.prepare('SELECT at, chars FROM work_handouts WHERE work_id = ? AND principal_id = ?').get(workId, principalId) as { at: string; chars: number } | undefined;
  if (!h) return null;
  return { seconds: Math.max(0, (Date.now() - Date.parse(h.at)) / 1000), chars: h.chars, at: h.at };
}

/** An accepted result (work.ts, inside its submission's transaction): its metrics, and the item's hand-outs cleared. */
export function recordMetric(db: DB, m: { work_id: string; task: string; eval: boolean; principal_id: string; model: string; effort: unknown; output_chars: number; rejections: number }): void {
  const h = sinceHandout(db, m.work_id, m.principal_id);
  db.prepare(
    `INSERT OR REPLACE INTO work_metrics (work_id, task, eval, principal_id, model, effort, handed_at, submitted_at, seconds, input_chars, output_chars, rejections)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(m.work_id, m.task, m.eval ? 1 : 0, m.principal_id, m.model.slice(0, 100), normalizeEffort(m.effort), h?.at ?? null, nowIso(), h ? Math.round(h.seconds * 10) / 10 : null, h?.chars ?? null, Math.max(0, m.output_chars), m.rejections);
  db.prepare('DELETE FROM work_handouts WHERE work_id = ?').run(m.work_id);
}

/** Old metrics and the hand-outs of work no longer pending (hourly, main.ts). */
export function pruneLab(db: DB, nowMs = Date.now()): void {
  const keep = new Date(nowMs - LAB_LIMITS.keepDays * 86_400_000).toISOString();
  db.prepare("DELETE FROM work_handouts WHERE at < ? AND work_id NOT IN (SELECT id FROM work_items WHERE status = 'pending')").run(new Date(nowMs - 2 * 86_400_000).toISOString());
  db.prepare('DELETE FROM work_metrics WHERE submitted_at < ?').run(keep);
  db.prepare('DELETE FROM worker_usage WHERE ended_at < ?').run(keep);
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/**
 * Token use a worker reports for one run of Claude Code or Codex (cli.ts work:usage, run by tb-worker.sh/.ps1 after
 * the agent ends): numbers and times only, checked. The run's results are found by time when the metrics are read.
 * A run stopped at its time limit is partial: what it reported is what its agent had finished (QC371-6).
 */
export function recordUsage(
  db: DB,
  principalId: string,
  u: { agent: string; started_at: string; ended_at: string; input_tokens: number; cached_tokens: number; output_tokens: number; cost_usd: number | null; partial?: boolean },
  nowMs = Date.now(),
): string {
  if (u.agent !== 'claude' && u.agent !== 'codex') throw new LabError('The agent is claude or codex.');
  if (!ISO.test(u.started_at) || !ISO.test(u.ended_at)) throw new LabError('Times are UTC, as 2026-10-29T12:00:00Z.');
  const start = Date.parse(u.started_at);
  // An end given to the second covers that whole second: a result submitted in it, after the second began, is the run's
  // (QC368-6).
  const end = Date.parse(u.ended_at) + (/\.\d+Z$/.test(u.ended_at) ? 0 : 999);
  // A run ends after it starts, lasts at most a day, and is reported soon after it ends (not from the future).
  if (!(end >= start) || end - start > 86_400_000 || end > nowMs + 120_000 || nowMs - end > 2 * 86_400_000) throw new LabError('Those are not the times of a run that just ended.');
  for (const n of [u.input_tokens, u.cached_tokens, u.output_tokens]) if (!Number.isInteger(n) || n < 0 || n > LAB_LIMITS.tokensMax) throw new LabError('Token counts are whole numbers.');
  if (u.cached_tokens > u.input_tokens) throw new LabError('Cached tokens are part of the input tokens.');
  if (u.cost_usd !== null && (!Number.isFinite(u.cost_usd) || u.cost_usd < 0 || u.cost_usd > LAB_LIMITS.costMax)) throw new LabError('The cost is a number of dollars.');
  const id = newId('wus');
  db.prepare('INSERT INTO worker_usage (id, principal_id, agent, started_at, ended_at, input_tokens, cached_tokens, output_tokens, cost_usd, partial, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    principalId,
    u.agent,
    new Date(start).toISOString(),
    new Date(end).toISOString(),
    u.input_tokens,
    u.cached_tokens,
    u.output_tokens,
    u.cost_usd,
    u.partial ? 1 : 0,
    nowIso(),
  );
  return id;
}

// ---------------------------------------------------------------------------------------------------------------
// Metrics: what the owner sees

interface MetricRow {
  work_id: string;
  task: string;
  principal_id: string;
  model: string;
  effort: string | null;
  submitted_at: string;
  seconds: number | null;
  input_chars: number | null;
  output_chars: number;
  rejections: number;
}

interface Tokens {
  /** Null where any call or run counted for it didn't report them. */
  input: number | null;
  output: number | null;
  cached: number | null;
  cost: number | null;
  /** OpenRouter results: how long every call made for it took. */
  seconds?: number | null;
  /** OpenRouter's calls, shares of worker runs, or both (OpenRouter tried it first). */
  source: 'exact' | 'run-share' | 'mixed';
  /** A run counted for it was cut short (timed out): what it used is at least this. */
  partial?: boolean;
  /** OpenRouter produced it (one of its calls was accepted): its time is its calls', known or not (QC372-3). */
  openrouter?: boolean;
}

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function percentile(xs: number[], p: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
}

const round = (n: number | null, d = 1) => (n === null ? null : Math.round(n * 10 ** d) / 10 ** d);

/** A model's name as the metrics group it ("GPT-6.1 Terra" and "gpt-6.1-terra" are one model). */
export function modelKey(m: string): string {
  return m.trim().toLowerCase().replace(/[\s_]+/g, '-');
}

/**
 * What each result used.
 * - A result OpenRouter produced (one of its calls for it was accepted: recorded with the calls, so replacing the
 *   OpenRouter connection changes nothing, QC371-5) used what all its calls did: exact, with their time and cost. A count
 *   is known only when every call reported it, prompt and completion apart (QC370-4, QC371-2).
 * - A result another worker produced used its share of each run of that worker it was submitted in (overlapping runs
 *   each count, QC369-2), plus what OpenRouter spent on it first, if anything (QC370-2, "mixed"). Until a run of that
 *   worker is reported, what it used is unknown, never OpenRouter's attempts alone (QC371-3).
 * - A total is unknown (null) where any part of it is, and partial where a run was cut short (timed out: QC371-6).
 * One query for the OpenRouter totals, and each run's results found by time in its connection's results sorted by time
 * (CQ369-1).
 */
export function usageFor(db: DB, rows: Pick<MetricRow, 'work_id' | 'principal_id' | 'submitted_at'>[]): Map<string, Tokens> {
  const out = new Map<string, Tokens>();
  if (!rows.length) return out;
  const ids = JSON.stringify([...new Set(rows.map((r) => r.work_id))]);
  const calls = new Map(
    (
      db
        .prepare(
          `SELECT work_id, SUM(seconds) AS s, COUNT(seconds) AS timed, SUM(prompt_tokens) AS p, COUNT(prompt_tokens) AS pn, SUM(completion_tokens) AS c,
             COUNT(completion_tokens) AS cn, SUM(COALESCE(cost_usd, reserved_usd)) AS usd, COUNT(*) AS n, SUM(outcome = 'accepted') AS accepted
           FROM openrouter_calls WHERE work_id IN (SELECT value FROM json_each(?)) GROUP BY work_id`,
        )
        .all(ids) as { work_id: string; s: number | null; timed: number; p: number | null; pn: number; c: number | null; cn: number; usd: number | null; n: number; accepted: number }[]
    ).map((c) => [c.work_id, c]),
  );
  // What OpenRouter's calls for an item used, as a total or (for an item another worker did) a part of one.
  const orPart = new Map<string, Tokens>();
  for (const r of rows) {
    const c = calls.get(r.work_id);
    if (!c) continue;
    const t: Tokens = {
      input: c.pn === c.n ? (c.p ?? 0) : null,
      output: c.cn === c.n ? (c.c ?? 0) : null,
      cached: c.pn === c.n ? 0 : null,
      cost: c.usd,
      seconds: c.accepted > 0 && c.timed === c.n ? c.s : null,
      source: 'exact',
    };
    if (c.accepted > 0) out.set(r.work_id, { ...t, openrouter: true });
    else orPart.set(r.work_id, { ...t, seconds: null });
  }
  const since = rows.reduce((a, r) => (r.submitted_at < a ? r.submitted_at : a), rows[0]!.submitted_at);
  const byPrincipal = new Map<string, Pick<MetricRow, 'work_id' | 'submitted_at'>[]>();
  for (const r of rows) {
    if (out.has(r.work_id) || !r.principal_id) continue;
    const list = byPrincipal.get(r.principal_id);
    if (list) list.push(r);
    else byPrincipal.set(r.principal_id, [r]);
  }
  const add = (a: number | null | undefined, b: number | null) => (a === null || b === null ? null : (a ?? 0) + b);
  for (const [principal, mine] of byPrincipal) {
    mine.sort((a, b) => (a.submitted_at < b.submitted_at ? -1 : a.submitted_at > b.submitted_at ? 1 : 0));
    const runs = db.prepare('SELECT started_at, ended_at, input_tokens, cached_tokens, output_tokens, cost_usd, partial FROM worker_usage WHERE principal_id = ? AND ended_at >= ?').all(principal, since) as {
      started_at: string;
      ended_at: string;
      input_tokens: number;
      cached_tokens: number;
      output_tokens: number;
      cost_usd: number | null;
      partial: number;
    }[];
    const count = db.prepare('SELECT COUNT(*) AS n FROM work_metrics WHERE principal_id = ? AND submitted_at >= ? AND submitted_at <= ?');
    for (const run of runs) {
      // The run's results: those this connection submitted while it ran (all of them, not only the rows asked about, so
      // a run's tokens are never shared among fewer results than it produced).
      const n = (count.get(principal, run.started_at, run.ended_at) as { n: number }).n;
      if (!n) continue;
      // The first of this connection's results at or after the run's start, then each up to its end.
      let lo = 0;
      let hi = mine.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (mine[mid]!.submitted_at < run.started_at) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < mine.length && mine[i]!.submitted_at <= run.ended_at; i++) {
        const id = mine[i]!.work_id;
        const first = !out.has(id);
        const prev = out.get(id) ?? orPart.get(id);
        out.set(id, {
          input: add(prev ? prev.input : undefined, run.input_tokens / n),
          output: add(prev ? prev.output : undefined, run.output_tokens / n),
          cached: add(prev ? prev.cached : undefined, run.cached_tokens / n),
          // A run that reported no cost leaves the total unknown (QC370-3).
          cost: add(prev ? prev.cost : undefined, run.cost_usd === null ? null : run.cost_usd / n),
          seconds: null,
          source: prev && (prev.source !== 'run-share' || (first && orPart.has(id))) ? 'mixed' : 'run-share',
          partial: !!prev?.partial || run.partial === 1,
        });
      }
    }
  }
  return out;
}

/** The metrics of the last `days` days, by task, model and effort (evaluation and trial work left out). */
export function labMetrics(db: DB, days: number) {
  const d = Number.isInteger(days) && days >= 1 && days <= LAB_LIMITS.daysMax ? days : 30;
  const since = new Date(Date.now() - d * 86_400_000).toISOString();
  const rows = db
    .prepare(`SELECT work_id, task, principal_id, model, effort, submitted_at, seconds, input_chars, output_chars, rejections FROM work_metrics WHERE eval = 0 AND submitted_at >= ? ORDER BY submitted_at DESC LIMIT ${LAB_LIMITS.metricRows}`)
    .all(since) as MetricRow[];
  const tokens = usageFor(db, rows);
  // An OpenRouter result took as long as every call made for it (QC369-3); any other, from hand-out to acceptance.
  for (const r of rows) {
    const u = tokens.get(r.work_id);
    if (u?.openrouter) r.seconds = u.seconds ?? null;
  }
  const names = new Map((db.prepare('SELECT id, name FROM principals').all() as { id: string; name: string }[]).map((p) => [p.id, p.name]));
  const groups = new Map<string, MetricRow[]>();
  for (const r of rows) {
    const k = JSON.stringify([r.task, modelKey(r.model), r.effort ?? '']);
    const list = groups.get(k);
    if (list) list.push(r);
    else groups.set(k, [r]);
  }
  const out = [...groups.entries()].map(([k, rs]) => {
    const [task, , effort] = JSON.parse(k) as [string, string, string];
    // Shown as a worker named it (the commonest spelling), each checked when it was submitted: the grouping key itself is
    // never shown, since folding its spelling could join what the check saw apart into a credential (QC368-1).
    const named = new Map<string, number>();
    for (const r of rs) named.set(r.model, (named.get(r.model) ?? 0) + 1);
    const shown = [...named.entries()].sort((a, b) => b[1] - a[1])[0]![0];
    const model = findSecrets(shown).length ? '(model name withheld)' : shown;
    const secs = rs.map((r) => r.seconds).filter((s): s is number => s !== null);
    const per10k = rs.filter((r) => r.seconds !== null && (r.input_chars ?? 0) > 0).map((r) => (r.seconds! / r.input_chars!) * 10_000);
    // Tokens: averaged over the results whose counts are known (cost likewise, apart).
    const t = rs.map((r) => tokens.get(r.work_id)).filter((x): x is Tokens => !!x && x.input !== null);
    const avg = (f: (x: Tokens) => number | null) => {
      const xs = t.map(f).filter((v): v is number => v !== null);
      return xs.length ? xs.reduce((a, v) => a + v, 0) / xs.length : null;
    };
    const costs = rs.map((r) => tokens.get(r.work_id)?.cost).filter((c): c is number => c !== null && c !== undefined);
    return {
      task,
      model,
      effort: effort || null,
      connections: [...new Set(rs.map((r) => names.get(r.principal_id) ?? '(removed connection)'))],
      results: rs.length,
      timed: secs.length,
      seconds_median: round(median(secs)),
      seconds_p90: round(percentile(secs, 90)),
      seconds_per_10k_chars: round(median(per10k)),
      input_chars_median: round(median(rs.map((r) => r.input_chars).filter((c): c is number => c !== null)), 0),
      output_chars_median: round(median(rs.map((r) => r.output_chars)), 0),
      rejections_per_result: round(rs.reduce((a, r) => a + r.rejections, 0) / rs.length, 2),
      tokens: t.length || costs.length
        ? {
            results: t.length,
            source: t.every((x) => x.source === 'exact') ? 'exact' : t.every((x) => x.source === 'run-share') ? 'run-share' : 'mixed',
            input_avg: round(avg((x) => x.input), 0),
            cached_avg: round(avg((x) => x.cached), 0),
            output_avg: round(avg((x) => x.output), 0),
            cost_avg_usd: costs.length ? round(costs.reduce((a, c) => a + c, 0) / costs.length, 4) : null,
            cost_results: costs.length,
            partial: rs.some((r) => tokens.get(r.work_id)?.partial),
          }
        : null,
    };
  });
  out.sort((a, b) => a.task.localeCompare(b.task) || b.results - a.results);
  const runs = (
    db
      .prepare('SELECT principal_id, agent, started_at, ended_at, input_tokens, cached_tokens, output_tokens, cost_usd, partial FROM worker_usage WHERE ended_at >= ? ORDER BY ended_at DESC LIMIT 20')
      .all(since) as { principal_id: string; agent: string; started_at: string; ended_at: string; input_tokens: number; cached_tokens: number; output_tokens: number; cost_usd: number | null; partial: number }[]
  ).map((u) => ({
    ...u,
    connection: names.get(u.principal_id) ?? '(removed connection)',
    results: (db.prepare('SELECT COUNT(*) AS n FROM work_metrics WHERE principal_id = ? AND submitted_at >= ? AND submitted_at <= ?').get(u.principal_id, u.started_at, u.ended_at) as { n: number }).n,
    principal_id: undefined,
    partial: u.partial === 1,
  }));
  return { days: d, since, results: rows.length, capped: rows.length >= LAB_LIMITS.metricRows, groups: out, runs };
}

// ---------------------------------------------------------------------------------------------------------------
// Trials

export interface TrialRow {
  id: string;
  task: string;
  via: 'openrouter' | 'worker';
  model: string | null;
  effort: string | null;
  worker_id: string;
  label: string | null;
  playbook_version: number;
  playbook_sha256: string;
  status: 'running' | 'done' | 'cancelled';
  last_error: string | null;
  created_at: string;
  finished_at: string | null;
}

/** A trial item (playbook-eval work queued by a trial): which trial, and the connection it waits for. */
export function trialOf(params: Record<string, unknown>): { trial_id: string; worker: string } | null {
  const e = params.eval as { trial_id?: unknown; worker?: unknown } | undefined;
  return typeof e?.trial_id === 'string' && typeof e.worker === 'string' ? { trial_id: e.trial_id, worker: e.worker } : null;
}

export function getTrial(db: DB, id: string): TrialRow {
  const t = db.prepare('SELECT * FROM lab_trials WHERE id = ?').get(id) as TrialRow | undefined;
  if (!t) throw new LabError('No such trial.', 'not_found');
  return t;
}

function cleanText(v: unknown, max: number, what: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw new LabError(`${what} must be text.`);
  const s = v.trim();
  if (s.length > max) throw new LabError(`${what} must be at most ${max} characters.`);
  if (findSecrets(s).length) throw new LabError(`${what} must not contain a credential.`);
  return s || null;
}

/** A connection that may be given a trial: active, the owner's own app (not a bot), not limited by the owner. */
function trialWorker(db: DB, id: string): { ok: true } | { ok: false; why: string } {
  const p = getPrincipal(db, id);
  if (!p || p.removed_at) return { ok: false, why: 'That connection no longer exists.' };
  if (p.status !== 'active') return { ok: false, why: `${p.name} is disabled.` };
  if (p.kind === 'agent') return { ok: false, why: 'Bots do no AI work.' };
  // Trial work carries the owner's evaluation (playbook-eval: routing.ts OWNER_CONTEXT_TASKS).
  if (p.read_limits) return { ok: false, why: `${p.name} is limited by you, so it may not do evaluation work.` };
  return { ok: true };
}

/** Finished work of a task a trial may compare with: its result as produced (never edited by the owner), inputs as they were. */
function sample(db: DB, task: string, size: number): { id: string; input_record_ids: string; params: string | null; result_record_id: string; revision_id: string | null; task: string }[] {
  const busy = new Set(
    (db.prepare("SELECT o.source_work_id AS id FROM lab_outputs o JOIN lab_trials t ON t.id = o.trial_id WHERE t.status = 'running'").all() as { id: string }[]).map((r) => r.id),
  );
  // Its text as the worker wrote it: no version of it the owner wrote (an edit), and the version it is now kept with the
  // trial (QC368-4).
  const rows = db
    .prepare(
      `SELECT w.id, w.task, w.input_record_ids, w.params, w.result_record_id, r.current_revision_id AS revision_id FROM work_items w JOIN records r ON r.id = w.result_record_id
       WHERE w.task = ? AND w.status = 'done' AND w.is_fixture = 0 AND r.lifecycle_state = 'active' AND r.owner_override = 0
         AND NOT EXISTS (SELECT 1 FROM revisions v WHERE v.record_id = r.id AND v.origin_kind = 'owner')
       ORDER BY w.completed_at DESC LIMIT 200`,
    )
    .all(task) as { id: string; task: string; input_record_ids: string; params: string | null; result_record_id: string; revision_id: string | null }[];
  const out: typeof rows = [];
  for (const w of rows) {
    if (out.length >= size) break;
    if (busy.has(w.id)) continue;
    const ids = JSON.parse(w.input_record_ids) as string[];
    if (!ids.length || anyRecordGone(db, ids) || workInputsChanged(db, w)) continue;
    out.push(w);
  }
  return out;
}

export interface TrialInput {
  task: string;
  via: 'openrouter' | 'worker';
  model?: string | null | undefined;
  effort?: string | null | undefined;
  worker_id?: string | null | undefined;
  label?: string | null | undefined;
  size?: number | undefined;
}

/**
 * A trial: the most recent finished work of the task (up to `size` items whose records haven't changed since) done again
 * by the challenger under the playbook in use. One trial at a time per task.
 */
export function startTrial(db: DB, dir: string, input: TrialInput): TrialRow {
  return db.transaction(() => {
    if (!evaluableTasks(dir).includes(input.task)) throw new LabError('That task can’t be compared in a trial.', 'not_found');
    if (db.prepare("SELECT 1 FROM lab_trials WHERE task = ? AND status = 'running'").get(input.task)) throw new LabError('A trial of this task is already running; let it finish or cancel it.', 'conflict');
    const size = input.size ?? LAB_LIMITS.trialDefault;
    if (!Number.isInteger(size) || size < 1 || size > LAB_LIMITS.trialMax) throw new LabError(`A trial compares 1 to ${LAB_LIMITS.trialMax} results.`);
    const label = cleanText(input.label, LAB_LIMITS.labelMax, 'The label');
    let worker: string;
    let model: string | null = null;
    let effort: string | null = null;
    if (input.via === 'openrouter') {
      const or = openRouterWorker(db);
      if (!or) throw new LabError('Add an OpenRouter key first (Operations › Workers › OpenRouter).', 'conflict');
      worker = or;
      model = typeof input.model === 'string' ? input.model.trim() : '';
      if (!validModel(model) || findSecrets(model).length) throw new LabError('Choose an OpenRouter model (provider/model).');
      if (input.effort) {
        const e = normalizeEffort(input.effort);
        if (!e || !(OPENROUTER_EFFORTS as readonly string[]).includes(e)) throw new LabError(`The effort is one of ${OPENROUTER_EFFORTS.join(', ')}.`);
        effort = e;
      }
    } else if (input.via === 'worker') {
      if (typeof input.worker_id !== 'string' || !input.worker_id) throw new LabError('Choose the connection that does the trial.');
      worker = input.worker_id;
      if (worker === openRouterWorker(db)) throw new LabError('For OpenRouter, choose it as the way to run the trial, with its model.');
      if (input.model || input.effort) throw new LabError('A connection runs the trial with whatever model and effort it is set to; describe them in the label.');
    } else {
      throw new LabError('A trial runs through OpenRouter or one of your connections.');
    }
    const ok = trialWorker(db, worker);
    if (!ok.ok) throw new LabError(ok.why, 'conflict');
    const picked = sample(db, input.task, size);
    if (!picked.length) throw new LabError('There is no finished work of this task to compare with yet (results you edited, and work whose records changed since, are left out).', 'conflict');
    const current = currentPlaybook(db, dir, input.task);
    const id = newId('lab');
    db.prepare(
      "INSERT INTO lab_trials (id, task, via, model, effort, worker_id, label, playbook_version, playbook_sha256, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)",
    ).run(id, input.task, input.via, model, effort, worker, label, current.pb.version, current.pb.sha256, nowIso());
    const out = db.prepare("INSERT INTO lab_outputs (trial_id, source_work_id, baseline_record_id, baseline_revision_id, work_id, a_side, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')");
    for (const w of picked) {
      const work = createWorkItem(db, EVAL_TASK, JSON.parse(w.input_record_ids) as string[], false, {
        ...(caseParams(w.params) ?? {}),
        eval: { trial_id: id, source_work_id: w.id, playbook: carried(current.pb), worker },
      });
      out.run(id, w.id, w.result_record_id, w.revision_id, work, randomInt(2) === 0 ? 'baseline' : 'challenger');
    }
    // Only the newest trials are kept, with their outputs.
    db.prepare(`DELETE FROM lab_trials WHERE status <> 'running' AND id NOT IN (SELECT id FROM lab_trials ORDER BY created_at DESC LIMIT ${LAB_LIMITS.trialsKept})`).run();
    return getTrial(db, id);
  })();
}

/** A trial brought up to date: outputs whose work was withdrawn, or whose result in use went, are withdrawn; done when none is pending. */
export function settleTrial(db: DB, id: string): void {
  db.prepare("UPDATE lab_outputs SET status = 'withdrawn' WHERE trial_id = ? AND status = 'pending' AND work_id IN (SELECT id FROM work_items WHERE status = 'cancelled')").run(id);
  // The result in use deleted (or being deleted): nothing to compare with, and nothing of it kept here.
  const gone = db
    .prepare("SELECT o.work_id FROM lab_outputs o LEFT JOIN records r ON r.id = o.baseline_record_id WHERE o.trial_id = ? AND o.status <> 'withdrawn' AND (r.id IS NULL OR r.lifecycle_state IN ('deleted', 'deletion_pending'))")
    .all(id) as { work_id: string }[];
  for (const g of gone) withdrawOutput(db, g.work_id);
  const pending = (db.prepare("SELECT COUNT(*) AS n FROM lab_outputs WHERE trial_id = ? AND status = 'pending'").get(id) as { n: number }).n;
  if (!pending) db.prepare("UPDATE lab_trials SET status = 'done', finished_at = COALESCE(finished_at, ?) WHERE id = ? AND status = 'running'").run(nowIso(), id);
}

function withdrawOutput(db: DB, workId: string): void {
  db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'eval_withdrawn', updated_at = ? WHERE id = ? AND status = 'pending'").run(nowIso(), workId);
  db.prepare("UPDATE lab_outputs SET status = 'withdrawn', output = NULL, pick = NULL, note = NULL, decided_at = NULL WHERE work_id = ?").run(workId);
  // Its work keeps no copy of the item's parameters (only which trial it was).
  db.prepare("UPDATE work_items SET params = json_object('eval', json_object('trial_id', ?), 'withdrawn', 'trial item withdrawn') WHERE id = ?").run(
    (db.prepare('SELECT trial_id FROM lab_outputs WHERE work_id = ?').get(workId) as { trial_id: string } | undefined)?.trial_id ?? '',
    workId,
  );
}

/**
 * A trial item that can't be done as set up (work.ts evalInvalid: an input changed, removed or restricted): withdrawn,
 * never replaced, so a challenger's result is always on the records the result in use was written from. Returns whether
 * the item is a trial's.
 */
export function withdrawTrialItem(db: DB, workId: string): boolean {
  const o = db.prepare('SELECT trial_id FROM lab_outputs WHERE work_id = ?').get(workId) as { trial_id: string } | undefined;
  if (!o) return false;
  withdrawOutput(db, workId);
  settleTrial(db, o.trial_id);
  return true;
}

/** Whether a work item is a trial's (its output is kept with the trial). */
export function isTrialWork(db: DB, workId: string): boolean {
  return !!db.prepare('SELECT 1 FROM lab_outputs WHERE work_id = ?').get(workId);
}

/** A trial's accepted result (work.ts, inside the submission's transaction), checked as an evaluation's is. */
export function recordTrialOutput(db: DB, workId: string, output: Record<string, unknown>, meta: { model: string; principal_id: string }): { trial_id: string } {
  const o = db.prepare('SELECT trial_id, status FROM lab_outputs WHERE work_id = ?').get(workId) as { trial_id: string; status: string } | undefined;
  if (!o) throw new EvalError('This trial item is no longer part of a trial.', 'not_found');
  if (o.status !== 'pending') throw new EvalError('This trial item was already answered or withdrawn.', 'conflict');
  const json = checkedOutput(output, meta.model);
  const h = sinceHandout(db, workId, meta.principal_id);
  db.prepare("UPDATE lab_outputs SET status = 'done', output = ?, model = ?, seconds = ?, submitted_at = ? WHERE work_id = ?").run(json, meta.model, h ? Math.round(h.seconds * 10) / 10 : null, nowIso(), workId);
  settleTrial(db, o.trial_id);
  return { trial_id: o.trial_id };
}

/** What an OpenRouter trial item took and cost (openrouter.ts, once its result is accepted): every call made for it, in this
 * run of the trial or an earlier one (QC368-5). */
export function noteTrialCall(db: DB, workId: string): void {
  const c = callTotals(db, workId);
  db.prepare('UPDATE lab_outputs SET seconds = COALESCE(?, seconds), prompt_tokens = ?, completion_tokens = ?, cost_usd = ? WHERE work_id = ?').run(c.seconds === null ? null : Math.round(c.seconds * 10) / 10, c.prompt, c.completion, c.cost, workId);
}

export function noteTrialError(db: DB, id: string, message: string | null): void {
  db.prepare('UPDATE lab_trials SET last_error = ? WHERE id = ?').run(message ? message.slice(0, 300) : null, id);
}

export function cancelTrial(db: DB, id: string): void {
  db.transaction(() => {
    const t = getTrial(db, id);
    if (t.status !== 'running') throw new LabError('This trial is not running.', 'conflict');
    db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'eval_withdrawn', updated_at = ? WHERE status = 'pending' AND id IN (SELECT work_id FROM lab_outputs WHERE trial_id = ?)").run(nowIso(), id);
    db.prepare("UPDATE lab_outputs SET status = 'withdrawn' WHERE trial_id = ? AND status = 'pending'").run(id);
    db.prepare("UPDATE lab_trials SET status = 'cancelled', finished_at = ? WHERE id = ?").run(nowIso(), id);
  })();
}

/** Pending items of an OpenRouter trial, oldest first (openrouter.ts openRouterTrial). */
export function pendingTrialWork(db: DB, id: string): string[] {
  return (db.prepare("SELECT o.work_id FROM lab_outputs o JOIN work_items w ON w.id = o.work_id WHERE o.trial_id = ? AND o.status = 'pending' AND w.status = 'pending' ORDER BY w.created_at, w.rowid").all(id) as { work_id: string }[]).map(
    (r) => r.work_id,
  );
}

export function listTrials(db: DB) {
  for (const r of db.prepare("SELECT id FROM lab_trials WHERE status = 'running'").all() as { id: string }[]) settleTrial(db, r.id);
  const names = new Map((db.prepare('SELECT id, name FROM principals').all() as { id: string; name: string }[]).map((p) => [p.id, p.name]));
  return (db.prepare('SELECT * FROM lab_trials ORDER BY created_at DESC LIMIT 50').all() as TrialRow[]).map((t) => {
    const c = db.prepare("SELECT COUNT(*) AS n, SUM(status = 'done') AS done, SUM(pick = 'challenger') AS challenger, SUM(pick = 'baseline') AS baseline, SUM(pick = 'same') AS same FROM lab_outputs WHERE trial_id = ?").get(t.id) as {
      n: number;
      done: number | null;
      challenger: number | null;
      baseline: number | null;
      same: number | null;
    };
    return { ...t, worker: names.get(t.worker_id) ?? '(removed connection)', items: c.n, done: c.done ?? 0, picks: { challenger: c.challenger ?? 0, baseline: c.baseline ?? 0, same: c.same ?? 0 } };
  });
}

interface SideMetrics {
  model: string | null;
  effort: string | null;
  seconds: number | null;
  output_chars: number | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  cost_usd: number | null;
  /** Where the tokens come from: OpenRouter (exact), a share of worker runs, or unknown. */
  token_source?: 'exact' | 'run-share' | 'mixed' | null;
  /** A worker run counted for it was cut short: at least this much. */
  token_partial?: boolean;
  playbook_version: number | null;
}

/** A result's length as both sides of a trial measure it: its title and text, as shown (QC368-7). */
export function shownLength(title: unknown, text: unknown): number {
  return String(title ?? '').length + String(text ?? '').length;
}

/** What OpenRouter calls for a work item took and cost, every attempt (an earlier run of a trial included: QC368-5). */
export function callTotals(db: DB, workId: string): { seconds: number | null; prompt: number | null; completion: number | null; cost: number | null } {
  const c = db
    .prepare(
      'SELECT SUM(seconds) AS s, COUNT(seconds) AS timed, SUM(prompt_tokens) AS p, COUNT(prompt_tokens) AS pn, SUM(completion_tokens) AS c, COUNT(completion_tokens) AS cn, SUM(COALESCE(cost_usd, reserved_usd)) AS usd, COUNT(*) AS n FROM openrouter_calls WHERE work_id = ?',
    )
    .get(workId) as { s: number | null; timed: number; p: number | null; pn: number; c: number | null; cn: number; usd: number | null; n: number };
  // A count or a time is known only when every call reported it (QC371-1).
  return { seconds: c.n && c.timed === c.n ? c.s : null, prompt: c.n && c.pn === c.n ? c.p : null, completion: c.n && c.cn === c.n ? c.c : null, cost: c.n ? c.usd : null };
}

/**
 * What a work item took and used, as both sides of a trial and the metrics count it (usageFor): every OpenRouter call
 * made for it (time included: QC369-3), else its share of the worker runs it was submitted in (QC369-6); its time
 * otherwise from hand-out to acceptance.
 */
/** What several work items used at once (one usageFor), for sideUsage: a trial's every item, both sides (CQ372-1). */
export type UsageBatch = { metrics: Map<string, { work_id: string; principal_id: string; submitted_at: string; seconds: number | null }>; usage: Map<string, Tokens> };

function usageBatch(db: DB, workIds: string[]): UsageBatch {
  const rows = db.prepare('SELECT work_id, principal_id, submitted_at, seconds FROM work_metrics WHERE work_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(workIds)) as {
    work_id: string;
    principal_id: string;
    submitted_at: string;
    seconds: number | null;
  }[];
  const metrics = new Map(rows.map((r) => [r.work_id, r]));
  const now = nowIso();
  return { metrics, usage: usageFor(db, workIds.map((id) => metrics.get(id) ?? { work_id: id, principal_id: '', submitted_at: now })) };
}

function sideUsage(db: DB, workId: string, batch: UsageBatch = usageBatch(db, [workId])): { seconds: number | null; prompt: number | null; completion: number | null; cost: number | null; source: 'exact' | 'run-share' | 'mixed' | null; partial: boolean } {
  const m = batch.metrics.get(workId);
  const u = batch.usage.get(workId);
  return {
    seconds: u?.openrouter ? (u.seconds ?? null) : (m?.seconds ?? null),
    prompt: u && u.input !== null ? Math.round(u.input) : null,
    completion: u && u.output !== null ? Math.round(u.output) : null,
    cost: u?.cost ?? null,
    source: u?.source ?? null,
    partial: !!u?.partial,
  };
}

/**
 * The result in use a trial compares with: the version of its record kept when the trial began, whatever is done to
 * the record since (QC368-4); none (the item withdrawn) once that version is gone or was never kept (QC369-5). With what
 * it took, and the model and playbook it was written with.
 */
function baselineOf(db: DB, sourceWorkId: string, recordId: string, revisionId: string | null, batch?: UsageBatch): { content: { title: string; summary_md: string } | null; metrics: SideMetrics } {
  const live = db.prepare("SELECT 1 FROM records WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')").get(recordId);
  const r = live && revisionId ? (db.prepare('SELECT title, body_md FROM revisions WHERE id = ? AND record_id = ?').get(revisionId, recordId) as { title: string; body_md: string } | undefined) : undefined;
  const e = db.prepare('SELECT model_reported, playbook_version FROM enrichments WHERE work_item_id = ? ORDER BY created_at DESC LIMIT 1').get(sourceWorkId) as { model_reported: string; playbook_version: number } | undefined;
  const m = db.prepare('SELECT effort FROM work_metrics WHERE work_id = ?').get(sourceWorkId) as { effort: string | null } | undefined;
  const u = sideUsage(db, sourceWorkId, batch);
  return {
    content: r ? { title: r.title, summary_md: r.body_md } : null,
    metrics: {
      model: e?.model_reported ?? null,
      effort: m?.effort ?? null,
      seconds: u.seconds,
      output_chars: r ? shownLength(r.title, r.body_md) : null,
      prompt_tokens: u.prompt,
      completion_tokens: u.completion,
      cost_usd: u.cost,
      token_source: u.source,
      token_partial: u.partial,
      playbook_version: e?.playbook_version ?? null,
    },
  };
}

/**
 * A trial side by side, blind: per item, its two results as A and B (title and text only, the sides drawn at random
 * when it was queued), shown only once both are in (one alone would say which side it is, QC368-3), and which is which
 * and what each took revealed once the owner has judged it. The two sides' speed and token use over the trial show once
 * they can't point to one unjudged item: at least three items compared, or every compared item judged; their lengths
 * (which match a text shown) only once every compared item is judged.
 */
export function trialView(db: DB, id: string) {
  settleTrial(db, id);
  const t = getTrial(db, id);
  const rows = db.prepare('SELECT * FROM lab_outputs WHERE trial_id = ? ORDER BY rowid').all(id) as {
    source_work_id: string;
    baseline_record_id: string;
    baseline_revision_id: string | null;
    work_id: string;
    a_side: 'baseline' | 'challenger';
    status: 'pending' | 'done' | 'withdrawn';
    output: string | null;
    model: string | null;
    seconds: number | null;
    prompt_tokens: number | null;
    completion_tokens: number | null;
    cost_usd: number | null;
    submitted_at: string | null;
    pick: 'baseline' | 'challenger' | 'same' | null;
    note: string | null;
  }[];
  const effortOf = db.prepare('SELECT effort FROM work_metrics WHERE work_id = ?');
  const batch = usageBatch(db, rows.flatMap((o) => [o.source_work_id, o.work_id]));
  const both = { baseline: [] as SideMetrics[], challenger: [] as SideMetrics[] };
  let unjudged = 0;
  const items = rows.map((o, i) => {
    const base = o.status === 'withdrawn' ? null : baselineOf(db, o.source_work_id, o.baseline_record_id, o.baseline_revision_id, batch);
    const out = o.output ? (JSON.parse(o.output) as Record<string, unknown>) : null;
    // Counted as the result in use is (sideUsage): OpenRouter's calls, or its share of the worker runs it was in.
    const used = o.status === 'done' ? sideUsage(db, o.work_id, batch) : null;
    const challenger: SideMetrics = {
      model: o.model,
      effort: t.effort ?? ((effortOf.get(o.work_id) as { effort: string | null } | undefined)?.effort ?? null),
      // Unknown stays unknown: nothing kept with the trial stands in for it (QC371-1).
      seconds: used ? used.seconds : o.seconds,
      output_chars: out ? shownLength(out.title, out.summary_md) : null,
      prompt_tokens: used ? used.prompt : null,
      completion_tokens: used ? used.completion : null,
      cost_usd: used ? used.cost : null,
      token_source: used?.source ?? null,
      token_partial: used?.partial ?? false,
      playbook_version: t.playbook_version,
    };
    const ready = o.status === 'done' && !!base?.content && !!out;
    if (ready) {
      both.baseline.push(base!.metrics);
      both.challenger.push(challenger);
      if (o.pick === null) unjudged++;
    }
    const sides = {
      baseline: ready ? base!.content : null,
      challenger: ready ? { title: String(out!.title ?? ''), summary_md: String(out!.summary_md ?? '') } : null,
    };
    const b = o.a_side === 'baseline' ? 'challenger' : 'baseline';
    const revealed = o.pick !== null;
    const toAB = (p: string | null) => (p === null ? null : p === 'same' ? 'same' : p === o.a_side ? 'A' : 'B');
    return {
      n: i + 1,
      source_work_id: o.source_work_id,
      // A result in whose version kept for the trial is gone counts as withdrawn.
      status: o.status === 'done' && !ready ? ('withdrawn' as const) : o.status,
      a: sides[o.a_side],
      b: sides[b],
      pick: toAB(o.pick),
      note: o.note,
      revealed: revealed
        ? {
            a: o.a_side,
            b,
            a_metrics: o.a_side === 'baseline' ? base?.metrics ?? null : challenger,
            b_metrics: o.a_side === 'baseline' ? challenger : base?.metrics ?? null,
            other_fields: out ? Object.fromEntries(Object.entries(out).filter(([k, v]) => k !== 'title' && k !== 'summary_md' && v !== undefined && v !== null)) : null,
          }
        : null,
    };
  });
  const compared = both.baseline.length;
  const showTimes = compared >= 3 || (compared > 0 && unjudged === 0);
  const showLengths = compared > 0 && unjudged === 0;
  const summary = (xs: SideMetrics[]) =>
    showTimes
      ? {
          seconds_median: round(median(xs.map((x) => x.seconds).filter((s): s is number => s !== null))),
          timed: xs.filter((x) => x.seconds !== null).length,
          output_chars_median: showLengths ? round(median(xs.map((x) => x.output_chars).filter((s): s is number => s !== null)), 0) : null,
          prompt_tokens_median: round(median(xs.map((x) => x.prompt_tokens).filter((s): s is number => s !== null)), 0),
          completion_tokens_median: showLengths ? round(median(xs.map((x) => x.completion_tokens).filter((s): s is number => s !== null)), 0) : null,
          // Only when every item's cost is known: one unknown would make the side look cheaper (QC371-4).
          cost_usd_total: xs.length && xs.every((x) => x.cost_usd !== null) ? round(xs.reduce((a, x) => a + x.cost_usd!, 0), 4) : null,
          costed: xs.filter((x) => x.cost_usd !== null).length,
          // A run counted for an item was cut short: its tokens and cost are at least these (QC372-4).
          partial: xs.some((x) => x.token_partial),
          models: [...new Set(xs.map((x) => x.model).filter((m): m is string => !!m))],
        }
      : null;
  const worker = getPrincipal(db, t.worker_id);
  return {
    trial: { ...t, worker: worker?.name ?? '(removed connection)' },
    compared,
    unjudged,
    in_use: summary(both.baseline),
    challenger: summary(both.challenger),
    picks: { challenger: rows.filter((r) => r.pick === 'challenger').length, baseline: rows.filter((r) => r.pick === 'baseline').length, same: rows.filter((r) => r.pick === 'same').length },
    items,
  };
}

/**
 * The owner's verdict on one item of a trial, as A, B or the same (null clears it). The note is checked with what it is
 * shown beside (both results, and the challenger's model), as one text: a credential begun in a result and ended in the
 * note is refused (QC368-2).
 */
export function setTrialVerdict(db: DB, id: string, sourceWorkId: string, pick: 'A' | 'B' | 'same' | null, note?: string | null): void {
  db.transaction(() => {
    settleTrial(db, id);
    getTrial(db, id);
    const o = db.prepare('SELECT a_side, status, baseline_record_id, baseline_revision_id, output, model FROM lab_outputs WHERE trial_id = ? AND source_work_id = ?').get(id, sourceWorkId) as
      | { a_side: 'baseline' | 'challenger'; status: string; baseline_record_id: string; baseline_revision_id: string | null; output: string | null; model: string | null }
      | undefined;
    if (!o) throw new LabError('That item is not in this trial.', 'not_found');
    if (pick === null) {
      db.prepare('UPDATE lab_outputs SET pick = NULL, note = NULL, decided_at = NULL WHERE trial_id = ? AND source_work_id = ?').run(id, sourceWorkId);
      return;
    }
    const base = baselineOf(db, sourceWorkId, o.baseline_record_id, o.baseline_revision_id).content;
    if (o.status !== 'done' || !base || !o.output) throw new LabError('Both results must be in before you judge this item.', 'conflict');
    const n = cleanText(note, LAB_LIMITS.noteMax, 'The note');
    if (n && noteCompletes(n, noteBeside(db, { source_work_id: sourceWorkId, ...o }))) throw new LabError('The note must not contain a credential (read with the results it is shown beside).');
    const side = pick === 'same' ? 'same' : pick === 'A' ? o.a_side : o.a_side === 'baseline' ? 'challenger' : 'baseline';
    db.prepare('UPDATE lab_outputs SET pick = ?, note = ?, decided_at = ? WHERE trial_id = ? AND source_work_id = ?').run(side, n, nowIso(), id, sourceWorkId);
  })();
}

/**
 * Everything a verdict's note is shown beside once the item is revealed: the challenger's model and every field it
 * sent, and the result in use (its version kept for the trial) with the model it was written by (QC369-1). For the
 * verdict's check and the stored-credential sweep alike.
 */
export function noteBeside(db: DB, o: { source_work_id: string; baseline_record_id: string; baseline_revision_id: string | null; output: string | null; model: string | null }): string[] {
  // The texts only, not what the baseline used (CQ370-1).
  const live = db.prepare("SELECT 1 FROM records WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')").get(o.baseline_record_id);
  const base = live && o.baseline_revision_id ? (db.prepare('SELECT title, body_md FROM revisions WHERE id = ? AND record_id = ?').get(o.baseline_revision_id, o.baseline_record_id) as { title: string; body_md: string } | undefined) : undefined;
  const model = (db.prepare('SELECT model_reported FROM enrichments WHERE work_item_id = ? ORDER BY created_at DESC LIMIT 1').get(o.source_work_id) as { model_reported: string } | undefined)?.model_reported;
  return [o.model ?? '', ...jsonStrings(o.output), base?.title ?? '', base?.body_md ?? '', model ?? ''].filter(Boolean);
}

/** Every string in stored JSON (an output's fields), for checking it with what it is shown beside. */
export function jsonStrings(json: string | null): string[] {
  if (!json) return [];
  const walk = (v: unknown): string[] => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(walk) : v && typeof v === 'object' ? Object.values(v).flatMap(walk) : []);
  try {
    return walk(JSON.parse(json));
  } catch {
    return [];
  }
}

/**
 * Whether a note makes a credential, alone or with any one text it is shown beside, in either order (findSecretsBetween:
 * only combinations that include the note count, so credentials elsewhere neither hide nor stand in for one it forms,
 * QC370-1). Too many texts to compare is a refusal.
 */
export function noteCompletes(note: string, beside: string[]): boolean {
  if (findSecrets(note).length) return true;
  try {
    return findSecretsBetween([note], [...new Set(beside.filter(Boolean))]).length > 0;
  } catch (err) {
    if (err instanceof TooManyToCheck) return true;
    throw err;
  }
}

/**
 * Whether a trial item's result in use is gone or going (its deletion asked for, purged or not): the item can't be
 * compared, so it is withdrawn the moment a worker would be given it (work.ts evalInvalid) and counted for no one
 * (QC373-11).
 */
export function trialBaselineGone(db: DB, workId: string): boolean {
  return !!db
    .prepare("SELECT 1 FROM lab_outputs o LEFT JOIN records r ON r.id = o.baseline_record_id WHERE o.work_id = ? AND (r.id IS NULL OR r.lifecycle_state IN ('deleted', 'deletion_pending'))")
    .get(workId);
}
