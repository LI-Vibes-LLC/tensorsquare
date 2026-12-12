import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { Badge, Button, Empty, ErrorBox, Skeleton, Time, useToast } from '../components/ui';
import { plural } from '../format';
import { useApi } from '../hooks';
import { Link } from '../router';

interface Job {
  id: string;
  name: string;
  kind: 'ask' | 'brief';
  version: number;
  definition: { question?: string; project?: string | null; parameters: { name: string; label: string; default: string }[]; criteria: { deadline_hours: number }; scope_removed?: boolean };
  connections: { id: string; name: string; active: boolean }[];
  schedule: { id: string; rule_text: string; enabled: boolean; next_run_at: string | null } | null;
  grant: { runs_left: number; until: string; granted_at: string } | null;
  runs: { id: string; version: number; state: 'queued' | 'met' | 'missed' | 'refused' | 'skipped'; detail: string | null; work_id: string | null; result_record_id: string | null; due_by: string | null; started_at: string }[];
  versions: { version: number; created_at: string }[];
}

const TONE = { queued: 'info', met: 'ok', missed: 'warn', refused: 'err', skipped: 'neutral' } as const;

/**
 * Operations → Jobs (E, docs/jobs.md): runs made repeatable (from Ask or a project's brief). Each runs on its own
 * schedule (Operations → Schedules), only within the standing grant you give it here; what each run writes is new and
 * unreviewed.
 */
export function Jobs() {
  const q = useApi<{ jobs: Job[] }>('/jobs');
  const toast = useToast();
  const [busy, setBusy] = useState('');
  const run = async (key: string, f: () => Promise<unknown>, done: (out: unknown) => string) => {
    setBusy(key);
    try {
      const out = await f();
      toast('ok', done(out));
      q.reload();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };
  return (
    <section className="card">
      <div className="card-head">
        <h2>Repeatable jobs</h2>
      </div>
      <p className="muted small">
        A question you asked or a project's brief, run again on a schedule. A job runs only within the grant you give it (so many runs, until a day): nothing you approved before carries over, and
        every run's result waits for your review like any other. Make one from an answered question in <Link to="/ask">Ask</Link> or from a project's page.
      </p>
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!q.data && q.loading ? <Skeleton lines={4} /> : null}
      {q.data && !q.data.jobs.length ? <Empty icon="history" title="No repeatable jobs yet">Use “Make this repeatable” on an answered question or a project’s brief.</Empty> : null}
      <ul className="upkeep-list">
        {q.data?.jobs.map((j) => (
          <JobItem key={j.id} j={j} busy={busy} run={run} />
        ))}
      </ul>
    </section>
  );
}

