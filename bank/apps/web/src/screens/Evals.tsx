// Evaluations: per-playbook evaluation sets (server evals.ts). Cases are finished work items kept with their inputs; a
// candidate is a new version of the playbook; a run sends every case to the AI worker under both the playbook in use and
// the candidate. The owner reads the two outputs side by side, marks which is better, and promotes the candidate.
import { useState } from 'react';
import { api, ApiError } from '../api';
import { Markdown } from '../components/Markdown';
import { Badge, Button, Empty, ErrorBox, Skeleton, Time, useToast } from '../components/ui';
import { useApi } from '../hooks';
import { Link, navigate } from '../router';
import './evals.css';

interface EvalCase {
  id: string;
  name: string;
  input_record_ids: string[];
  params: string[];
  expectation: string | null;
  source_work_id: string | null;
  created_at: string;
}

interface Candidate {
  id: string;
  version: number;
  text: string;
  note: string | null;
  status: 'draft' | 'promoted' | 'discarded';
  created_at: string;
  decided_at: string | null;
}

interface Run {
  id: string;
  candidate_id: string;
  current_version: number;
  candidate_version: number;
  status: 'running' | 'done' | 'cancelled';
  created_at: string;
  finished_at: string | null;
  cases: number;
  done: number;
  verdicts: { current: number; candidate: number; same: number };
}

interface Overview {
  task: string;
  playbook: { version: number; title: string; source: 'file' | 'promoted'; file_version: number; text: string };
  cases: EvalCase[];
  sources: { work_id: string; completed_at: string | null; inputs: number; result_title: string | null }[];
  candidates: Candidate[];
  runs: Run[];
}

type Side = { status: string; output: Record<string, unknown> | null; model: string | null; submitted_at: string | null } | null;

interface RunView {
  run: Run;
  candidate: Candidate;
  cases: { case_id: string; name: string; expectation: string | null; current: Side; candidate: Side; verdict: { pick: 'current' | 'candidate' | 'same'; note: string | null } | null }[];
}

const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));

