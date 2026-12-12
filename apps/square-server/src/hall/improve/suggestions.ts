import { SquareError, type MediationMode } from '@tensorsquare/contracts';
import { hallModeAllowed } from '../outside.js';
import { findSecrets, redactSecrets } from '@tensorsquare/policy';
import type { DB } from '../../db.js';
import { getPrincipal, type Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import { DAY } from '../health/detectors.js';
import type { FindingRow } from '../health/findings.js';
import { hallId } from '../health/ids.js';
import { releasePlan, type Release } from '../health/rules.js';
import { checkFits, readTarget, sameValue, widens, writeTarget, type Change } from './appliers.js';
import { cardFor, withWords, type Card, type Kind } from './kinds.js';
import { measurable, readMetric, verdict, WATCH, watchEnd, type Metric, type Reading } from './measure.js';
import { benchAvailable, benchSeam, planChangerAvailable } from './seams.js';

// Suggestions: cards made from the open findings after each detector run (and, through proposeSuggestion, from
// the analyst's results: H7's seam). The owner applies one, tries it on the bench first, puts it off for 30 days ("Not
// now") or stops that kind for that subject ("Never"). Nothing is ever applied automatically, and no agent can apply one
// (H-1: these are owner routes only, and no agent tool exists).
//  - Apply and Undo are one transaction each (H-10). Everything the setters would refuse is checked for the whole card
//    first (QC-h6-8). Apply refuses if anything changed since the card was made, and the card is replaced by one made from
//    the settings as they are now (QC-h6-16); Undo leaves alone what changed since and says so.
//  - A change that only narrows (holding a pair, a deny, pausing, disabling) takes effect first and is logged after, so a
//    history that can't be written never stops it (QC-h6-1). One that widens asks the owner to confirm (H-3) and waits
//    for history first; if it then fails, history records that it was aborted (QC-h6-8).
//  - A deny is needed by the suggestion that added it, in the same record as anti-jobs' (hall/health/rules.ts): Undo
//    takes it back only where nothing else needs it and the agent is as the Hall left it (QC-h6-2).
// After Apply the Hall watches the card's measure and reports better, no clear change or worse (measure.ts); "worse"
// offers Undo; each result goes to TensorBank as a lesson (bank_outbox, kind hall_lesson), only once the card is measured.

export const SNOOZE_DAYS = 30;
export type SuggestionState = 'new' | 'applied' | 'measured' | 'undone' | 'snoozed' | 'never' | 'gone';
type Measured = Reading & { insufficient?: boolean; left_alone?: number };

export interface Suggestion {
  id: string;
  key: string;
  kind: Kind;
  layer: number;
  subject_id: string;
  finding_id: string | null;
  source: 'detector' | 'analyst';
  tested: boolean;
  card: Card;
  state: SuggestionState;
  created_ms: number;
  state_ms: number;
  snooze_until_ms: number | null;
  applied_ms: number | null;
  baseline: Reading | null;
  result: 'better' | 'no_change' | 'worse' | null;
  measured: Measured | null;
  undone_ms: number | null;
}

type Row = Omit<Suggestion, 'card' | 'baseline' | 'measured' | 'tested'> & { card: string; baseline: string | null; measured: string | null; tested: number };
const parse = (r: Row): Suggestion => ({ ...r, tested: !!r.tested, card: JSON.parse(r.card) as Card, baseline: r.baseline ? (JSON.parse(r.baseline) as Reading) : null, measured: r.measured ? (JSON.parse(r.measured) as Measured) : null });
const get = (db: DB, id: string): Suggestion | null => {
  const r = db.prepare('SELECT * FROM hall_suggestions WHERE id = ?').get(id) as Row | undefined;
  return r ? parse(r) : null;
};
const LIVE = "('new','applied','snoozed')";
/** Cards one detector run looks at, at most (the bound matrix). */
const PASS_MAX = 500;

function namesOf(db: DB): (id: string) => string {
  const m = new Map<string, string>();
  for (const p of db.prepare('SELECT id, name FROM principals').all() as { id: string; name: string }[]) m.set(p.id, p.name);
  for (const s of db.prepare('SELECT id, name FROM schedules').all() as { id: string; name: string }[]) m.set(s.id, s.name);
  const owner = (db.prepare('SELECT principal_id FROM owner WHERE id = 1').get() as { principal_id: string } | undefined)?.principal_id;
  if (owner) m.set(owner, 'you');
  return (id) => m.get(id) ?? 'an agent';
}

function insert(sq: Square, p: { kind: Kind; layer: number; subject: string; card: Card }, opts: { finding: string | null; source: 'detector' | 'analyst'; tested: boolean }): string {
  const now = sq.now();
  const id = hallId('hsg', now);
  sq.db
    .prepare("INSERT INTO hall_suggestions (id, key, kind, layer, subject_id, finding_id, source, tested, card, state, created_ms, state_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?)")
    .run(id, `${p.kind}|${p.subject}`, p.kind, p.layer, p.subject, opts.finding, opts.source, opts.tested ? 1 : 0, JSON.stringify(p.card), now, now);
  return id;
}

/** Whether a card's "before" no longer matches the settings (or a setting it names is gone). Other refusals (a seam not in yet) pass through. */
function stale(sq: Square, card: Card): boolean {
  return card.changes.some((c) => {
    try {
      return !sameValue(readTarget(sq, c.target), c.before);
    } catch (e) {
      if (e instanceof SquareError && e.code === 'NOT_FOUND') return true;
      throw e;
    }
  });
}
const staleOrUnknown = (sq: Square, card: Card): boolean => {
  try {
    return stale(sq, card);
  } catch {
    return false;
  }
};

/**
 * After a detector run: a card for each open finding that has none (unless that kind is "Never" for that subject, or a
 * live card for the same kind and subject exists); cards whose finding went (fixed or dismissed) before they were used
 * go too, and so do new cards whose "before" no longer matches the settings (QC-h6-16: the finding's next card is made
 * from the settings as they are); a snoozed card whose time is up is new again. Returns how many cards were made.
 */
export function makeSuggestions(sq: Square): number {
  const db = sq.db;
  const now = sq.now();
  const names = namesOf(db);
  let made = 0;
  db.transaction(() => {
    db.prepare("UPDATE hall_suggestions SET state = 'new', snooze_until_ms = NULL, state_ms = ? WHERE id IN (SELECT id FROM hall_suggestions WHERE state = 'snoozed' AND snooze_until_ms <= ? LIMIT ?)").run(now, now, PASS_MAX);
    db.prepare("UPDATE hall_suggestions SET state = 'gone', state_ms = ? WHERE id IN (SELECT s.id FROM hall_suggestions s WHERE s.state = 'new' AND s.finding_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM hall_findings f WHERE f.id = s.finding_id AND f.state IN ('open','snoozed')) LIMIT ?)").run(now, PASS_MAX);
    const supersede = db.prepare("UPDATE hall_suggestions SET state = 'gone', state_ms = ? WHERE id = ? AND state = 'new'");
    for (const r of db.prepare("SELECT * FROM hall_suggestions WHERE state = 'new' AND source = 'detector' ORDER BY created_ms LIMIT ?").all(PASS_MAX) as Row[]) if (staleOrUnknown(sq, parse(r).card)) supersede.run(now, r.id);
    const findings = db.prepare("SELECT * FROM hall_findings WHERE state = 'open' ORDER BY id LIMIT ?").all(PASS_MAX) as (Omit<FindingRow, 'evidence'> & { evidence: string })[];
    for (const raw of findings) {
      const f: FindingRow = { ...raw, evidence: JSON.parse(raw.evidence) as Record<string, unknown> };
      if (f.suggestion_id && db.prepare(`SELECT 1 FROM hall_suggestions WHERE id = ? AND state IN ${LIVE}`).get(f.suggestion_id)) continue;
      let p;
      try {
        p = cardFor(sq, f, names);
      } catch {
        p = null; // a setting gone meanwhile: no card this time
      }
      if (!p) continue;
      if (db.prepare('SELECT 1 FROM hall_suggestion_nevers WHERE kind = ? AND subject_id = ?').get(p.kind, p.subject)) continue;
      const live = db.prepare(`SELECT id FROM hall_suggestions WHERE key = ? AND state IN ${LIVE} LIMIT 1`).get(`${p.kind}|${p.subject}`) as { id: string } | undefined;
      const id = live?.id ?? insert(sq, { ...p, card: { ...p.card, changes: p.card.changes.map((c) => withWords(c, names, sq)) } }, { finding: f.id, source: 'detector', tested: false });
      if (!live) made++;
      db.prepare('UPDATE hall_findings SET suggestion_id = ? WHERE id = ?').run(id, f.id);
    }
  }).immediate();
  return made;
}

const baselineOf = (db: DB, c: Card, at: number): Reading => readMetric(db, c.measure.metric, c.measure.subject, at - WATCH.days * DAY, at);

/** What undoing one change would do: put back, take a deny back, or leave it (changed since, or a deny still needed). */
function undoPlan(sq: Square, id: string, c: Change): 'put_back' | Release {
  let now: unknown;
  try {
    now = readTarget(sq, c.target);
  } catch {
    return 'left_alone';
  }
  if (!sameValue(now, c.after)) return 'left_alone';
  // QC-b1-1 (H-4): an Undo never puts a guest's or a Road's pair back to a looser mode than held: left as it is.
  if (c.target.kind === 'pair_mode' && !hallModeAllowed(sq, c.target.from, c.target.to, c.before as MediationMode | null)) return 'left_alone';
  if (c.target.kind === 'agent_rule' && c.after === true) return releasePlan(sq.db, id, c.target.agent, c.target.rule);
  return 'put_back';
}

/** The owner's actions. `confirm` is their fresh confirmation, asked for only where something would widen (H-3). */
export function actOnSuggestion(sq: Square, owner: Principal, id: string, act: 'apply' | 'undo' | 'snooze' | 'never' | 'bench', opts: { confirm: () => void }): Suggestion & { left_alone?: number; still_needed?: number } {
  const s = get(sq.db, id);
  if (!s) throw new SquareError('NOT_FOUND', 'There is no such suggestion.');
  const now = sq.now();
  const event = (type: string, payload: Record<string, unknown> = {}) => ({ type: `hall.suggestion_${type}`, actor: owner.id, chain: [owner.id], subject: null, payload: { suggestion: id, kind: s.kind, ...payload } });
  const log = (type: string, payload: Record<string, unknown> = {}) => sq.log(event(type, payload));
  const logAfter = (type: string, payload: Record<string, unknown> = {}) => sq.logAfterRestrictive(event(type, payload));
  const changed = 'Something it would change has changed since the Hall suggested it: nothing was applied. The Hall makes a new card from your settings as they are now, if it still finds this.';
  const supersede = () => sq.db.transaction(() => sq.db.prepare("UPDATE hall_suggestions SET state = 'gone', state_ms = ? WHERE id = ? AND state IN ('new','snoozed')").run(now, id)).immediate();

  if (act === 'apply') {
    if (s.state !== 'new' && s.state !== 'snoozed') throw new SquareError('CONFLICT', 'This suggestion has already been used.');
    const changes = s.card.changes;
    if (stale(sq, s.card)) {
      supersede();
      throw new SquareError('CONFLICT', changed);
    }
    checkFits(
      sq,
      changes.map((c) => ({ target: c.target, value: c.after })),
    );
    const widening = changes.some((c) => widens(c.target, c.before, c.after));
    // Raising something: the owner confirms, and it is in history before it takes effect (outside the transaction).
    if (widening) {
      opts.confirm();
      log('applying', { changes: changes.length });
    }
    let touched = false;
    try {
      sq.db
        .transaction(() => {
          if (stale(sq, s.card)) throw new SquareError('CONFLICT', changed);
          touched = true;
          for (const c of changes) writeTarget(sq, owner, c.target, c.after, opts.confirm, id);
          sq.db.prepare("UPDATE hall_suggestions SET state = 'applied', applied_ms = ?, state_ms = ?, snooze_until_ms = NULL, baseline = ? WHERE id = ?").run(now, now, JSON.stringify(baselineOf(sq.db, s.card, now)), id);
        })
        .immediate();
    } catch (e) {
      // Anything the setters logged inside the transaction was rolled back with it: history says so (QC-h6-8).
      if (touched || widening) logAfter('apply_aborted', { changes: changes.length });
      if (!touched && e instanceof SquareError && e.code === 'CONFLICT') supersede();
      throw e;
    }
    // A narrowing (or the outcome of a widening admitted above): in history after it took effect.
    logAfter('applied', { changes: changes.length });
    return get(sq.db, id)!;
  }

  if (act === 'undo') {
    if ((s.state !== 'applied' && s.state !== 'measured') || !s.card.changes.length) throw new SquareError('CONFLICT', 'There is nothing to undo here.');
    const back = [...s.card.changes].reverse();
    const plan = back.map((c) => undoPlan(sq, id, c));
    const widening = back.some((c, i) => (plan[i] === 'put_back' && widens(c.target, c.after, c.before)) || plan[i] === 'taken_back');
    if (widening) {
      opts.confirm();
      log('undoing', { changes: back.length });
    }
    let got: ('put_back' | Release)[] = [];
    try {
      got = sq.db
        .transaction(() => {
          const out = back.map((c, i) => {
            const p = undoPlan(sq, id, c);
            // What was confirmed (and logged) is what happens: a plan that changed meanwhile stops the Undo.
            if (p !== plan[i] && (p === 'taken_back' || (p === 'put_back' && widens(c.target, c.after, c.before)))) throw new SquareError('CONFLICT', 'Something changed while you were confirming: nothing was undone. Try again.');
            if (c.target.kind === 'agent_rule' && c.after === true) {
              // The suggestion lets go of its deny: taken back, still needed by something else, or left as changed since.
              const ag = getPrincipal(sq.db, c.target.agent);
              if (!ag || ag.status === 'removed') return 'left_alone';
              return writeTarget(sq, owner, c.target, false, opts.confirm, id) ?? 'left_alone';
            }
            if (p === 'left_alone') return p;
            writeTarget(sq, owner, c.target, c.before, opts.confirm, id);
            return p;
          });
          sq.db.prepare('DELETE FROM hall_rule_needs WHERE needer = ?').run(id);
          sq.db.prepare("UPDATE hall_suggestions SET state = 'undone', undone_ms = ?, state_ms = ? WHERE id = ?").run(now, now, id);
          return out;
        })
        .immediate();
    } catch (e) {
      logAfter('undo_aborted', {});
      throw e;
    }
    const leftAlone = got.filter((x) => x === 'left_alone').length;
    const stillNeeded = got.filter((x) => x === 'still_needed').length;
    logAfter('undone', { left_alone: leftAlone, still_needed: stillNeeded });
    return { ...get(sq.db, id)!, left_alone: leftAlone, still_needed: stillNeeded };
  }

  if (act === 'snooze' || act === 'never') {
    if (s.state !== 'new') throw new SquareError('CONFLICT', 'Only a new suggestion can be put off.');
    sq.db
      .transaction(() => {
        log(act === 'snooze' ? 'snoozed' : 'never');
        if (act === 'snooze') sq.db.prepare("UPDATE hall_suggestions SET state = 'snoozed', snooze_until_ms = ?, state_ms = ? WHERE id = ?").run(now + SNOOZE_DAYS * DAY, now, id);
        else {
          // Never: no more of this kind for this subject, the cards waiting for it included (QC-h6-20).
          sq.db.prepare('INSERT OR IGNORE INTO hall_suggestion_nevers (kind, subject_id, created_ms) VALUES (?, ?, ?)').run(s.kind, s.subject_id, now);
          sq.db.prepare("UPDATE hall_suggestions SET state = 'never', state_ms = ? WHERE key = ? AND state IN ('new','snoozed')").run(now, s.key);
        }
      })
      .immediate();
    return get(sq.db, id)!;
  }

  // Try it on the bench first (the Prove round's; "not available yet" until it is in).
  if (s.state !== 'new') throw new SquareError('CONFLICT', 'Only a new suggestion can be tried on the bench.');
  const out = benchSeam().tryOnBench(sq, owner, { id, kind: s.kind, card: s.card });
  sq.db.transaction(() => log('benched', { comparison: out.comparison_id })).immediate();
  return get(sq.db, id)!;
}

const WORDS = { better: 'better', no_change: 'no clear change', worse: 'worse' } as const;

/**
 * The watch after Apply: each applied card whose watch has ended is measured over exactly its watch (QC-h6-15),
 * and its lesson queued, both only if the card is still applied when it is written (QC-h6-14: one undone meanwhile gets
 * no result and no lesson). Returns how many were measured.
 */
export function watchApplied(sq: Square): number {
  const db = sq.db;
  const now = sq.now();
  let measured = 0;
  for (const r of db.prepare("SELECT * FROM hall_suggestions WHERE state = 'applied' ORDER BY applied_ms LIMIT 200").all() as Row[]) {
    const s = parse(r);
    const m = s.card.measure;
    const metric = m.metric as Metric;
    if (s.applied_ms === null) continue;
    const end = watchEnd(db, metric, m.subject, s.applied_ms, now);
    if (end === null) continue;
    // A baseline saved before QC round h6 has no span: it was the 7 days before Apply.
    const old = s.baseline as Partial<Reading> | null;
    const before: Reading = { value: old?.value ?? null, events: old?.events ?? 0, from_ms: old?.from_ms ?? s.applied_ms - WATCH.days * DAY, to_ms: old?.to_ms ?? s.applied_ms, ...(old?.count !== undefined ? { count: old.count } : {}) };
    const after: Reading = measurable(metric, s.applied_ms, now) ? readMetric(db, metric, m.subject, s.applied_ms, end) : { value: null, events: 0, from_ms: s.applied_ms, to_ms: end };
    const { result, insufficient } = verdict(metric, before, after);
    const wrote = db
      .transaction(() => {
        if (db.prepare("UPDATE hall_suggestions SET state = 'measured', result = ?, measured = ?, state_ms = ? WHERE id = ? AND state = 'applied'").run(result, JSON.stringify({ ...after, insufficient }), now, s.id).changes !== 1) return false;
        const body = redactSecrets(
          [
            `# TensorHall lesson: ${insufficient ? 'not enough to tell' : WORDS[result]}`,
            '',
            `What the Hall saw: ${s.card.saw}`,
            `What was applied: ${s.card.suggest}`,
            `Measured: ${m.words}, the week before against ${spanWords(after)} after. Before: ${fmt(metric, before.value)}. After: ${fmt(metric, after.value)}.${after.undelivered ? ` ${after.undelivered} not picked up at all.` : ''} Result: ${insufficient ? 'not enough to tell' : WORDS[result]}.`,
            result === 'worse' ? 'The owner was offered Undo.' : '',
          ]
            .filter(Boolean)
            .join('\n'),
        ).body;
        db.prepare("INSERT OR IGNORE INTO bank_outbox (id, kind, title, body, data, created_at) VALUES (?, 'hall_lesson', ?, ?, ?, ?)").run(`hall_lesson_${s.id}`, `TensorHall lesson: ${s.card.suggest.slice(0, 120)}`, body, JSON.stringify({ suggestion: s.id, kind: s.kind, result, insufficient }), new Date(now).toISOString());
        return true;
      })
      .immediate();
    if (wrote) measured++;
  }
  return measured;
}

const spanWords = (r: Reading) => {
  const h = Math.round((r.to_ms - r.from_ms) / 3_600_000);
  return h >= 48 ? `${Math.round(h / 24)} days` : `${h} hours`;
};

function fmt(metric: Metric, v: number | null): string {
  if (v === null) return 'nothing to measure';
  if (metric === 'edge_wait' || metric === 'agent_pickup') return `about ${Math.round(v / 60_000)} min`;
  if (metric === 'finding_open') return v ? 'still found' : 'not found';
  return `${Math.round(v * 10) / 10} a day`;
}

export interface SuggestionsPage {
  suggestions: (Suggestion & { can_undo: boolean })[];
  counts: Record<SuggestionState, number>;
  plans_available: boolean;
  bench_available: boolean;
  /** The next page's cursor (QC-h6-18), or null. */
  next: string | null;
}

const withUndo = (s: Suggestion) => ({ ...s, can_undo: (s.state === 'applied' || s.state === 'measured') && s.card.changes.length > 0 });

/** A page of one tab, in its whole order (layer, then newest change first, then id), from a cursor (QC-h6-18). */
export function listSuggestions(sq: Pick<Square, 'db'>, q: { state?: 'new' | 'applied' | 'snoozed' | 'never'; limit?: number; finding?: string; before?: string }): SuggestionsPage {
  const db = sq.db;
  const limit = Math.min(200, Math.max(1, q.limit ?? 100));
  const states = q.state === 'applied' ? ['applied', 'measured', 'undone'] : q.state ? [q.state] : ['new'];
  const where = [`state IN (${states.map(() => '?').join(', ')})`];
  const args: unknown[] = [...states];
  if (q.finding) {
    where.push('finding_id = ?');
    args.push(q.finding);
  }
  if (q.before) {
    const [layer, ms, id] = q.before.split('.') as [string, string, string];
    where.push('(layer > ? OR (layer = ? AND (state_ms < ? OR (state_ms = ? AND id < ?))))');
    args.push(Number(layer), Number(layer), Number(ms), Number(ms), id ?? '');
  }
  const rows = (db.prepare(`SELECT * FROM hall_suggestions WHERE ${where.join(' AND ')} ORDER BY layer, state_ms DESC, id DESC LIMIT ?`).all(...args, limit + 1) as Row[]).map(parse);
  const shown = rows.slice(0, limit);
  const last = shown[shown.length - 1];
  const counts = { new: 0, applied: 0, measured: 0, undone: 0, snoozed: 0, never: 0, gone: 0 };
  for (const r of db.prepare('SELECT state, COUNT(*) AS n FROM hall_suggestions GROUP BY state').all() as { state: SuggestionState; n: number }[]) counts[r.state] = r.n;
  return { suggestions: shown.map(withUndo), counts, plans_available: planChangerAvailable(), bench_available: benchAvailable(), next: rows.length > limit && last ? `${last.layer}.${last.state_ms}.${last.id}` : null };
}

/** One card, whatever its tab (a link from a finding, or to a card past the first page: QC-h6-18). */
export function getSuggestion(sq: Pick<Square, 'db'>, id: string): (Suggestion & { can_undo: boolean }) | null {
  const s = get(sq.db, id);
  return s ? withUndo(s) : null;
}

// ---- The analyst's cards (lane C, H7: its job results become suggestions only through here) -----------------------------

export interface Proposal {
  kind: 'prompt_fix' | 'model_effort' | 'note';
  /** prompt_fix: the schedule whose prompt it rewrites, and the new words. */
  schedule_id?: string;
  after?: string;
  /** model_effort and note: what it is about, an agent or a schedule of this Square (QC-h6-20: "Never" is kept per subject). */
  subject_id?: string;
  /** What the analyst saw and suggests, and for model_effort/note what the owner should do. */
  saw: string;
  suggest: string;
  instruction?: string;
  /** A prompt fix that won on the bench and held on held-out tasks; anything else is an untested idea. */
  tested?: boolean;
  /** Numbers behind it: names of up to 40 letters, digits or underscores; values numbers or short text. */
  evidence?: Record<string, number | string>;
}

const TEXT_MAX = { short: 600, prompt: 1000, value: 200, keys: 20 };
/** A research result's brief: the experiments' own limit (research/experiments.ts EXPERIMENT.brief; a test keeps them equal). */
export const RESEARCH_BRIEF_MAX = 2000;
const KEY = /^[a-z][a-z0-9_]{0,39}$/;
/** Evidence names that say a credential is in the value. */
const SECRET_NAME = /pass|secret|token|bearer|cookie|credential|auth|api_?key|private|session/i;

/**
 * The evidence, checked and bounded before anything is screened or stored (QC-h6-7): a plain object of at most 20 named
 * numbers or short texts. Then the whole of it is screened, names and values together, each pair as "name: value" too,
 * and a name that says it holds a credential is refused outright.
 */
function checkedEvidence(raw: unknown): Record<string, number | string> {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new SquareError('INVALID_REQUEST', 'The evidence is a list of named numbers or short texts.');
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > TEXT_MAX.keys) throw new SquareError('INVALID_REQUEST', `At most ${TEXT_MAX.keys} pieces of evidence.`);
  const out: Record<string, number | string> = {};
  for (const [k, v] of entries) {
    if (!KEY.test(k)) throw new SquareError('INVALID_REQUEST', 'Each piece of evidence is named with up to 40 lower-case letters, digits or underscores.');
    if (SECRET_NAME.test(k)) throw new SquareError('INVALID_REQUEST', 'That evidence is named like a credential: nothing was made.');
    if (typeof v === 'number' ? !Number.isFinite(v) : typeof v !== 'string' || v.length > TEXT_MAX.value) throw new SquareError('INVALID_REQUEST', `Each piece of evidence is a number or at most ${TEXT_MAX.value} characters.`);
    out[k] = v as number | string;
  }
  const screened = [JSON.stringify(out), ...Object.entries(out).flatMap(([k, v]) => [`${k}: ${v}`, `${k}=${v}`, k, String(v)])];
  if (screened.some((t) => findSecrets(t).length)) throw new SquareError('INVALID_REQUEST', 'That contains something shaped like a credential: nothing was made.');
  return out;
}

