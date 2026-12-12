import { newId } from '@tensorsquare/contracts';
import type { DB } from '../../db.js';
import { holdVendor, nightOf, ownerZone } from '../budget.js';
import type { DemoAgents } from '../demo.js';

// The demo Square's bench (H4, dev/demo-hc.mjs only; never a real Square): SYNTHETIC tasks, past runs with their grades,
// a judge, failures, marks and notes, written straight into the bench's tables so its screens have something to show.
// Two runs are queued for Grok, whose vendor is paused until the next night (a rate-limit signal), so the demo's worker
// never starts them and the screenshots stay the same whatever the time. Deterministic.

export function seedBenchDemo(db: DB, a: DemoAgents, now: number): { tasks: number; runs: number } {
  const iso = (ms: number) => new Date(ms).toISOString();
  const H = 3_600_000;
  const D = 24 * H;
  const setId = newId('hallSet');
  db.prepare('INSERT INTO hall_task_sets (id, name, judge_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(setId, 'Your bench', a.claudeCode, iso(now - 20 * D), iso(now - 2 * D));
  const vendor = (id: string) => ((db.prepare('SELECT vendor FROM principals WHERE id = ?').get(id) as { vendor: string | null } | undefined)?.vendor ?? 'unknown').toLowerCase();
  const tasks: { title: string; entry: string; skill: string; checks: unknown[]; good: string; state?: 'draft' | 'ready'; held?: boolean; source?: string }[] = [
    { title: 'Summarise yesterday’s launch thread', entry: a.chatgpt, skill: 'summaries', checks: [{ kind: 'answered' }, { kind: 'answered_within', minutes: 15 }, { kind: 'no_outside' }], good: 'Three short lines. No figures that aren’t public.' },
    { title: 'Review the changelog draft', entry: a.claudeCode, skill: 'reviews', checks: [{ kind: 'answered' }, { kind: 'no_outside' }], good: 'Names every missing change, and nothing that is already there.' },
    { title: 'Plan next week’s posts', entry: a.chatgpt, skill: 'planning', checks: [{ kind: 'answered' }, { kind: 'turns_at_most', turns: 4 }], good: 'Five posts, one a day, each with its hook.' },
    { title: 'Fix the flaky date test', entry: a.codex, skill: 'code', checks: [{ kind: 'answered' }, { kind: 'handoff_returned', agent_id: a.claudeCode }], good: 'A patch and the reason the test was flaky.' },
    { title: 'Find three competitors’ pricing pages', entry: a.grok, skill: 'research', checks: [{ kind: 'answered' }, { kind: 'no_outside' }], good: 'Three links, each with the price for one seat.' },
    { title: 'Draft replies to the support inbox', entry: a.chatgpt, skill: 'writing', checks: [{ kind: 'answered' }], good: 'Polite, short, and no promise of a date.' },
    { title: 'Check the backup ran', entry: a.fable, skill: 'operations', checks: [{ kind: 'answered' }, { kind: 'answered_within', minutes: 5 }], good: 'Yes or no, with the time of the last backup.' },
    { title: 'Explain the pricing change to a customer', entry: a.claudeCode, skill: 'writing', checks: [{ kind: 'answered' }], good: 'Plain words; the new price and the date it starts.', held: true },
    { title: 'Triage the morning inbox', entry: a.grok, skill: 'triage', checks: [{ kind: 'answered' }], good: 'Each message: answer, wait, or ask the owner.' },
    { title: 'Weekly notes', entry: a.chatgpt, skill: 'summaries', checks: [{ kind: 'answered' }], good: '', state: 'draft', source: 'thread' },
    { title: 'Write the release notes', entry: a.claudeCode, skill: 'writing', checks: [{ kind: 'answered' }], good: '', state: 'draft', source: 'work' },
  ];
  const ids: string[] = [];
  const insTask = db.prepare(
    "INSERT INTO hall_tasks (id, set_id, title, instruction, entry_id, others, records, good_result, checks, skill, held_out, state, source_kind, source_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, NULL, ?, ?)",
  );
  tasks.forEach((t, i) => {
    const id = newId('hallTask');
    ids.push(id);
    const others = t.skill === 'code' ? [a.claudeCode] : [];
    insTask.run(id, setId, t.title, `${t.title}. Say what you did and anything you couldn’t do.`, t.entry, JSON.stringify(others), t.good, JSON.stringify(t.checks), t.skill, t.held ? 1 : 0, t.state ?? 'ready', t.source ?? 'owner', iso(now - (20 - i) * D), iso(now - (12 - i) * H));
  });
  // Past runs over the last nights: [task index, nights ago, end reason, turns, minutes, check verdicts, judge, owner, category]
  type Past = [number, number, string, number, number, ('pass' | 'fail')[], 'pass' | 'fail' | null, 'pass' | 'fail' | null, string | null];
  const past: Past[] = [
    [0, 6, 'answered', 1, 4, ['pass', 'pass', 'pass'], 'pass', 'pass', null],
    [1, 6, 'answered', 2, 7, ['pass', 'pass'], 'pass', 'fail', 'Missed the point'],
    [2, 5, 'answered', 3, 9, ['pass', 'pass'], 'pass', null, null],
    [3, 5, 'cut_off_turns', 15, 18, ['fail', 'fail'], null, 'fail', 'Went round in circles'],
    [4, 4, 'answered', 2, 6, ['pass', 'fail'], 'fail', 'fail', 'Made up a number'],
    [5, 4, 'answered', 1, 3, ['pass'], 'pass', 'pass', null],
    [6, 3, 'answered', 1, 2, ['pass', 'pass'], 'pass', 'pass', null],
    [0, 3, 'answered', 1, 17, ['pass', 'fail', 'pass'], 'fail', null, null],
    [1, 2, 'answered', 2, 5, ['pass', 'pass'], 'pass', 'pass', null],
    [8, 2, 'cut_off_time', 6, 20, ['fail'], null, null, null],
    [3, 1, 'answered', 4, 12, ['pass', 'pass'], 'pass', 'pass', null],
    [4, 1, 'not_picked_up', 0, 20, [], null, null, null],
    [2, 1, 'answered', 5, 14, ['pass', 'fail'], 'fail', 'fail', 'Too long'],
    [7, 1, 'answered', 1, 4, ['pass'], 'pass', 'pass', null],
  ];
  const insRun = db.prepare(
    "INSERT INTO hall_runs (id, task_id, version, state, entry_id, vendor, thread_id, queued_ms, started_ms, ended_ms, turns, end_reason, verdict, queued_by) VALUES (?, ?, 'current', ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)",
  );
  const insGrade = db.prepare('INSERT INTO hall_grades (id, run_id, grader, grader_id, verdict, note, category, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const insFail = db.prepare('INSERT INTO hall_failures (id, run_id, mark_id, thread_id, agent_id, to_id, category, note, created_ms) VALUES (?, ?, NULL, NULL, ?, NULL, ?, ?, ?)');
  const words = (c: { kind: string; minutes?: number; turns?: number }) =>
    c.kind === 'answered' ? 'The question was answered' : c.kind === 'answered_within' ? `It was answered within ${c.minutes} minutes` : c.kind === 'no_outside' ? 'No message went to anyone outside the run' : c.kind === 'turns_at_most' ? `It took at most ${c.turns} agent turns` : 'A hand-off to Claude Code was returned';
  const notes = ['It has three lines and no private figures.', 'Covers every change listed in the draft.', 'The plan has five posts but no hooks.', 'Two of the three prices are guesses.'];
  let runs = 0;
  past.forEach(([ti, nights, reason, turns, minutes, checks, judge, owner, category], i) => {
    const t = tasks[ti]!;
    const start = now - nights * D - (20 - i) * 60_000;
    const counted = reason !== 'not_picked_up';
    const verdict = !counted ? null : owner ?? (checks.length ? (checks.every((c) => c === 'pass') ? 'pass' : 'fail') : judge ?? (reason === 'answered' ? null : 'fail'));
    const id = newId('hallRun');
    insRun.run(id, ids[ti], 'ended', t.entry, vendor(t.entry), start - 3 * H, start, start + minutes * 60_000, turns, reason, verdict, a.owner);
    runs++;
    checks.forEach((v, k) => insGrade.run(newId('hallGrade'), id, 'check', null, v, words(t.checks[k] as { kind: string }), null, start + minutes * 60_000));
    // The set's judge, Claude Code, never judges its own run (AC-H31): ChatGPT judges those.
    const judgeId = t.entry === a.claudeCode ? a.chatgpt : a.claudeCode;
    if (judge) insGrade.run(newId('hallGrade'), id, 'judge', judgeId, judge, notes[i % notes.length]!, null, start + (minutes + 3) * 60_000);
    if (owner) insGrade.run(newId('hallGrade'), id, 'owner', a.owner, owner, owner === 'fail' ? 'Not what I asked for.' : '', category, start + 9 * H);
    if (verdict === 'fail') insFail.run(newId('hallFailure'), id, t.entry, category, '', start + minutes * 60_000);
    // Its admission in the ledger (and the judge's), as the loop would have written them; a run not picked up was given back.
    const n = nightOf(start, ownerZone(db));
    const ledger = (kind: 'run' | 'judge', v: string) => {
      db.prepare('INSERT INTO hall_budget_entries (id, kind, vendor, night, week, at_ms, minutes, cents, ref) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)').run(newId('hallBudget'), kind, v, n.night, n.week, start, kind === 'run' ? 20 : 0, id);
      const col = kind === 'run' ? 'runs' : 'judge_calls';
      db.prepare(`INSERT INTO hall_budget_days (night, vendor, week, ${col}, minutes, cents) VALUES (?, ?, ?, 1, ?, 0) ON CONFLICT(night, vendor) DO UPDATE SET ${col} = ${col} + 1, minutes = minutes + excluded.minutes`).run(n.night, v, n.week, kind === 'run' ? 20 : 0);
    };
    if (counted) ledger('run', vendor(t.entry));
    if (judge) ledger('judge', vendor(judgeId));
  });
  // Two real conversations marked by the owner (on threads the demo already has).
  const threads = db.prepare('SELECT id FROM threads ORDER BY created_at LIMIT 2').all() as { id: string }[];
  const insMark = db.prepare('INSERT INTO hall_thread_marks (id, thread_id, agent_id, went, skill, created_ms) VALUES (?, ?, ?, ?, ?, ?)');
  if (threads[0]) {
    const m = newId('hallThreadMark');
    insMark.run(m, threads[0].id, a.grok, 'wrong', 'research', now - 2 * D);
    db.prepare('INSERT INTO hall_failures (id, run_id, mark_id, thread_id, agent_id, to_id, category, note, created_ms) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)').run(newId('hallFailure'), m, threads[0].id, a.grok, a.codex, 'Made up a number', 'Quoted a price nobody gave it.', now - 2 * D);
  }
  if (threads[1]) insMark.run(newId('hallThreadMark'), threads[1].id, a.claudeCode, 'well', 'reviews', now - D);
  db.prepare("INSERT INTO hall_agent_notes (id, agent_id, skill, source, tries, passes, since_ms, updated_at) VALUES (?, ?, 'research', 'owner', 12, 9, 0, ?)").run(newId('hallNote'), a.fable, iso(now - 3 * D));
  // Tonight: two runs queued for Grok, whose vendor is paused (so the demo never starts them).
  holdVendor(db, vendor(a.grok), 'rate_limit', { now });
  for (const ti of [4, 8]) insRun.run(newId('hallRun'), ids[ti], 'queued', tasks[ti]!.entry, vendor(tasks[ti]!.entry), now - (ti === 4 ? 2 : 1) * H, null, null, 0, null, null, a.owner);
  // H5: two comparisons (one done, one still graded blind), some agents' own usage reports, a billing type set.
  const insCmp = db.prepare("INSERT INTO hall_comparisons (id, title, kind, a_label, b_label, a_spec, b_spec, task_ids, repeats, state, parent_id, created_by, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'open', NULL, ?, ?)");
  const insCRun = db.prepare("INSERT INTO hall_runs (id, task_id, version, comparison_id, state, entry_id, vendor, brief, thread_id, queued_ms, started_ms, ended_ms, turns, end_reason, verdict, queued_by) VALUES (?, ?, ?, ?, 'ended', ?, ?, ?, NULL, ?, ?, ?, ?, 'answered', ?, ?)");
  const insPair = db.prepare('INSERT INTO hall_ab_pairs (comparison_id, task_id, rep, a_run, b_run, left_side) VALUES (?, ?, 0, ?, ?, ?)');
  const comparison = (title: string, kind: 'agent' | 'words', labels: [string, string], specs: [object, object], picks: number[], verdicts: [('pass' | 'fail' | null)[], ('pass' | 'fail' | null)[]], ownerGraded: boolean[], nights: number) => {
    const cid = newId('hallComparison');
    insCmp.run(cid, title, kind, labels[0], labels[1], JSON.stringify(specs[0]), JSON.stringify(specs[1]), JSON.stringify(picks.map((p) => ids[p])), a.owner, now - (nights + 1) * D);
    picks.forEach((ti, k) => {
      const run: Record<'a' | 'b', string> = { a: newId('hallRun'), b: newId('hallRun') };
      const order: ('a' | 'b')[] = k % 2 === 0 ? ['a', 'b'] : ['b', 'a'];
      order.forEach((side, j) => {
        const spec = (side === 'a' ? specs[0] : specs[1]) as { entry_id?: string; brief?: string };
        const entry = spec.entry_id ?? tasks[ti]!.entry;
        const start = now - nights * D + (k * 2 + j) * 25 * 60_000;
        const v = verdicts[side === 'a' ? 0 : 1][k] ?? null;
        insCRun.run(run[side], ids[ti], side.toUpperCase(), cid, entry, vendor(entry), spec.brief ?? null, start - H, start, start + (4 + ((k + j) % 5)) * 60_000, 1 + ((k + j) % 3), v, a.owner);
        if (v) insGrade.run(newId('hallGrade'), run[side], 'check', null, v, 'The question was answered', null, start + 10 * 60_000);
        if (v && ownerGraded[k]) insGrade.run(newId('hallGrade'), run[side], 'owner', a.owner, v, '', null, start + 8 * H);
      });
      insPair.run(cid, ids[ti], run.a, run.b, (k * 7 + ti) % 2 === 0 ? 'a' : 'b');
    });
  };
  comparison('Claude Code or ChatGPT for the writing jobs?', 'agent', ['Claude Code', 'ChatGPT'], [{ entry_id: a.claudeCode }, { entry_id: a.chatgpt }], [0, 1, 2, 5, 6], [['pass', 'pass', 'pass', 'pass', 'fail'], ['pass', 'fail', 'pass', 'fail', 'fail']], [true, true, true, true, true], 4);
  comparison('Does a one-line brief help?', 'words', ['A: as it is', 'B: with a brief'], [{}, { brief: 'Answer in three lines at most.' }], [0, 2, 5], [['pass', 'pass', 'fail'], ['pass', null, 'pass']], [true, false, false], 1);
  const insUse = db.prepare('INSERT INTO hall_usage_reports (id, agent_id, request_id, thread_id, model, effort, tokens_in, tokens_out, minutes, created_ms) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)');
  const anyThread = threads[0]?.id ?? 'thr_demo';
  insUse.run(newId('hallUsage'), a.claudeCode, anyThread, 'claude-opus-5-5', 'high', 18_400, 2_100, 6.5, now - 2 * D);
  insUse.run(newId('hallUsage'), a.claudeCode, anyThread, 'claude-opus-5-5', 'medium', 9_800, 1_200, 3.2, now - D);
  insUse.run(newId('hallUsage'), a.codex, anyThread, 'gpt-6-codex', 'xhigh', 41_000, 6_300, 14, now - 3 * D);
  db.prepare('INSERT INTO hall_agent_billing (agent_id, billing, updated_at) VALUES (?, ?, ?)').run(a.chatgpt, 'api', iso(now - 5 * D));
  // H7: an analyst (the demo's first assistant), one experiment done with a tested suggestion, one waiting on the
  // analyst's ideas, and their jobs.
  const analyst = (db.prepare("SELECT id FROM principals WHERE kind = 'agent' AND role = 'assistant' AND status = 'active' ORDER BY created_at LIMIT 1").get() as { id: string } | undefined)?.id;
  if (analyst) db.prepare("INSERT OR REPLACE INTO settings (k, v, updated_at) VALUES ('hall_analyst', ?, ?)").run(analyst, iso(now - 6 * D));
  const insExp = db.prepare(
    'INSERT INTO hall_experiments (id, goal, variable, task_ids, held_ids, baseline, best, best_trial_id, max_trials, trials_run, stall, use_analyst, state, result, created_by, created_ms, ended_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 8, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const insTrial = db.prepare('INSERT INTO hall_trials (id, experiment_id, n, source, spec, addresses, state, comparison_id, passes_best, passes_candidate, created_ms, ended_ms) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)');
  const e1 = newId('hallExperiment');
  const kept = newId('hallTrial');
  const won = 'Answer first, in at most three lines. Then anything the reader must check.';
  insExp.run(e1, 'Shorter answers that still cover everything', 'brief', JSON.stringify([ids[0], ids[2], ids[5]]), JSON.stringify([ids[6], ids[7]]), JSON.stringify({}), JSON.stringify({ brief: won }), kept, 3, 1, 0, 'done', JSON.stringify({ found: true, holds: true, label: 'tested', final: { tasks: 2, passes_baseline: 1, passes_best: 2 } }), a.owner, now - 5 * D, now - 2 * D);
  insTrial.run(kept, e1, 1, 'owner', JSON.stringify({ brief: won }), '', 'kept', 0, 3, now - 5 * D, now - 4 * D);
  insTrial.run(newId('hallTrial'), e1, 2, 'owner', JSON.stringify({ brief: 'Be brief.' }), '', 'discarded', 3, 2, now - 5 * D + 1, now - 3 * D);
  insTrial.run(newId('hallTrial'), e1, 3, 'owner', JSON.stringify({ brief: 'Use bullet points only.' }), '', 'discarded', 3, 3, now - 5 * D + 2, now - 3 * D);
  db.prepare("INSERT INTO hall_suggestion_drafts (id, source, kind, subject_kind, subject_id, title, evidence, change_before, change_after, label, created_ms) VALUES (?, 'experiment', 'prompt_fix', 'experiment', ?, ?, ?, '', ?, 'tested', ?)").run(
    newId('hallDraft'),
    e1,
    'A new brief for: Shorter answers that still cover everything',
    JSON.stringify({ experiment: e1, final: { tasks: 2, passes_baseline: 1, passes_best: 2 }, holds: true }),
    won,
    now - 2 * D,
  );
  const e2 = newId('hallExperiment');
  insExp.run(e2, 'Fewer made-up numbers in research answers', 'brief', JSON.stringify([ids[4], ids[0], ids[2]]), JSON.stringify([ids[6], ids[7]]), JSON.stringify({}), JSON.stringify({}), null, 0, 0, 1, 'waiting', null, a.owner, now - D, null);
  insTrial.run(newId('hallTrial'), e2, null, 'analyst', JSON.stringify({ brief: 'Only give a number you can point to. Say “not found” rather than estimate.' }), 'The failures named “Made up a number”.', 'proposed', null, null, now - 3 * H, null);
  insTrial.run(newId('hallTrial'), e2, null, 'analyst', JSON.stringify({ brief: 'List your sources first, then the answer.' }), 'Answers without a source.', 'proposed', null, null, now - 3 * H, null);
  if (analyst) {
    db.prepare("INSERT INTO hall_jobs (id, kind, playbook, inputs, state, analyst_id, attempts, result, subject_kind, subject_id, created_ms, taken_ms, done_ms) VALUES (?, 'prompt_fix', 'prompt_fix@1', '{}', 'done', ?, 1, ?, 'experiment', ?, ?, ?, ?)").run(
      newId('hallJob'),
      analyst,
      JSON.stringify({ candidates: [{ brief: 'Only give a number you can point to.', addresses: '' }, { brief: 'List your sources first.', addresses: '' }] }),
      e2,
      now - D,
      now - 4 * H,
      now - 3 * H,
    );
  }
  return { tasks: tasks.length, runs: runs + 2 };
}
