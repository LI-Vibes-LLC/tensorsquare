import { useEffect, useState, type ReactNode } from 'react';
import { Link, navigate } from '@tensorsquare/shell';
import { Badge, Button, Empty, ErrorBox, Icon, Skeleton, useToast } from '@tensorsquare/ui';
import { api } from '../api';
import { useAction, useApi } from '../hooks';
import { count, day, Loading } from './Bench';

// TensorHall's Experiments (H7). An experiment is the research loop on the owner's own setup: a
// goal, one thing that may change (the brief before each task, or which agent does them), one candidate at a time,
// kept only if it wins on the visible tasks by the honest rule, a full log, and a final score on held-out tasks it never
// saw. It ends in a suggestion draft and applies nothing. The analyst (one of the owner's assistants) can propose
// rewrites of a brief; they are its words, shown as text, and tried only once the owner says so.

interface Agent {
  id: string;
  name: string;
  vendor: string | null;
}
interface Job {
  id: string;
  kind: string;
  playbook: string;
  state: 'queued' | 'taken' | 'done' | 'rejected' | 'canceled';
  analyst: { id: string; name: string } | null;
  subject: { kind: string; id: string };
  result: { candidates?: { brief: string; addresses: string }[] } | null;
  note: string | null;
  created_at: string;
  done_at: string | null;
}
interface ExpItem {
  id: string;
  goal: string;
  variable: 'brief' | 'agent';
  state: 'running' | 'waiting' | 'final' | 'done' | 'stopped' | 'blocked';
  trials_run: number;
  max_trials: number;
  created_at: string;
  result: { found?: boolean; label?: string; holds?: boolean } | null;
}
interface Research {
  analyst: Agent | null;
  assistants: Agent[];
  jobs: Job[];
  experiments: ExpItem[];
  dollars: { budget: { night_cents: number; month_cents: number } | null; ceilings: { night_cents: number; month_cents: number } };
}
type SpecView = { agent: { id: string; name: string } | null; brief: string | null };
interface ExpPage {
  experiment: {
    id: string;
    goal: string;
    variable: 'brief' | 'agent';
    state: ExpItem['state'];
    max_trials: number;
    trials_run: number;
    stall: number;
    stall_limit: number;
    use_analyst: boolean;
    created_at: string;
    ended_at: string | null;
    visible: { id: string; title: string }[];
    held: { id: string; title: string }[];
    held_count: number;
    baseline: SpecView;
    best: SpecView;
    result: { found?: boolean; holds?: boolean; complete?: boolean; missing?: number; blocked?: string; label?: string; final?: { tasks: number; of?: number; passes_baseline: number; passes_best: number } } | null;
    final: { comparison_id: string; done: boolean } | null;
  };
  trials: (SpecView & { id: string; n: number | null; source: 'owner' | 'analyst'; addresses: string; state: string; comparison_id: string | null; passes_best: number | null; passes_candidate: number | null; label: string | null; note: string | null })[];
  drafts: { id: string; kind: string; title: string; before: string; after: string; label: 'tested' | 'untested idea'; at: string }[];
  jobs: Job[];
}

const STATE: Record<ExpItem['state'], { words: string; tone: 'info' | 'warn' | 'ok' | 'neutral' }> = {
  running: { words: 'Running', tone: 'info' },
  waiting: { words: 'Waiting for you', tone: 'warn' },
  final: { words: 'Final score', tone: 'info' },
  done: { words: 'Done', tone: 'ok' },
  stopped: { words: 'Stopped', tone: 'neutral' },
  blocked: { words: 'Couldn’t go on', tone: 'warn' },
};
const JOB_WORDS: Record<Job['state'], string> = { queued: 'Waiting for the analyst (overnight)', taken: 'With the analyst', done: 'Returned', rejected: 'Refused: created nothing', canceled: 'Cancelled' };

export default function ExperimentsScreens({ path }: { path: string }) {
  const p = path.replace(/\/+$/, '');
  if (p === '/hall/experiments') return <ExperimentList />;
  if (p === '/hall/experiments/new') return <NewExperiment />;
  const m = /^\/hall\/experiments\/([a-z0-9_]{4,40})$/.exec(p);
  if (m) return <ExperimentPage id={m[1]!} />;
  return (
    <div className="page hall">
      <Empty icon="info" title="Not found">
        There is no such experiment. <Link to="/hall/experiments">All experiments</Link>.
      </Empty>
    </div>
  );
}

