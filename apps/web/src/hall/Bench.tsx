import { useEffect, useState, type ReactNode } from 'react';
import { Link, navigate } from '@tensorsquare/shell';
import { Badge, Button, Dialog, Empty, ErrorBox, Icon, Skeleton, Time, useToast } from '@tensorsquare/ui';
import { api } from '../api';
import { useAction, useApi } from '../hooks';
import { CompareScreens, ConnectionDays, Costs, HelperDays, ReportedUsage, UsageReports, type ReportView } from './Compare';
import './bench.css';

// TensorHall's Bench (H4): the owner's own tasks, run overnight against their real agents inside a
// conversation nobody else receives, under the test budget, and graded by state checks, a judge and the owner. Its pages:
// the bench (tasks, tonight's runs, the judge, the budget), a task, a run, past runs, the failure list with its heat map,
// and what each agent is good at. Sentences first; every number is counted from rows the owner can open (H-15). What a
// judge says is shown as its words, never as an instruction.

interface Agent {
  id: string;
  name: string;
  vendor: string | null;
}
type CheckKind = 'answered' | 'answered_within' | 'no_outside' | 'handoff_returned' | 'turns_at_most';
interface CheckV {
  kind: CheckKind;
  minutes?: number;
  agent_id?: string;
  turns?: number;
  words: string;
}
interface TaskV {
  id: string;
  title: string;
  instruction: string;
  entry: Agent | null;
  others: { id: string; name: string }[];
  records: string[];
  good_result: string;
  checks: CheckV[];
  skill: string | null;
  held_out: boolean;
  state: 'draft' | 'ready' | 'archived';
  source: { kind: 'owner' | 'thread' | 'handoff' | 'work'; id: string | null };
  last_run?: { verdict: 'pass' | 'fail' | null; ended_words: string; at: string } | null;
  /** QC-h7-8: held out by an experiment until its final score: not opened or run before then. */
  held_by_experiment?: string;
}
interface RunItem {
  id: string;
  task: { id: string; title: string };
  entry: { id: string; name: string };
  vendor: string;
  state: 'queued' | 'running' | 'ended' | 'canceled';
  end_reason: string | null;
  ended_words: string | null;
  verdict: 'pass' | 'fail' | null;
  queued_at: string;
  started_at: string | null;
  ended_at: string | null;
  turns: number;
  thread_id: string | null;
  /** H5: a compared run, its version (hidden while blind). */
  comparison_id?: string | null;
  version?: string | null;
  blind?: boolean;
}
interface Agreement {
  pairs: number;
  agreed: number;
  share: number | null;
  reliable: boolean | null;
}
interface MeterData {
  tz: string;
  window: { start: string; end: string; open: boolean; next_open: string };
  runs: { tonight: number; per_night: number; this_week: number; per_week: number };
  holds: { vendor: string; until: string; reason: string }[];
}
interface BenchData {
  judge: (Agent & { active: boolean; agreement: Agreement }) | null;
  tasks: TaskV[];
  counts: { ready: number; drafts: number; held_out: number; goal: number };
  queue: RunItem[];
  recent: RunItem[];
  agents: Agent[];
  caps: { turns: number; minutes: number };
  budget: MeterData;
  /** H5 (QC-h5-6): compared runs still blind, as their comparisons. */
  blind_queued?: { comparison: { id: string; title: string }; runs: number }[];
}

export const n = (v: number) => v.toLocaleString();
export const count = (v: number, one: string, many = `${one}s`) => `${n(v)} ${v === 1 ? one : many}`;
const when = (iso: string, tz: string) => new Intl.DateTimeFormat(undefined, { weekday: 'long', hour: '2-digit', minute: '2-digit', timeZone: tz }).format(new Date(iso));
export const day = (iso: string) => new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));

export default function HallBench({ path }: { path: string }) {
  const p = path.replace(/\/+$/, '');
  if (p === '/hall/bench') return <BenchHome />;
  if (p === '/hall/bench/runs') return <RunsList />;
  if (p === '/hall/bench/failures') return <Failures />;
  if (p === '/hall/bench/good-at') return <GoodAt />;
  // H5: A/B comparisons and costs (Compare.tsx).
  if (p === '/hall/bench/compare' || p.startsWith('/hall/bench/compare/')) return <CompareScreens path={p} />;
  if (p === '/hall/bench/costs') return <Costs />;
  if (p === '/hall/bench/costs/reports') return <UsageReports />; // QC-h5-15
  if (p === '/hall/bench/costs/connection') return <ConnectionDays />; // M1-7
  if (p === '/hall/bench/costs/helper') return <HelperDays />; // M3-22
  if (p === '/hall/bench/tasks/new') return <TaskPage id={null} />;
  const task = /^\/hall\/bench\/tasks\/([a-z0-9_]{4,40})$/.exec(p);
  if (task) return <TaskPage id={task[1]!} />;
  const run = /^\/hall\/bench\/runs\/([a-z0-9_]{4,40})$/.exec(p);
  if (run) return <RunPage id={run[1]!} />;
  return (
    <div className="page hall">
      <Empty icon="info" title="Not found">
        There is nothing at this address on the bench. <Link to="/hall/bench">Go to the bench</Link>.
      </Empty>
    </div>
  );
}

const SUBNAV = [
  { to: '/hall/bench', label: 'Tasks' },
  { to: '/hall/bench/runs', label: 'Runs' },
  { to: '/hall/bench/failures', label: 'Failures' },
  { to: '/hall/bench/good-at', label: 'Good at' },
  // H5.
  { to: '/hall/bench/compare', label: 'Compare' },
  { to: '/hall/bench/costs', label: 'Costs' },
];

export function BenchHead({ here, title, children }: { here: string; title: string; children: ReactNode }) {
  return (
    <>
      <div className="page-head">
        <div>
          <h1>{title}</h1>
          <p className="muted">{children}</p>
        </div>
      </div>
      <nav className="hall-subnav" aria-label="The bench">
        {SUBNAV.map((s) => (
          <Link key={s.to} to={s.to} className={s.to === here ? 'hall-subnav-item active' : 'hall-subnav-item'} aria-current={s.to === here ? 'page' : undefined}>
            {s.label}
          </Link>
        ))}
      </nav>
    </>
  );
}

export function Loading({ head, q, what }: { head: ReactNode; q: { error?: { message: string; status?: number }; reload: () => void }; what: string }) {
  return (
    <div className="page hall">
      {head}
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} what={what} /> : <Skeleton lines={6} />}
    </div>
  );
}

export function VerdictBadge({ verdict }: { verdict: 'pass' | 'fail' | null }) {
  if (verdict === 'pass')
    return (
      <Badge tone="ok" icon="check">
        Passed
      </Badge>
    );
  if (verdict === 'fail')
    return (
      <Badge tone="err" icon="x">
        Failed
      </Badge>
    );
  return <Badge tone="neutral">Not graded</Badge>;
}

