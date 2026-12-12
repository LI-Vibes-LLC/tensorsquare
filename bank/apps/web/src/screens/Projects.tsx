import { useState } from 'react';
import { api, ApiError } from '../api';
import { Icon } from '../components/Icon';
import { Badge, Button, Dialog, Empty, ErrorBox, ReviewBadge, Skeleton, Time, useToast } from '../components/ui';
import { plural, shortDate, showsReview } from '../format';
import { useApi } from '../hooks';
import { Link, useLocation } from '../router';
import type { Project, ProjectAlias, ProjectHub } from '../types';
import { BriefCard } from '../components/BriefCard';
import { CommitmentRow } from './Commitments';

export function Projects() {
  const hub = useLocation().query.get('p');
  return hub ? <ProjectHubView name={hub} /> : <ProjectList />;
}

function ProjectList() {
  const q = useApi<{ projects: Project[] }>('/projects');
  const aliases = useApi<{ aliases: ProjectAlias[] }>('/projects/aliases');
  const [renaming, setRenaming] = useState<string | null>(null);
  const projects = q.data?.projects ?? [];
  const reload = () => {
    q.reload();
    aliases.reload();
  };
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Projects</h1>
          <p className="muted">
            Records grouped by project, each with a current-state brief once ChatGPT has written one. Rename or merge a project to fix a folder name; the old name keeps
            mapping new records.
          </p>
        </div>
      </header>
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      <NewNames projects={projects.map((p) => p.project).filter((x): x is string => !!x)} onChanged={reload} />
      {!q.data && q.loading ? (
        <div className="project-grid">
          {Array.from({ length: 4 }, (_, i) => (
            <div key={i} className="card">
              <Skeleton lines={5} />
            </div>
          ))}
        </div>
      ) : null}
      {q.data && projects.length === 0 ? <Empty icon="projects" title="No projects yet">Records are grouped here once they carry a project.</Empty> : null}
      <div className="project-grid">
        {projects.map((p) => {
          const href = p.project ? `/projects?p=${encodeURIComponent(p.project)}` : '/library?project=(none)';
          return (
            <section key={p.project ?? '(none)'} className="card project">
              <div className="project-head-row">
                <Link to={href} className="project-head grow">
                  <span className="project-icon">
                    <Icon name="projects" />
                  </span>
                  <span className="grow">
                    <span className="project-name">{p.project ?? 'No project'}</span>
                    <span className="muted small">
                      {shortDate(p.earliest_at)} – {shortDate(p.latest_at)}
                    </span>
                  </span>
                  <Icon name="chevron" className="muted" />
                </Link>
                {p.project ? (
                  <Button size="sm" variant="ghost" icon="edit" aria-label={`Rename or merge ${p.project}`} onClick={() => setRenaming(p.project)}>
                    Rename
                  </Button>
                ) : null}
              </div>
              {p.brief ? (
                <Link to={`/library?r=${encodeURIComponent(p.brief.id)}`} className="project-brief">
                  <Icon name="layers" size={13} />
                  <span className="grow ellipsis">Current-state brief</span>
                  <span className="muted small">
                    <Time value={p.brief.updated_at} />
                  </span>
                </Link>
              ) : null}
              <div className="project-stats">
                <span>
                  <strong>{p.sources}</strong> source
                </span>
                <span>
                  <strong>{p.derived}</strong> derived
                </span>
                {p.needs_review ? <Badge tone="warn">{p.needs_review} to review</Badge> : null}
                {p.stale ? <Badge tone="warn">{p.stale} stale</Badge> : null}
                {p.fixtures ? <Badge tone="info">fixtures</Badge> : null}
              </div>
              <div className="project-sources">
                {p.source_names.map((s) => (
                  <span key={s} className="meta-pill">
                    {s}
                  </span>
                ))}
              </div>
              <ul className="project-recent">
                {p.recent.map((r) => (
                  <li key={r.id}>
                    <Link to={`/library?project=${encodeURIComponent(p.project ?? '(none)')}&r=${encodeURIComponent(r.id)}`} className="link-item">
                      <Icon name={r.kind === 'derived' ? 'sparkles' : 'file'} size={13} />
                      <span className="grow ellipsis">{r.title}</span>
                      {showsReview(r) ? <ReviewBadge state={r.review_state} /> : null}
                      <span className="muted small">
                        <Time value={r.at} />
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
              <div className="project-foot muted small">{plural(p.records, 'active record')}</div>
            </section>
          );
        })}
      </div>

      {aliases.data?.aliases.length ? <AliasCard aliases={aliases.data.aliases} onChanged={reload} /> : null}

      {renaming ? <RenameDialog from={renaming} projects={projects.map((p) => p.project).filter((x): x is string => !!x)} onClose={() => setRenaming(null)} onDone={reload} /> : null}
    </div>
  );
}

interface NewProjectName {
  name: string;
  records: number;
  first_seen: string;
  sources: string[];
  suggestion: string | null;
}

/**
 * Project names a source brought that haven't been decided on: kept as a project of their own, or taken as another name
 * for an existing one (its records move there, and later ones arrive there).
 */
function NewNames({ projects, onChanged }: { projects: string[]; onChanged: () => void }) {
  const q = useApi<{ names: NewProjectName[] }>('/projects/new-names');
  const [into, setInto] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useToast();
  const names = q.data?.names ?? [];
  if (!names.length) return null;
  const othersFor = (n: NewProjectName) => projects.filter((p) => p.toLowerCase() !== n.name.toLowerCase());
  // The project chosen, or the look-alike one while it is a project listed here.
  const targetFor = (n: NewProjectName) => into[n.name] ?? (n.suggestion && othersFor(n).includes(n.suggestion) ? n.suggestion : '');
  const decide = async (n: NewProjectName, decision: 'keep' | 'alias') => {
    const target = targetFor(n);
    setBusy(n.name);
    try {
      await api.post('/projects/new-names/decide', { name: n.name, decision, ...(decision === 'alias' ? { into: target } : {}) });
      toast('ok', decision === 'keep' ? `${n.name} kept as a project` : `${n.name} is now another name for ${target}`);
      q.reload();
      onChanged();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="card project-names">
      <h2>
        New project names <Badge tone="info">{names.length}</Badge>
      </h2>
      <p className="muted small">Sources named these projects for the first time. Keep each as a project, or make it another name for one you have.</p>
      <ul className="plain-list">
        {names.map((n) => {
          const others = othersFor(n);
          const target = targetFor(n);
          return (
            <li key={n.name} className="row-gap project-name-row">
              <Icon name="projects" className="muted" />
              <span className="grow">
                <strong>{n.name}</strong>{' '}
                <span className="muted small">
                  {plural(n.records, 'record')} from {n.sources.join(', ') || 'a source'} · first <Time value={n.first_seen} />
                </span>
              </span>
              <Button size="sm" busy={busy === n.name} onClick={() => void decide(n, 'keep')}>
                Keep as a project
              </Button>
              <select aria-label={`Project ${n.name} is another name for`} value={target} onChange={(e) => setInto({ ...into, [n.name]: e.target.value })}>
                <option value="">Another name for…</option>
                {others.map((p) => (
                  <option key={p} value={p}>
                    {p}
                    {p === n.suggestion ? ' (looks alike)' : ''}
                  </option>
                ))}
              </select>
              <Button size="sm" variant="ghost" disabled={!target || busy === n.name} onClick={() => void decide(n, 'alias')}>
                Merge
              </Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function RenameDialog({ from, projects, onClose, onDone }: { from: string; projects: string[]; onClose: () => void; onDone: () => void }) {
  const [to, setTo] = useState(from);
  const [none, setNone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const toast = useToast();
  const target = to.trim();
  const merging = !none && projects.some((p) => p !== from && p.toLowerCase() === target.toLowerCase());
  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const out = await api.post<{ records: number; policies: number }>('/projects/rename', { from, to: none ? null : target });
      toast(
        'ok',
        `${plural(out.records, 'record')} moved${none ? ' to no project' : ` to ${target}`}${out.policies ? `; ${plural(out.policies, 'bot policy', 'bot policies')} updated` : ''}.`,
      );
      onDone();
      onClose();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Rename ${from}`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon="check" busy={busy} disabled={!none && (!target || target === from)} onClick={() => void save()}>
            {none ? 'Move to no project' : merging ? `Merge into ${target}` : 'Rename'}
          </Button>
        </>
      }
    >
      <label className="field">
        <span>New name, or an existing project to merge into</span>
        <input value={to} onChange={(e) => setTo(e.target.value)} maxLength={80} disabled={none} list="project-names" autoFocus />
        <datalist id="project-names">
          {projects
            .filter((p) => p !== from)
            .map((p) => (
              <option key={p} value={p} />
            ))}
        </datalist>
      </label>
      <label className="check">
        <input type="checkbox" checked={none} onChange={(e) => setNone(e.target.checked)} />
        It isn't a project (a folder name such as System32): move its records to no project
      </label>
      <p className="muted small">
        Every record under "{from}" moves, bots' rules naming it follow, and "{from}" becomes an alias, so records that arrive under that name later land in the right place.
        Summaries built on these records are marked out of date and rewritten.
      </p>
      {error ? (
        <div className="form-error" role="alert">
          {error}
        </div>
      ) : null}
    </Dialog>
  );
}

function AliasCard({ aliases, onChanged }: { aliases: ProjectAlias[]; onChanged: () => void }) {
  const toast = useToast();
  const remove = async (alias: string) => {
    try {
      await api.del(`/projects/aliases/${encodeURIComponent(alias)}`);
      onChanged();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    }
  };
  return (
    <section className="card alias-card">
      <div className="card-head">
        <h2 className="agent-title">
          <Icon name="link" /> Project names that map elsewhere
        </h2>
      </div>
      <p className="muted small">Records arriving under the name on the left are filed under the project on the right.</p>
      <ul className="alias-list">
        {aliases.map((a) => (
          <li key={a.alias}>
            <code>{a.alias}</code>
            <Icon name="chevron" size={13} className="muted" />
            {a.canonical ? <strong>{a.canonical}</strong> : <span className="muted">no project</span>}
            <span className="grow" />
            <Button size="sm" variant="ghost" icon="x" aria-label={`Remove alias ${a.alias}`} onClick={() => void remove(a.alias)}>
              Remove
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** A project's hub: its brief, what's open and decided, who's involved, watches and a timeline by month. */
function ProjectHubView({ name }: { name: string }) {
  const q = useApi<ProjectHub>(`/projects/hub?name=${encodeURIComponent(name)}`);
  const h = q.data;
  const months = new Map<string, ProjectHub['timeline']>();
  for (const t of h?.timeline ?? []) {
    const k = t.at.slice(0, 7);
    months.set(k, [...(months.get(k) ?? []), t]);
  }
  const monthName = (k: string) => new Date(`${k}-01T00:00:00Z`).toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
  return (
    <div className="page project-hub">
      <header className="page-head">
        <div>
          <p className="muted small">
            <Link to="/projects">Projects</Link> /
          </p>
          <h1>{name}</h1>
          {h ? (
            <p className="muted">
              {plural(h.counts.records, 'record')} · {shortDate(h.counts.earliest_at)} – {shortDate(h.counts.latest_at)}
              {h.counts.needs_review ? ` · ${h.counts.needs_review} to review` : ''}
            </p>
          ) : null}
        </div>
        <Link to={`/library?project=${encodeURIComponent(name)}`} className="btn btn-secondary btn-sm">
          <Icon name="library" size={14} /> All records
        </Link>
      </header>
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!h && q.loading ? <Skeleton lines={10} /> : null}
      {h ? (
        <>
          <BriefCard name={name} h={h} onChanged={q.reload} />
          <div className="grid-2">
            <section className="card">
              <div className="card-head">
                <h2>Open</h2>
                <Link to="/commitments" className="link-btn small">
                  {plural(h.open.length, 'commitment')}
                </Link>
              </div>
              {h.open.length ? (
                <ul className="commit-list">
                  {h.open.map((c) => (
                    <CommitmentRow key={c.id} c={c} onChanged={q.reload} compact />
                  ))}
                </ul>
              ) : (
                <p className="muted">Nothing open.</p>
              )}
            </section>
            <section className="card">
              <div className="card-head">
                <h2>Decided</h2>
                <span className="muted small">{h.decisions.length}</span>
              </div>
              {h.decisions.length ? (
                <ul className="commit-list">
                  {h.decisions.map((c) => (
                    <CommitmentRow key={c.id} c={c} onChanged={q.reload} compact />
                  ))}
                </ul>
              ) : (
                <p className="muted">No decisions recorded yet.</p>
              )}
            </section>
          </div>
          <div className="grid-2">
            <section className="card">
              <div className="card-head">
                <h2>People</h2>
              </div>
              {h.people.length ? (
                <ul className="today-list">
                  {h.people.map((p) => (
                    <li key={p.id}>
                      <Link to={`/people?e=${encodeURIComponent(p.id)}`} className="today-item">
                        <Icon name={p.kind === 'person' ? 'user' : 'projects'} className="muted" />
                        <span className="grow ellipsis">
                          {p.name}
                          {p.roles ? <span className="muted small"> · {p.roles.split(',')[0]}</span> : null}
                        </span>
                        <span className="muted small today-meta">{plural(p.mentions, 'record')}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">No one found yet.</p>
              )}
            </section>
            <section className="card">
              <div className="card-head">
                <h2>Sources</h2>
              </div>
              <div className="chips">
                {h.sources.map((s) => (
                  <Link key={s.source} to={`/library?project=${encodeURIComponent(name)}&source=${encodeURIComponent(s.source)}`} className="chip">
                    {s.source} <span className="muted">{s.n}</span>
                  </Link>
                ))}
              </div>
              {h.watches.length ? (
                <>
                  <h3 className="section-label">Watching</h3>
                  {h.watches.map((w) => (
                    <p key={w.id} className="small">
                      <Icon name="eye" size={13} /> {w.question} {w.unseen ? <Badge tone="accent">{w.unseen} new</Badge> : null}
                    </p>
                  ))}
                </>
              ) : null}
            </section>
          </div>
          <section className="card">
            <div className="card-head">
              <h2>Timeline</h2>
            </div>
            {[...months.entries()].map(([k, items]) => (
              <div key={k} className="hub-month">
                <h3 className="section-label">{monthName(k)}</h3>
                <ul className="today-list">
                  {items.map((t) => (
                    <li key={t.id}>
                      <Link to={`/library?project=${encodeURIComponent(name)}&r=${encodeURIComponent(t.id)}`} className="today-item">
                        <Icon name={t.kind === 'derived' ? 'sparkles' : 'file'} size={13} />
                        <span className="grow ellipsis">{t.title}</span>
                        <span className="muted small today-meta">
                          {t.type} · {shortDate(t.at)}
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </section>
        </>
      ) : null}
    </div>
  );
}