// Doc Press (server docpress.ts): documents kept up to date with a GitHub repository. Each release (or tag, or a press
// of the button) has the AI worker propose section edits and a change brief; the owner reads the differences and
// accepts the new version (the old one is kept, stale) or rejects it.
import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { Markdown } from '../components/Markdown';
import { Badge, Button, Empty, ErrorBox, Skeleton, Time, useToast } from '../components/ui';
import { useApi } from '../hooks';
import { Link, navigate, useLocation, withQuery } from '../router';
import './evals.css';

interface Press {
  id: string;
  name: string;
  repo: string;
  doc_path: string | null;
  branch: string;
  trigger: 'release' | 'tag' | 'manual';
  include: string[];
  exclude: string[];
  project: string | null;
  status: 'active' | 'paused';
  current_record_id: string | null;
  current_version: number;
  base_label: string;
  last_checked_at: string | null;
  last_error: string | null;
  created_at: string;
  waiting?: string | null;
}

interface PressView {
  press: Press;
  current_title: string | null;
  versions: { id: string; title: string; lifecycle_state: string; review_state: string; created_at: string; in_use: boolean }[];
  runs: {
    id: string;
    status: 'pending' | 'proposed' | 'accepted' | 'rejected' | 'nochange' | 'withdrawn';
    from: string;
    to: string;
    commits: number;
    version: number | null;
    version_record_id: string | null;
    brief_record_id: string | null;
    release_record_id: string | null;
    brief_title: string | null;
    changes: string[];
    created_at: string;
    decided_at: string | null;
  }[];
}

interface RunDiff {
  run: { id: string; status: string; from: string; to: string; version: number | null; changes: string[] };
  brief: { id: string; title: string; body_md: string } | null;
  diff: { op: ' ' | '-' | '+' | '…'; line: string }[] | null;
  too_large: boolean;
  before_id: string | null;
  after_id: string | null;
  after_revision_id: string | null;
}

const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));
const TRIGGERS = { release: 'each new release', tag: 'each new tag', manual: 'only when you press' } as const;
const STATUS: Record<string, { tone: 'ok' | 'warn' | 'accent' | 'neutral'; label: string }> = {
  pending: { tone: 'accent', label: 'with the AI worker' },
  proposed: { tone: 'accent', label: 'waiting for you' },
  accepted: { tone: 'ok', label: 'accepted' },
  rejected: { tone: 'warn', label: 'rejected' },
  nochange: { tone: 'neutral', label: 'no change needed' },
  withdrawn: { tone: 'warn', label: 'withdrawn' },
};

/** Reloads when the window comes back to the front, and every quarter minute while `polling`. */
function useFocusReload(reload: () => void, polling = false): void {
  useEffect(() => {
    window.addEventListener('focus', reload);
    const t = polling ? setInterval(reload, 15_000) : null;
    return () => {
      window.removeEventListener('focus', reload);
      if (t) clearInterval(t);
    };
  }, [reload, polling]);
}

export function DocPress() {
  const loc = useLocation();
  const id = loc.query.get('press');
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Doc Press</h1>
          <p className="muted">
            Documents kept up to date with a code repository. For each release, your AI worker proposes changes to the document, section by section, with a brief of what
            changed and why; you accept the new version (the old one is kept, marked stale) or reject it.
          </p>
        </div>
      </header>
      {/* Keyed by what they show: moving straight to another press or run never pairs its id with the last one's data (QC378-4). */}
      {id ? <PressPanel key={id} id={id} onBack={() => navigate(withQuery(loc, { press: null, run: null }))} /> : <PressList onOpen={(p) => navigate(withQuery(loc, { press: p }))} />}
    </div>
  );
}