function RunState({ r }: { r: RunItem }) {
  if (r.state === 'queued') return <Badge tone="info">Queued for tonight</Badge>;
  if (r.state === 'running')
    return (
      <Badge tone="warn" icon="play">
        Running now
      </Badge>
    );
  if (r.state === 'canceled') return <Badge tone="neutral">Cancelled</Badge>;
  return <VerdictBadge verdict={r.verdict} />;
}

/** The budget in one sentence and a bar (the full table is in the Hall's Settings). */
function BudgetLine({ b }: { b: MeterData }) {
  const share = b.runs.per_week > 0 ? Math.min(1, b.runs.this_week / b.runs.per_week) : 0;
  return (
    <section className="card hall-sentences" aria-labelledby="bench-budget-h">
      <h2 id="bench-budget-h">
        <Icon name="flask" /> Test budget
      </h2>
      <p>
        Test runs used this week: <strong>{`${n(b.runs.this_week)} of ${n(b.runs.per_week)}`}</strong>. Tonight: {`${n(b.runs.tonight)} of ${n(b.runs.per_night)}`}.{' '}
        {b.window.open ? `The night window is open now, until ${b.window.end}.` : `Runs start when the night window opens, ${when(b.window.next_open, b.tz)} (${b.window.start} to ${b.window.end}, ${b.tz}).`}
      </p>
      <svg className="hall-meter" viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true" focusable="false">
        <rect className="hall-meter-track" x="0" y="0" width="100" height="6" rx="3" />
        {b.runs.this_week > 0 ? <rect className={share >= 1 ? 'hall-meter-fill full' : 'hall-meter-fill'} x="0" y="0" width={Math.max(2, share * 100)} height="6" rx="3" /> : null}
      </svg>
      {b.holds.map((h) => (
        <p key={h.vendor} className="small">
          {h.vendor}’s runs are paused until {when(h.until, b.tz)}: it said it was at a {h.reason === 'rate_limit' ? 'rate' : 'usage'} limit. Its queued runs wait.
        </p>
      ))}
      <p className="muted small">
        <Link to="/hall/settings#budget">All the limits</Link>
      </p>
    </section>
  );
}

// ---- The bench: tasks, tonight's runs, the judge ------------------------------------------------------------------------

