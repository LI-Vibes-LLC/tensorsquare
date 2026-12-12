// Model Lab (server lab.ts): how fast, how costly and how good each model is at TensorBank's AI work. Metrics: every
// accepted result's time, size and (where TensorBank sees them) tokens, by task, model and effort. Trials: recent
// finished work done again by another model and compared blind with the result in use.
import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { Markdown } from '../components/Markdown';
import { Badge, Button, Empty, ErrorBox, Skeleton, Tabs, Time, useToast } from '../components/ui';
import { useApi } from '../hooks';
import { navigate, useLocation, withQuery } from '../router';
import './evals.css';

interface Group {
  task: string;
  model: string;
  effort: string | null;
  connections: string[];
  results: number;
  timed: number;
  seconds_median: number | null;
  seconds_p90: number | null;
  seconds_per_10k_chars: number | null;
  input_chars_median: number | null;
  output_chars_median: number | null;
  rejections_per_result: number;
  tokens: { results: number; source: 'exact' | 'run-share' | 'mixed'; input_avg: number | null; cached_avg: number | null; output_avg: number | null; cost_avg_usd: number | null; cost_results: number; partial: boolean } | null;
}

interface Metrics {
  days: number;
  results: number;
  capped: boolean;
  groups: Group[];
  runs: { connection: string; agent: string; started_at: string; ended_at: string; input_tokens: number; cached_tokens: number; output_tokens: number; cost_usd: number | null; results: number; partial: boolean }[];
}

interface Trial {
  id: string;
  task: string;
  via: 'openrouter' | 'worker';
  model: string | null;
  effort: string | null;
  worker: string;
  label: string | null;
  playbook_version: number;
  status: 'running' | 'done' | 'cancelled';
  last_error: string | null;
  created_at: string;
  finished_at: string | null;
  items: number;
  done: number;
  picks: { challenger: number; baseline: number; same: number };
  running_now: boolean;
}

interface Trials {
  tasks: string[];
  workers: { id: string; name: string; kind: string }[];
  openrouter: { has_key: boolean; default_model: string; monthly_cap_usd: number; spent_usd: number; no_data_retention: boolean };
  efforts: string[];
  limits: { size_max: number; size_default: number };
  trials: Trial[];
}

interface SideMetrics {
  model: string | null;
  effort: string | null;
  seconds: number | null;
  output_chars: number | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  cost_usd: number | null;
  token_source?: 'exact' | 'run-share' | 'mixed' | null;
  token_partial?: boolean;
  playbook_version: number | null;
}

interface Summary {
  seconds_median: number | null;
  timed: number;
  output_chars_median: number | null;
  prompt_tokens_median: number | null;
  completion_tokens_median: number | null;
  cost_usd_total: number | null;
  models: string[];
  partial?: boolean;
  costed?: number;
}

type Content = { title: string; summary_md: string } | null;

interface TrialView {
  trial: Trial;
  compared: number;
  unjudged: number;
  in_use: Summary | null;
  challenger: Summary | null;
  picks: { challenger: number; baseline: number; same: number };
  running_now: boolean;
  items: {
    n: number;
    source_work_id: string;
    status: 'pending' | 'done' | 'withdrawn';
    a: Content;
    b: Content;
    pick: 'A' | 'B' | 'same' | null;
    note: string | null;
    revealed: { a: 'baseline' | 'challenger'; b: 'baseline' | 'challenger'; a_metrics: SideMetrics | null; b_metrics: SideMetrics | null; other_fields: Record<string, unknown> | null } | null;
  }[];
}

const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));
const num = (n: number | null | undefined, unit = '') => (n === null || n === undefined ? '—' : `${n.toLocaleString()}${unit}`);
const usd = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `$${n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`);
const secs = (n: number | null | undefined) => (n === null || n === undefined ? '—' : n < 90 ? `${n.toFixed(n < 10 ? 1 : 0)} s` : `${(n / 60).toFixed(1)} min`);

type Part = 'metrics' | 'trials';