export function Evals({ task }: { task: string }) {
  const q = useApi<Overview>(`/evals/${encodeURIComponent(task)}`);
  const toast = useToast();
  const [runId, setRunId] = useState<string | null>(new URLSearchParams(window.location.search).get('run'));
  const act = async (f: () => Promise<unknown>, ok: string) => {
    try {
      await f();
      toast('ok', ok);
      q.reload();
    } catch (e) {
      toast('err', errText(e));
    }
  };
  const openRun = (id: string | null) => {
    setRunId(id);
    navigate(id ? `/evals/${task}?run=${id}` : `/evals/${task}`, { replace: true });
  };
  const d = q.data;
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>
            Evaluate <code>{task}</code>
          </h1>
          <p className="muted">
            Keep a set of cases from finished work, draft a new version of the playbook, and run both on every case: your AI worker does the runs as ordinary work, and
            nothing it writes for them is saved as a record. Compare, then promote the better version. <Link to="/operations?tab=playbooks">All playbooks</Link>
          </p>
        </div>
      </header>
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!d ? (
        <Skeleton lines={6} />
      ) : runId ? (
        <RunPanel id={runId} task={task} onBack={() => openRun(null)} onChange={q.reload} />
      ) : (
        <div className="evals">
          <section className="card">
            <div className="card-head">
              <h2>
                In use: v{d.playbook.version} <span className="muted small">{d.playbook.title}</span>
              </h2>
              {d.playbook.source === 'promoted' ? (
                <>
                  <Badge tone="ok">promoted</Badge>
                  <Button size="sm" variant="ghost" onClick={() => void act(() => api.del(`/evals/${task}/promoted`), `Back to the repository's v${d.playbook.file_version}`)}>
                    Back to the file (v{d.playbook.file_version})
                  </Button>
                </>
              ) : (
                <Badge tone="neutral">file</Badge>
              )}
            </div>
          </section>
          <Cases data={d} onChange={q.reload} />
          <Candidates data={d} onRun={openRun} onChange={q.reload} />
          <section className="card">
            <div className="card-head">
              <h2>Evaluations</h2>
            </div>
            {d.runs.length === 0 ? (
              <p className="muted small">None yet. Draft a candidate, then evaluate it.</p>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>Started</th>
                    <th>Versions</th>
                    <th>Answered</th>
                    <th>Your verdicts</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {d.runs.map((r) => (
                    <tr key={r.id}>
                      <td>
                        <Time value={r.created_at} />
                      </td>
                      <td>
                        v{r.current_version} vs v{r.candidate_version}
                      </td>
                      <td>
                        {r.done} / {r.cases * 2} {r.status === 'running' ? <Badge tone="accent">running</Badge> : r.status === 'cancelled' ? <Badge tone="warn">cancelled</Badge> : null}
                      </td>
                      <td className="small">
                        current {r.verdicts.current} · candidate {r.verdicts.candidate} · same {r.verdicts.same}
                      </td>
                      <td>
                        <Button size="sm" variant="ghost" onClick={() => openRun(r.id)}>
                          Compare
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

function Cases({ data, onChange }: { data: Overview; onChange: () => void }) {
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const add = async (workId: string) => {
    try {
      await api.post(`/evals/${data.task}/cases`, { work_id: workId });
      toast('ok', 'Case added');
      onChange();
    } catch (e) {
      toast('err', errText(e));
    }
  };
  const used = new Set(data.cases.map((c) => c.source_work_id));
  return (
    <section className="card">
      <div className="card-head">
        <h2>Cases ({data.cases.length})</h2>
        <Button size="sm" variant="ghost" icon="plus" onClick={() => setAdding(!adding)}>
          {adding ? 'Done adding' : 'Add from finished work'}
        </Button>
      </div>
      {data.cases.length === 0 && !adding ? <p className="muted small">No cases yet. Add finished work items of this playbook: their records and parameters are kept as they were.</p> : null}
      {data.cases.map((c) => (
        <CaseRow key={c.id} c={c} onChange={onChange} />
      ))}
      {adding ? (
        <div className="evals-sources">
          {data.sources.length === 0 ? (
            <p className="muted small">No finished work of this playbook yet.</p>
          ) : (
            data.sources.map((s) => (
              <div key={s.work_id} className="row-gap small">
                <code>{s.work_id.slice(-8)}</code>
                <span className="grow">{s.result_title ?? '(no record kept)'}</span>
                <span className="muted">{s.inputs} records</span>
                <Time value={s.completed_at} />
                <Button size="sm" variant="ghost" disabled={used.has(s.work_id)} onClick={() => void add(s.work_id)}>
                  {used.has(s.work_id) ? 'Added' : 'Add'}
                </Button>
              </div>
            ))
          )}
        </div>
      ) : null}
    </section>
  );
}

function CaseRow({ c, onChange }: { c: EvalCase; onChange: () => void }) {
  const toast = useToast();
  const [name, setName] = useState(c.name);
  const [expectation, setExpectation] = useState(c.expectation ?? '');
  const dirty = name !== c.name || expectation !== (c.expectation ?? '');
  const save = async () => {
    try {
      await api.patch(`/evals/cases/${c.id}`, { name, expectation: expectation || null });
      onChange();
    } catch (e) {
      toast('err', errText(e));
    }
  };
  const remove = async () => {
    try {
      await api.del(`/evals/cases/${c.id}`);
      onChange();
    } catch (e) {
      toast('err', errText(e));
    }
  };
  return (
    <div className="evals-case">
      <div className="row-gap">
        <input className="grow" value={name} onChange={(e) => setName(e.target.value)} aria-label="Case name" maxLength={120} />
        <span className="muted small">
          {c.input_record_ids.length} records{c.params.length ? ` · ${c.params.join(', ')}` : ''}
        </span>
        <Button size="sm" variant="ghost" onClick={() => void remove()}>
          Remove
        </Button>
      </div>
      <textarea rows={2} value={expectation} placeholder="What a good result does here (for you, when comparing)" onChange={(e) => setExpectation(e.target.value)} maxLength={2000} />
      {dirty ? (
        <Button size="sm" onClick={() => void save()}>
          Save
        </Button>
      ) : null}
    </div>
  );
}

function Candidates({ data, onRun, onChange }: { data: Overview; onRun: (id: string) => void; onChange: () => void }) {
  const toast = useToast();
  const bump = (text: string) => text.replace(/^(---[\s\S]*?\nversion:\s*)(\d+)/, (_m, a: string, v: string) => `${a}${Number(v) + 1}`);
  const [text, setText] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const save = async () => {
    try {
      await api.post(`/evals/${data.task}/candidates`, { text, note: note || null });
      toast('ok', 'Candidate saved');
      setText(null);
      setNote('');
      onChange();
    } catch (e) {
      toast('err', errText(e));
    }
  };
  const run = async (c: Candidate) => {
    try {
      const r = await api.post<{ id: string }>('/evals/runs', { candidate_id: c.id });
      toast('ok', `Queued ${data.cases.length * 2} items for your AI worker`);
      onChange();
      onRun(r.id);
    } catch (e) {
      toast('err', errText(e));
    }
  };
  const decide = async (c: Candidate, how: 'promote' | 'discard') => {
    try {
      if (how === 'promote') await api.post(`/evals/candidates/${c.id}/promote`, {});
      else await api.del(`/evals/candidates/${c.id}`);
      toast('ok', how === 'promote' ? `v${c.version} is now the playbook in use` : 'Candidate discarded');
      onChange();
    } catch (e) {
      toast('err', errText(e));
    }
  };
  const running = data.runs.some((r) => r.status === 'running');
  return (
    <section className="card">
      <div className="card-head">
        <h2>Candidates</h2>
        {text === null ? (
          <Button size="sm" variant="ghost" icon="plus" onClick={() => setText(bump(data.playbook.text))}>
            Draft from v{data.playbook.version}
          </Button>
        ) : null}
      </div>
      {text !== null ? (
        <div className="evals-editor">
          <p className="muted small">The whole playbook, frontmatter included. Its version must be above {data.playbook.version}.</p>
          <textarea rows={18} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} aria-label="Candidate playbook" />
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="What this version changes (for you)" maxLength={500} aria-label="Note" />
          <div className="row-gap end">
            <Button size="sm" variant="ghost" onClick={() => setText(null)}>
              Cancel
            </Button>
            <Button size="sm" onClick={() => void save()}>
              Save candidate
            </Button>
          </div>
        </div>
      ) : null}
      {data.candidates.length === 0 && text === null ? <p className="muted small">No candidates. Draft one from the playbook in use.</p> : null}
      {data.candidates.map((c) => (
        <div key={c.id} className="evals-candidate row-gap">
          <Badge tone={c.status === 'promoted' ? 'ok' : 'accent'}>v{c.version}</Badge>
          <span className="grow">{c.note ?? <span className="muted">no note</span>}</span>
          <Time value={c.created_at} />
          {c.status === 'draft' ? (
            <>
              <Button size="sm" variant="ghost" disabled={running || !data.cases.length} onClick={() => void run(c)}>
                Evaluate
              </Button>
              <Button size="sm" variant="ghost" onClick={() => void decide(c, 'promote')}>
                Promote
              </Button>
              <Button size="sm" variant="ghost" onClick={() => void decide(c, 'discard')}>
                Discard
              </Button>
            </>
          ) : (
            <Badge tone="ok">promoted</Badge>
          )}
        </div>
      ))}
    </section>
  );
}

function OutputView({ side }: { side: Side }) {
  if (!side) return <p className="muted small">Not part of this evaluation.</p>;
  if (side.status === 'pending') return <p className="muted small">Waiting for your AI worker.</p>;
  if (side.status === 'withdrawn' || !side.output) return <p className="muted small">Withdrawn (its records changed or were removed, or the evaluation was cancelled).</p>;
  const { title, summary_md, ...rest } = side.output as { title?: string; summary_md?: string } & Record<string, unknown>;
  const extra = Object.entries(rest).filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0));
  return (
    <div className="evals-output">
      <h3>{title}</h3>
      <Markdown text={summary_md ?? ''} />
      {extra.length ? (
        <details>
          <summary className="small">Other fields ({extra.map(([k]) => k).join(', ')})</summary>
          <pre className="small">{JSON.stringify(Object.fromEntries(extra), null, 2)}</pre>
        </details>
      ) : null}
      <p className="muted small">
        {side.model} · <Time value={side.submitted_at} />
      </p>
    </div>
  );
}

function RunPanel({ id, task, onBack, onChange }: { id: string; task: string; onBack: () => void; onChange: () => void }) {
  const q = useApi<RunView>(`/evals/runs/${id}`);
  const toast = useToast();
  const pick = async (caseId: string, p: 'current' | 'candidate' | 'same' | null) => {
    try {
      await api.put(`/evals/runs/${id}/verdicts/${caseId}`, { pick: p });
      q.reload();
      onChange();
    } catch (e) {
      toast('err', errText(e));
    }
  };
  const cancel = async () => {
    try {
      await api.del(`/evals/runs/${id}`);
      q.reload();
      onChange();
    } catch (e) {
      toast('err', errText(e));
    }
  };
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={6} />;
  const { run, candidate, cases } = q.data;
  return (
    <div className="evals">
      <div className="row-gap">
        <Button size="sm" variant="ghost" onClick={onBack}>
          ← {task}
        </Button>
        <span className="grow">
          v{run.current_version} (in use then) vs candidate v{run.candidate_version}
          {candidate.note ? <span className="muted"> · {candidate.note}</span> : null}
        </span>
        {run.status === 'running' ? (
          <>
            <Badge tone="accent">running</Badge>
            <Button size="sm" variant="ghost" onClick={() => q.reload()}>
              Refresh
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void cancel()}>
              Cancel
            </Button>
          </>
        ) : null}
      </div>
      {cases.length === 0 ? <Empty icon="file" title="No cases in this evaluation" /> : null}
      {cases.map((c) => (
        <section key={c.case_id} className="card">
          <div className="card-head">
            <h2>{c.name}</h2>
            <div className="row-gap" role="group" aria-label="Which is better">
              {(['current', 'same', 'candidate'] as const).map((p) => (
                <Button key={p} size="sm" variant={c.verdict?.pick === p ? 'primary' : 'ghost'} onClick={() => void pick(c.case_id, c.verdict?.pick === p ? null : p)}>
                  {p === 'current' ? `v${run.current_version} better` : p === 'candidate' ? `v${run.candidate_version} better` : 'Same'}
                </Button>
              ))}
            </div>
          </div>
          {c.expectation ? <p className="small muted">Good looks like: {c.expectation}</p> : null}
          <div className="evals-compare">
            <div>
              <h3 className="small muted">v{run.current_version}</h3>
              <OutputView side={c.current} />
            </div>
            <div>
              <h3 className="small muted">v{run.candidate_version} (candidate)</h3>
              <OutputView side={c.candidate} />
            </div>
          </div>
        </section>
      ))}
    </div>
  );
}
