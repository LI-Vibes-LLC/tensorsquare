import { useState } from 'react';
import { api, ApiError } from '../api';
import { Icon } from '../components/Icon';
import { Badge, Button, Empty, ErrorBox, Skeleton, Time, useToast } from '../components/ui';
import { plural } from '../format';
import { useApi, useDebounced } from '../hooks';
import { Link, navigate, useLocation } from '../router';
import type { EntityDetail, EntitySummary } from '../types';
import { CommitmentRow } from './Commitments';

type Kind = '' | 'person' | 'organization';

export function People() {
  const loc = useLocation();
  const selected = loc.query.get('e');
  const [q, setQ] = useState('');
  const [kind, setKind] = useState<Kind>('');
  const query = useDebounced(q, 200);
  const list = useApi<{ entities: EntitySummary[] }>(`/people?${new URLSearchParams({ ...(query.trim() ? { q: query.trim() } : {}), ...(kind ? { kind } : {}) })}`);
  const open = (id: string | null) => navigate(id ? `/people?e=${encodeURIComponent(id)}` : '/people');
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>People</h1>
          <p className="muted">The people and organizations in your records: who they are, where they come up, and what's open with them.</p>
        </div>
      </header>
      <div className="row-gap people-filters">
        <input className="grow" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a name" aria-label="Find a name" />
        <div className="seg" role="group" aria-label="Kind">
          {(
            [
              ['', 'All'],
              ['person', 'People'],
              ['organization', 'Organizations'],
            ] as const
          ).map(([k, label]) => (
            <button key={k || 'all'} type="button" className={kind === k ? 'on' : undefined} aria-pressed={kind === k} onClick={() => setKind(k)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      {list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : null}
      <Duplicates onChanged={list.reload} />
      <div className={selected ? 'people-split open' : 'people-split'}>
        <section className="card people-list">
          {!list.data && list.loading ? <Skeleton lines={8} /> : null}
          {list.data && list.data.entities.length === 0 ? (
            <Empty icon="user" title={query ? 'No one by that name' : 'No people yet'}>
              ChatGPT finds the people and organizations in your records on its scheduled runs, with commitments and decisions.
            </Empty>
          ) : null}
          <ul className="today-list">
            {list.data?.entities.map((e) => (
              <li key={e.id}>
                <button type="button" className={selected === e.id ? 'today-item people-item active' : 'today-item people-item'} onClick={() => open(e.id)}>
                  <Icon name={e.kind === 'person' ? 'user' : 'projects'} className="muted" />
                  <span className="grow ellipsis">
                    {e.name}
                    {e.roles ? <span className="muted small"> · {e.roles.split(',')[0]}</span> : null}
                  </span>
                  <span className="muted small today-meta">{plural(e.mentions, 'record')}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
        {/* Keyed by the person: switching people starts a fresh panel (no draft carries over). */}
        {selected ? <EntityPanel key={selected} id={selected} all={list.data?.entities ?? []} onClose={() => open(null)} onChanged={list.reload} /> : null}
      </div>
    </div>
  );
}

interface DuplicateCandidate {
  keep: { id: string; name: string; mentions: number };
  merge: { id: string; name: string; mentions: number };
  kind: 'person' | 'organization';
  reason: 'same_name' | 'acronym' | 'part_of_name' | 'spelling';
  names: [string, string];
}

const REASON: Record<DuplicateCandidate['reason'], string> = {
  same_name: 'the same name',
  acronym: 'initials of the same name',
  part_of_name: 'one name starts the other',
  spelling: 'a one-letter difference',
};

/** Entries that look like one person or organization: merge them (into the more mentioned), or say they differ. */
function Duplicates({ onChanged }: { onChanged: () => void }) {
  const q = useApi<{ candidates: DuplicateCandidate[] }>('/people/duplicates');
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useToast();
  const list = q.data?.candidates ?? [];
  if (!list.length) return null;
  const act = async (c: DuplicateCandidate, how: 'merge' | 'dismiss') => {
    setBusy(`${c.keep.id}:${c.merge.id}`);
    try {
      if (how === 'merge') await api.post(`/people/${encodeURIComponent(c.merge.id)}/merge`, { into: c.keep.id });
      else await api.post('/people/duplicates/dismiss', { a: c.keep.id, b: c.merge.id });
      toast('ok', how === 'merge' ? `${c.merge.name} merged into ${c.keep.name}` : `${c.keep.name} and ${c.merge.name} kept apart`);
      q.reload();
      onChanged();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="card people-dupes">
      <h2>
        Possible duplicates <Badge tone="info">{list.length}</Badge>
      </h2>
      <p className="muted small">Records spell some names more than one way. Merging keeps every mention, alias and note under one entry.</p>
      <ul className="plain-list">
        {list.map((c) => {
          const key = `${c.keep.id}:${c.merge.id}`;
          return (
            <li key={key} className="row-gap people-dupe">
              <Icon name={c.kind === 'person' ? 'user' : 'projects'} className="muted" />
              <span className="grow">
                <strong>{c.names[1]}</strong> ({plural(c.merge.mentions, 'record')}) and <strong>{c.names[0]}</strong> ({plural(c.keep.mentions, 'record')})
                <span className="muted small"> · {REASON[c.reason]}</span>
              </span>
              <Button size="sm" icon="check" busy={busy === key} onClick={() => void act(c, 'merge')}>
                Merge into {c.keep.name}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy === key} onClick={() => void act(c, 'dismiss')}>
                Not the same
              </Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function EntityPanel({ id, all, onClose, onChanged }: { id: string; all: EntitySummary[]; onClose: () => void; onChanged: () => void }) {
  const q = useApi<EntityDetail>(`/people/${encodeURIComponent(id)}`);
  const e = q.data;
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  // One alias per line (a name may hold a comma, such as "Doe, Jane"); sent only if changed, so saving a note never
  // rewrites them.
  const [aliases, setAliases] = useState('');
  const [aliasesOpened, setAliasesOpened] = useState('');
  const [note, setNote] = useState('');
  // What the editor opened with (the person's version, name and note): only what changed is sent, against that version.
  const [opened, setOpened] = useState<{ updated_at: string; name: string; note: string } | null>(null);
  const [mergeInto, setMergeInto] = useState('');
  const [busy, setBusy] = useState(false);
  // The draft starts from the person as loaded when the editor opens, and is left alone by reloads meanwhile (ticking off
  // one of their commitments reloads them): closing discards it, saving or switching person ends it.
  const openEditor = () => {
    if (!e) return;
    setName(e.name);
    setAliases(e.aliases.join('\n'));
    setAliasesOpened(e.aliases.join('\n'));
    setNote(e.note ?? '');
    setOpened({ updated_at: e.updated_at, name: e.name, note: e.note ?? '' });
    setEditing(true);
  };
  // Changes go to the person the panel has loaded, and only once it has loaded the one selected.
  const ready = !!e && e.id === id;
  const save = async () => {
    if (!ready) return;
    setBusy(true);
    try {
      await api.patch(`/people/${encodeURIComponent(e!.id)}`, {
        expected_updated_at: opened?.updated_at ?? e!.updated_at,
        ...(name.trim() !== (opened?.name ?? e!.name) ? { name: name.trim() } : {}),
        ...(note.trim() !== (opened?.note ?? '').trim() ? { note: note.trim() || null } : {}),
        ...(aliases !== aliasesOpened
          ? {
              aliases: aliases
                .split(/\r?\n/)
                .map((a) => a.trim())
                .filter((a) => a.length >= 2),
            }
          : {}),
      });
      toast('ok', 'Saved');
      setEditing(false);
      q.reload();
      onChanged();
    } catch (err) {
      toast('err', err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  // Releases a held note as the owner saw it (refused if the person changed since).
  const releaseNote = async () => {
    if (!ready) return;
    setBusy(true);
    try {
      await api.post(`/people/${encodeURIComponent(e!.id)}/release-note`, { expected_updated_at: e!.updated_at });
      toast('ok', 'Released to your apps');
      q.reload();
    } catch (err) {
      toast('err', err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const merge = async () => {
    if (!mergeInto || !ready) return;
    setBusy(true);
    try {
      await api.post(`/people/${encodeURIComponent(e!.id)}/merge`, { into: mergeInto });
      toast('ok', 'Merged');
      onChanged();
      navigate(`/people?e=${encodeURIComponent(mergeInto)}`);
    } catch (err) {
      toast('err', err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card people-panel" aria-label="Details">
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!e && q.loading ? <Skeleton lines={8} /> : null}
      {e ? (
        <>
          <div className="card-head">
            <h2>
              <Icon name={e.kind === 'person' ? 'user' : 'projects'} /> {e.name} <Badge tone="info">{e.kind}</Badge>
            </h2>
            <div className="row-gap">
              <Button size="sm" variant="ghost" icon="edit" onClick={() => (editing ? setEditing(false) : openEditor())}>
                {editing ? 'Close' : 'Edit'}
              </Button>
              <Button size="sm" variant="ghost" icon="x" aria-label="Close" onClick={onClose} />
            </div>
          </div>
          {e.aliases.length && !editing ? <p className="muted small">Also: {e.aliases.join(', ')}</p> : null}
          {e.note && !editing ? <p className="people-note">{e.note}</p> : null}
          {e.note && e.note_held === 1 && !editing ? (
            <div className="callout tone-warn">
              <Icon name="shield" />
              <div className="callout-body">
                Your apps and bots don't see this note: it may quote text TensorBank couldn't verify (it was restored from a
                backup, or a record it cites was released from a hold). Check it, then release it.
              </div>
              <Button size="sm" variant="ghost" busy={busy} onClick={() => void releaseNote()}>
                Release to apps
              </Button>
            </div>
          ) : null}
          {editing ? (
            <form
              className="people-edit"
              onSubmit={(ev) => {
                ev.preventDefault();
                void save();
              }}
            >
              <label className="field">
                <span>Name</span>
                {/* Not editable while saving: what is typed then would be lost when the editor closes on success (QC365-2). */}
                <input value={name} onChange={(ev) => setName(ev.target.value)} maxLength={120} disabled={busy} />
              </label>
              <label className="field">
                <span>Also known as (one per line)</span>
                <textarea value={aliases} onChange={(ev) => setAliases(ev.target.value)} rows={3} placeholder={'Ana L.\nAna from Acme'} disabled={busy} />
              </label>
              <label className="field">
                <span>Your note</span>
                <textarea value={note} onChange={(ev) => setNote(ev.target.value)} rows={3} maxLength={8000} disabled={busy} placeholder="Who they are to you, what to remember." />
              </label>
              <div className="row-gap">
                <Button type="submit" size="sm" variant="primary" busy={busy} disabled={!ready}>
                  Save
                </Button>
              </div>
              <h3 className="section-label">Merge a duplicate</h3>
              <div className="row-gap">
                <select value={mergeInto} onChange={(ev) => setMergeInto(ev.target.value)} aria-label="Merge into">
                  <option value="">Merge {e.name} into…</option>
                  {all
                    .filter((x) => x.id !== e.id && x.kind === e.kind)
                    .map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.name}
                      </option>
                    ))}
                </select>
                <Button size="sm" disabled={!mergeInto || !ready} busy={busy} onClick={() => void merge()}>
                  Merge
                </Button>
              </div>
            </form>
          ) : null}
          <div className="chips">
            <Badge tone="neutral">{plural(e.mentions.length, 'record')}</Badge>
            {e.projects.map((p) => (
              <Link key={p.project} to={`/library?project=${encodeURIComponent(p.project)}`} className="chip">
                {p.project} <span className="muted">{p.n}</span>
              </Link>
            ))}
          </div>
          {e.commitments.length ? (
            <>
              <h3 className="section-label">Commitments</h3>
              <ul className="commit-list">
                {e.commitments.map((c) => (
                  <CommitmentRow key={c.id} c={c} onChanged={q.reload} compact />
                ))}
              </ul>
            </>
          ) : null}
          <h3 className="section-label">Where they come up</h3>
          <ul className="people-mentions">
            {e.mentions.map((m) => (
              <li key={m.record_id}>
                <Link to={`/library?r=${encodeURIComponent(m.record_id)}`}>{m.title}</Link>
                <span className="muted small">
                  {' '}
                  · <Time value={m.at} />
                  {m.project ? ` · ${m.project}` : ''}
                </span>
                {m.role || m.organization ? (
                  <div className="small">
                    {[m.role, m.organization].filter(Boolean).join(', ')}
                  </div>
                ) : null}
                <div className="muted small commit-quote">“{m.quote}”</div>
              </li>
            ))}
          </ul>
          {e.related.length ? (
            <>
              <h3 className="section-label">Often with</h3>
              <div className="chips">
                {e.related.map((r) => (
                  <Link key={r.id} to={`/people?e=${encodeURIComponent(r.id)}`} className="chip">
                    {r.name} <span className="muted">{r.shared}</span>
                  </Link>
                ))}
              </div>
            </>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