function Head({ children, title, crumbs }: { children?: ReactNode; title: string; crumbs?: boolean }) {
  return (
    <div className="page-head">
      <div>
        {crumbs ? (
          <p className="muted small">
            <Link to="/hall/experiments">Experiments</Link> › {title === 'New experiment' ? 'New' : 'An experiment'}
          </p>
        ) : null}
        <h1>{title}</h1>
        {children ? <p className="muted">{children}</p> : null}
      </div>
    </div>
  );
}

const specWords = (s: SpecView) => (s.agent ? s.agent.name : s.brief ? `“${s.brief.replace(/[.!]+$/, '')}”` : 'no brief');

function JobRows({ jobs }: { jobs: Job[] }) {
  return (
    <ul className="bench-list">
      {jobs.map((j) => (
        <li key={j.id} className="bench-row">
          <div className="bench-row-main">
            <strong>Rewrites of a brief</strong> <span className="muted small">({j.playbook})</span>
            <div className="muted small">
              {JOB_WORDS[j.state]}
              {j.analyst ? ` · ${j.analyst.name}` : ''} · {day(j.created_at)}
            </div>
            {j.state === 'rejected' && j.note ? <div className="small">{j.note}</div> : null}
            {j.result?.candidates?.length ? <div className="small">{count(j.result.candidates.length, 'idea')} proposed: on the experiment’s page, for you to try or drop.</div> : null}
          </div>
          <div className="bench-row-side">
            <Link to={`/hall/experiments/${j.subject.id}`} className="small">
              Its experiment
            </Link>
          </div>
        </li>
      ))}
    </ul>
  );
}

// ---- The list ----------------------------------------------------------------------------------------------------------

