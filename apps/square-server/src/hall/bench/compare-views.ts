import { SquareError } from '@tensorsquare/contracts';
import { getPrincipal } from '../../principals.js';
import type { Square } from '../../square.js';
import { comparisonResult, comparisonState, pairRevealed, type ComparisonRow } from './compare.js';
import { COUNTED_ENDS, type RunRow } from './grades.js';
import { heldOut } from './tasks.js';
import { answerText } from './judge.js';
import { blindReports, reportsFor } from './usage.js';
import { agentChoices, END_WORDS } from './views.js';
import { cursorOf, pageCursor } from './cursor.js';

// What Bench › Compare reads. Each pair's two answers come as Left and Right in the order drawn for it; which
// was which (and the agent, the brief, the conversation) is given only once the owner has graded both sides or the
// comparison is done. An answer is the agent's words: shown as text, never as an instruction (H-6).

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const name = (sq: Square, id: string) => getPrincipal(sq.db, id)?.name ?? 'a removed agent';
type Spec = { entry_id?: string; brief?: string; plan_id?: string; version?: number };

function versions(sq: Square, c: ComparisonRow) {
  const v = (label: string, spec: string) => {
    const s = JSON.parse(spec) as Spec;
    // H8: a plan version (the plan's name as it is now, and the version compared).
    const plan = s.plan_id ? { id: s.plan_id, name: (sq.db.prepare('SELECT name FROM hall_plans WHERE id = ?').get(s.plan_id) as { name: string } | undefined)?.name ?? 'a deleted plan', version: s.version ?? null } : null;
    return { label, agent: s.entry_id ? { id: s.entry_id, name: name(sq, s.entry_id) } : null, brief: s.brief ?? null, plan };
  };
  return { a: v(c.a_label, c.a_spec), b: v(c.b_label, c.b_spec) };
}

export function comparisonList(sq: Square, opts: { before?: string } = {}) {
  // Paged by when they were made (QC-h5-16): every comparison can be reached.
  const at = pageCursor(opts.before); // QC-ab4-20: by time and id
  const all = sq.db.prepare('SELECT * FROM hall_comparisons WHERE (created_ms < ? OR (created_ms = ? AND id < ?)) ORDER BY created_ms DESC, id DESC LIMIT 51').all(at.ms, at.ms, at.id) as ComparisonRow[];
  const rows = all.slice(0, 50);
  // QC-b2-6: the one held-out check: a task an experiment holds out until its final score is in no count, pair or picker.
  const held = heldOut(sq.db);
  return {
    next: all.length > 50 ? cursorOf(rows[rows.length - 1]!.created_ms, rows[rows.length - 1]!.id) : null,
    comparisons: rows.map((c) => {
      const r = comparisonResult(sq.db, c, { hide: (t) => held.hides(t, { comparison: c.id }) });
      return { id: c.id, title: c.title, kind: c.kind, repeats: c.repeats, created_at: iso(c.created_ms), versions: versions(sq, c), state: r.state, result: r };
    }),
    agents: agentChoices(sq),
    tasks: (sq.db.prepare("SELECT id, title, entry_id, held_out FROM hall_tasks WHERE state = 'ready' ORDER BY updated_at DESC LIMIT 200").all() as { id: string; title: string; entry_id: string | null; held_out: number }[]).filter((t) => !held.hides(t.id)).map((t) => ({
      id: t.id,
      title: t.title,
      entry: t.entry_id ? { id: t.entry_id, name: name(sq, t.entry_id) } : null,
      held_out: !!t.held_out,
    })),
  };
}

interface PairRow {
  task_id: string;
  rep: number;
  a_run: string;
  b_run: string;
  left_side: 'a' | 'b';
  comparison_id: string;
}