function PressList({ onOpen }: { onOpen: (id: string) => void }) {
  const q = useApi<{ presses: Press[]; github: boolean; limits: { doc_max: number } }>('/docpress');
  const [adding, setAdding] = useState(false);
  // Kept current: while a press waits on the AI worker, and whenever the window comes back (QC377-5).
  useFocusReload(q.reload, !!q.data?.presses.some((p) => p.waiting === 'pending'));
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={5} />;
  const d = q.data;
  return (
    <div className="evals">
      {!d.github ? (
        <Empty icon="git-branch" title="Connect GitHub first">
          Doc Press reads releases from GitHub. Connect it under <Link to="/import">Import › GitHub</Link> with a token that may read the repository&apos;s contents
          (Contents: read).
        </Empty>
      ) : null}
      <section className="card">
        <div className="card-head">
          <h2>Presses</h2>
          {d.github ? (
            <Button size="sm" variant="ghost" icon="plus" onClick={() => setAdding(!adding)}>
              {adding ? 'Close' : 'New press'}
            </Button>
          ) : null}
        </div>
        {adding ? <NewPress docMax={d.limits.doc_max} onDone={(p) => (setAdding(false), q.reload(), onOpen(p))} /> : null}
        {d.presses.length === 0 && !adding ? <p className="muted small">No presses yet.</p> : null}
        {d.presses.length ? (
          <table className="table">
            <thead>
              <tr>
                <th>Document</th>
                <th>Repository</th>
                <th>Presses on</th>
                <th>In use</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {d.presses.map((p) => (
                <tr key={p.id}>
                  <td>
                    {p.name} {p.status === 'paused' ? <Badge tone="warn">paused</Badge> : null} {p.waiting ? <Badge tone={STATUS[p.waiting]!.tone}>{STATUS[p.waiting]!.label}</Badge> : null}
                  </td>
                  <td>
                    <code>{p.repo}</code>
                  </td>
                  <td>{TRIGGERS[p.trigger]}</td>
                  <td>
                    v{p.current_version} <span className="muted small">({p.base_label})</span>
                  </td>
                  <td>
                    <Button size="sm" variant="ghost" onClick={() => onOpen(p.id)}>
                      Open
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </section>
    </div>
  );
}

function NewPress({ docMax, onDone }: { docMax: number; onDone: (id: string) => void }) {
  const toast = useToast();
  const [name, setName] = useState('User guide');
  const [repo, setRepo] = useState('');
  const [from, setFrom] = useState<'file' | 'text'>('file');
  const [path, setPath] = useState('docs/user-guide.md');
  const [text, setText] = useState('');
  const [branch, setBranch] = useState('');
  const [trigger, setTrigger] = useState<'release' | 'tag' | 'manual'>('release');
  const [project, setProject] = useState('');
  const [busy, setBusy] = useState(false);
  const repos = useApi<{ repos: { repo: string; private: boolean }[] }>('/github/available');
  const create = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const p = await api.post<{ id: string }>('/docpress', {
        name,
        repo,
        path: from === 'file' ? path : null,
        text: from === 'text' ? text : null,
        branch: branch || null,
        trigger,
        project: project || null,
      });
      toast('ok', 'Press made: the document is version 1');
      onDone(p.id);
    } catch (e) {
      toast('err', errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="evals-editor">
      <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Document name" aria-label="Document name" maxLength={80} disabled={busy} />
      <div className="row-gap">
        <input className="grow" list="docpress-repos" value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="owner/repository" aria-label="Repository" maxLength={140} disabled={busy} />
        <datalist id="docpress-repos">
          {(repos.data?.repos ?? []).map((r) => (
            <option key={r.repo} value={r.repo} />
          ))}
        </datalist>
        <input value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="Branch (its default if empty)" aria-label="Branch" maxLength={200} disabled={busy} />
      </div>
      <div className="row-gap" role="radiogroup" aria-label="Starting document">
        <label className="row-gap">
          <input type="radio" checked={from === 'file'} onChange={() => setFrom('file')} disabled={busy} /> A file in the repository
        </label>
        <label className="row-gap">
          <input type="radio" checked={from === 'text'} onChange={() => setFrom('text')} disabled={busy} /> Paste it
        </label>
      </div>
      {from === 'file' ? (
        <input value={path} onChange={(e) => setPath(e.target.value)} placeholder="docs/user-guide.md" aria-label="File path" maxLength={300} disabled={busy} />
      ) : (
        <textarea rows={10} value={text} onChange={(e) => setText(e.target.value)} placeholder="The document, in Markdown" aria-label="Document" maxLength={docMax} disabled={busy} />
      )}
      <div className="row-gap">
        <label className="row-gap small">
          Press on{' '}
          <select value={trigger} onChange={(e) => setTrigger(e.target.value as typeof trigger)} disabled={busy}>
            <option value="release">each new release</option>
            <option value="tag">each new tag</option>
            <option value="manual">only when I press</option>
          </select>
        </label>
        <input className="grow" value={project} onChange={(e) => setProject(e.target.value)} placeholder="Project (optional)" aria-label="Project" maxLength={80} disabled={busy} />
      </div>
      <p className="muted small">
        The document is kept as version 1, up to date with the branch now. Tests, lockfiles, built files and images are left out of what the AI worker reads; change that on the
        press.
      </p>
      <div className="row-gap end">
        <Button size="sm" busy={busy} disabled={!name.trim() || !repo.trim() || (from === 'file' ? !path.trim() : !text.trim())} onClick={() => void create()}>
          Make the press
        </Button>
      </div>
    </div>
  );
}

function PressPanel({ id, onBack }: { id: string; onBack: () => void }) {
  const loc = useLocation();
  const q = useApi<PressView>(`/docpress/${id}`);
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const runId = loc.query.get('run');
  // While a release is with the AI worker, looked at again every quarter minute; and whenever the window comes back to
  // the front (an automatic run may have started or finished meanwhile: QC376-5).
  useFocusReload(q.reload, !!q.data?.runs.some((r) => r.status === 'pending'));
  const act = async (key: string, f: () => Promise<{ queued?: boolean; why?: string } | unknown>, ok: string) => {
    if (busy) return;
    setBusy(key);
    try {
      const out = (await f()) as { queued?: boolean; why?: string } | undefined;
      if (out && out.queued === false) toast('ok', out.why ?? 'Nothing to press');
      else toast('ok', ok);
      q.reload();
    } catch (e) {
      toast('err', errText(e));
    } finally {
      setBusy(null);
    }
  };
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={6} />;
  const { press: p, versions, runs, current_title } = q.data;
  const open = runs.find((r) => r.status === 'pending' || r.status === 'proposed');
  return (
    <div className="evals">
      <div className="row-gap">
        <Button size="sm" variant="ghost" onClick={onBack}>
          ← Presses
        </Button>
        <span className="grow">
          <strong>{p.name}</strong> · <code>{p.repo}</code> · {p.branch} · presses on {TRIGGERS[p.trigger]}
        </span>
        <Button size="sm" variant="ghost" busy={busy === 'press'} disabled={!!open || !!busy} onClick={() => void act('press', () => api.post(`/docpress/${id}/press`, {}), 'Pressed: the release is with your AI worker')}>
          Press now
        </Button>
        <Button
          size="sm"
          variant="ghost"
          busy={busy === 'pause'}
          disabled={!!busy}
          onClick={() => void act('pause', () => api.patch(`/docpress/${id}`, { status: p.status === 'active' ? 'paused' : 'active' }), p.status === 'active' ? 'Paused' : 'Resumed')}
        >
          {p.status === 'active' ? 'Pause' : 'Resume'}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          busy={busy === 'delete'}
          disabled={!!busy}
          onClick={() => {
            if (window.confirm(`Stop pressing ${p.name}? Its versions, briefs and releases stay in your Library.`)) void act('delete', () => api.del(`/docpress/${id}`), 'Press removed').then(onBack);
          }}
        >
          Remove
        </Button>
      </div>
      {p.last_error ? <p className="small" style={{ color: 'var(--danger)' }}>{p.last_error}</p> : null}
      <section className="card">
        <div className="card-head">
          <h2>
            In use: v{p.current_version} <span className="muted small">up to date with {p.base_label}</span>
          </h2>
          {p.current_record_id && current_title ? (
            <Link to={`/library?r=${p.current_record_id}`}>Open in Library</Link>
          ) : (
            <Badge tone="warn">the version in use was deleted</Badge>
          )}
        </div>
        {!current_title ? (
          <Restart id={id} onDone={q.reload} />
        ) : !open ? (
          // Also when the version in use is still there: a branch whose history was rewritten can only be started again (QC380-3).
          <details>
            <summary className="small">Start again from a file (the version in use is kept, superseded)</summary>
            <Restart id={id} onDone={q.reload} />
          </details>
        ) : null}
        <details>
          <summary className="small">What the AI worker reads ({p.include.length ? `only ${p.include.join(', ')}` : 'every changed file'}, leaving out {p.exclude.length} patterns)</summary>
          <Patterns press={p} onSaved={q.reload} />
        </details>
      </section>
      {runId ? <RunPanel key={runId} runId={runId} onDecided={q.reload} /> : null}
      <section className="card">
        <div className="card-head">
          <h2>Releases pressed</h2>
        </div>
        {runs.length === 0 ? <p className="muted small">None yet. {p.trigger === 'manual' ? 'Press now when there is something new.' : 'The next release is pressed when it appears (checked every 15 minutes).'}</p> : null}
        {runs.length ? (
          <table className="table">
            <thead>
              <tr>
                <th>Release</th>
                <th>Commits</th>
                <th>Outcome</th>
                <th>Changes</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id}>
                  <td>
                    {r.from} → {r.to} <span className="muted small">· <Time value={r.created_at} /></span>
                  </td>
                  <td>{r.commits}</td>
                  <td>
                    <Badge tone={STATUS[r.status]!.tone}>{STATUS[r.status]!.label}</Badge>
                    {r.version ? <span className="small"> v{r.version}</span> : null}
                  </td>
                  <td className="small">{r.changes.length ? r.changes.slice(0, 4).join('; ') + (r.changes.length > 4 ? ` … (${r.changes.length})` : '') : <span className="muted">—</span>}</td>
                  <td>
                    {r.brief_record_id || r.version_record_id ? (
                      <Button size="sm" variant="ghost" onClick={() => navigate(withQuery(loc, { run: r.id }))}>
                        {r.status === 'proposed' ? 'Review' : 'Look'}
                      </Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </section>
      <section className="card">
        <div className="card-head">
          <h2>Versions</h2>
        </div>
        {versions.map((v) => (
          <div key={v.id} className="row-gap small evals-candidate">
            <Link to={`/library?r=${v.id}`} className="grow">
              {v.title}
            </Link>
            {v.in_use ? <Badge tone="ok">in use</Badge> : v.lifecycle_state === 'superseded' ? <Badge tone="warn">stale</Badge> : <Badge tone="neutral">{v.lifecycle_state}</Badge>}
            <Time value={v.created_at} />
          </div>
        ))}
      </section>
    </div>
  );
}

function Patterns({ press, onSaved }: { press: Press; onSaved: () => void }) {
  const toast = useToast();
  const [include, setInclude] = useState(press.include.join('\n'));
  const [exclude, setExclude] = useState(press.exclude.join('\n'));
  const [busy, setBusy] = useState(false);
  const lines = (s: string) => s.split('\n').map((l) => l.trim()).filter(Boolean);
  const save = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.patch(`/docpress/${press.id}`, { include: lines(include), exclude: lines(exclude) });
      toast('ok', 'Saved: the next release is read this way');
      onSaved();
    } catch (e) {
      toast('err', errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="evals-editor">
      <label className="small">
        Read only these (one pattern a line; empty: every changed file)
        <textarea rows={3} value={include} onChange={(e) => setInclude(e.target.value)} placeholder="src/**" disabled={busy} spellCheck={false} />
      </label>
      <label className="small">
        Leave out
        <textarea rows={6} value={exclude} onChange={(e) => setExclude(e.target.value)} disabled={busy} spellCheck={false} />
      </label>
      <div className="row-gap end">
        <Button size="sm" busy={busy} onClick={() => void save()}>
          Save patterns
        </Button>
      </div>
    </div>
  );
}

function Restart({ id, onDone }: { id: string; onDone: () => void }) {
  const toast = useToast();
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(false);
  const go = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.post(`/docpress/${id}/restart`, { path });
      toast('ok', 'Started again from that file');
      onDone();
    } catch (e) {
      toast('err', errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="row-gap">
      <input className="grow" value={path} onChange={(e) => setPath(e.target.value)} placeholder="Start again from a file: docs/user-guide.md" aria-label="File path" disabled={busy} />
      <Button size="sm" busy={busy} disabled={!path.trim()} onClick={() => void go()}>
        Start again
      </Button>
    </div>
  );
}

function RunPanel({ runId, onDecided }: { runId: string; onDecided: () => void }) {
  const q = useApi<RunDiff>(`/docpress/runs/${runId}`);
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  // The proposal as it is now whenever the window comes back (edited in another tab, say: QC377-5).
  useFocusReload(q.reload);
  const decide = async (d: 'accept' | 'reject') => {
    // The run on screen, and the proposal as shown here: an edit made to it since must be looked at first.
    const shown = q.data;
    if (busy || !shown || shown.run.id !== runId) return;
    setBusy(d);
    try {
      await api.post(`/docpress/runs/${shown.run.id}/${d}`, { revision_id: shown.after_revision_id ?? null });
      toast('ok', d === 'accept' ? 'Accepted: it is the version in use' : 'Rejected: the press stays where it was');
      q.reload();
      onDecided();
    } catch (e) {
      toast('err', errText(e));
      // Refused because the proposal or the version in use changed: shown as it is now before anything else is decided.
      if (e instanceof ApiError && e.status === 409) q.reload();
    } finally {
      setBusy(null);
    }
  };
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={6} />;
  const { run, brief, diff, too_large, before_id, after_id } = q.data;
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          {run.from} → {run.to}
          {run.version ? ` · proposed v${run.version}` : ''}
        </h2>
        {run.status === 'proposed' ? (
          <div className="row-gap">
            <Button size="sm" variant="ghost" busy={busy === 'reject'} disabled={!!busy} onClick={() => void decide('reject')}>
              Reject
            </Button>
            <Button size="sm" busy={busy === 'accept'} disabled={!!busy} onClick={() => void decide('accept')}>
              Accept
            </Button>
          </div>
        ) : (
          <Badge tone={STATUS[run.status]?.tone ?? 'neutral'}>{STATUS[run.status]?.label ?? run.status}</Badge>
        )}
      </div>
      {brief ? (
        <div className="evals-output">
          <h3>{brief.title}</h3>
          <Markdown text={brief.body_md} />
        </div>
      ) : null}
      {run.status === 'proposed' ? (
        <p className="muted small">
          You can edit the proposed version in the Library before accepting it{after_id ? (
            <>
              {' '}
              (<Link to={`/library?r=${after_id}`}>open it</Link>)
            </>
          ) : null}
          .
        </p>
      ) : null}
      {diff ? (
        <pre className="small docpress-diff" aria-label="Differences">
          {diff.map((d, i) => (
            <div key={i} className={d.op === '+' ? 'add' : d.op === '-' ? 'del' : d.op === '…' ? 'gap' : ''}>
              {d.op === '…' ? '…' : `${d.op} ${d.line}`}
            </div>
          ))}
        </pre>
      ) : too_large ? (
        <p className="muted small">
          Too many changes to show here: compare {before_id ? <Link to={`/library?r=${before_id}`}>the version in use</Link> : 'the version in use'} with{' '}
          {after_id ? <Link to={`/library?r=${after_id}`}>the proposal</Link> : 'the proposal'}.
        </p>
      ) : null}
    </section>
  );
}
