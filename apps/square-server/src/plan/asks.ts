import { getSetting, setSetting } from '../db.js';
import type { Square } from '../square.js';

// The owner's asks for the ChatGPT plan (B2 consult M): the card adds them (POST /api/v1/plan/run), the plan job does
// each once. How an ask went is read from the call journal (plan_calls) whenever it is shown: never written once as a
// verdict the journal could later contradict (B2 consult 3, class M). An ask is one attempt; a new ask is a new one.

/** Settings keys (square.db): the asks waiting, and the asks that ended (their identity and a reason, newest first). */
export const ASK_KEYS = { run: 'plan.run', outcomes: 'plan.outcomes' } as const;

/** At most this many asks wait, and this many ended asks are kept for the card (one number: consult 3, class U). */
export const ASK_MAX = 50;

/** One ask: the item the owner clicked and when. `background` only under the worker's flag (not offered). */
export interface Ask {
  id: string;
  at: string;
  background?: boolean;
}

export function runAsks(sq: Square): Ask[] {
  try {
    const v = JSON.parse(getSetting(sq.db, ASK_KEYS.run) ?? '[]') as unknown;
    if (!Array.isArray(v)) return [];
    return v.flatMap((x): Ask[] => (typeof x === 'string' ? [{ id: x, at: '' }] : x && typeof x === 'object' && typeof (x as Ask).id === 'string' ? [{ id: (x as Ask).id, at: String((x as Ask).at ?? '') }] : []));
  } catch {
    return [];
  }
}

export function runQueue(sq: Square): string[] {
  return runAsks(sq).map((a) => a.id);
}

function writeAsks(sq: Square, asks: Ask[]): void {
  setSetting(sq.db, ASK_KEYS.run, JSON.stringify(asks));
}

/**
 * Adds the owner's asks; returns the ones taken (a full list refuses, never cuts). One already asked keeps its time: the
 * attempt under way finishes it, and asking again after its outcome is a new ask. Write-locked from the start (rc3-28).
 */
export function enqueueRun(sq: Square, ids: string[]): { taken: string[]; refused: string[] } {
  return sq.db
    .transaction(() => {
      const q = runAsks(sq);
      const taken: string[] = [];
      const refused: string[] = [];
      for (const id of ids) {
        if (q.some((a) => a.id === id)) taken.push(id);
        else if (q.length < ASK_MAX) (q.push({ id, at: askTime(sq, id) }), taken.push(id));
        else refused.push(id);
      }
      writeAsks(sq, q);
      return { taken, refused };
    })
    .immediate();
}

/**
 * An ask's time is also its identity in the journal (ask_id, ask_at): a new ask for an item is always later than any
 * earlier one's, even within the same millisecond, so it never inherits an earlier ask's calls.
 */
function askTime(sq: Square, id: string): string {
  const last = (sq.db.prepare('SELECT MAX(ask_at) AS at FROM plan_calls WHERE ask_id = ?').get(id) as { at: string | null }).at;
  const prev = last ? Date.parse(last) : NaN;
  return new Date(Number.isFinite(prev) && prev >= sq.now() ? prev + 1 : sq.now()).toISOString();
}

// ---- how an ask went, read from the journal (consult 3, class M) ----

/**
 * An ask's rows in the journal: exactly the ask (its id and time) for the owner's; for a (flagged) background ask, the
 * last day's calls on the item.
 */
export function askRows(sq: Square, ask: Ask): { where: string; args: string[] } {
  return ask.background ? { where: 'ask_id = ? AND started_at >= ?', args: [ask.id, new Date(sq.now() - 86_400_000).toISOString()] } : { where: 'ask_id = ? AND ask_at = ?', args: [ask.id, ask.at] };
}

/**
 * A call that got an answer, or may have: what counts as an attempt. A provider's refusal (a usage limit, a sign-in to
 * redo, a refused model) is a row too, but no answer and no attempt: the ask waits for the plan to work again.
 */
