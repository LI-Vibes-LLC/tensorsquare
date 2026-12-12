import { useEffect, useState } from 'react';
import { Link, navigate, useLocation } from '@tensorsquare/shell';
import { Badge, Button, Empty, ErrorBox, Icon, Skeleton, useToast } from '@tensorsquare/ui';
import { api } from '../api';
import { useAction, useApi } from '../hooks';
import { BenchHead, count, day, Loading, n, VerdictBadge } from './Bench';
import type { PlansData } from './planTypes';

// TensorHall's Compare and Costs (H5). A comparison runs two versions of one thing (which agent does it,
// or a brief put before each task's words) on the same tasks under the same caps, alternating A, B, B, A; the owner
// grades each pair's answers as Left and Right before learning which was which; a winner is named only by the honest
// rule. Costs show only what can be measured, each number saying where it comes from (H-15): what an agent reports about
// itself is labelled as its own claim. Nothing here applies anything.

interface Agent {
  id: string;
  name: string;
  vendor: string | null;
}
interface Version {
  label: string;
  agent: { id: string; name: string } | null;
  brief: string | null;
  /** H8: a plan version under test. */
  plan?: { id: string; name: string; version: number | null } | null;
}
interface Measure {
  a: number | null;
  b: number | null;
  spread: number | null;
  better: 'a' | 'b' | 'none' | null;
}
interface Result {
  state: 'queued' | 'running' | 'grading' | 'done' | 'canceled';
  tasks: number;
  complete: number;
  left_out: number;
  /** Tasks an experiment holds out until its final score: left out of this view (QC-b2-6). */
  held_out?: number;
  passes: { a: number; b: number };
  needed: number;
  verdict: 'a' | 'b' | 'no_clear_difference' | null;
  turns: Measure;
  minutes: Measure;
}
interface ListData {
  comparisons: { id: string; title: string; kind: 'agent' | 'words' | 'plan'; repeats: number; created_at: string; versions: { a: Version; b: Version }; state: Result['state']; result: Result }[];
  next: string | null;
  agents: Agent[];
  tasks: { id: string; title: string; entry: { id: string; name: string } | null; held_out: boolean }[];
}
export interface ReportView {
  id: string;
  agent: { id: string; name: string };
  at: string;
  model: string | null;
  effort: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  minutes: number | null;
}
interface Side {
  /** Null while its pair is blind (QC-h5-6): a side is graded by where it shows. */
  run_id: string | null;
  state: string;
  ended_words: string | null;
  gradable: boolean;
  verdict: 'pass' | 'fail' | null;
  owner_verdict: 'pass' | 'fail' | null;
  answer: string | null;
  turns: number;
  minutes: number | null;
  version: 'a' | 'b' | null;
  label: string | null;
  thread_id: string | null;
  reported: ReportView[];
}
interface PageData {
  comparison: { id: string; title: string; kind: 'agent' | 'words' | 'plan'; repeats: number; created_at: string; parent_id: string | null; canceled: boolean; versions: { a: Version; b: Version } };
  result: Result;
  pairs: { task: { id: string; title: string }; rep: number; revealed: boolean; left: Side; right: Side }[];
}

export function CompareScreens({ path }: { path: string }) {
  if (path === '/hall/bench/compare') return <CompareList />;
  if (path === '/hall/bench/compare/new') return <NewComparison />;
  const m = /^\/hall\/bench\/compare\/([a-z0-9_]{4,40})$/.exec(path);
  if (m) return <ComparisonPage id={m[1]!} />;
  return (
    <div className="page hall">
      <Empty icon="info" title="Not found">
        There is no such comparison. <Link to="/hall/bench/compare">All comparisons</Link>.
      </Empty>
    </div>
  );
}

const STATE_WORDS: Record<Result['state'], string> = { queued: 'Queued for tonight', running: 'Running', grading: 'Waiting for grades', done: 'Done', canceled: 'Stopped' };
function StateBadge({ s }: { s: Result['state'] }) {
  const tone = s === 'done' ? 'ok' : s === 'grading' ? 'warn' : s === 'canceled' ? 'neutral' : 'info';
  return <Badge tone={tone}>{STATE_WORDS[s]}</Badge>;
}

/** The result in one sentence, by the honest rule. */
/** A version's label inside a sentence: quoted where it reads as words of its own ("A: as it is"; H8 design pass). */
const lbl = (s: string) => (s.includes(':') ? `“${s}”` : s);

function resultWords(r: Result, v: { a: Version; b: Version }): string {
  const a = lbl(v.a.label);
  const b = lbl(v.b.label);
  if (r.state !== 'done' && r.state !== 'canceled') return r.complete ? `So far, on ${count(r.complete, 'task')} with both sides graded: ${a} passed ${n(r.passes.a)}, ${b} ${n(r.passes.b)}.` : 'No result yet.';
  if (!r.complete) return 'No task has both sides graded, so there is no result.';
  const base = `${a} passed ${n(r.passes.a)} of ${count(r.complete, 'task')}, ${b} ${n(r.passes.b)}.`;
  if (r.verdict === 'a' || r.verdict === 'b') return `${base} ${r.verdict === 'a' ? a : b} is better: it passed at least ${n(r.needed)} more.`;
  return `${base} No clear difference: a winner needs at least ${n(r.needed)} more passes than the other.`;
}