function JobItem({ j, busy, run }: { j: Job; busy: string; run: (key: string, f: () => Promise<unknown>, done: (out: unknown) => string) => Promise<void> }) {
  const soon = new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10);
  const [runs, setRuns] = useState(4);
  const [until, setUntil] = useState(soon);
  const [editing, setEditing] = useState(false);
  const [question, setQuestion] = useState(j.definition.question ?? '');
  const [project, setProject] = useState(j.definition.project ?? '');
  const [params, setParams] = useState(j.definition.parameters);
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(j.definition.parameters.map((p) => [p.name, p.default])));
  // Values you typed are yours; the rest follow the job's parameters as saved (QC398-7): a new one takes its default, a
  // removed one goes, a changed default is used.
  const [touched, setTouched] = useState<Set<string>>(new Set());
  const paramsKey = JSON.stringify(j.definition.parameters);
  useEffect(() => {
    setValues((prev) => Object.fromEntries(j.definition.parameters.map((p) => [p.name, touched.has(p.name) && p.name in prev ? prev[p.name]! : p.default])));
    setParams(j.definition.parameters);
  }, [paramsKey]);
  const said = (out: unknown) => (out as { detail?: string }).detail ?? 'Done';
  return (
    <li className="upkeep-item">
      <div className="row-gap">
        <Badge tone="info">{j.kind === 'ask' ? 'question' : 'brief'}</Badge>
        <strong>{j.name}</strong>
        <span className="muted small">v{j.version}</span>
        <span className="grow" />
        {j.schedule ? (
          <span className="muted small">
            {j.schedule.enabled ? j.schedule.rule_text : 'paused'}
            {j.schedule.enabled && j.schedule.next_run_at ? (
              <>
                {' '}
                · next <Time value={j.schedule.next_run_at} />
              </>
            ) : null}{' '}
            (<Link to="/operations?tab=schedules">schedule</Link>)
          </span>
        ) : (
          <span className="warn small">no schedule (removed): Run now only</span>
        )}
      </div>
      <div className="muted small">
        {j.kind === 'ask' ? <>“{j.definition.question}”{j.definition.project ? ` in ${j.definition.project}` : ''}</> : <>Refreshes the brief of {j.definition.project}</>}
        {' · '}done within {plural(j.definition.criteria.deadline_hours, 'hour')}
        {j.connections.length ? (
          <>
            {' · needs '}
            {j.connections.map((c) => `${c.name}${c.active ? '' : ' (not active)'}`).join(', ')}
          </>
        ) : null}
      </div>
      <div className="row-gap small">
        {j.grant ? (
          <>
            <span>
              Allowed {plural(j.grant.runs_left, 'more run')} until <Time value={j.grant.until} />.
            </span>
            <button type="button" className="link-btn" onClick={() => void run(`revoke:${j.id}`, () => api.del(`/jobs/${j.id}/grant`), () => 'Grant withdrawn: it won’t run')}>
              Withdraw
            </button>
          </>
        ) : (
          <>
            <span className="warn-text">No standing grant: it won’t run.</span>
            <label className="row-gap">
              Allow
              <input type="number" min={1} max={1000} value={runs} onChange={(e) => setRuns(Number(e.target.value))} className="lessons-per-day" aria-label="Runs allowed" />
              runs until
              <input type="date" value={until} onChange={(e) => setUntil(e.target.value)} aria-label="Allowed until" />
            </label>
            <Button size="sm" busy={busy === `grant:${j.id}`} onClick={() => void run(`grant:${j.id}`, () => api.put(`/jobs/${j.id}/grant`, { runs, until }), () => 'Grant given')}>
              Give grant
            </Button>
          </>
        )}
        <span className="grow" />
        <Button size="sm" variant="ghost" icon="refresh" busy={busy === `run:${j.id}`} onClick={() => void run(`run:${j.id}`, () => api.post(`/jobs/${j.id}/run`, j.definition.parameters.length ? { values } : {}), said)}>
          Run now
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setEditing((x) => !x)}>
          {editing ? 'Cancel' : 'Edit'}
        </Button>
        <button type="button" className="link-btn small" onClick={() => void exportJob(j)}>
          Export
        </button>
        <button type="button" className="link-btn small" onClick={() => void run(`del:${j.id}`, () => api.del(`/jobs/${j.id}`), () => 'Job removed')}>
          Remove
        </button>
      </div>
      {j.definition.scope_removed ? <p className="warn-text small">Its project was removed (a deleted record, or the project moved to none): it won’t run until you give it a project in Edit.</p> : null}
      {j.definition.parameters.length ? (
        <div className="row-gap small">
          <span className="muted">Run now with:</span>
          {j.definition.parameters.map((p) => (
            <label key={p.name} className="row-gap">
              {p.label || p.name}
              <input value={values[p.name] ?? ''} maxLength={200} onChange={(e) => {
                  const v = e.target.value;
                  setTouched((t) => new Set(t).add(p.name));
                  setValues((x) => ({ ...x, [p.name]: v }));
                }} />
            </label>
          ))}
        </div>
      ) : null}
      {editing ? (
        <div className="form-grid small">
          {j.kind === 'ask' ? (
            <label className="span-all">
              <span className="muted">Question: name a parameter as {'{name}'} (a new version)</span>
              <textarea rows={2} maxLength={500} value={question} onChange={(e) => setQuestion(e.target.value)} />
            </label>
          ) : null}
          <label>
            <span className="muted">{j.kind === 'ask' ? 'Project (empty: every project)' : 'Project'}</span>
            <input value={project} maxLength={80} onChange={(e) => setProject(e.target.value)} />
          </label>
          {j.kind === 'ask' ? (
            <div className="span-all">
              <span className="muted">Parameters</span>
              {params.map((p, i) => (
                <div key={i} className="row-gap">
                  <input aria-label="Parameter name" placeholder="name" value={p.name} maxLength={31} onChange={(e) => setParams((ps) => ps.map((x, k) => (k === i ? { ...x, name: e.target.value } : x)))} />
                  <input aria-label="Its label" placeholder="label" value={p.label} maxLength={60} onChange={(e) => setParams((ps) => ps.map((x, k) => (k === i ? { ...x, label: e.target.value } : x)))} />
                  <input aria-label="Its default" placeholder="default" value={p.default} maxLength={200} onChange={(e) => setParams((ps) => ps.map((x, k) => (k === i ? { ...x, default: e.target.value } : x)))} />
                  <button type="button" className="link-btn" onClick={() => setParams((ps) => ps.filter((_, k) => k !== i))}>
                    remove
                  </button>
                </div>
              ))}
              {params.length < 5 ? (
                <button type="button" className="link-btn small" onClick={() => setParams((ps) => [...ps, { name: '', label: '', default: '' }])}>
                  Add a parameter
                </button>
              ) : null}
            </div>
          ) : null}
          <div className="row-gap span-all">
            <Button
              size="sm"
              variant="primary"
              busy={busy === `edit:${j.id}`}
              onClick={() =>
                void run(
                  `edit:${j.id}`,
                  () =>
                    api.patch(`/jobs/${j.id}`, {
                      // Its project, given here, is your choice of scope (it lifts a suspension: QC397-10).
                      definition: j.kind === 'ask' ? { question: question.trim(), project: project.trim() || null, parameters: params.map((p) => ({ ...p, name: p.name.trim() })) } : { project: project.trim() },
                    }),
                  () => 'Saved as a new version',
                ).then(() => setEditing(false))
              }
            >
              Save
            </Button>
          </div>
        </div>
      ) : null}
      {j.runs.length ? (
        <ul className="plain-list small">
          {j.runs.slice(0, 5).map((r) => (
            <li key={r.id} className="row-gap">
              <Badge tone={TONE[r.state]}>{r.state}</Badge>
              <Time value={r.started_at} />
              <span className="muted">
                v{r.version} · {r.detail}
              </span>
              {r.state === 'queued' && r.due_by ? (
                <span className="muted">
                  due <Time value={r.due_by} />
                </span>
              ) : null}
              {r.result_record_id ? <Link to={`/library?r=${encodeURIComponent(r.result_record_id)}`}>what it wrote</Link> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

/** The job as a file (its definition and versions: never this bank's grant or runs), saved by the browser. */
async function exportJob(j: Job): Promise<void> {
  const data = await api.get<unknown>(`/jobs/${j.id}/export`);
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `job-${j.name.replace(/[^A-Za-z0-9]+/g, '-').slice(0, 40) || j.id}.json`;
  a.click();
  URL.revokeObjectURL(url);
}