export const ANSWERED = "(state <> 'failed' OR error IN ('unreadable', 'rejected', 'invalid', 'credential', 'refused', 'unanswered', 'restored'))";

/** Answers at most per ask: the first and two corrections. */
export const ANSWERS_MAX = 3;

export const MAYBE_USED = 'A call may have used your plan and nothing came back. Ask again to try once more.';
export const tries = (n: number) => `ChatGPT’s answers were rejected ${n === 1 ? 'once' : `${n} times`}; nothing was saved. Ask again to try again.`;

/** Rows that end an ask for good, whatever came before (their reason). */
const FINAL: Record<string, string> = {
  refused: 'TensorBank refused the result; nothing was saved.',
  credential: 'The answer held a credential, so it was not saved.',
  // A reply TensorBank never confirmed taking, after a day of trying (rc4-24): it may hold it, or not.
  unanswered: 'TensorBank never confirmed taking the answer, so whether it was saved isn’t known.',
  restored: 'Cut off by a restore; nothing was saved.',
  // OpenAI refused this item (not the plan): final for this ask, also after a crash (rc4-11).
  unsupported: 'ChatGPT couldn’t take this item.',
};

export type AskState = 'done' | 'sending' | 'not_done' | 'open';

export interface AskStatus {
  status: AskState;
  text: string | null;
  work_id: string | null;
  task: string | null;
}

/**
 * How an ask stands, from its rows: done (TensorBank took its answer), sending (answered; waiting for TensorBank to take
 * it), not done (a final refusal, a call that may have used the plan, or three rejected answers), or open (none of
 * these: it may still be tried). The worker and the card both read this.
 */
export function askStatus(sq: Square, ask: Ask): AskStatus {
  const r = askRows(sq, ask);
  const rows = sq.db.prepare(`SELECT work_id, task, state, error, ${ANSWERED} AS answered FROM plan_calls WHERE ${r.where} ORDER BY started_at, rowid`).all(...r.args) as { work_id: string; task: string; state: string; error: string | null; answered: number }[];
  const last = rows[rows.length - 1];
  const at = { work_id: last?.work_id ?? null, task: last?.task ?? null };
  // Done: TensorBank has the result. Credited to the plan only when it took this ask's answer (rc4-3).
  const took = rows.find((x) => x.state === 'submitted');
  if (took) return { status: 'done', text: took.error === 'already_completed' ? 'Done: TensorBank already had a result for it, so this answer wasn’t needed.' : 'Done with your plan.', ...at };
  if (rows.some((x) => x.state === 'answered')) return { status: 'sending', text: 'Answered; waiting for TensorBank to take it.', ...at };
  if (rows.some((x) => x.state === 'uncertain' || x.state === 'calling')) return { status: 'not_done', text: MAYBE_USED, ...at };
  const final = rows.find((x) => x.state === 'failed' && x.error && FINAL[x.error]);
  if (final) return { status: 'not_done', text: FINAL[final.error!]!, ...at };
  const answers = rows.filter((x) => x.answered).length;
  if (answers >= ANSWERS_MAX) return { status: 'not_done', text: tries(answers), ...at };
  // Still open; with a call made, what its last answer met (rc4-10: never an older, contradicted line).
  const lastAnswer = [...rows].reverse().find((x) => x.answered);
  return { status: 'open', text: lastAnswer ? (lastAnswer.error === 'rejected' || lastAnswer.error === 'invalid' || lastAnswer.error === 'unreadable' ? 'TensorBank rejected the answer; nothing was saved.' : null) : null, ...at };
}

/** An ask that ended: its identity, and the worker's reason for asks the journal can't explain (no call made). */
export interface AskOutcome {
  id: string;
  ask_at: string;
  work_id: string | null;
  task: string | null;
  text: string;
  at: string;
  /** Read for outcomes stored before this release only. */
  ok?: boolean;
}