function measureWords(what: string, m: Measure, v: { a: Version; b: Version }, unit: string): string | null {
  if (m.a === null || m.b === null) return null;
  const va = Math.round(m.a * 10) / 10;
  const vb = Math.round(m.b * 10) / 10;
  const u = (x: number) => (x === 1 ? unit.replace(/s$/, '') : unit);
  const vals = `median ${n(va)} ${u(va)} for ${lbl(v.a.label)}, ${n(vb)} for ${lbl(v.b.label)}`;
  if (m.better === null) return `${what}: ${vals}. With one run each there is no spread to measure, so this is shown, not judged.`;
  if (m.better === 'none') return `${what}: ${vals}. Within twice the spread between repeats (${n(Math.round((m.spread ?? 0) * 10) / 10)}): no clear difference.`;
  return `${what}: ${vals}. ${m.better === 'a' ? lbl(v.a.label) : lbl(v.b.label)} is clearly lower: the gap is more than twice the spread between repeats.`;
}

function versionWords(v: Version): string {
  if (v.agent) return v.agent.name;
  if (v.plan) return `the plan “${v.plan.name}”${v.plan.version ? `, version ${v.plan.version}` : ''}`;
  const b = v.brief?.replace(/[.!]+$/, '') ?? '';
  return b ? `the brief “${b.length > 80 ? `${b.slice(0, 79)}…` : b}”` : 'the task as it is, no brief';
}

// ---- The list ----------------------------------------------------------------------------------------------------------

function CompareList() {
  // QC-h5-16: paged, so every comparison can be reached.
  const [before, setBefore] = useState<string | null>(null); // QC-ab4-20
  const q = useApi<ListData>(`/hall/comparisons${before ? `?before=${encodeURIComponent(before)}` : ''}`);
  const head = (
    <BenchHead here="/hall/bench/compare" title="Compare">
      Two versions of one thing on the same tasks, under the same limits. Runs alternate A, B, B, A, and you grade the answers as Left and Right before you learn which was which.
    </BenchHead>
  );
  if (!q.data) return <Loading head={head} q={q} what="your comparisons" />;
  return (
    <div className="page hall">
      {head}
      <section className="card hall-sentences" aria-labelledby="cmp-how-h">
        <h2 id="cmp-how-h">
          <Icon name="layers" /> How a comparison decides
        </h2>
        <p>
          Compare which agent does a set of tasks, whether a brief before each task helps, or a stricter plan. Each task runs once for each version (or three times, for a median), inside tonight’s
          budget. A winner is named only when one side passes at least 2 more tasks of 5; otherwise the Hall says “no clear difference” and offers a median of 3.
        </p>
        <div className="hall-actions">
          <Link to="/hall/bench/compare/new" className="btn btn-primary btn-md">
            <Icon name="plus" /> New comparison
          </Link>
        </div>
      </section>
      <section className="card" aria-labelledby="cmp-list-h">
        <h2 id="cmp-list-h">
          <Icon name="history" /> Your comparisons
        </h2>
        {q.data.comparisons.length === 0 ? (
          <p className="muted">None yet. You need at least two ready tasks on the bench.</p>
        ) : (
          <ul className="bench-list">
            {q.data.comparisons.map((c) => (
              <li key={c.id} className="bench-row">
                <div className="bench-row-main">
                  <Link to={`/hall/bench/compare/${c.id}`}>{c.title}</Link>
                  <div className="muted small">
                    {c.versions.a.label} against {c.versions.b.label} · {count(c.result.tasks, 'task')}
                    {c.repeats > 1 ? ', median of 3' : ''} · {day(c.created_at)}
                  </div>
                  {c.state === 'done' ? <div className="small">{resultWords(c.result, c.versions)}</div> : null}
                </div>
                <div className="bench-row-side">
                  <StateBadge s={c.state} />
                </div>
              </li>
            ))}
          </ul>
        )}
        {before || q.data.next ? (
          <div className="hall-actions">
            {before ? (
              <Button variant="ghost" onClick={() => setBefore(null)}>
                Newest
              </Button>
            ) : null}
            {q.data.next ? (
              <Button variant="secondary" onClick={() => setBefore(q.data!.next)}>
                Older comparisons
              </Button>
            ) : null}
          </div>
        ) : null}
      </section>
    </div>
  );
}

// ---- A new comparison --------------------------------------------------------------------------------------------------