/**
 * An analyst's suggestion (H-6: untrusted data): checked against its shape and bounded first, then screened for
 * credentials as a whole (refused, never stored), shown as text, and able to make a card and nothing else. Its subject is
 * an agent or schedule of this Square, so "Never" holds for every later proposal about it (QC-h6-20); a newer proposal
 * of the same kind about the same subject replaces a waiting one. Returns the card's id.
 */
export function proposeSuggestion(sq: Square, p: Proposal): string {
  if (!(['prompt_fix', 'model_effort', 'note'] as const).includes(p.kind)) throw new SquareError('INVALID_REQUEST', 'An analyst can suggest a prompt fix, a model or effort level, or a note.');
  if (typeof p.saw !== 'string' || typeof p.suggest !== 'string' || !p.saw.trim() || !p.suggest.trim() || p.saw.length > TEXT_MAX.short || p.suggest.length > TEXT_MAX.short || (p.instruction !== undefined && (typeof p.instruction !== 'string' || p.instruction.length > TEXT_MAX.short)))
    throw new SquareError('INVALID_REQUEST', 'A suggestion needs what was seen and what is suggested, each at most 600 characters.');
  if (p.after !== undefined && (typeof p.after !== 'string' || p.after.length > TEXT_MAX.prompt)) throw new SquareError('INVALID_REQUEST', 'A prompt fix needs the new prompt, at most 1,000 characters.');
  const evidence = checkedEvidence(p.evidence);
  if ([p.saw, p.suggest, p.instruction ?? '', p.after ?? ''].some((t) => findSecrets(t).length)) throw new SquareError('INVALID_REQUEST', 'That contains something shaped like a credential: nothing was made.');
  let card: Card;
  let subject: string;
  let layer: number;
  if (p.kind === 'prompt_fix') {
    const sch = sq.db.prepare('SELECT id, prompt FROM schedules WHERE id = ?').get(p.schedule_id ?? '') as { id: string; prompt: string } | undefined;
    if (!sch) throw new SquareError('NOT_FOUND', 'No such schedule.');
    if (typeof p.after !== 'string' || !p.after.trim()) throw new SquareError('INVALID_REQUEST', 'A prompt fix needs the new prompt, at most 1,000 characters.');
    subject = sch.id;
    layer = 7;
    card = {
      saw: p.saw,
      evidence,
      suggest: p.suggest,
      changes: [{ target: { kind: 'schedule_prompt', schedule: sch.id }, before: sch.prompt, after: p.after } satisfies Change],
      why: 'Only the words can change here: nothing stronger expresses it.',
      measure: { metric: 'schedule_runs', subject: { schedule: sch.id }, words: 'the routine’s runs a day' },
    };
  } else {
    const id = p.subject_id ?? '';
    const agent = getPrincipal(sq.db, id);
    const isAgent = !!agent && agent.kind === 'agent' && agent.status !== 'removed';
    const isSchedule = !isAgent && !!sq.db.prepare('SELECT 1 FROM schedules WHERE id = ?').get(id);
    if (!isAgent && !isSchedule) throw new SquareError('INVALID_REQUEST', 'Say which agent or schedule of this Square it is about.');
    subject = id;
    layer = p.kind === 'model_effort' ? 6 : 8;
    card = {
      saw: p.saw,
      evidence,
      suggest: p.suggest,
      changes: [],
      instruction: { text: p.instruction ?? p.suggest, link: isAgent ? '/agents' : '/schedules', label: isAgent ? 'Open your agents' : 'Open your schedules' },
      why: p.kind === 'model_effort' ? 'Which model or effort level does the work: set in the agent’s own app, which the Square doesn’t control.' : 'The Hall can’t choose this for you.',
      measure: { metric: 'finding_open', subject: { finding: '' }, words: 'whether you say it helped' },
    };
  }
  if (sq.db.prepare('SELECT 1 FROM hall_suggestion_nevers WHERE kind = ? AND subject_id = ?').get(p.kind, subject)) throw new SquareError('CONFLICT', 'You said never to this kind of suggestion for this.');
  card = { ...card, changes: card.changes.map((c) => withWords(c, namesOf(sq.db), sq)) };
  return sq.db
    .transaction(() => {
      sq.db.prepare("UPDATE hall_suggestions SET state = 'gone', state_ms = ? WHERE key = ? AND state = 'new' AND source = 'analyst'").run(sq.now(), `${p.kind}|${subject}`);
      return insert(sq, { kind: p.kind, layer, subject, card }, { finding: null, source: 'analyst', tested: p.kind === 'prompt_fix' && p.tested === true });
    })
    .immediate();
}