export function ModelLab() {
  const loc = useLocation();
  const trialId = loc.query.get('trial');
  const part: Part = loc.query.get('lab') === 'trials' || trialId ? 'trials' : 'metrics';
  return (
    <div className="evals">
      <p className="muted small">
        How fast, how costly and how good each model is at TensorBank's AI work. Results come from the work done in use; a trial has another model redo recent finished work so you can
        compare the two blind.
      </p>
      <Tabs
        label="Model Lab"
        value={part}
        onChange={(p) => navigate(withQuery(loc, { lab: p, trial: null }), { replace: true })}
        tabs={[
          { id: 'metrics', label: 'Results' },
          { id: 'trials', label: 'Trials' },
        ]}
      />
      {part === 'metrics' ? <MetricsPanel /> : trialId ? <TrialPanel id={trialId} onBack={() => navigate(withQuery(loc, { trial: null, lab: 'trials' }), { replace: true })} /> : <TrialsPanel onOpen={(id) => navigate(withQuery(loc, { trial: id, lab: 'trials' }))} />}
    </div>
  );
}

function MetricsPanel() {
  const [days, setDays] = useState(30);
  const q = useApi<Metrics>(`/lab/metrics?days=${days}`);
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  const d = q.data;
  return (
    <section className="card">
      <div className="card-head">
        <h2>Results by task, model and effort</h2>
        <label className="row-gap small">
          Last
          <select value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Period">
            {[7, 30, 90, 365].map((n) => (
              <option key={n} value={n}>
                {n} days
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="muted small">
        Time is from the moment the worker was handed an item to its accepted result. Tokens are exact for OpenRouter; for Claude Code and Codex workers on a PC or server they
        are each run's total shared among the results it submitted (≈). ChatGPT reports no tokens. The effort shows when the worker reported it.
      </p>
      {!d ? (
        <Skeleton lines={5} />
      ) : d.groups.length === 0 ? (
        <Empty icon="info" title="No results in this period">
          Results are measured from now on: each accepted result adds a row here.
        </Empty>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Task</th>
                <th>Model</th>
                <th>Effort</th>
                <th>Results</th>
                <th title="Median, and 90th percentile">Time</th>
                <th title="Median seconds per 10,000 characters given">Per 10k chars</th>
                <th title="Median characters given, and written">Chars in / out</th>
                <th title="Rejected submissions per accepted result">Rejections</th>
                <th title="Average per result: input (cached), output">Tokens</th>
                <th>Cost / result</th>
              </tr>
            </thead>
            <tbody>
              {d.groups.map((g) => (
                <tr key={`${g.task}|${g.model}|${g.effort ?? ''}`}>
                  <td>
                    <code>{g.task}</code>
                  </td>
                  <td title={g.connections.join(', ')}>{g.model}</td>
                  <td>{g.effort ?? <span className="muted">—</span>}</td>
                  <td>{g.results}</td>
                  <td>
                    {secs(g.seconds_median)} <span className="muted small">p90 {secs(g.seconds_p90)}</span>
                  </td>
                  <td>{secs(g.seconds_per_10k_chars)}</td>
                  <td className="small">
                    {num(g.input_chars_median)} / {num(g.output_chars_median)}
                  </td>
                  <td>{g.rejections_per_result}</td>
                  <td className="small">
                    {g.tokens ? (
                      <>
                        {g.tokens.partial ? '≥ ' : g.tokens.source !== 'exact' ? '≈ ' : ''}
                        {num(g.tokens.input_avg)} ({num(g.tokens.cached_avg)}) / {num(g.tokens.output_avg)}
                        <span className="muted"> · {g.tokens.results} of {g.results}</span>
                      </>
                    ) : (
                      <span className="muted">not reported</span>
                    )}
                  </td>
                  <td>
                    {g.tokens?.partial && g.tokens.cost_avg_usd !== null ? '≥ ' : ''}
                    {usd(g.tokens?.cost_avg_usd)}
                    {g.tokens?.cost_avg_usd !== null && g.tokens?.cost_avg_usd !== undefined ? <span className="muted small"> · {g.tokens.cost_results} of {g.results}</span> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {d?.capped ? <p className="muted small">Only the most recent results are counted; choose a shorter period for all of them.</p> : null}
      {d && d.runs.length ? (
        <>
          <h3 className="small muted" style={{ marginTop: 18 }}>
            Runs reported by PC and server workers
          </h3>
          <table className="table small">
            <thead>
              <tr>
                <th>Ended</th>
                <th>Connection</th>
                <th>Agent</th>
                <th>Results</th>
                <th>Input (cached)</th>
                <th>Output</th>
                <th>Cost</th>
              </tr>
            </thead>
            <tbody>
              {d.runs.map((u) => (
                <tr key={`${u.connection}|${u.ended_at}`}>
                  <td>
                    <Time value={u.ended_at} />
                  </td>
                  <td>{u.connection}</td>
                  <td>
                    {u.agent}
                    {u.partial ? <span className="muted small"> (stopped at its time limit)</span> : null}
                  </td>
                  <td>{u.results}</td>
                  <td>
                    {num(u.input_tokens)} ({num(u.cached_tokens)})
                  </td>
                  <td>{num(u.output_tokens)}</td>
                  <td>{usd(u.cost_usd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}
    </section>
  );
}

function NewTrial({ d, onStarted }: { d: Trials; onStarted: (id: string) => void }) {
  const toast = useToast();
  const [task, setTask] = useState(d.tasks.includes('summarize') ? 'summarize' : (d.tasks[0] ?? ''));
  const [via, setVia] = useState<'openrouter' | 'worker'>(d.openrouter.has_key ? 'openrouter' : 'worker');
  const [model, setModel] = useState(d.openrouter.default_model);
  const [effort, setEffort] = useState('');
  const [worker, setWorker] = useState(d.workers[0]?.id ?? '');
  const [size, setSize] = useState(d.limits.size_default);
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const start = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const body = via === 'openrouter' ? { task, via, model, effort: effort || null, size, label: label || null } : { task, via, worker_id: worker, size, label: label || null };
      const t = await api.post<{ id: string }>('/lab/trials', body);
      toast('ok', via === 'openrouter' ? 'Trial started: OpenRouter is doing it now' : 'Trial queued for that connection');
      onStarted(t.id);
    } catch (e) {
      toast('err', errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card">
      <div className="card-head">
        <h2>New trial</h2>
      </div>
      <div className="evals-editor">
        <label>
          Task{' '}
          <select value={task} onChange={(e) => setTask(e.target.value)} disabled={busy}>
            {d.tasks.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>
        <div className="row-gap" role="radiogroup" aria-label="Who does the trial">
          <label className="row-gap">
            <input type="radio" checked={via === 'openrouter'} onChange={() => setVia('openrouter')} disabled={busy || !d.openrouter.has_key} /> A model through OpenRouter
          </label>
          <label className="row-gap">
            <input type="radio" checked={via === 'worker'} onChange={() => setVia('worker')} disabled={busy || !d.workers.length} /> One of your connections
          </label>
        </div>
        {via === 'openrouter' ? (
          <>
            <div className="row-gap">
              <input className="grow" value={model} onChange={(e) => setModel(e.target.value)} placeholder="provider/model, e.g. openai/gpt-6.1-terra" aria-label="OpenRouter model" maxLength={140} disabled={busy} />
              <select value={effort} onChange={(e) => setEffort(e.target.value)} aria-label="Effort" disabled={busy}>
                <option value="">Model's default effort</option>
                {d.efforts.map((x) => (
                  <option key={x} value={x}>
                    {x}
                  </option>
                ))}
              </select>
            </div>
            <p className="muted small">
              The items' records go to OpenRouter and the model's provider{d.openrouter.no_data_retention ? ' (providers that keep no data only)' : ''}. Each call counts against
              your monthly cap: {usd(d.openrouter.spent_usd)} of {usd(d.openrouter.monthly_cap_usd)} spent this month.
            </p>
          </>
        ) : (
          <>
            <select value={worker} onChange={(e) => setWorker(e.target.value)} aria-label="Connection" disabled={busy}>
              {d.workers.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
            <p className="muted small">
              The items wait for that connection alone, as evaluation work (task playbook-eval). Run it with the model and effort you want to try, and say which in the label.
            </p>
          </>
        )}
        <div className="row-gap">
          <label className="row-gap small">
            Items{' '}
            <input type="number" min={1} max={d.limits.size_max} value={size} onChange={(e) => setSize(Number(e.target.value))} style={{ width: 70 }} disabled={busy} />
          </label>
          <input className="grow" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Label (for you), e.g. Terra at extra high" maxLength={80} aria-label="Label" disabled={busy} />
        </div>
        <div className="row-gap end">
          <Button size="sm" busy={busy} disabled={!task || (via === 'openrouter' ? !model : !worker)} onClick={() => void start()}>
            Start trial
          </Button>
        </div>
      </div>
    </section>
  );
}

function TrialsPanel({ onOpen }: { onOpen: (id: string) => void }) {
  const q = useApi<Trials>('/lab/trials');
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={6} />;
  const d = q.data;
  return (
    <>
      <NewTrial d={d} onStarted={onOpen} />
      <section className="card">
        <div className="card-head">
          <h2>Trials</h2>
        </div>
        {d.trials.length === 0 ? (
          <p className="muted small">None yet.</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Started</th>
                <th>Task</th>
                <th>Challenger</th>
                <th>Done</th>
                <th>Your verdicts</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {d.trials.map((t) => (
                <tr key={t.id}>
                  <td>
                    <Time value={t.created_at} />
                  </td>
                  <td>
                    <code>{t.task}</code>
                  </td>
                  <td>
                    {t.via === 'openrouter' ? `${t.model}${t.effort ? ` · ${t.effort}` : ''}` : t.worker}
                    {t.label ? <span className="muted small"> · {t.label}</span> : null}
                  </td>
                  <td>
                    {t.done} / {t.items} {t.status === 'running' ? <Badge tone="accent">running</Badge> : t.status === 'cancelled' ? <Badge tone="warn">cancelled</Badge> : null}
                  </td>
                  <td className="small">
                    challenger {t.picks.challenger} · in use {t.picks.baseline} · same {t.picks.same}
                  </td>
                  <td>
                    <Button size="sm" variant="ghost" onClick={() => onOpen(t.id)}>
                      Compare
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}

/** A row of the two sides' totals; "≥" where a worker run counted was cut short (at least that much). */
function SummaryRow({ label, a, b, fmt, atLeast = [false, false] }: { label: string; a: number | null; b: number | null; fmt: (n: number | null) => string; atLeast?: [boolean, boolean] }) {
  const show = (n: number | null, lb: boolean) => (lb && n !== null ? `≥ ${fmt(n)}` : fmt(n));
  return (
    <tr>
      <td className="muted">{label}</td>
      <td>{show(a, atLeast[0])}</td>
      <td>{show(b, atLeast[1])}</td>
    </tr>
  );
}

function MetricsLine({ m }: { m: SideMetrics | null }) {
  if (!m) return null;
  return (
    <p className="muted small">
      {m.model ?? 'model not recorded'}
      {m.effort ? ` · ${m.effort}` : ''} · {secs(m.seconds)} · {num(m.output_chars)} chars
      {m.prompt_tokens !== null ? ` · ${m.token_partial ? '≥ ' : m.token_source && m.token_source !== 'exact' ? '≈ ' : ''}${num(m.prompt_tokens)} in / ${num(m.completion_tokens)} out tokens` : ''}
      {m.cost_usd !== null ? ` · ${m.token_partial ? '≥ ' : ''}${usd(m.cost_usd)}` : ''}
      {m.playbook_version !== null ? ` · playbook v${m.playbook_version}` : ''}
    </p>
  );
}

function Side({ content, status }: { content: Content; status: string }) {
  if (status === 'withdrawn') return <p className="muted small">Withdrawn: its records changed or were deleted, or the trial was cancelled.</p>;
  if (!content) return <p className="muted small">Waiting for both results (they show together, so neither gives its side away).</p>;
  return (
    <div className="evals-output">
      <h3>{content.title}</h3>
      <Markdown text={content.summary_md} />
    </div>
  );
}

function TrialPanel({ id, onBack }: { id: string; onBack: () => void }) {
  const q = useApi<TrialView>(`/lab/trials/${id}`);
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  // While it runs, the results come in: looked at again every few seconds. A connection's trial also for a quarter of an
  // hour after it finishes: its worker reports the run's token use when its agent ends, which may be later (QC370-5).
  const tr = q.data?.trial;
  const live = tr?.status === 'running' || (tr?.status === 'done' && tr.via === 'worker' && !!tr.finished_at && Date.now() - Date.parse(tr.finished_at) < 15 * 60_000);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => q.reload(), tr?.status === 'running' ? 6000 : 20_000);
    return () => clearInterval(t);
  }, [live, tr?.status, q.reload]);
  const act = async (key: string, f: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(key);
    try {
      await f();
      q.reload();
    } catch (e) {
      toast('err', errText(e));
    } finally {
      setBusy(null);
    }
  };
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={6} />;
  const v = q.data;
  const t = v.trial;
  return (
    <div className="evals">
      <div className="row-gap">
        <Button size="sm" variant="ghost" onClick={onBack}>
          ← Trials
        </Button>
        <span className="grow">
          <code>{t.task}</code> · {t.via === 'openrouter' ? `${t.model}${t.effort ? ` at ${t.effort}` : ''} through OpenRouter` : `done by ${t.worker}`}
          {t.label ? <span className="muted"> · {t.label}</span> : null}
        </span>
        {t.status === 'running' ? (
          <>
            <Badge tone="accent">{v.running_now ? 'working' : 'waiting'}</Badge>
            {t.via === 'openrouter' && !v.running_now ? (
              <Button size="sm" variant="ghost" busy={busy === 'continue'} onClick={() => void act('continue', () => api.post(`/lab/trials/${id}/continue`, {}))}>
                Continue
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" busy={busy === 'cancel'} onClick={() => void act('cancel', () => api.del(`/lab/trials/${id}`))}>
              Cancel
            </Button>
          </>
        ) : (
          <>
            <Badge tone={t.status === 'done' ? 'ok' : 'warn'}>{t.status}</Badge>
            <Button size="sm" variant="ghost" onClick={() => q.reload()}>
              Refresh
            </Button>
          </>
        )}
      </div>
      {t.last_error ? <p className="small" style={{ color: 'var(--danger)' }}>{t.last_error}</p> : null}
      <section className="card">
        <div className="card-head">
          <h2>Speed and cost ({v.compared} compared)</h2>
          <span className="small muted">
            Your verdicts: challenger better {v.picks.challenger} · in use better {v.picks.baseline} · same {v.picks.same}
          </span>
        </div>
        {v.in_use && v.challenger ? (
          <table className="table small">
            <thead>
              <tr>
                <th />
                <th>In use ({v.in_use.models.join(', ') || '—'})</th>
                <th>Challenger ({v.challenger.models.join(', ') || '—'})</th>
              </tr>
            </thead>
            <tbody>
              <SummaryRow label={`Median time (timed: ${v.in_use.timed} / ${v.challenger.timed})`} a={v.in_use.seconds_median} b={v.challenger.seconds_median} fmt={secs} />
              <SummaryRow label="Median input tokens" a={v.in_use.prompt_tokens_median} b={v.challenger.prompt_tokens_median} fmt={(n) => num(n)} atLeast={[!!v.in_use.partial, !!v.challenger.partial]} />
              <SummaryRow label="Total cost" a={v.in_use.cost_usd_total} b={v.challenger.cost_usd_total} fmt={usd} atLeast={[!!v.in_use.partial, !!v.challenger.partial]} />
              {v.unjudged === 0 ? (
                <>
                  <SummaryRow label="Median length (chars)" a={v.in_use.output_chars_median} b={v.challenger.output_chars_median} fmt={(n) => num(n)} />
                  <SummaryRow label="Median output tokens" a={v.in_use.completion_tokens_median} b={v.challenger.completion_tokens_median} fmt={(n) => num(n)} atLeast={[!!v.in_use.partial, !!v.challenger.partial]} />
                </>
              ) : null}
            </tbody>
          </table>
        ) : (
          <p className="muted small">The two sides' speed and cost show once three items are compared, or every compared one is judged (sooner, they could say which side is which).</p>
        )}
        <p className="muted small">
          A small sample: a direction, not a verdict. Results made before Model Lab have no time recorded. Each item below is shown as A and B, sides drawn at random, once both
          are in; which is which shows once you judge it. Lengths and output tokens show once every item is judged.
        </p>
      </section>
      {v.items.length === 0 ? <Empty icon="file" title="No items in this trial" /> : null}
      {v.items.map((it) => (
        <section key={it.source_work_id} className="card">
          <div className="card-head">
            <h2>Item {it.n}</h2>
            <div className="row-gap" role="group" aria-label="Which is better">
              {(['A', 'same', 'B'] as const).map((p) => (
                <Button
                  key={p}
                  size="sm"
                  variant={it.pick === p ? 'primary' : 'ghost'}
                  disabled={it.status !== 'done' || !!busy}
                  busy={busy === `${it.source_work_id}:${p}`}
                  onClick={() => void act(`${it.source_work_id}:${p}`, () => api.put(`/lab/trials/${id}/verdicts/${it.source_work_id}`, { pick: it.pick === p ? null : p }))}
                >
                  {p === 'same' ? 'Same' : `${p} better`}
                </Button>
              ))}
            </div>
          </div>
          <div className="evals-compare">
            {(['a', 'b'] as const).map((s) => (
              <div key={s}>
                <h3 className="small muted">
                  {s.toUpperCase()}
                  {it.revealed ? ` · ${it.revealed[s] === 'baseline' ? 'in use' : 'challenger'}` : ''}
                </h3>
                <Side content={it[s]} status={it.status} />
                {it.revealed ? <MetricsLine m={s === 'a' ? it.revealed.a_metrics : it.revealed.b_metrics} /> : null}
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