function NewComparison() {
  const q = useApi<ListData>('/hall/comparisons');
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<'agent' | 'words' | 'plan'>('agent');
  const plans = useApi<PlansData>('/hall/plans');
  const [a, setA] = useState({ entry_id: '', brief: '', label: '', plan: '' });
  const [b, setB] = useState({ entry_id: '', brief: '', label: '', plan: '' });
  const [picked, setPicked] = useState<string[] | null>(null);
  const [repeats, setRepeats] = useState<1 | 3>(1);
  const head = (
    <div className="page-head">
      <div>
        <p className="muted small">
          <Link to="/hall/bench">Bench</Link> › <Link to="/hall/bench/compare">Compare</Link> › New
        </p>
        <h1>New comparison</h1>
      </div>
    </div>
  );
  useEffect(() => {
    if (q.data && picked === null) setPicked(q.data.tasks.filter((t) => !t.held_out).slice(0, 5).map((t) => t.id));
  }, [q.data, picked]);
  if (!q.data || picked === null) return <Loading head={head} q={q} what="your tasks" />;
  const d = q.data;
  const runs = picked.length * 2 * repeats;
  const ok = title.trim() && picked.length >= 2 && (kind === 'agent' ? a.entry_id && b.entry_id && a.entry_id !== b.entry_id : kind === 'plan' ? a.plan !== b.plan : a.brief.trim() !== b.brief.trim());
  const start = () =>
    run(
      'start',
      async () => {
        const side = (s: typeof a) => ({
          ...(s.label.trim() ? { label: s.label.trim() } : {}),
          ...(kind === 'agent' ? { entry_id: s.entry_id } : kind === 'plan' ? (s.plan ? { plan_id: s.plan.split(':')[0], version: Number(s.plan.split(':')[1]) } : {}) : s.brief.trim() ? { brief: s.brief.trim() } : {}),
        });
        const out = await api.post<{ comparison: { id: string } }>('/hall/comparisons', { title, kind, a: side(a), b: side(b), task_ids: picked, repeats });
        navigate(`/hall/bench/compare/${out.comparison.id}`);
      },
      `Queued: ${count(runs, 'run')}, alternating A, B, B, A, from tonight.`,
    );
  const agentSel = (s: typeof a, set: (v: typeof a) => void, label: string) => (
    <label className="field">
      <span>{label}</span>
      <select value={s.entry_id} onChange={(e) => set({ ...s, entry_id: e.target.value })}>
        <option value="">Choose an agent…</option>
        {d.agents.map((x) => (
          <option key={x.id} value={x.id}>
            {x.name}
            {x.vendor ? ` (${x.vendor})` : ''}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <div className="page hall">
      {head}
      {d.tasks.length < 2 ? (
        <section className="card">
          <Empty icon="flask" title="You need two ready tasks" action={<Link to="/hall/bench/tasks/new" className="btn btn-primary btn-md">New task</Link>}>
            A comparison runs the same tasks for both versions. Mark at least two tasks ready on the bench first.
          </Empty>
        </section>
      ) : (
        <form
          className="card bench-form"
          aria-label="The comparison"
          onSubmit={(e) => {
            e.preventDefault();
            if (ok) void start();
          }}
        >
          <label className="field">
            <span>What you want to find out</span>
            <input value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} placeholder="Does Claude review better than Codex?" />
          </label>
          <fieldset className="bench-fieldset">
            <legend>What differs between A and B</legend>
            <label className="bench-check">
              <input type="radio" name="kind" checked={kind === 'agent'} onChange={() => setKind('agent')} /> <span>Which agent does the tasks</span>
            </label>
            <label className="bench-check">
              <input type="radio" name="kind" checked={kind === 'words'} onChange={() => setKind('words')} /> <span>A brief put before each task (the same agent does both)</span>
            </label>
            <label className="bench-check">
              <input type="radio" name="kind" checked={kind === 'plan'} onChange={() => setKind('plan')} /> <span>A stricter plan, or one of its versions (the same agent does both)</span>
            </label>
          </fieldset>
          {kind === 'plan' ? (
            <>
              <p className="muted small">
                Each run uses its plan only inside its own test conversation; nothing else in your Square changes. A plan can be compared only if it is at least as strict as your
                Square is today (it may hold more, cap lower, or check more, never less): the Hall says what to change if it isn’t.
              </p>
              <div className="bench-two">
                {(['a', 'b'] as const).map((which) => {
                  const s = which === 'a' ? a : b;
                  const set = which === 'a' ? setA : setB;
                  const list = (plans.data?.plans ?? []).filter((p) => p.state !== 'retired');
                  return (
                    <label key={which} className="field">
                      <span>{which.toUpperCase()}: this plan</span>
                      <select value={s.plan} onChange={(e) => set({ ...s, plan: e.target.value })}>
                        <option value="">Your Square as it is</option>
                        {list.flatMap((p) => {
                          const out: { v: number; words: string }[] = [];
                          if (p.active_version) out.push({ v: p.active_version, words: `in force (version ${p.active_version})` });
                          if (p.version !== p.active_version) out.push({ v: p.version, words: `${p.active_version ? 'with your saved changes' : 'draft'} (version ${p.version})` });
                          return out.map((o) => (
                            <option key={`${p.id}:${o.v}`} value={`${p.id}:${o.v}`}>
                              {p.name}, {o.words}
                            </option>
                          ));
                        })}
                      </select>
                    </label>
                  );
                })}
              </div>
            </>
          ) : kind === 'agent' ? (
            <div className="bench-two">
              {agentSel(a, setA, 'A: this agent')}
              {agentSel(b, setB, 'B: this agent')}
            </div>
          ) : (
            <div className="bench-two">
              <label className="field">
                <span>A: brief (empty: the task as it is)</span>
                <textarea rows={3} maxLength={2000} value={a.brief} onChange={(e) => setA({ ...a, brief: e.target.value })} />
              </label>
              <label className="field">
                <span>B: brief</span>
                <textarea rows={3} maxLength={2000} value={b.brief} onChange={(e) => setB({ ...b, brief: e.target.value })} placeholder="Answer in three lines at most." />
              </label>
            </div>
          )}
          <fieldset className="bench-fieldset">
            <legend>The tasks ({picked.length} chosen; 5 is the usual size)</legend>
            <div className="bench-chips bench-chips-col">
              {d.tasks.map((t) => {
                const on = picked.includes(t.id);
                return (
                  <label key={t.id} className="bench-chip">
                    <input type="checkbox" checked={on} disabled={!on && (picked.length >= 10 || !!t.held_out)} onChange={() => setPicked(on ? picked.filter((x) => x !== t.id) : [...picked, t.id])} /> {t.title}
                    {kind !== 'agent' && t.entry ? <span className="muted small"> (to {t.entry.name})</span> : null}
                    {t.held_out ? <span className="muted small"> (held out: kept for an experiment’s final score)</span> : null}
                  </label>
                );
              })}
            </div>
          </fieldset>
          <fieldset className="bench-fieldset">
            <legend>Runs</legend>
            <label className="bench-check">
              <input type="radio" name="repeats" checked={repeats === 1} onChange={() => setRepeats(1)} /> <span>Once per version</span>
            </label>
            <label className="bench-check">
              <input type="radio" name="repeats" checked={repeats === 3} onChange={() => setRepeats(3)} /> <span>Three times per version, for a median (and a measure of spread)</span>
            </label>
            <p className="muted small">
              This takes {count(runs, 'test run')} from the budget (at most 10 a night for one vendor’s agents, 30 a night in all): it may take more than one night.
            </p>
          </fieldset>
          <div className="hall-actions">
            <Button variant="primary" icon="play" disabled={!ok} busy={busy === 'start'} onClick={() => void start()}>
              Queue the comparison
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

// ---- A comparison ------------------------------------------------------------------------------------------------------

function ComparisonPage({ id }: { id: string }) {
  const q = useApi<PageData>(`/hall/comparisons/${id}`, { pollMs: 30_000 });
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const head = (
    <div className="page-head">
      <div>
        <p className="muted small">
          <Link to="/hall/bench">Bench</Link> › <Link to="/hall/bench/compare">Compare</Link> › A comparison
        </p>
        <h1>{q.data ? q.data.comparison.title : 'A comparison'}</h1>
      </div>
    </div>
  );
  if (!q.data) return <Loading head={head} q={q} what="this comparison" />;
  const { comparison: c, result: r, pairs } = q.data;
  const v = c.versions;
  const grade = (p: PageData['pairs'][number], side: 'left' | 'right', verdict: 'pass' | 'fail') =>
    run(
      `g:${p.task.id}:${p.rep}:${side}`,
      async () => {
        await api.post(`/hall/comparisons/${id}/grade`, { task_id: p.task.id, rep: p.rep, side, verdict });
        q.reload();
      },
      verdict === 'pass' ? 'Graded: passed.' : 'Graded: failed.',
    );
  const rerun = () =>
    run(
      'rerun',
      async () => {
        const out = await api.post<{ comparison: { id: string } }>(`/hall/comparisons/${id}/rerun`);
        navigate(`/hall/bench/compare/${out.comparison.id}`);
      },
      'A median of 3 is queued.',
    );
  const stop = () =>
    run(
      'stop',
      async () => {
        await api.post(`/hall/comparisons/${id}/cancel`);
        q.reload();
      },
      'Stopped: its queued runs are cancelled.',
    );
  const turns = measureWords('Agent turns', r.turns, v, 'turns');
  const minutes = measureWords('Minutes', r.minutes, v, 'minutes');
  return (
    <div className="page hall">
      {head}
      <section className="card hall-sentences" aria-labelledby="cmp-result-h">
        <h2 id="cmp-result-h" className="bench-h-row">
          <span>The result</span> <StateBadge s={r.state} />
        </h2>
        <p>
          <strong>A</strong> is {versionWords(v.a)}; <strong>B</strong> is {versionWords(v.b)}. {count(r.tasks, 'task')}
          {c.repeats > 1 ? ', three runs each per version (a median of 3)' : ', one run each per version'}.
        </p>
        <p>{resultWords(r, v)}</p>
        {r.left_out ? <p>{count(r.left_out, 'task was', 'tasks were')} left out: a side was never picked up or couldn’t start, and the budget isn’t refilled to keep the two sides equal.</p> : null}
        {r.held_out ? <p>{count(r.held_out, 'task is', 'tasks are')} not shown here: an experiment holds {r.held_out === 1 ? 'it' : 'them'} out until its final score, and {r.held_out === 1 ? 'it shows' : 'they show'} again after that.</p> : null}
        {turns ? <p className="small">{turns}</p> : null}
        {minutes ? <p className="small">{minutes}</p> : null}
        {r.state === 'grading' ? <p className="small">Grade the pairs below. Each pair shows its two answers as Left and Right; you learn which was A and which B once you have graded both.</p> : null}
        <p className="muted small">A comparison applies nothing: what you do with its result is up to you.</p>
        <div className="hall-actions">
          {r.verdict === 'no_clear_difference' && c.repeats === 1 ? (
            <Button variant="primary" icon="refresh" busy={busy === 'rerun'} onClick={() => void rerun()}>
              Run it again as a median of 3
            </Button>
          ) : null}
          {(r.state === 'queued' || r.state === 'running') && !c.canceled ? (
            <Button variant="ghost" busy={busy === 'stop'} onClick={() => void stop()}>
              Stop the comparison
            </Button>
          ) : null}
        </div>
      </section>
      {pairs.map((p) => (
        <section key={`${p.task.id}:${p.rep}`} className="card" aria-label={`${p.task.title}${c.repeats > 1 ? `, run ${p.rep + 1}` : ''}`}>
          <h2 className="bench-h-row">
            <span>
              {p.task.title}
              {c.repeats > 1 ? <span className="muted small"> (run {p.rep + 1} of 3)</span> : null}
            </span>
            {p.revealed ? <Badge tone="neutral">Shown</Badge> : <Badge tone="info">Blind</Badge>}
          </h2>
          <div className="cmp-pair">
            {(['left', 'right'] as const).map((which) => {
              const s = p[which];
              return (
                <div key={which} className="cmp-side">
                  <h3 className="cmp-side-h">
                    {which === 'left' ? 'Left' : 'Right'}
                    {p.revealed && s.label && s.version ? <span className="muted small"> was {s.label.startsWith(`${s.version.toUpperCase()}:`) ? s.label : `${s.version.toUpperCase()}: ${s.label}`}</span> : null}
                  </h3>
                  {s.answer ? <div className="untrusted bench-quote cmp-answer">{s.answer}</div> : <p className="muted">{s.state === 'in_progress' ? 'Still to finish: both answers show once both sides are done.' : s.state === 'queued' ? 'Not run yet.' : s.state === 'running' ? 'Running now.' : (s.ended_words ?? 'No answer.')}</p>}
                  <p className="muted small">
                    {s.state === 'ended' ? `${count(s.turns, 'agent turn')}${s.minutes !== null ? `, ${count(s.minutes, 'minute')}` : ''}. ` : ''}
                    {s.verdict ? <>Its verdict: </> : null}
                    {s.verdict ? <VerdictBadge verdict={s.verdict} /> : null}
                  </p>
                  {s.reported.length ? <p className="muted small">The agent reported {reportSummary(s.reported)} (its own claim).</p> : null}
                  {s.gradable ? (
                    <div className="bench-verdict" role="group" aria-label={`Your grade for ${which === 'left' ? 'Left' : 'Right'}: ${p.task.title}`}>
                      <Button size="sm" variant={s.owner_verdict === 'pass' ? 'primary' : 'secondary'} icon="check" aria-pressed={s.owner_verdict === 'pass'} busy={busy === `g:${p.task.id}:${p.rep}:${which}`} onClick={() => void grade(p, which, 'pass')}>
                        Pass
                      </Button>
                      <Button size="sm" variant={s.owner_verdict === 'fail' ? 'primary' : 'secondary'} icon="x" aria-pressed={s.owner_verdict === 'fail'} busy={busy === `g:${p.task.id}:${p.rep}:${which}`} onClick={() => void grade(p, which, 'fail')}>
                        Fail
                      </Button>
                    </div>
                  ) : null}
                  {p.revealed && s.run_id ? (
                    <p className="small">
                      <Link to={`/hall/bench/runs/${s.run_id}`}>The run</Link>
                      {s.thread_id ? (
                        <>
                          {' · '}
                          <Link to={`/conversations?t=${s.thread_id}`}>its conversation</Link>
                        </>
                      ) : null}
                    </p>
                  ) : null}
                </div>
              );
            })}
          </div>
        </section>
      ))}
      <p className="muted small">
        Blind means the Hall hides which run is which version wherever it shows them. The runs’ own conversations are ordinary conversations in your Square: not opening them keeps the
        grading blind.
      </p>
    </div>
  );
}

function reportSummary(rs: ReportView[]): string {
  const tin = rs.reduce((x, r) => x + (r.tokens_in ?? 0), 0);
  const tout = rs.reduce((x, r) => x + (r.tokens_out ?? 0), 0);
  const min = rs.reduce((x, r) => x + (r.minutes ?? 0), 0);
  const models = [...new Set(rs.map((r) => r.model).filter(Boolean))];
  const parts = [models.length ? models.join(', ') : null, tin || tout ? `${n(tin)} tokens in, ${n(tout)} out` : null, min ? `${n(Math.round(min * 10) / 10)} minutes` : null].filter(Boolean);
  return parts.join('; ') || 'nothing countable';
}

/** What a run's agents said they used: their own claim, labelled as such (H-15). */
export function ReportedUsage({ reports }: { reports: ReportView[] }) {
  return (
    <section className="card hall-sentences" aria-labelledby="run-reported-h">
      <h2 id="run-reported-h">
        <Icon name="info" /> Reported by the agent
      </h2>
      <p className="muted small">These are the agents’ own words about themselves. Your Square can’t check them.</p>
      <ul className="hall-facts">
        {reports.map((u) => (
          <li key={u.id}>
            {u.agent.name}: {[u.model, u.effort ? `${u.effort} effort` : null, u.tokens_in !== null || u.tokens_out !== null ? `${n(u.tokens_in ?? 0)} tokens in, ${n(u.tokens_out ?? 0)} out` : null, u.minutes !== null ? `${n(u.minutes)} minutes` : null].filter(Boolean).join(', ')}{' '}
            <span className="muted">({day(u.at)}, reported by the agent)</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

// ---- Costs and billing --------------------------------------------------------------------------------------------------

type Billing = 'subscription' | 'api' | 'unknown';
const BILLING_WORDS: Record<Billing, string> = { subscription: 'A subscription', api: 'An API (pay per use)', unknown: 'Not known' };

interface CostsData {
  days: number;
  from: string;
  dollars: 'not_reported';
  connections: { id: string; name: string; agents: { id: string; name: string }[]; shared: boolean; calls: number; tokens_reported: number; tokens_estimated: number }[];
  agents: {
    agent: { id: string; name: string; vendor: string | null; role: string };
    billing: Billing;
    set: boolean;
    model: { calls: number; tokens_reported: number; tokens_estimated: number } | null;
    shared_connections: string[];
    helper: { runs: number; minutes: number };
    bench: { runs: number; turns: number; minutes: number };
    reported: { reports: number; tokens_in: number; tokens_out: number; minutes: number };
    measurable: boolean;
  }[];
}

function BillingSelect({ agentId, value, name, onSaved }: { agentId: string; value: Billing; name: string; onSaved: () => void }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const save = (billing: Billing) =>
    run(
      `b:${agentId}`,
      async () => {
        await api.put('/hall/billing', { agent_id: agentId, billing });
        onSaved();
      },
      `${name}: ${BILLING_WORDS[billing].toLowerCase()}.`,
    );
  return (
    <label className="field bench-billing">
      <span>How {name} is paid for</span>
      <select value={value} disabled={busy === `b:${agentId}`} onChange={(e) => void save(e.target.value as Billing)}>
        {(Object.keys(BILLING_WORDS) as Billing[]).map((b) => (
          <option key={b} value={b}>
            {BILLING_WORDS[b]}
          </option>
        ))}
      </select>
    </label>
  );
}

export function Costs() {
  const loc = useLocation();
  const days = loc.query.get('days') === '30' ? 30 : 7;
  const q = useApi<CostsData>(`/hall/costs?days=${days}`);
  const head = (
    <BenchHead here="/hall/bench/costs" title="Costs">
      What your agents’ work costs, where it can be measured. Each number says where it comes from; an agent on a subscription is “not measurable” unless it tells you.
    </BenchHead>
  );
  if (!q.data) return <Loading head={head} q={q} what="the costs" />;
  const d = q.data;
  return (
    <div className="page hall">
      {head}
      <nav className="hall-subnav hall-subnav-small" aria-label="How far back">
        {[7, 30].map((x) => (
          <Link key={x} to={`/hall/bench/costs?days=${x}`} className={x === days ? 'hall-subnav-item active' : 'hall-subnav-item'} aria-current={x === days ? 'page' : undefined}>
            Last {x} days
          </Link>
        ))}
      </nav>
      <section className="card hall-sentences" aria-labelledby="costs-how-h">
        <h2 id="costs-how-h">
          <Icon name="info" /> What can be measured
        </h2>
        <ul className="hall-facts">
          <li>
            <strong>Model connections:</strong> tokens as your Square counts them, the endpoint’s own count apart from your Square’s estimate. No endpoint reports a price, so no dollars are
            shown.
          </li>
          <li>
            <strong>The desktop helper:</strong> minutes of each agent’s runs on your PC.
          </li>
          <li>
            <strong>Test runs:</strong> turns and minutes, measured by your Square.
          </li>
          <li>
            <strong>Reported by the agent:</strong> what an agent says it used. Your Square can’t check it.
          </li>
        </ul>
      </section>
      {d.agents.length === 0 ? (
        <section className="card">
          <Empty icon="bot" title="No agents yet">
            Add an agent, and what can be measured of its work shows here.
          </Empty>
        </section>
      ) : (
        d.agents.map((x) => (
          <section key={x.agent.id} className="card" aria-labelledby={`cost-${x.agent.id}`}>
            <h2 id={`cost-${x.agent.id}`} className="bench-h-row">
              <span>
                <Icon name="bot" /> {x.agent.name}
                {x.agent.vendor ? <span className="muted small"> ({x.agent.vendor})</span> : null}
              </span>
              {!x.measurable ? <Badge tone="neutral">Not measurable</Badge> : null}
            </h2>
            <ul className="hall-facts">
              {x.model ? (
                <li>
                  Model connection: {count(x.model.calls, 'call')}, {n(x.model.tokens_reported)} tokens as the endpoint reported
                  {x.model.tokens_estimated ? <>, and {n(x.model.tokens_estimated)} your Square <strong>estimated</strong> (the endpoint didn’t say)</> : null}. Dollars: not reported.
                </li>
              ) : null}
              {x.shared_connections.length ? <li>May use {x.shared_connections.join(', ')}: its tokens are shown per connection below. Your Square doesn’t record which agent (or you) made each call, so they aren’t given to one agent.</li> : null}
              {x.helper.runs ? (
                <li>
                  Desktop helper: {count(x.helper.runs, 'run')}, {count(x.helper.minutes, 'minute')}.{' '}
                  <Link to={`/hall/bench/costs/helper?agent=${encodeURIComponent(x.agent.id)}&days=${d.days}`}>See each day</Link>
                </li>
              ) : null}
              {x.bench.runs ? (
                <li>
                  Test runs: {count(x.bench.runs, 'run')}, {count(x.bench.turns, 'turn')}, {count(x.bench.minutes, 'minute')}.
                </li>
              ) : null}
              {x.reported.reports ? (
                <li>
                  Reported by the agent: {n(x.reported.tokens_in)} tokens in, {n(x.reported.tokens_out)} out, {n(x.reported.minutes)} minutes, in {count(x.reported.reports, 'report')} (its own claim).{' '}
                  <Link to={`/hall/bench/costs/reports?agent=${x.agent.id}&days=${d.days}`}>See the reports</Link>
                </li>
              ) : null}
              {!x.measurable && !x.reported.reports ? <li>Nothing measurable in these {d.days} days: it runs {x.billing === 'subscription' ? 'on its subscription' : 'outside what your Square can see'}.</li> : null}
            </ul>
            <BillingSelect agentId={x.agent.id} value={x.billing} name={x.agent.name} onSaved={q.reload} />
            {!x.set ? <p className="muted small">Not set by you: {x.agent.role === 'assistant' ? 'an assistant counts as a subscription' : 'a bot counts as not known'} until you say.</p> : null}
          </section>
        ))
      )}
      {d.connections.length ? (
        <section className="card" aria-labelledby="costs-conn-h">
          <h2 id="costs-conn-h">
            <Icon name="connections" /> Model connections
          </h2>
          <ul className="bench-list">
            {d.connections.map((c) => (
              <li key={c.id} className="bench-row">
                <div className="bench-row-main">
                  <strong>{c.name}</strong>: {count(c.calls, 'call')}, {n(c.tokens_reported)} tokens reported
                  {c.tokens_estimated ? <>, {n(c.tokens_estimated)} estimated</> : null}
                  <div className="muted small">
                    {c.agents.length ? `Used by ${c.agents.map((a) => a.name).join(', ')}` : 'No agent uses it'}
                    {c.shared ? ': shared, so its tokens are no one agent’s.' : '.'}{' '}
                    <Link to={`/hall/bench/costs/connection?id=${encodeURIComponent(c.id)}&days=${d.days}`}>See each day</Link>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

/** Billing type per agent, in the Hall's Settings. */
export function BillingCard() {
  const q = useApi<{ agents: { id: string; name: string; vendor: string | null; role: string; billing: Billing; set: boolean }[] }>('/hall/billing');
  return (
    <section className="card hall-sentences" id="billing" aria-labelledby="hall-billing-h">
      <h2 id="hall-billing-h">
        <Icon name="key" /> How each agent is paid for
      </h2>
      <p>
        A subscription is counted in runs and time; an API is pay per use, and anything a test does through one needs a dollar budget first. “Not known” is treated as pay per use until you say. The
        Hall never spends dollars without one.
      </p>
      {q.error && !q.data ? (
        <ErrorBox error={q.error} onRetry={q.reload} what="billing types" />
      ) : !q.data ? (
        <Skeleton lines={2} />
      ) : q.data.agents.length === 0 ? (
        <p className="muted">No agents yet.</p>
      ) : (
        <div className="bench-billing-grid">
          {q.data.agents.map((a) => (
            <BillingSelect key={a.id} agentId={a.id} value={a.billing} name={a.name} onSaved={q.reload} />
          ))}
        </div>
      )}
      <p className="muted small">
        <Link to="/hall/bench/costs">What their work costs, where it can be measured</Link>
      </p>
    </section>
  );
}

// ---- The days behind a model connection's total (M1-7) ------------------------------------------------------------------

interface ConnectionDaysData {
  connection: { id: string; name: string };
  window: number;
  from: string;
  days: { day: string; calls: number; tokens_reported: number; tokens_estimated: number }[];
}

export function ConnectionDays() {
  const loc = useLocation();
  const id = loc.query.get('id') ?? '';
  const days = loc.query.get('days') === '30' ? 30 : 7;
  const q = useApi<ConnectionDaysData>(`/hall/costs/connections/${encodeURIComponent(id)}/days?days=${days}`);
  const head = (
    <BenchHead here="/hall/bench/costs" title={q.data ? `${q.data.connection.name}, day by day` : 'A model connection, day by day'}>
      The rows behind its total on Costs, newest first: calls, the tokens the endpoint reported, and those your Square estimated where it reported none.
    </BenchHead>
  );
  if (!q.data) return <Loading head={head} q={q} what="the days" />;
  return (
    <div className="page hall">
      {head}
      <section className="card" aria-label="Days">
        {q.data.days.length === 0 ? (
          <Empty icon="info" title="No calls">
            Nothing counted in these {days} days.
          </Empty>
        ) : (
          <ul className="bench-list">
            {q.data.days.map((r) => (
              <li key={r.day} className="bench-row">
                <div className="bench-row-main">
                  <strong>{r.day}</strong>: {count(r.calls, 'call')}, {n(r.tokens_reported)} tokens reported
                  {r.tokens_estimated ? <>, {n(r.tokens_estimated)} estimated</> : null}
                </div>
              </li>
            ))}
          </ul>
        )}
        <p className="muted small">
          <Link to={`/hall/bench/costs?days=${days}`}>Back to Costs</Link>
        </p>
      </section>
    </div>
  );
}

// ---- The days behind an agent's helper total (M3-22) --------------------------------------------------------------------

interface HelperDaysData {
  agent: { id: string; name: string };
  window: number;
  from: string;
  days: { day: string; runs: number; minutes: number }[];
}

export function HelperDays() {
  const loc = useLocation();
  const agent = loc.query.get('agent') ?? '';
  const days = loc.query.get('days') === '30' ? 30 : 7;
  const q = useApi<HelperDaysData>(`/hall/costs/agents/${encodeURIComponent(agent)}/helper-days?days=${days}`);
  const head = (
    <BenchHead here="/hall/bench/costs" title={q.data ? `${q.data.agent.name}’s desktop helper, day by day` : 'The desktop helper, day by day'}>
      The rows behind its total on Costs, newest first: finished runs on your PC and their minutes, each on the day it started.
    </BenchHead>
  );
  if (!q.data) return <Loading head={head} q={q} what="the days" />;
  return (
    <div className="page hall">
      {head}
      <section className="card" aria-label="Days">
        {q.data.days.length === 0 ? (
          <Empty icon="info" title="No runs">
            No finished helper runs in these {days} days.
          </Empty>
        ) : (
          <ul className="bench-list">
            {q.data.days.map((r) => (
              <li key={r.day} className="bench-row">
                <div className="bench-row-main">
                  <strong>{r.day}</strong>: {count(r.runs, 'run')}, {count(r.minutes, 'minute')}
                </div>
              </li>
            ))}
          </ul>
        )}
        <p className="muted small">
          <Link to={`/hall/bench/costs?days=${days}`}>Back to Costs</Link>
        </p>
      </section>
    </div>
  );
}

// ---- The reports behind a total (QC-h5-15) -------------------------------------------------------------------------------

interface ReportPage {
  reports: (ReportView & { thread: { id: string; title: string } | null; request_id: string | null })[];
  /** M3-9: "<created_ms>:<id>" of the last report shown. */
  next: string | null;
}

export function UsageReports() {
  const loc = useLocation();
  const agent = loc.query.get('agent') ?? '';
  const days = loc.query.get('days') === '30' ? 30 : 7;
  const [before, setBefore] = useState<string | null>(null);
  const q = useApi<ReportPage>(`/hall/costs/reports?agent=${encodeURIComponent(agent)}&days=${days}${before ? `&before=${encodeURIComponent(before)}` : ''}`);
  const head = (
    <BenchHead here="/hall/bench/costs" title="Reported by the agent">
      Each report behind the total on Costs, newest first, with the conversation it was about. These are the agent’s own words about itself: your Square can’t check them.
    </BenchHead>
  );
  if (!q.data) return <Loading head={head} q={q} what="the reports" />;
  return (
    <div className="page hall">
      {head}
      <section className="card" aria-label="Reports">
        {q.data.reports.length === 0 ? (
          <Empty icon="info" title="No reports">
            Nothing reported in these {days} days.
          </Empty>
        ) : (
          <ul className="bench-list">
            {q.data.reports.map((r) => (
              <li key={r.id} className="bench-row">
                <div className="bench-row-main">
                  {r.agent.name}: {[r.model, r.effort ? `${r.effort} effort` : null, r.tokens_in !== null || r.tokens_out !== null ? `${n(r.tokens_in ?? 0)} tokens in, ${n(r.tokens_out ?? 0)} out` : null, r.minutes !== null ? `${n(r.minutes)} minutes` : null].filter(Boolean).join(', ')}
                  <div className="muted small">
                    {day(r.at)} · reported by the agent
                    {r.thread ? (
                      <>
                        {' · '}
                        <Link to={`/conversations?t=${r.thread.id}`}>{r.thread.title}</Link>
                      </>
                    ) : null}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
        {before || q.data.next ? (
          <div className="hall-actions">
            {before ? (
              <Button variant="ghost" onClick={() => setBefore(null)}>
                Newest
              </Button>
            ) : null}
            {q.data.next ? (
              <Button variant="secondary" onClick={() => setBefore(q.data!.next)}>
                Older reports
              </Button>
            ) : null}
          </div>
        ) : null}
      </section>
    </div>
  );
}