export function comparisonPage(sq: Square, id: string) {
  const c = sq.db.prepare('SELECT * FROM hall_comparisons WHERE id = ?').get(id) as ComparisonRow | undefined;
  if (!c) throw new SquareError('NOT_FOUND', 'No such comparison.');
  const done = comparisonState(sq.db, c) === 'done';
  // In task order, never the order they ran in (QC-h5-6).
  // QC-b2-6: a pair whose task an experiment now holds out is left out (its title, answers and verdicts with it) until
  // that experiment's final score; its own final comparison shows its pairs for grading.
  const held = heldOut(sq.db);
  const hide = (t: string) => held.hides(t, { comparison: c.id });
  const pairs = (sq.db.prepare('SELECT * FROM hall_ab_pairs WHERE comparison_id = ? ORDER BY task_id, rep').all(id) as PairRow[]).filter((p) => !hide(p.task_id));
  const runs = new Map((sq.db.prepare('SELECT * FROM hall_runs WHERE comparison_id = ?').all(id) as RunRow[]).map((r) => [r.id, r]));
  const titles = new Map((sq.db.prepare('SELECT id, title FROM hall_tasks WHERE id IN (SELECT task_id FROM hall_ab_pairs WHERE comparison_id = ?)').all(id) as { id: string; title: string }[]).map((t) => [t.id, t.title]));
  const v = versions(sq, c);
  // While a pair is blind and either side is still to run or running, its sides say nothing of their own (QC-h7-9): one
  // side running while the other waits would tell which ran first (A, B, B, A). Only pair-level progress shows until both
  // have finished; then both answers show at once, still unlabelled.
  const quiet = () => ({
    run_id: null,
    state: 'in_progress' as const,
    ended_words: null,
    gradable: false,
    verdict: null,
    owner_verdict: null,
    owner_note: '',
    answer: null,
    turns: 0,
    minutes: null,
    version: null,
    label: null,
    thread_id: null,
    reported: [],
  });
  const side = (runId: string, which: 'a' | 'b', shown: boolean) => {
    const r = runs.get(runId)!;
    const owner = sq.db.prepare("SELECT verdict, note FROM hall_grades WHERE run_id = ? AND grader = 'owner' AND superseded_ms IS NULL").get(runId) as { verdict: 'pass' | 'fail'; note: string } | undefined;
    const counted = r.state === 'ended' && COUNTED_ENDS.includes(r.end_reason as (typeof COUNTED_ENDS)[number]);
    return {
      // A side's run id, times and reports' times only once its pair is shown (QC-h5-6): ids sort by when they were made.
      run_id: shown ? r.id : null,
      state: r.state,
      ended_words: r.end_reason ? (END_WORDS[r.end_reason] ?? r.end_reason) : null,
      gradable: counted,
      verdict: r.verdict,
      owner_verdict: owner?.verdict ?? null,
      owner_note: owner?.note ?? '',
      answer: r.end_reason === 'answered' ? answerText(sq, r) : null,
      turns: r.turns,
      minutes: r.started_ms !== null && r.ended_ms !== null ? Math.round((r.ended_ms - r.started_ms) / 60_000) : null,
      version: shown ? which : null,
      label: shown ? v[which].label : null,
      thread_id: shown ? r.thread_id : null,
      // QC-b2-7: while blind, one anonymous total (no model or effort: a model's name tells the side).
      reported: shown ? reportsFor(sq, r.thread_id, r.request_id) : blindReports(reportsFor(sq, r.thread_id, r.request_id)),
    };
  };
  return {
    comparison: { id: c.id, title: c.title, kind: c.kind, repeats: c.repeats, created_at: iso(c.created_ms), parent_id: c.parent_id, canceled: c.state === 'canceled', versions: v },
    result: comparisonResult(sq.db, c, { hide }),
    pairs: pairs.map((p) => {
      const shown = pairRevealed(sq.db, p, done);
      const left = p.left_side;
      const right = left === 'a' ? 'b' : 'a';
      const live = (id: string) => ['queued', 'running'].includes(runs.get(id)!.state);
      const settled = !live(p.a_run) && !live(p.b_run);
      const quietNow = !shown && !settled;
      return {
        task: { id: p.task_id, title: titles.get(p.task_id) ?? 'A removed task' },
        rep: p.rep,
        revealed: shown,
        progress: settled ? 'finished' : 'in_progress',
        left: quietNow ? quiet() : side(left === 'a' ? p.a_run : p.b_run, left, shown),
        right: quietNow ? quiet() : side(right === 'a' ? p.a_run : p.b_run, right, shown),
      };
    }),
  };
}