function ExperimentList() {
  const q = useApi<Research>('/hall/research', { pollMs: 60_000 });
  const head = <Head title="Experiments">Try one change at a time on your own tasks: keep it only if it wins, and check the winner on tasks it never saw.</Head>;
  if (!q.data) return <Loading head={head} q={q} what="your experiments" />;
  const d = q.data;
  return (
    <div className="page hall">
      {head}
      <section className="card hall-sentences" aria-labelledby="exp-how-h">
        <h2 id="exp-how-h">
          <Icon name="flask" /> How an experiment works
        </h2>
        <p>
          You say what you want, and the one thing that may change: the brief put before each task, or which agent does them. Each candidate is compared with the best so far on
          your visible tasks, inside the test budget, and kept only if it wins by at least 2 tasks of 5. At most 8 tries; it stops after 4 in a row with nothing kept. Then the best
          is scored once on your held-out tasks, which no try has seen. It ends with a suggestion; it changes nothing by itself.
        </p>
        <div className="hall-actions">
          <Link to="/hall/experiments/new" className="btn btn-primary btn-md">
            <Icon name="plus" /> New experiment
          </Link>
        </div>
      </section>
      <section className="card" aria-labelledby="exp-list-h">
        <h2 id="exp-list-h">
          <Icon name="history" /> Your experiments
        </h2>
        {d.experiments.length === 0 ? (
          <p className="muted">None yet. You need at least 4 ready tasks: 2 to try candidates on, and 2 held out (mark a task “held out” on its page).</p>
        ) : (
          <ul className="bench-list">
            {d.experiments.map((e) => (
              <li key={e.id} className="bench-row">
                <div className="bench-row-main">
                  <Link to={`/hall/experiments/${e.id}`}>{e.goal}</Link>
                  <div className="muted small">
                    {e.variable === 'brief' ? 'The brief' : 'Which agent'} · {`${e.trials_run} of ${count(e.max_trials, 'try', 'tries')}`} · {day(e.created_at)}
                    {e.result ? (e.result.found ? ` · ended with a ${e.result.label === 'tested' ? 'tested' : 'not yet proven'} suggestion` : ' · nothing beat where it started') : ''}
                  </div>
                </div>
                <div className="bench-row-side">
                  <Badge tone={STATE[e.state].tone}>{STATE[e.state].words}</Badge>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="card hall-sentences" aria-labelledby="exp-analyst-h">
        <h2 id="exp-analyst-h">
          <Icon name="sparkles" /> The analyst
        </h2>
        <p>
          {d.analyst ? (
            <>
              <strong>{d.analyst.name}</strong> is your analyst: it takes the Hall’s AI work overnight, at most 3 jobs a night, and returns ideas you decide on.
            </>
          ) : (
            <>No analyst yet. An analyst is one of your assistants that proposes rewrites of a brief for an experiment. Choose one in </>
          )}
          {d.analyst ? null : <Link to="/hall/settings#analyst">Settings</Link>}
          {d.analyst ? null : '.'}
        </p>
        {d.jobs.length ? <JobRows jobs={d.jobs} /> : <p className="muted small">No jobs yet.</p>}
      </section>
    </div>
  );
}

// ---- A new experiment --------------------------------------------------------------------------------------------------

interface BenchLite {
  tasks: { id: string; title: string; state: string; held_out: boolean; entry: { name: string } | null; held_by_experiment?: string }[];
  agents: Agent[];
}

function NewExperiment() {
  const q = useApi<BenchLite>('/hall/bench');
  const r = useApi<Research>('/hall/research');
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [goal, setGoal] = useState('');
  const [variable, setVariable] = useState<'brief' | 'agent'>('brief');
  const [picked, setPicked] = useState<string[] | null>(null);
  const [baseBrief, setBaseBrief] = useState('');
  const [baseAgent, setBaseAgent] = useState('');
  const [briefs, setBriefs] = useState<string[]>(['']);
  const [agents, setAgents] = useState<string[]>([]);
  const [useAnalyst, setUseAnalyst] = useState(false);
  const [maxTrials, setMaxTrials] = useState(8);
  const head = <Head title="New experiment" crumbs />;
  useEffect(() => {
    if (q.data && picked === null) setPicked(q.data.tasks.filter((t) => t.state === 'ready' && !t.held_by_experiment).map((t) => t.id).slice(0, 12));
  }, [q.data, picked]);
  if (!q.data || !r.data || picked === null) return <Loading head={head} q={q.data ? r : q} what="your tasks" />;
  const ready = q.data.tasks.filter((t) => t.state === 'ready');
  const chosen = ready.filter((t) => picked.includes(t.id));
  const visible = chosen.filter((t) => !t.held_out).length;
  const held = chosen.filter((t) => t.held_out).length;
  const cands = variable === 'brief' ? briefs.map((b) => b.trim()).filter(Boolean).map((brief) => ({ brief })) : agents.map((entry_id) => ({ entry_id }));
  const ok = goal.trim() && visible >= 2 && held >= 2 && (variable === 'agent' ? !!baseAgent && cands.length > 0 : cands.length > 0 || (useAnalyst && !!r.data.analyst));
  const start = () =>
    run(
      'start',
      async () => {
        const out = await api.post<{ experiment: { id: string } }>('/hall/experiments', {
          goal,
          variable,
          task_ids: picked,
          baseline: variable === 'brief' ? (baseBrief.trim() ? { brief: baseBrief.trim() } : {}) : { entry_id: baseAgent },
          candidates: cands,
          use_analyst: variable === 'brief' && useAnalyst,
          max_trials: maxTrials,
        });
        navigate(`/hall/experiments/${out.experiment.id}`);
      },
      'The experiment is under way: its first try runs in tonight’s window.',
    );
  return (
    <div className="page hall">
      {head}
      {ready.length < 4 ? (
        <section className="card">
          <Empty icon="flask" title="You need four ready tasks" action={<Link to="/hall/bench" className="btn btn-primary btn-md">The bench</Link>}>
            Two to try candidates on, and two held out for the final score. Mark a task “held out” on its page.
          </Empty>
        </section>
      ) : (
        <form
          className="card bench-form"
          aria-label="The experiment"
          onSubmit={(e) => {
            e.preventDefault();
            if (ok) void start();
          }}
        >
          <label className="field">
            <span>What you want, in a sentence</span>
            <input value={goal} maxLength={200} onChange={(e) => setGoal(e.target.value)} placeholder="Shorter answers that still cover everything" />
          </label>
          <fieldset className="bench-fieldset">
            <legend>The one thing that may change</legend>
            <label className="bench-check">
              <input type="radio" name="variable" checked={variable === 'brief'} onChange={() => setVariable('brief')} /> The brief put before each task
            </label>
            <label className="bench-check">
              <input type="radio" name="variable" checked={variable === 'agent'} onChange={() => setVariable('agent')} /> Which agent does the tasks
            </label>
          </fieldset>
          {variable === 'brief' ? (
            <>
              <label className="field">
                <span>Where it starts: the brief now (empty: none)</span>
                <textarea rows={2} maxLength={2000} value={baseBrief} onChange={(e) => setBaseBrief(e.target.value)} />
              </label>
              <fieldset className="bench-fieldset">
                <legend>Candidates to try, one at a time</legend>
                {briefs.map((b, i) => (
                  <label key={i} className="field">
                    <span>Candidate {i + 1}</span>
                    <textarea rows={2} maxLength={2000} value={b} onChange={(e) => setBriefs(briefs.map((x, k) => (k === i ? e.target.value : x)))} />
                  </label>
                ))}
                {briefs.length < 6 ? (
                  <div>
                    <Button size="sm" variant="ghost" icon="plus" onClick={() => setBriefs([...briefs, ''])}>
                      Another candidate
                    </Button>
                  </div>
                ) : null}
                <label className="bench-check">
                  <input type="checkbox" checked={useAnalyst} disabled={!r.data.analyst} onChange={(e) => setUseAnalyst(e.target.checked)} />{' '}
                  <span>
                    Ask the analyst for rewrites too
                    {r.data.analyst ? ` (${r.data.analyst.name}; you decide whether to try them)` : ' (choose an analyst in Settings first)'}
                  </span>
                </label>
              </fieldset>
            </>
          ) : (
            <>
              <label className="field">
                <span>Where it starts: the agent doing them now</span>
                <select value={baseAgent} onChange={(e) => setBaseAgent(e.target.value)}>
                  <option value="">Choose an agent…</option>
                  {q.data.agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </label>
              <fieldset className="bench-fieldset">
                <legend>Agents to try instead</legend>
                <div className="bench-chips">
                  {q.data.agents
                    .filter((a) => a.id !== baseAgent)
                    .map((a) => {
                      const on = agents.includes(a.id);
                      return (
                        <label key={a.id} className="bench-chip">
                          <input type="checkbox" checked={on} onChange={() => setAgents(on ? agents.filter((x) => x !== a.id) : [...agents, a.id])} /> {a.name}
                        </label>
                      );
                    })}
                </div>
              </fieldset>
            </>
          )}
          <fieldset className="bench-fieldset">
            <legend>
              The tasks: {visible} to try candidates on, {held} held out
            </legend>
            <p className="muted small">Held-out tasks (about a third) are never in a try: only the final score uses them. At least 2 of each.</p>
            <div className="bench-chips bench-chips-col">
              {ready.map((t) => {
                const on = picked.includes(t.id);
                return (
                  <label key={t.id} className="bench-chip">
                    <input type="checkbox" checked={on} disabled={!on && !!t.held_by_experiment} onChange={() => setPicked(on ? picked.filter((x) => x !== t.id) : [...picked, t.id])} /> {t.title}
                    {t.held_by_experiment ? <span className="muted small"> (kept by another experiment until its final score)</span> : t.held_out ? <span className="muted small"> (held out)</span> : null}
                  </label>
                );
              })}
            </div>
          </fieldset>
          <label className="field bench-billing">
            <span>Most tries (1 to 8)</span>
            <input type="number" min={1} max={8} value={maxTrials} onChange={(e) => setMaxTrials(Math.min(8, Math.max(1, Number(e.target.value) || 1)))} />
          </label>
          <div className="hall-actions">
            <Button variant="primary" icon="play" disabled={!ok} busy={busy === 'start'} onClick={() => void start()}>
              Start the experiment
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

// ---- An experiment -----------------------------------------------------------------------------------------------------

const TRIAL_WORDS: Record<string, string> = {
  proposed: 'An idea waiting for you',
  queued: 'Waiting its turn',
  running: 'Being compared',
  kept: 'Kept',
  discarded: 'Discarded',
  skipped: 'Not tried (the limits came first)',
  dropped: 'Dropped',
};

function ExperimentPage({ id }: { id: string }) {
  const q = useApi<ExpPage>(`/hall/experiments/${id}`, { pollMs: 30_000 });
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const head = <Head title={q.data ? q.data.experiment.goal : 'An experiment'} crumbs />;
  if (!q.data) return <Loading head={head} q={q} what="this experiment" />;
  const { experiment: e, trials, drafts, jobs } = q.data;
  const proposed = trials.filter((t) => t.state === 'proposed');
  const decide = (approve: boolean) =>
    run(
      approve ? 'try' : 'drop',
      async () => {
        await api.post(`/hall/experiments/${id}/candidates`, { trial_ids: proposed.map((t) => t.id), approve });
        q.reload();
      },
      approve ? 'They join the queue of tries.' : 'Dropped.',
    );
  const stop = () =>
    run(
      'stop',
      async () => {
        await api.post(`/hall/experiments/${id}/stop`);
        q.reload();
      },
      'Stopped. Its log is kept.',
    );
  const r = e.result;
  return (
    <div className="page hall">
      {head}
      <section className="card hall-sentences" aria-labelledby="exp-what-h">
        <h2 id="exp-what-h" className="bench-h-row">
          <span>The program</span> <Badge tone={STATE[e.state].tone}>{STATE[e.state].words}</Badge>
        </h2>
        <p>
          What may change: <strong>{e.variable === 'brief' ? 'the brief put before each task' : 'which agent does the tasks'}</strong>. It started from {specWords(e.baseline)}; the best so
          far is {specWords(e.best)}.
        </p>
        <p>
          {`${e.trials_run} of ${count(e.max_trials, 'try', 'tries')} made`}
          {e.stall ? `, ${e.stall} in a row with nothing kept (it stops at ${e.stall_limit})` : ''}. Tries use {count(e.visible.length, 'task')}: {e.visible.map((t) => t.title).join(', ')}.
          The final score uses {count(e.held_count, 'held-out task')}, which no try sees{e.held.length ? `: ${e.held.map((t) => t.title).join(', ')}` : ' (named once the final score is in)'}.
        </p>
        {e.state === 'blocked' && r?.blocked ? <p>It couldn’t go on: {r.blocked}</p> : null}
        {e.state === 'done' && r ? (
          <p>
            {r.found
              ? r.complete === false
                ? `The final score is incomplete: ${r.missing ?? 0} of the ${r.final?.of ?? 0} held-out tasks weren’t scored, so it can’t be called tested.`
                : `On the held-out tasks the best passed ${r.final?.passes_best ?? 0} of ${r.final?.tasks ?? 0}, where it started passed ${r.final?.passes_baseline ?? 0}: ${r.holds ? 'it held' : 'it didn’t hold'}.`
              : 'Nothing beat where it started on the visible tasks, so there is nothing to suggest.'}
          </p>
        ) : null}
        {e.final && !e.final.done ? (
          <p>
            The final score is being taken: <Link to={`/hall/bench/compare/${e.final.comparison_id}`}>its comparison</Link>.
          </p>
        ) : null}
        <p className="muted small">An experiment changes nothing by itself: it ends with a suggestion you can act on or not.</p>
        {['running', 'waiting', 'final'].includes(e.state) ? (
          <div className="hall-actions">
            <Button variant="ghost" busy={busy === 'stop'} onClick={() => void stop()}>
              Stop the experiment
            </Button>
          </div>
        ) : null}
      </section>

      {proposed.length ? (
        <section className="card hall-sentences" aria-labelledby="exp-ideas-h">
          <h2 id="exp-ideas-h">
            <Icon name="sparkles" /> Ideas from the analyst, waiting for you
          </h2>
          <p className="muted small">These are the analyst’s own words: untested ideas. Trying them sends them to your agents as a brief and uses the test budget.</p>
          <ul className="bench-list">
            {proposed.map((t) => (
              <li key={t.id} className="bench-row">
                <div className="bench-row-main">
                  <blockquote className="untrusted bench-quote">{t.brief}</blockquote>
                  {t.addresses ? <div className="muted small">It says it addresses: {t.addresses}</div> : null}
                </div>
              </li>
            ))}
          </ul>
          <div className="hall-actions">
            <Button variant="primary" busy={busy === 'try'} onClick={() => void decide(true)}>
              Try {proposed.length === 1 ? 'it' : 'them'}
            </Button>
            <Button variant="ghost" busy={busy === 'drop'} onClick={() => void decide(false)}>
              Drop {proposed.length === 1 ? 'it' : 'them'}
            </Button>
          </div>
        </section>
      ) : null}

      {drafts.length ? (
        <section className="card hall-sentences" aria-labelledby="exp-draft-h">
          <h2 id="exp-draft-h" className="bench-h-row">
            <span>
              <Icon name="sparkles" /> The suggestion
            </span>
            {drafts[0]!.label === 'tested' ? (
              <Badge tone="ok" icon="check">
                Tested
              </Badge>
            ) : (
              <Badge tone="neutral">Untested idea</Badge>
            )}
          </h2>
          {drafts.map((d) => (
            <div key={d.id}>
              <p>{d.title}</p>
              <div className="exp-diff">
                <div>
                  <div className="muted small">Before</div>
                  <blockquote className="bench-quote">{d.before || '(no brief)'}</blockquote>
                </div>
                <div>
                  <div className="muted small">After</div>
                  <blockquote className="bench-quote">{d.after || '(no brief)'}</blockquote>
                </div>
              </div>
              <p className="muted small">
                {d.label === 'tested'
                  ? 'Tested: it won on the visible tasks and held on the held-out ones.'
                  : 'Untested idea: it didn’t both win on the visible tasks and hold on the held-out ones.'}{' '}
                Applying it is up to you: it waits in <Link to="/hall/suggestions">Suggestions</Link>.
              </p>
            </div>
          ))}
        </section>
      ) : null}

      <section className="card" aria-labelledby="exp-log-h">
        <h2 id="exp-log-h">
          <Icon name="history" /> Every try
        </h2>
        {trials.filter((t) => t.state !== 'proposed').length === 0 ? (
          <p className="muted">No tries yet{proposed.length ? ': try or drop the ideas above' : e.use_analyst ? ': the analyst’s ideas come overnight' : ''}.</p>
        ) : (
          <ul className="bench-list">
            {trials
              .filter((t) => t.state !== 'proposed')
              .map((t) => (
                <li key={t.id} className="bench-row">
                  <div className="bench-row-main">
                    <strong>{t.n ? `Try ${t.n}` : 'Not tried'}</strong>: {specWords(t)}
                    <span className="muted small"> ({t.source === 'analyst' ? 'the analyst’s idea' : 'yours'})</span>
                    <div className="muted small">
                      {TRIAL_WORDS[t.state] ?? t.state}
                      {t.note ? `: ${t.note}` : ''}
                      {t.passes_candidate !== null ? `: passed ${t.passes_candidate}, the best so far ${t.passes_best}` : ''}
                      {t.comparison_id ? (
                        <>
                          {' · '}
                          <Link to={`/hall/bench/compare/${t.comparison_id}`}>its comparison</Link>
                        </>
                      ) : null}
                    </div>
                  </div>
                  <div className="bench-row-side">{t.state === 'kept' ? <Badge tone="ok">Kept</Badge> : t.state === 'discarded' ? <Badge tone="neutral">Discarded</Badge> : null}</div>
                </li>
              ))}
          </ul>
        )}
      </section>
      {jobs.length ? (
        <section className="card" aria-labelledby="exp-jobs-h">
          <h2 id="exp-jobs-h">
            <Icon name="sparkles" /> The analyst’s jobs
          </h2>
          <JobRows jobs={jobs} />
        </section>
      ) : null}
    </div>
  );
}

// ---- Settings: the analyst and the dollar budget ------------------------------------------------------------------------

export function AnalystCard() {
  const q = useApi<Research>('/hall/research');
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [pick, setPick] = useState<string | null>(null);
  const value = pick ?? q.data?.analyst?.id ?? '';
  const save = () =>
    run(
      'analyst',
      async () => {
        await api.put('/hall/analyst', { agent_id: value || null });
        setPick(null);
        q.reload();
      },
      value ? 'The analyst is set.' : 'No analyst: the Hall’s AI work waits.',
    );
  return (
    <section className="card hall-sentences" id="analyst" aria-labelledby="hall-analyst-h">
      <h2 id="hall-analyst-h">
        <Icon name="sparkles" /> The analyst
      </h2>
      <p>
        One of your assistants can do the Hall’s AI work: proposing rewrites of a brief for an experiment. It takes jobs overnight (at most 3 a night) and returns ideas, which you
        decide on. Choosing it asks you to confirm it’s you.
      </p>
      {q.error && !q.data ? (
        <ErrorBox error={q.error} onRetry={q.reload} what="the analyst" />
      ) : !q.data ? (
        <Skeleton lines={2} />
      ) : (
        <div className="composer-row bench-judge-row">
          <label className="field">
            <span>Analyst</span>
            <select value={value} onChange={(e) => setPick(e.target.value)}>
              <option value="">No analyst</option>
              {q.data.assistants.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                  {a.vendor ? ` (${a.vendor})` : ''}
                </option>
              ))}
            </select>
          </label>
          <Button variant="secondary" disabled={value === (q.data.analyst?.id ?? '')} busy={busy === 'analyst'} onClick={() => void save()}>
            Save
          </Button>
        </div>
      )}
      {q.data && q.data.assistants.length === 0 ? <p className="muted small">You have no assistants yet: an analyst must be one.</p> : null}
    </section>
  );
}

export function DollarCard() {
  const q = useApi<Research>('/hall/research');
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [night, setNight] = useState<string | null>(null);
  const [month, setMonth] = useState<string | null>(null);
  const b = q.data?.dollars.budget ?? null;
  const n = night ?? (b ? (b.night_cents / 100).toFixed(2) : '5.00');
  const m = month ?? (b ? (b.month_cents / 100).toFixed(2) : '25.00');
  const save = (clear: boolean) =>
    run(
      clear ? 'clear' : 'save',
      async () => {
        await api.put('/hall/budget/dollars', { budget: clear ? null : { night_cents: Math.round(Number(n) * 100), month_cents: Math.round(Number(m) * 100) } });
        setNight(null);
        setMonth(null);
        q.reload();
      },
      clear ? 'No dollar budget: nothing that costs dollars runs.' : 'The dollar budget is set.',
    );
  const valid = Number.isFinite(Number(n)) && Number.isFinite(Number(m)) && Number(n) >= 0 && Number(m) >= Number(n);
  return (
    <section className="card hall-sentences" id="dollars" aria-labelledby="hall-dollars-h">
      <h2 id="hall-dollars-h">
        <Icon name="key" /> Dollar budget
      </h2>
      <p>
        {b
          ? `Set: at most $${(b.night_cents / 100).toFixed(2)} a night and $${(b.month_cents / 100).toFixed(2)} a month, for API routes only.`
          : 'Off: nothing in the Hall that costs dollars runs until you set one.'}{' '}
        Setting it or raising it asks you to confirm it’s you; lowering or clearing it doesn’t.
      </p>
      {q.error && !q.data ? (
        <ErrorBox error={q.error} onRetry={q.reload} what="the dollar budget" />
      ) : !q.data ? (
        <Skeleton lines={2} />
      ) : (
        <>
          <div className="bench-two">
            <label className="field">
              <span>Dollars a night (at most {(q.data.dollars.ceilings.night_cents / 100).toFixed(0)})</span>
              <input inputMode="decimal" value={n} onChange={(e) => setNight(e.target.value)} />
            </label>
            <label className="field">
              <span>Dollars a month (at most {(q.data.dollars.ceilings.month_cents / 100).toFixed(0)})</span>
              <input inputMode="decimal" value={m} onChange={(e) => setMonth(e.target.value)} />
            </label>
          </div>
          <div className="hall-actions">
            <Button variant="secondary" disabled={!valid} busy={busy === 'save'} onClick={() => void save(false)}>
              {b ? 'Save' : 'Set a dollar budget'}
            </Button>
            {b ? (
              <Button variant="ghost" busy={busy === 'clear'} onClick={() => void save(true)}>
                Turn dollars off
              </Button>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
}