export function askOutcomes(sq: Square): AskOutcome[] {
  try {
    const v = JSON.parse(getSetting(sq.db, ASK_KEYS.outcomes) ?? '[]') as unknown;
    return Array.isArray(v) ? (v as AskOutcome[]).filter((o) => o && typeof o.id === 'string' && typeof o.text === 'string') : [];
  } catch {
    return [];
  }
}

/** An ended ask as the card shows it: the journal decides; the stored reason only when the journal can't. */
export function outcomeView(sq: Square, o: AskOutcome): { id: string; work_id: string | null; task: string | null; status: Exclude<AskState, 'open'>; text: string; at: string } {
  const s = o.ask_at !== undefined ? askStatus(sq, { id: o.id, at: o.ask_at }) : null;
  const status = s && s.status !== 'open' ? s.status : o.ask_at === undefined && o.ok ? 'done' : 'not_done';
  // The journal's line when it decided the ask; for an open one the worker's own reason, unless that was "waiting for
  // TensorBank" and the journal has since said what TensorBank did (rc4-10).
  const text = s && s.status !== 'open' ? s.text! : s?.text && o.text.startsWith('Answered;') ? s.text : o.text;
  return { id: o.id, work_id: s?.work_id ?? o.work_id, task: s?.task ?? o.task, status, text, at: o.at };
}

/** The ask is removed (unless the owner asked again meanwhile: a newer ask stays) and kept among the ended ones. */
export function finishAsk(sq: Square, ask: Ask, r: { outcome: string; work_id?: string; task?: string }): void {
  sq.db
    .transaction(() => {
      writeAsks(sq, runAsks(sq).filter((a) => !(a.id === ask.id && a.at === ask.at)));
      const o: AskOutcome = { id: ask.id, ask_at: ask.at, work_id: r.work_id ?? null, task: r.task ?? null, text: r.outcome.slice(0, 300), at: new Date(sq.now()).toISOString() };
      // One entry per ask (its id and time), so an earlier ask on the same item keeps its own (rc4-8).
      setSetting(sq.db, ASK_KEYS.outcomes, JSON.stringify([o, ...askOutcomes(sq).filter((x) => !(x.id === ask.id && x.ask_at === ask.at))].slice(0, ASK_MAX)));
    })
    .immediate();
}

/**
 * The card's counts, by ask (consult 3, class U): asks that ended in the last 30 days, done or not done. Provider
 * refusals and corrected answers are not asks, so they never count; an ask is in one count only. An ask still waiting
 * or still sending is in neither.
 */
export function askCounts(sq: Square): { done: number; not_done: number } {
  const since = new Date(sq.now() - 30 * 86_400_000).toISOString();
  const waiting = new Set(runAsks(sq).map((a) => `${a.id}|${a.at}`));
  // Outcomes kept before asks had a time are left out (rc4-9): they have no identity to count once by.
  const stored = new Map(askOutcomes(sq).filter((o) => typeof o.ask_at === 'string').map((o) => [`${o.id}|${o.ask_at}`, o]));
  const keys = new Set([...(sq.db.prepare('SELECT DISTINCT ask_id || ? || ask_at AS k FROM plan_calls WHERE started_at > ?').all('|', since) as { k: string }[]).map((r) => r.k), ...[...stored.values()].filter((o) => o.at > since).map((o) => `${o.id}|${o.ask_at}`)]);
  let done = 0;
  let notDone = 0;
  for (const k of keys) {
    if (waiting.has(k)) continue;
    const i = k.lastIndexOf('|');
    const s = askStatus(sq, { id: k.slice(0, i), at: k.slice(i + 1) });
    if (s.status === 'done') done++;
    else if (s.status === 'not_done' || (s.status === 'open' && stored.has(k))) notDone++;
  }
  return { done, not_done: notDone };
}

/** Journal rows an ask still waiting or shown on the card depends on: kept by the retention prune (rc3-9). */
export function keptAskKeys(sq: Square): string[] {
  return [...runAsks(sq).map((a) => `${a.id}|${a.at}`), ...askOutcomes(sq).map((o) => `${o.id}|${o.ask_at}`)];
}