/** Whether a finding has a live card (for the findings list's link). */
export const suggestionFor = (db: DB, findingId: string): string | null =>
  (db.prepare(`SELECT id FROM hall_suggestions WHERE finding_id = ? AND state IN ${LIVE} ORDER BY created_ms DESC LIMIT 1`).get(findingId) as { id: string } | undefined)?.id ?? null;

/** An experiment's result (H7), as research hands it over (research/seam.ts Draft). */
export interface ResearchResult {
  kind: 'prompt_fix' | 'agent_for_tasks';
  experiment: string;
  title: string;
  evidence: Record<string, unknown>;
  before: string;
  after: string;
  label: 'tested' | 'untested idea';
}

/**
 * Integration 4: an experiment's result becomes a suggestion card (H7 → H6), beside the experiment's own record
 * (hall_suggestion_drafts, which its page shows). The brief and "which agent does it" live in the bench, not in a
 * Square setting, so the card is an instruction to carry them over, with the exact before and after in its words. It
 * goes through the analyst's gate: bounded, the evidence's plain numbers and words only, screened for anything shaped
 * like a credential, "untested idea" unless research marked it tested, and "Never" kept per experiment.
 */
export function proposeFromResearch(sq: Square, r: ResearchResult): string | null {
  const kind: Kind = r.kind === 'prompt_fix' ? 'prompt_fix' : 'swap_agent';
  const subject = r.experiment;
  if (!/^hex_[0-9a-z]+$/.test(subject)) throw new SquareError('INVALID_REQUEST', 'A research result names its experiment.');
  // A card's evidence is named numbers and short texts: a result's nesting is joined with "_" one level deep, a list is
  // its length, and "passes" is said "score" (the screening below refuses names that look like a password's).
  const joined: [string, unknown][] = Object.entries(r.evidence ?? {}).flatMap(([k, v]): [string, unknown][] =>
    Array.isArray(v) ? [[`${k}_count`, v.length]] : v && typeof v === 'object' ? Object.entries(v).map(([k2, v2]): [string, unknown] => [`${k}_${k2}`, v2]) : [[k, v]],
  );
  const flat = Object.fromEntries(
    joined
      .map(([k, v]): [string, unknown] => [k.replace(/passes/g, 'score'), v])
      .filter(([k, v]) => KEY.test(k) && (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean'))
      .slice(0, TEXT_MAX.keys)
      .map(([k, v]) => [k, typeof v === 'boolean' ? String(v) : typeof v === 'string' ? v.slice(0, TEXT_MAX.value) : v]),
  );
  const evidence = checkedEvidence(flat);
  // QC-h8-4: the brief exactly as it was tested, never cut: research briefs run to the experiments' own limit; anything
  // longer is refused rather than shortened under a "tested" label.
  if (r.before.length > RESEARCH_BRIEF_MAX || r.after.length > RESEARCH_BRIEF_MAX) throw new SquareError('INVALID_REQUEST', `A research result's brief is at most ${RESEARCH_BRIEF_MAX} characters: nothing was made.`);
  const before = r.before;
  const after = r.after;
  const title = r.title.slice(0, TEXT_MAX.short);
  if ([title, before, after].some((t) => findSecrets(t).length)) throw new SquareError('INVALID_REQUEST', 'That contains something shaped like a credential: nothing was made.');
  if (sq.db.prepare('SELECT 1 FROM hall_suggestion_nevers WHERE kind = ? AND subject_id = ?').get(kind, subject)) return null;
  const tested = r.label === 'tested';
  const card: Card = {
    saw: `${title}. ${tested ? 'It won on the visible tasks and held on the held-out ones.' : 'An untested idea: it didn’t both win and hold.'}`,
    evidence,
    suggest: kind === 'prompt_fix' ? `Use the new brief where you give this work: “${after}” (it was “${before || 'none'}”).` : `Give this work to ${after} (it was ${before}).`,
    changes: [],
    instruction: { text: kind === 'prompt_fix' ? `Put the new brief in the instructions you give for this work: “${after}”.` : `Give this work to ${after} from now on.`, link: `/hall/experiments/${subject}`, label: 'Open the experiment' },
    why: kind === 'prompt_fix' ? 'Only the words can change here: nothing stronger expresses it.' : 'Which agent does the work is yours to choose; the bench measured it.',
    measure: { metric: 'finding_open', subject: { finding: '' }, words: 'whether you say it helped' },
  };
  return sq.db
    .transaction(() => {
      sq.db.prepare("UPDATE hall_suggestions SET state = 'gone', state_ms = ? WHERE key = ? AND state = 'new' AND source = 'analyst'").run(sq.now(), `${kind}|${subject}`);
      return insert(sq, { kind, layer: kind === 'prompt_fix' ? 7 : 6, subject, card }, { finding: null, source: 'analyst', tested });
    })
    .immediate();
}