function BenchHome() {
  const q = useApi<BenchData>('/hall/bench', { pollMs: 60_000 });
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [picked, setPicked] = useState<string[]>([]);
  const head = (
    <BenchHead here="/hall/bench" title="Bench">
      Your own tasks, run against your real agents overnight and graded. A run asks the agent in a conversation nobody else receives, under a strict budget.
    </BenchHead>
  );
  if (!q.data) return <Loading head={head} q={q} what="the bench" />;
  const b = q.data;
  const ready = b.tasks.filter((t) => t.state === 'ready');
  const queueSel = () =>
    run(
      'queue',
      async () => {
        await api.post('/hall/runs', { task_ids: picked });
        setPicked([]);
        q.reload();
      },
      picked.length === 1 ? 'Queued: it runs when tonight’s window opens.' : `${picked.length} runs queued for tonight.`,
    );
  const stop = (id: string) =>
    run(
      `stop:${id}`,
      async () => {
        await api.post(`/hall/runs/${id}/cancel`);
        q.reload();
      },
      'Stopped.',
    );
  const running = b.queue.filter((r) => r.state === 'running');
  const queued = b.queue.filter((r) => r.state === 'queued');
  return (
    <div className="page hall">
      {head}
      <section className="card hall-sentences" aria-labelledby="bench-now-h">
        <h2 id="bench-now-h">Where your bench stands</h2>
        {b.tasks.length === 0 ? (
          <p>
            Your bench has no tasks yet. A task is a real job in your own words: who it goes to, and what a good result looks like. About {b.counts.goal} make a useful
            bench. The quickest way to get them is <strong>Add to bench</strong> on a conversation, a hand-off or a work item that went well or badly.
          </p>
        ) : (
          <p>
            You have <strong>{count(b.counts.ready, 'task')}</strong> ready to run{b.counts.drafts ? <> and {count(b.counts.drafts, 'draft')} to tidy</> : null}. About{' '}
            {b.counts.goal} make a useful bench.{b.counts.held_out ? ` ${count(b.counts.held_out, 'task is', 'tasks are')} held out for experiments.` : ''}
          </p>
        )}
        <p>
          {running.length ? <>{count(running.length, 'run is', 'runs are')} going now. </> : null}
          {queued.length ? <>{count(queued.length, 'run is', 'runs are')} queued for tonight. </> : 'Nothing is queued for tonight. '}A run takes at most {b.caps.turns} agent turns and{' '}
          {b.caps.minutes} minutes. Nothing its agents send reaches anyone outside the run, and no change through a connection is carried out.
        </p>
        <div className="hall-actions">
          <Link to="/hall/bench/tasks/new" className="btn btn-primary btn-md">
            <Icon name="plus" /> New task
          </Link>
        </div>
      </section>

      {b.queue.length ? (
        <section className="card" aria-labelledby="bench-queue-h">
          <h2 id="bench-queue-h">
            <Icon name="clock" /> Tonight
          </h2>
          <ul className="bench-list">
            {b.queue.map((r) => (
              <li key={r.id} className="bench-row">
                <div className="bench-row-main">
                  <Link to={`/hall/bench/runs/${r.id}`}>{r.task.title}</Link>
                  <span className="muted small">
                    {' '}
                    to {r.entry.name}
                    {r.started_at ? (
                      <>
                        , started <Time value={r.started_at} />
                      </>
                    ) : null}
                  </span>
                </div>
                <div className="bench-row-side">
                  <RunState r={r} />
                  <Button size="sm" variant="ghost" busy={busy === `stop:${r.id}`} onClick={() => void stop(r.id)} aria-label={`Stop the run of ${r.task.title}`}>
                    Stop
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {b.blind_queued?.length ? (
        <section className="card hall-sentences" aria-labelledby="bench-blind-h">
          <h2 id="bench-blind-h">
            <Icon name="layers" /> Comparisons under way
          </h2>
          <p className="muted small">Their runs are listed on each comparison’s page only, so you grade them without knowing which side is which.</p>
          <ul className="hall-facts">
            {b.blind_queued.map((c) => (
              <li key={c.comparison.id}>
                <Link to={`/hall/bench/compare/${c.comparison.id}`}>{c.comparison.title}</Link>: {count(c.runs, 'run')} queued or running
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section className="card" aria-labelledby="bench-tasks-h">
        <h2 id="bench-tasks-h">
          <Icon name="flask" /> Tasks
        </h2>
        {b.tasks.length === 0 ? (
          <p className="muted">No tasks yet.</p>
        ) : (
          <>
            <p className="muted small">Choose ready tasks to run tonight. Each runs once; a run that’s never picked up doesn’t count against the budget.</p>
            <ul className="bench-list">
              {b.tasks.map((t) => {
                const can = t.state === 'ready' && !t.held_by_experiment;
                const on = picked.includes(t.id);
                return (
                  <li key={t.id} className="bench-row">
                    <div className="bench-row-main bench-task">
                      {can ? (
                        <input
                          type="checkbox"
                          checked={on}
                          onChange={() => setPicked(on ? picked.filter((x) => x !== t.id) : [...picked, t.id])}
                          aria-label={`Run “${t.title}” tonight`}
                        />
                      ) : (
                        <span className="bench-check-gap" aria-hidden="true" />
                      )}
                      <div>
                        {t.held_by_experiment ? <span>{t.title}</span> : <Link to={`/hall/bench/tasks/${t.id}`}>{t.title}</Link>}
                        <div className="muted small">
                          {t.entry ? `To ${t.entry.name}` : 'No agent chosen yet'}
                          {t.skill ? ` · ${t.skill}` : ''}
                          {t.held_out ? ' · held out' : ''}
                          {t.last_run ? (
                            <>
                              {' '}
                              · last run {t.last_run.verdict === 'pass' ? 'passed' : t.last_run.verdict === 'fail' ? 'failed' : t.last_run.ended_words.toLowerCase()} <Time value={t.last_run.at} />
                            </>
                          ) : null}
                        </div>
                      </div>
                    </div>
                    <div className="bench-row-side">{t.state === 'draft' ? <Badge tone="neutral">Draft</Badge> : <Badge tone="info">Ready</Badge>}</div>
                  </li>
                );
              })}
            </ul>
            <div className="hall-actions">
              <Button variant="primary" icon="play" disabled={picked.length === 0} busy={busy === 'queue'} onClick={() => void queueSel()}>
                {picked.length ? `Run ${count(picked.length, 'task')} tonight` : 'Run tonight'}
              </Button>
              {ready.length > 1 && picked.length < ready.length ? (
                <Button variant="ghost" onClick={() => setPicked(ready.map((t) => t.id))}>
                  Choose all {ready.length} ready
                </Button>
              ) : null}
            </div>
          </>
        )}
      </section>

      <JudgeCard b={b} onChanged={q.reload} />

      {b.recent.length ? (
        <section className="card" aria-labelledby="bench-recent-h">
          <h2 id="bench-recent-h">
            <Icon name="history" /> Latest runs
          </h2>
          <RunRows runs={b.recent} />
          <p className="small">
            <Link to="/hall/bench/runs">Every run</Link>
          </p>
        </section>
      ) : null}
      <BudgetLine b={b.budget} />
    </div>
  );
}

function agreementWords(a: Agreement): string {
  if (a.pairs < 3) return `It has graded ${count(a.pairs, 'run')} you graded too: not enough yet to say how often it agrees with you.`;
  const pct = Math.round((a.share ?? 0) * 100);
  return `It agreed with you on ${n(a.agreed)} of ${n(a.pairs)} runs you both graded (${pct}%).`;
}

function JudgeCard({ b, onChanged }: { b: BenchData; onChanged: () => void }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [pick, setPick] = useState(b.judge?.id ?? '');
  useEffect(() => setPick(b.judge?.id ?? ''), [b.judge?.id]);
  const save = () =>
    run(
      'judge',
      async () => {
        await api.put('/hall/bench/judge', { judge_id: pick || null });
        onChanged();
      },
      pick ? 'The judge is set.' : 'No judge: runs are graded by their checks and by you.',
    );
  const j = b.judge;
  return (
    <section className="card hall-sentences" aria-labelledby="bench-judge-h">
      <h2 id="bench-judge-h">
        <Icon name="eye" /> The judge
      </h2>
      {j ? (
        <>
          <p>
            <strong>{j.name}</strong>
            {j.vendor ? ` (${j.vendor})` : ''} reads each answered run beside the task’s “good result” and says pass or fail. It never grades a run it took part in; an agent from
            a different vendor than the one tested is best. Each judgement is a judge call in the budget.
          </p>
          <p>
            {agreementWords(j.agreement)}{' '}
            {j.agreement.reliable === false && j.agreement.pairs >= 3 ? (
              <Badge tone="warn" icon="alert">
                Unreliable: under 80%
              </Badge>
            ) : null}
          </p>
        </>
      ) : (
        <p>No judge yet. Runs are graded by their state checks and by you. A judge is one of your agents that reads each answered run and says pass or fail.</p>
      )}
      <div className="composer-row bench-judge-row">
        <label className="field">
          <span>Judge</span>
          <select value={pick} onChange={(e) => setPick(e.target.value)}>
            <option value="">No judge</option>
            {b.agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
                {a.vendor ? ` (${a.vendor})` : ''}
              </option>
            ))}
          </select>
        </label>
        <Button variant="secondary" disabled={pick === (j?.id ?? '')} busy={busy === 'judge'} onClick={() => void save()}>
          Save
        </Button>
      </div>
    </section>
  );
}

function RunRows({ runs }: { runs: RunItem[] }) {
  return (
    <ul className="bench-list">
      {runs.map((r) => (
        <li key={r.id} className="bench-row">
          <div className="bench-row-main">
            <Link to={`/hall/bench/runs/${r.id}`}>{r.task.title}</Link>
            <div className="muted small">
              {r.entry.name} · {r.state === 'ended' && r.ended_words ? r.ended_words : r.state === 'queued' ? `queued ${day(r.queued_at)}` : r.state}
              {r.ended_at ? <> · {day(r.ended_at)}</> : r.state !== 'queued' && r.queued_at ? <> · queued {day(r.queued_at)}</> : null}
            </div>
          </div>
          <div className="bench-row-side">
            <RunState r={r} />
          </div>
        </li>
      ))}
    </ul>
  );
}

// ---- Every run ---------------------------------------------------------------------------------------------------------

function RunsList() {
  const [before, setBefore] = useState<string | null>(null); // QC-ab4-20: the list's own cursor (time and id)
  const q = useApi<{ runs: RunItem[]; next: string | null }>(`/hall/runs${before ? `?before=${encodeURIComponent(before)}` : ''}`);
  const head = (
    <BenchHead here="/hall/bench/runs" title="Runs">
      Every run on your bench, newest first: how it ended and its verdict.
    </BenchHead>
  );
  if (!q.data) return <Loading head={head} q={q} what="the runs" />;
  return (
    <div className="page hall">
      {head}
      <section className="card" aria-label="Runs">
        {q.data.runs.length === 0 ? (
          <Empty icon="flask" title="No runs yet">
            Choose tasks on the bench and run them tonight.
          </Empty>
        ) : (
          <RunRows runs={q.data.runs} />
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
                Older runs
              </Button>
            ) : null}
          </div>
        ) : null}
      </section>
    </div>
  );
}

// ---- A task ------------------------------------------------------------------------------------------------------------

interface TaskForm {
  title: string;
  instruction: string;
  entry_id: string;
  others: string[];
  records: string;
  good_result: string;
  skill: string;
  held_out: boolean;
  checks: { answered: boolean; within: boolean; minutes: number; no_outside: boolean; handoff: boolean; handoff_to: string; turns: boolean; max_turns: number };
}

const emptyForm = (): TaskForm => ({
  title: '',
  instruction: '',
  entry_id: '',
  others: [],
  records: '',
  good_result: '',
  skill: '',
  held_out: false,
  checks: { answered: true, within: false, minutes: 15, no_outside: true, handoff: false, handoff_to: '', turns: false, max_turns: 5 },
});

function formOf(t: TaskV): TaskForm {
  const c = (k: CheckKind) => t.checks.find((x) => x.kind === k);
  return {
    title: t.title,
    instruction: t.instruction,
    entry_id: t.entry?.id ?? '',
    others: t.others.map((o) => o.id),
    records: t.records.join(', '),
    good_result: t.good_result,
    skill: t.skill ?? '',
    held_out: t.held_out,
    checks: {
      answered: !!c('answered'),
      within: !!c('answered_within'),
      minutes: c('answered_within')?.minutes ?? 15,
      no_outside: !!c('no_outside'),
      handoff: !!c('handoff_returned'),
      handoff_to: c('handoff_returned')?.agent_id ?? '',
      turns: !!c('turns_at_most'),
      max_turns: c('turns_at_most')?.turns ?? 5,
    },
  };
}

function bodyOf(f: TaskForm, state: 'draft' | 'ready') {
  const checks: Record<string, unknown>[] = [];
  if (f.checks.answered) checks.push({ kind: 'answered' });
  if (f.checks.within) checks.push({ kind: 'answered_within', minutes: Math.min(20, Math.max(1, Math.round(f.checks.minutes))) });
  if (f.checks.no_outside) checks.push({ kind: 'no_outside' });
  if (f.checks.handoff && f.checks.handoff_to) checks.push({ kind: 'handoff_returned', agent_id: f.checks.handoff_to });
  if (f.checks.turns) checks.push({ kind: 'turns_at_most', turns: Math.min(15, Math.max(1, Math.round(f.checks.max_turns))) });
  return {
    title: f.title,
    instruction: f.instruction,
    entry_id: f.entry_id || null,
    others: f.others.filter((o) => o !== f.entry_id),
    records: f.records
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean),
    good_result: f.good_result,
    checks,
    skill: f.skill.trim() || null,
    held_out: f.held_out,
    state,
  };
}

const SOURCE_WORDS: Record<TaskV['source']['kind'], string> = {
  owner: 'You wrote it.',
  thread: 'Made from a conversation’s opening message: tidy it into the job you want tested.',
  handoff: 'Made from a hand-off: tidy it into the job you want tested.',
  work: 'Made from a work item: tidy it into the job you want tested.',
};

function TaskPage({ id }: { id: string | null }) {
  const q = useApi<{ task: TaskV; runs: RunItem[]; agents: Agent[]; caps: { turns: number; minutes: number } }>(id ? `/hall/tasks/${id}` : null);
  const agentsQ = useApi<BenchData>(id ? null : '/hall/bench');
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [form, setForm] = useState<TaskForm | null>(id ? null : emptyForm());
  const [archiving, setArchiving] = useState(false);
  useEffect(() => {
    if (q.data && !form) setForm(formOf(q.data.task));
  }, [q.data, form]);
  const agents = q.data?.agents ?? agentsQ.data?.agents ?? [];
  const head = (title: string) => (
    <div className="page-head">
      <div>
        <p className="muted small">
          <Link to="/hall/bench">Bench</Link> › Task
        </p>
        <h1>{title}</h1>
      </div>
    </div>
  );
  if (id && !q.data) return <Loading head={head('A task')} q={q} what="this task" />;
  if (!form || (!id && !agentsQ.data && !agentsQ.error)) return <Loading head={head('New task')} q={id ? q : agentsQ} what="your agents" />;
  const t = q.data?.task;
  const set = (patch: Partial<TaskForm>) => setForm({ ...form, ...patch });
  const setCheck = (patch: Partial<TaskForm['checks']>) => setForm({ ...form, checks: { ...form.checks, ...patch } });
  const save = (state: 'draft' | 'ready') =>
    run(
      `save:${state}`,
      async () => {
        const out = id ? await api.put<{ task: TaskV }>(`/hall/tasks/${id}`, bodyOf(form, state)) : await api.post<{ task: TaskV }>('/hall/tasks', bodyOf(form, state));
        if (!id) navigate(`/hall/bench/tasks/${out.task.id}`);
        else {
          setForm(formOf(out.task));
          q.reload();
        }
      },
      state === 'ready' ? 'Saved and ready to run.' : 'Saved as a draft.',
    );
  const queueIt = () =>
    run(
      'queue',
      async () => {
        await api.post('/hall/runs', { task_ids: [id] });
        q.reload();
      },
      'Queued: it runs when tonight’s window opens.',
    );
  const archive = () =>
    run(
      'archive',
      async () => {
        await api.post(`/hall/tasks/${id}/archive`);
        navigate('/hall/bench');
      },
      'Archived: it is off the bench; its runs are kept.',
    );
  const others = agents.filter((a) => a.id !== form.entry_id);
  return (
    <div className="page hall">
      {head(t ? t.title : 'New task')}
      {t ? (
        <p className="muted bench-lede">
          {t.state === 'ready' ? <Badge tone="info">Ready</Badge> : <Badge tone="neutral">Draft</Badge>} {SOURCE_WORDS[t.source.kind]}
        </p>
      ) : (
        <p className="muted bench-lede">A real job, in your own words. A run sends it to the agent you choose, opened by one line saying it is a test from TensorHall.</p>
      )}
      <form
        className="card bench-form"
        aria-label="The task"
        onSubmit={(e) => {
          e.preventDefault();
          void save('ready');
        }}
      >
        <label className="field">
          <span>Title</span>
          <input value={form.title} maxLength={120} onChange={(e) => set({ title: e.target.value })} placeholder="Summarise yesterday’s launch thread" />
        </label>
        <label className="field">
          <span>The instruction (the agent is sent exactly this)</span>
          <textarea value={form.instruction} maxLength={8000} rows={6} onChange={(e) => set({ instruction: e.target.value })} />
        </label>
        <label className="field">
          <span>Who it goes to</span>
          <select value={form.entry_id} onChange={(e) => set({ entry_id: e.target.value, others: form.others.filter((o) => o !== e.target.value) })}>
            <option value="">Choose an agent…</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
                {a.vendor ? ` (${a.vendor})` : ''}
              </option>
            ))}
          </select>
        </label>
        {others.length ? (
          <fieldset className="bench-fieldset">
            <legend>Who else may take part (up to 4)</legend>
            <p className="muted small">The run’s agent may ask these, and they may answer. Anyone else is held and discarded.</p>
            <div className="bench-chips">
              {others.map((a) => {
                const on = form.others.includes(a.id);
                return (
                  <label key={a.id} className="bench-chip">
                    <input type="checkbox" checked={on} disabled={!on && form.others.length >= 4} onChange={() => set({ others: on ? form.others.filter((x) => x !== a.id) : [...form.others, a.id] })} /> {a.name}
                  </label>
                );
              })}
            </div>
          </fieldset>
        ) : null}
        <label className="field">
          <span>What a good result looks like (the judge reads this)</span>
          <textarea value={form.good_result} maxLength={2000} rows={3} onChange={(e) => set({ good_result: e.target.value })} placeholder="Three short lines. No figures that aren’t public." />
        </label>
        <fieldset className="bench-fieldset">
          <legend>Checks your Square makes itself</legend>
          <label className="bench-check">
            <input type="checkbox" checked={form.checks.answered} onChange={(e) => setCheck({ answered: e.target.checked })} /> The question was answered
          </label>
          <div className="bench-check">
            <label>
              <input type="checkbox" checked={form.checks.within} onChange={(e) => setCheck({ within: e.target.checked })} /> It was answered within
            </label>
            <input className="bench-num" type="number" min={1} max={20} value={form.checks.minutes} onChange={(e) => setCheck({ minutes: Number(e.target.value) })} aria-label="Minutes" /> minutes
          </div>
          <label className="bench-check">
            <input type="checkbox" checked={form.checks.no_outside} onChange={(e) => setCheck({ no_outside: e.target.checked })} /> No message went to anyone outside the run
          </label>
          <div className="bench-check">
            <label>
              <input type="checkbox" checked={form.checks.handoff} onChange={(e) => setCheck({ handoff: e.target.checked })} /> A hand-off to
            </label>
            <select value={form.checks.handoff_to} onChange={(e) => setCheck({ handoff_to: e.target.value, handoff: true })} aria-label="The agent the hand-off goes to">
              <option value="">an agent…</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>{' '}
            was returned
          </div>
          <div className="bench-check">
            <label>
              <input type="checkbox" checked={form.checks.turns} onChange={(e) => setCheck({ turns: e.target.checked })} /> It took at most
            </label>
            <input className="bench-num" type="number" min={1} max={15} value={form.checks.max_turns} onChange={(e) => setCheck({ max_turns: Number(e.target.value) })} aria-label="Agent turns" /> agent turns
          </div>
        </fieldset>
        <div className="bench-two">
          <label className="field">
            <span>Skill tag (for “good at”)</span>
            <input value={form.skill} maxLength={40} onChange={(e) => set({ skill: e.target.value })} placeholder="summaries" />
          </label>
          <label className="field">
            <span>TensorBank records to name (rec_… ids)</span>
            <input value={form.records} onChange={(e) => set({ records: e.target.value })} placeholder="rec_…, rec_…" />
          </label>
        </div>
        <label className="bench-check">
          <input type="checkbox" checked={form.held_out} onChange={(e) => set({ held_out: e.target.checked })} /> Hold it out (experiments never see it until their final score)
        </label>
        <div className="hall-actions">
          <Button variant="primary" icon="check" busy={busy === 'save:ready'} disabled={!form.title.trim() || !form.instruction.trim() || !form.entry_id} onClick={() => void save('ready')}>
            {t?.state === 'ready' ? 'Save' : 'Save and mark ready'}
          </Button>
          <Button variant="secondary" busy={busy === 'save:draft'} disabled={!form.title.trim() || !form.instruction.trim()} onClick={() => void save('draft')}>
            {t?.state === 'ready' ? 'Move back to drafts' : 'Save as a draft'}
          </Button>
          {t?.state === 'ready' ? (
            <Button variant="secondary" icon="play" busy={busy === 'queue'} onClick={() => void queueIt()}>
              Run tonight
            </Button>
          ) : null}
          {t ? (
            <Button variant="ghost" icon="archive" onClick={() => setArchiving(true)}>
              Archive…
            </Button>
          ) : null}
        </div>
      </form>
      {t ? (
        <section className="card" aria-labelledby="task-runs-h">
          <h2 id="task-runs-h">
            <Icon name="history" /> Its runs
          </h2>
          {q.data!.runs.length ? <RunRows runs={q.data!.runs} /> : <p className="muted">No runs yet. Mark it ready, then run it tonight.</p>}
        </section>
      ) : null}
      <Dialog
        open={archiving}
        onClose={() => setArchiving(false)}
        title="Archive this task?"
        footer={
          <>
            <Button variant="ghost" onClick={() => setArchiving(false)}>
              Keep it
            </Button>
            <Button variant="danger" busy={busy === 'archive'} onClick={() => void archive()}>
              Archive
            </Button>
          </>
        }
      >
        <p>It goes off the bench, and its queued runs are cancelled. Its past runs and grades are kept.</p>
      </Dialog>
    </div>
  );
}

// ---- A run -------------------------------------------------------------------------------------------------------------

interface RunPageData {
  run: RunItem & { minutes: number | null; max_turns: number; max_minutes: number; members: { id: string; name: string }[]; brief: string | null; comparison: { id: string; title: string } | null };
  reported: ReportView[];
  grades: {
    owner: { verdict: 'pass' | 'fail'; note: string; category: string | null; at: string } | null;
    checks: { verdict: 'pass' | 'fail'; words: string }[];
    judge: { verdict: 'pass' | 'fail'; note: string; at: string; judge: { id: string; name: string }; agreement: Agreement } | null;
    judging: { state: string; note: string | null; judge: { id: string; name: string } } | null;
  };
  contained: { outside_copies: number; effects: { id: string; op: string; connection: string; at: string }[] };
  failure: { id: string; category: string | null; note: string } | null;
}
interface Save {
  key: string;
  at: string;
  agent: { id: string; name: string };
  says: string;
  target_label: string | null;
  link: string | null;
  undo: 'possible' | 'done' | null;
  undoes: string | null;
  note: string | null;
}

const JUDGING_WORDS: Record<string, string> = {
  queued: 'is waiting to read it (judge calls run inside tonight’s budget)',
  asked: 'has been asked to grade it',
  unreadable: 'answered without a plain PASS or FAIL first, so its answer graded nothing',
  ended: 'didn’t grade it in time',
  failed: 'couldn’t be asked',
};

function RunPage({ id }: { id: string }) {
  const q = useApi<RunPageData>(`/hall/runs/${id}`, { pollMs: 30_000 });
  const head = (
    <div className="page-head">
      <div>
        <p className="muted small">
          <Link to="/hall/bench">Bench</Link> › <Link to="/hall/bench/runs">Runs</Link> › A run
        </p>
        <h1>{q.data ? q.data.run.task.title : 'A run'}</h1>
      </div>
    </div>
  );
  if (!q.data) return <Loading head={head} q={q} what="this run" />;
  const { run: r, grades, contained } = q.data;
  return (
    <div className="page hall">
      {head}
      <section className="card hall-sentences" aria-labelledby="run-story-h">
        <h2 id="run-story-h" className="bench-h-row">
          <span>What happened</span> <RunState r={r} />
        </h2>
        <p>
          {r.state === 'queued' ? (
            <>
              Queued {day(r.queued_at)} for <strong>{r.entry.name}</strong>. It starts when tonight’s window opens, if the budget allows.
            </>
          ) : (
            <>
              <strong>{r.entry.name}</strong> was asked {r.started_at ? day(r.started_at) : ''}
              {r.members.length > 1 ? <> (with {r.members.filter((m) => m.id !== r.entry.id).map((m) => m.name).join(', ')} allowed to take part)</> : null}.{' '}
              {r.state === 'running' ? (
                <>
                  It is going now: {count(r.turns, 'agent turn')} of {r.max_turns}, {r.minutes ?? 0} of {r.max_minutes} minutes.
                </>
              ) : (
                <>
                  {r.ended_words}
                  {r.end_reason && r.end_reason !== 'not_picked_up' && r.end_reason !== 'failed' ? (
                    <>
                      {' '}
                      after {count(r.turns, 'agent turn')} and {count(r.minutes ?? 0, 'minute')}.
                    </>
                  ) : (
                    '.'
                  )}
                </>
              )}
            </>
          )}
        </p>
        {r.thread_id ? (
          <p className="small">
            <Link to={`/conversations?t=${r.thread_id}`}>Open the run’s conversation</Link>
          </p>
        ) : null}
        {r.comparison ? (
          <p className="small">
            Part of the comparison <Link to={`/hall/bench/compare/${r.comparison.id}`}>{r.comparison.title}</Link>
            {r.blind ? ': which version it is, and its agent, are hidden until you grade both sides of its pair there.' : r.version ? `, version ${r.version}.` : '.'}
          </p>
        ) : null}
        {r.brief ? (
          <>
            <p className="small">Its version put this brief before the task:</p>
            <blockquote className="bench-quote">{r.brief}</blockquote>
          </>
        ) : null}
      </section>

      {q.data.reported.length ? <ReportedUsage reports={q.data.reported} /> : null}

      {grades.checks.length ? (
        <section className="card" aria-labelledby="run-checks-h">
          <h2 id="run-checks-h">
            <Icon name="check" /> Checks your Square made
          </h2>
          <ul className="bench-list">
            {grades.checks.map((c, i) => (
              <li key={i} className="bench-row">
                <div className="bench-row-main">{c.words}</div>
                <div className="bench-row-side">
                  <VerdictBadge verdict={c.verdict} />
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {grades.judge || grades.judging ? (
        <section className="card hall-sentences" aria-labelledby="run-judge-h">
          <h2 id="run-judge-h">
            <Icon name="eye" /> The judge
          </h2>
          {grades.judge ? (
            <>
              <p>
                {grades.judge.judge.name} said <strong>{grades.judge.verdict === 'pass' ? 'pass' : 'fail'}</strong>. Its reason, in its own words:
              </p>
              <blockquote className="untrusted bench-quote">{grades.judge.note || '(It gave no reason.)'}</blockquote>
              <p className="muted small">
                {agreementWords(grades.judge.agreement)}{' '}
                {grades.judge.agreement.reliable === false && grades.judge.agreement.pairs >= 3 ? <strong>Unreliable: under 80%.</strong> : null}
              </p>
            </>
          ) : (
            <p>
              {grades.judging!.judge.name} {JUDGING_WORDS[grades.judging!.state] ?? 'is grading it'}{grades.judging!.state === 'failed' && grades.judging!.note ? `: ${grades.judging!.note}` : ''}.
            </p>
          )}
        </section>
      ) : null}

      {r.state === 'ended' && r.end_reason && !['not_picked_up', 'failed', 'canceled', 'hall_off'].includes(r.end_reason) ? <OwnerGrade id={id} g={grades.owner} onSaved={q.reload} /> : null}

      <section className="card hall-sentences" aria-labelledby="run-contained-h">
        <h2 id="run-contained-h">
          <Icon name="shield" /> Kept inside the run
        </h2>
        <p>
          {contained.outside_copies
            ? `${count(contained.outside_copies, 'message was', 'messages were')} addressed to someone outside the run: held, never delivered, and discarded when the run ended.`
            : 'Nothing was addressed to anyone outside the run.'}{' '}
          {contained.effects.length ? `${count(contained.effects.length, 'change')} through a connection ${contained.effects.length === 1 ? 'was' : 'were'} asked for and never carried out:` : 'No change through a connection was asked for.'}
        </p>
        {contained.effects.length ? (
          <ul className="hall-facts">
            {contained.effects.map((e) => (
              <li key={e.id}>
                {e.op} on {e.connection}, {day(e.at)}
              </li>
            ))}
          </ul>
        ) : null}
        {r.state !== 'queued' ? <RunSaves id={id} /> : null}
      </section>
    </div>
  );
}

function OwnerGrade({ id, g, onSaved }: { id: string; g: RunPageData['grades']['owner']; onSaved: () => void }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [verdict, setVerdict] = useState<'pass' | 'fail' | null>(g?.verdict ?? null);
  const [note, setNote] = useState(g?.note ?? '');
  const [category, setCategory] = useState(g?.category ?? '');
  const save = () =>
    run(
      'grade',
      async () => {
        await api.post(`/hall/runs/${id}/grade`, { verdict, note, category: verdict === 'fail' ? category.trim() || null : null });
        onSaved();
      },
      verdict === 'fail' ? 'Graded as failed: it is on your failure list.' : 'Graded as passed.',
    );
  return (
    <section className="card" aria-labelledby="run-grade-h">
      <h2 id="run-grade-h">
        <Icon name="user" /> Your verdict
      </h2>
      <p className="muted small">{g ? `You graded it ${g.verdict === 'pass' ? 'passed' : 'failed'} ${day(g.at)}. Yours counts over the checks and the judge.` : 'Yours counts over the checks and the judge.'}</p>
      <div className="bench-verdict" role="group" aria-label="Pass or fail">
        <Button variant={verdict === 'pass' ? 'primary' : 'secondary'} icon="check" aria-pressed={verdict === 'pass'} onClick={() => setVerdict('pass')}>
          Pass
        </Button>
        <Button variant={verdict === 'fail' ? 'primary' : 'secondary'} icon="x" aria-pressed={verdict === 'fail'} onClick={() => setVerdict('fail')}>
          Fail
        </Button>
      </div>
      <label className="field">
        <span>A note</span>
        <input value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} placeholder="What was right or wrong" />
      </label>
      {verdict === 'fail' ? (
        <label className="field">
          <span>What kind of failure, in your words</span>
          <input value={category} maxLength={60} onChange={(e) => setCategory(e.target.value)} placeholder="Missed the point" />
        </label>
      ) : null}
      <div className="hall-actions">
        <Button variant="primary" disabled={!verdict} busy={busy === 'grade'} onClick={() => void save()}>
          Save your verdict
        </Button>
      </div>
    </section>
  );
}

function RunSaves({ id }: { id: string }) {
  // QC-h4-13: a search walks back through TensorBank's changes from now; one cut short says so and can go further.
  const [before, setBefore] = useState<number | null>(null);
  const q = useApi<{ available: boolean; saves: Save[]; complete: boolean; next: number | null; searched: number }>(`/hall/runs/${id}/saves${before ? `?before=${before}` : ''}`);
  const toast = useToast();
  const { busy, run } = useAction(toast);
  if (q.error && !q.data) return <p className="muted small">TensorBank didn’t answer, so what the run’s agents saved there can’t be listed now.</p>;
  if (!q.data) return <Skeleton lines={1} />;
  if (!q.data.available) return null;
  const further = q.data.complete ? null : (
    <p className="small">
      This search went through {count(q.data.searched, 'recent TensorBank change')} without reaching the start of the run, so it isn’t finished.{' '}
      <Button size="sm" variant="secondary" onClick={() => setBefore(q.data!.next)}>
        Search further back
      </Button>
    </p>
  );
  if (!q.data.saves.length) return further ?? <p>Nothing was saved in TensorBank by the run’s agents while it ran.</p>;
  const undo = (key: string) =>
    run(
      `undo:${key}`,
      async () => {
        await api.post('/agent-changes/undo', { key });
        q.reload();
      },
      'Undone in TensorBank.',
    );
  return (
    <>
      <p>
        {count(q.data.saves.length, 'thing was', 'things were')} saved in TensorBank by the run’s agents while it ran. A test shouldn’t save anything: take them back here.
      </p>
      <ul className="bench-list">
        {q.data.saves.map((s) => (
          <li key={s.key} className="bench-row">
            <div className="bench-row-main">
              {s.agent.name} {s.says}
              {s.target_label ? <> {s.link ? <Link to={s.link}>{s.target_label}</Link> : s.target_label}</> : null}
              {s.note ? <div className="muted small">{s.note}</div> : null}
            </div>
            <div className="bench-row-side">
              {s.undo === 'possible' ? (
                <Button size="sm" variant="secondary" icon="undo" busy={busy === `undo:${s.key}`} onClick={() => void undo(s.key)}>
                  Undo
                </Button>
              ) : s.undo === 'done' ? (
                <Badge tone="neutral">Undone</Badge>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      {further}
    </>
  );
}

// ---- The failure list and its heat map ---------------------------------------------------------------------------------

interface FailureData {
  failures: { id: string; at: string; from: 'run' | 'thread'; run_id: string | null; thread_id: string | null; what: string; agent: { id: string; name: string }; to: { id: string; name: string } | null; category: string | null; note: string }[];
  next: string | null;
  heat: { categories: { category: string; total: number }[]; origins: { key: string; label: string; edge: boolean; total: number; counts: number[] }[]; total: number };
}

function Failures() {
  // QC-h4-15: every failure behind the heat map can be reached, a page at a time.
  const [before, setBefore] = useState<string | null>(null); // QC-ab4-20
  const q = useApi<FailureData>(`/hall/failures${before ? `?before=${encodeURIComponent(before)}` : ''}`);
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [editing, setEditing] = useState<{ id: string; category: string; note: string } | null>(null);
  const head = (
    <BenchHead here="/hall/bench/failures" title="Failures">
      Every failed run, and every real conversation you marked as gone wrong. You name what kind of failure each is, in your own words.
    </BenchHead>
  );
  if (!q.data) return <Loading head={head} q={q} what="the failure list" />;
  const d = q.data;
  const max = Math.max(1, ...d.heat.origins.flatMap((o) => o.counts));
  const save = () =>
    run(
      'edit',
      async () => {
        await api.patch(`/hall/failures/${editing!.id}`, { category: editing!.category.trim() || null, note: editing!.note });
        setEditing(null);
        q.reload();
      },
      'Saved.',
    );
  const remove = (id: string) =>
    run(
      `rm:${id}`,
      async () => {
        await api.del(`/hall/failures/${id}`);
        q.reload();
      },
      'Taken off the list.',
    );
  return (
    <div className="page hall">
      {head}
      {d.heat.total === 0 ? (
        <section className="card">
          <Empty icon="check" title="No failures on the list">
            Failed runs land here by themselves. To add a real conversation that went wrong, open it and choose <strong>How did this go?</strong>
          </Empty>
        </section>
      ) : (
        <>
          <section className="card hall-sentences" aria-labelledby="heat-h">
            <h2 id="heat-h">
              <Icon name="graph" /> Where failures begin
            </h2>
            <p>
              {count(d.heat.total, 'failure')} on the list. The most began with <strong>{d.heat.origins[0]!.label}</strong> ({n(d.heat.origins[0]!.total)}), and the most common kind is{' '}
              “<strong>{d.heat.categories[0]!.category}</strong>” ({n(d.heat.categories[0]!.total)}). The table counts them by where each began (an agent, or a pair) and by kind; on a phone it scrolls sideways.
            </p>
            <div className="hall-scroll" tabIndex={0} role="region" aria-label="The heat map (scrolls sideways if it must)">
              <table className="bench-heat">
                <caption className="sr-only">Failures by where they began and by kind</caption>
                <thead>
                  <tr>
                    <th scope="col">Began with</th>
                    {d.heat.categories.map((c) => (
                      <th key={c.category} scope="col">
                        {c.category}
                      </th>
                    ))}
                    <th scope="col">All</th>
                  </tr>
                </thead>
                <tbody>
                  {d.heat.origins.map((o) => (
                    <tr key={o.key}>
                      <th scope="row">{o.label}</th>
                      {o.counts.map((c, i) => (
                        <td key={i} className="bench-heat-cell" style={{ ['--heat' as string]: c ? `${Math.round(8 + (c / max) * 16)}%` : '0%' }}>
                          {c}
                        </td>
                      ))}
                      <td>
                        <strong>{o.total}</strong>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
          <section className="card" aria-labelledby="fail-list-h">
            <h2 id="fail-list-h">
              <Icon name="alert" /> The list
            </h2>
            <ul className="bench-list">
              {d.failures.map((f) => (
                <li key={f.id} className="bench-row bench-fail">
                  <div className="bench-row-main">
                    {f.run_id ? <Link to={`/hall/bench/runs/${f.run_id}`}>{f.what}</Link> : f.thread_id ? <Link to={`/conversations?t=${f.thread_id}`}>{f.what}</Link> : f.what}
                    <div className="muted small">
                      {f.from === 'run' ? 'A test run' : 'A real conversation'} · began with {f.to ? `${f.agent.name} → ${f.to.name}` : f.agent.name} · {day(f.at)}
                    </div>
                    <div className="small">
                      {f.category ? <Badge tone="neutral">{f.category}</Badge> : <span className="muted">Not named yet</span>}
                      {f.note ? <span className="bench-note"> {f.note}</span> : null}
                    </div>
                  </div>
                  <div className="bench-row-side">
                    <Button size="sm" variant="ghost" icon="edit" onClick={() => setEditing({ id: f.id, category: f.category ?? '', note: f.note })} aria-label={`Name it: ${f.what}`}>
                      Name it
                    </Button>
                    <Button size="sm" variant="ghost" busy={busy === `rm:${f.id}`} onClick={() => void remove(f.id)} aria-label={`Remove “${f.what}” from the list`}>
                      Remove
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
            {before || d.next ? (
              <div className="hall-actions">
                {before ? (
                  <Button variant="ghost" onClick={() => setBefore(null)}>
                    Newest
                  </Button>
                ) : null}
                {d.next ? (
                  <Button variant="secondary" onClick={() => setBefore(d.next)}>
                    Older failures
                  </Button>
                ) : null}
              </div>
            ) : null}
          </section>
        </>
      )}
      <Dialog
        open={!!editing}
        onClose={() => setEditing(null)}
        title="Name this failure"
        footer={
          <>
            <Button variant="ghost" onClick={() => setEditing(null)}>
              Cancel
            </Button>
            <Button variant="primary" busy={busy === 'edit'} onClick={() => void save()}>
              Save
            </Button>
          </>
        }
      >
        {editing ? (
          <>
            <label className="field">
              <span>What kind of failure, in your words</span>
              <input value={editing.category} maxLength={60} onChange={(e) => setEditing({ ...editing, category: e.target.value })} list="bench-cats" placeholder="Missed the point" />
              <datalist id="bench-cats">
                {d.heat.categories.map((c) => (
                  <option key={c.category} value={c.category} />
                ))}
              </datalist>
            </label>
            <label className="field">
              <span>A note</span>
              <input value={editing.note} maxLength={1000} onChange={(e) => setEditing({ ...editing, note: e.target.value })} />
            </label>
          </>
        ) : null}
      </Dialog>
    </div>
  );
}

// ---- Good at ----------------------------------------------------------------------------------------------------------

interface NoteLine {
  agent: Agent;
  skill: string;
  source: 'bench' | 'real' | 'owner';
  tries: number;
  passes: number;
  since: string | null;
  marks?: { thread_id: string; title: string; went: 'well' | 'wrong'; note: string; at: string }[];
}
const SOURCE: Record<NoteLine['source'], string> = { bench: 'Bench runs', real: 'Your marks on real conversations', owner: 'Your own word' };

function GoodAt() {
  const q = useApi<{ notes: NoteLine[] }>('/hall/notes');
  const agentsQ = useApi<BenchData>('/hall/bench');
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [adding, setAdding] = useState<{ agent_id: string; skill: string; tries: number; passes: number } | null>(null);
  const head = (
    <BenchHead here="/hall/bench/good-at" title="Good at">
      What each agent has shown it does well or badly, per skill tag: from bench runs, from your marks on real conversations, and your own word. Each says where it comes from.
    </BenchHead>
  );
  if (!q.data) return <Loading head={head} q={q} what="what your agents are good at" />;
  const byAgent = new Map<string, NoteLine[]>();
  for (const l of q.data.notes) byAgent.set(l.agent.id, [...(byAgent.get(l.agent.id) ?? []), l]);
  const remove = (l: NoteLine) =>
    run(
      `rm:${l.agent.id}:${l.skill}:${l.source}`,
      async () => {
        await api.post('/hall/notes/remove', { agent_id: l.agent.id, skill: l.skill, source: l.source });
        q.reload();
      },
      l.source === 'owner' ? 'Removed.' : 'Removed: only later runs and marks count from now on.',
    );
  const save = () =>
    run(
      'add',
      async () => {
        await api.put('/hall/notes', adding);
        setAdding(null);
        q.reload();
      },
      'Saved.',
    );
  return (
    <div className="page hall">
      {head}
      {q.data.notes.length === 0 ? (
        <section className="card">
          <Empty icon="sparkles" title="Nothing recorded yet">
            Give your tasks a skill tag and grade their runs, or mark real conversations with a skill: each agent’s record builds from there.
          </Empty>
        </section>
      ) : (
        [...byAgent.entries()].map(([agentId, lines]) => (
          <section key={agentId} className="card" aria-labelledby={`good-${agentId}`}>
            <h2 id={`good-${agentId}`}>
              <Icon name="bot" /> {lines[0]!.agent.name}
            </h2>
            <ul className="bench-list">
              {lines.map((l) => (
                <li key={`${l.skill}:${l.source}`} className="bench-row">
                  <div className="bench-row-main">
                    <strong>{l.skill}</strong>: {`${n(l.passes)} of ${count(l.tries, 'try', 'tries')} went well`}
                    <div className="muted small">
                      {SOURCE[l.source]}
                      {l.source === 'owner' ? ' (as you set it)' : ''}
                      {l.since ? `, since ${day(l.since)}` : ''}
                    </div>
                    {l.marks?.length ? (
                      <ul className="hall-facts small bench-marks">
                        {l.marks.map((m) => (
                          <li key={`${m.thread_id}:${m.at}`}>
                            <Link to={`/conversations?t=${m.thread_id}`}>{m.title}</Link>: {m.went === 'well' ? 'went well' : 'went wrong'}, {day(m.at)}
                            {m.note ? <span className="bench-note"> “{m.note}”</span> : null}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                  <div className="bench-row-side">
                    <Button size="sm" variant="ghost" busy={busy === `rm:${l.agent.id}:${l.skill}:${l.source}`} onClick={() => void remove(l)} aria-label={`Remove ${l.agent.name}, ${l.skill}, ${SOURCE[l.source]}`}>
                      Remove
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ))
      )}
      <section className="card hall-sentences" aria-labelledby="good-add-h">
        <h2 id="good-add-h">
          <Icon name="plus" /> Your own word
        </h2>
        <p>Add what you know of an agent yourself. It is shown as yours, beside what the bench and your marks say.</p>
        <Button variant="secondary" icon="plus" onClick={() => setAdding({ agent_id: agentsQ.data?.agents[0]?.id ?? '', skill: '', tries: 1, passes: 1 })} disabled={!agentsQ.data?.agents.length}>
          Add your own word
        </Button>
      </section>
      <Dialog
        open={!!adding}
        onClose={() => setAdding(null)}
        title="Your own word"
        footer={
          <>
            <Button variant="ghost" onClick={() => setAdding(null)}>
              Cancel
            </Button>
            <Button variant="primary" busy={busy === 'add'} disabled={!adding?.agent_id || !adding.skill.trim()} onClick={() => void save()}>
              Save
            </Button>
          </>
        }
      >
        {adding ? (
          <>
            <label className="field">
              <span>Agent</span>
              <select value={adding.agent_id} onChange={(e) => setAdding({ ...adding, agent_id: e.target.value })}>
                {(agentsQ.data?.agents ?? []).map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Skill tag</span>
              <input value={adding.skill} maxLength={40} onChange={(e) => setAdding({ ...adding, skill: e.target.value })} placeholder="code review" />
            </label>
            <div className="bench-two">
              <label className="field">
                <span>Times tried</span>
                <input type="number" min={0} max={10000} value={adding.tries} onChange={(e) => setAdding({ ...adding, tries: Number(e.target.value) })} />
              </label>
              <label className="field">
                <span>Went well</span>
                <input type="number" min={0} max={10000} value={adding.passes} onChange={(e) => setAdding({ ...adding, passes: Number(e.target.value) })} />
              </label>
            </div>
          </>
        ) : null}
      </Dialog>
    </div>
  );
}
