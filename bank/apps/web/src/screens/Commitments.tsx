import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { Icon } from '../components/Icon';
import { Badge, Button, Empty, ErrorBox, Skeleton, Tabs, Time, useToast } from '../components/ui';
import { plural } from '../format';
import { useApi } from '../hooks';
import { Link, navigate, useLocation, withQuery } from '../router';
import type { Commitment, CommitmentCounts } from '../types';

type Tab = 'open' | 'done' | 'decisions';
const PAGE = 200;

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Open commitments in groups by when they're due. */
function groups(items: Commitment[]): { title: string; tone: 'err' | 'warn' | 'neutral'; items: Commitment[] }[] {
  const t = today();
  const week = new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10);
  const out = [
    { title: 'Overdue', tone: 'err' as const, items: items.filter((c) => c.due_date && c.due_date < t) },
    { title: 'Due this week', tone: 'warn' as const, items: items.filter((c) => c.due_date && c.due_date >= t && c.due_date <= week) },
    { title: 'Later', tone: 'neutral' as const, items: items.filter((c) => c.due_date && c.due_date > week) },
    { title: 'No date', tone: 'neutral' as const, items: items.filter((c) => !c.due_date) },
  ];
  return out.filter((g) => g.items.length);
}

export function Commitments() {
  // The tab is in the address (?tab=done|decisions), so the palette and Today's "Decision log" can open it.
  const loc = useLocation();
  const asked = loc.query.get('tab');
  const tab: Tab = asked === 'done' || asked === 'decisions' ? asked : 'open';
  const [page, setPage] = useState(0);
  const setTab = (t: Tab) => {
    setPage(0);
    navigate(withQuery(loc, { tab: t === 'open' ? null : t }), { replace: true });
  };
  const base = tab === 'decisions' ? '/commitments?kind=decision' : `/commitments?kind=commitment&status=${tab === 'done' ? 'closed' : 'open'}`;
  const q = useApi<{ items: Commitment[]; total: number; offset: number; counts: CommitmentCounts }>(`${base}&limit=${PAGE}&offset=${page * PAGE}`);
  // Done and dropped come from the server as such (status=closed), not filtered out of a capped list of everything.
  const items = q.data?.items ?? [];
  const counts = q.data?.counts;
  const total = q.data?.total ?? 0;
  // A page emptied by the owner's own changes (the last items ticked off) steps back to one that has items:
  // only on this page's own answer (the previous page's stays in the query while the next one loads).
  useEffect(() => {
    if (q.data && q.data.offset === page * PAGE && !q.data.items.length && page > 0) setPage((p) => Math.max(0, Math.min(p - 1, Math.ceil(total / PAGE) - 1)));
  }, [q.data, page, total]);
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Commitments</h1>
          <p className="muted">
            What you and the people you work with promised, and what was decided and why: read from your records by ChatGPT, each with the words it came from.
          </p>
        </div>
      </header>
      <Tabs<Tab>
        label="Commitments"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'open', label: 'Open', ...(counts ? { count: counts.open } : {}) },
          { id: 'done', label: 'Done and dropped' },
          { id: 'decisions', label: 'Decisions' },
        ]}
      />
      {counts && tab === 'open' && (counts.overdue || counts.due_week) ? (
        <p className="muted small">
          {counts.overdue ? <Badge tone="err">{counts.overdue} overdue</Badge> : null} {counts.due_week ? <Badge tone="warn">{counts.due_week} due this week</Badge> : null}
        </p>
      ) : null}
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!q.data && q.loading ? <Skeleton lines={6} /> : null}
      {q.data && items.length === 0 ? (
        <Empty icon="check" title={tab === 'decisions' ? 'No decisions yet' : tab === 'done' ? 'Nothing done or dropped yet' : 'Nothing open'}>
          ChatGPT reads new and changed records for commitments and decisions on its scheduled runs; they appear here.
        </Empty>
      ) : null}
      {q.data && items.length && tab === 'open'
        ? groups(items).map((g) => (
            <section key={g.title} className="card">
              <div className="card-head">
                <h2>{g.title}</h2>
                <Badge tone={g.tone}>{g.items.length}</Badge>
              </div>
              <ul className="commit-list">
                {g.items.map((c) => (
                  <CommitmentRow key={c.id} c={c} onChanged={q.reload} />
                ))}
              </ul>
            </section>
          ))
        : null}
      {q.data && items.length && tab !== 'open' ? (
        <section className="card">
          <ul className="commit-list">
            {items.map((c) => (
              <CommitmentRow key={c.id} c={c} onChanged={q.reload} />
            ))}
          </ul>
        </section>
      ) : null}
      {q.data && total > PAGE ? (
        <div className="row-gap">
          <span className="muted small">
            Showing {page * PAGE + 1}–{page * PAGE + items.length} of {total}
          </span>
          <span className="grow" />
          <Button size="sm" variant="ghost" disabled={page === 0 || q.loading} onClick={() => setPage((p) => Math.max(0, p - 1))}>
            Previous
          </Button>
          <Button size="sm" variant="ghost" disabled={(page + 1) * PAGE >= total || q.loading} onClick={() => setPage((p) => p + 1)}>
            Next
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function CommitmentRow({ c, onChanged, compact }: { c: Commitment; onChanged: () => void; compact?: boolean }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(c.text);
  const [due, setDue] = useState(c.due_date ?? '');
  // Each editing session starts from the commitment as it is now (a rereading may have changed it since).
  const [base, setBase] = useState({ text: c.text, due: c.due_date ?? '', updated_at: c.updated_at });
  const openEditor = () => {
    const now = { text: c.text, due: c.due_date ?? '', updated_at: c.updated_at };
    setBase(now);
    setText(now.text);
    setDue(now.due);
    setEditing(true);
  };
  const patch = async (body: Record<string, unknown>, done?: string) => {
    setBusy(true);
    try {
      // Against the version shown (the editor's, when it is open): a change since is refused, and the draft kept.
      await api.patch(`/commitments/${c.id}`, { ...body, expected_updated_at: editing ? base.updated_at : c.updated_at });
      if (done) toast('ok', done);
      setEditing(false);
      onChanged();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  // Releases a held item as the owner saw it (refused if it changed since).
  const release = async () => {
    setBusy(true);
    try {
      await api.post(`/commitments/${c.id}/release`, { expected_updated_at: c.updated_at });
      toast('ok', 'Released to your apps');
      onChanged();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const overdue = c.kind === 'commitment' && c.status === 'open' && !!c.due_date && c.due_date < today();
  return (
    <li className={`commit-row status-${c.status}`}>
      {c.kind === 'commitment' ? (
        <input
          type="checkbox"
          className="commit-check"
          checked={c.status === 'done'}
          disabled={busy}
          aria-label={c.status === 'done' ? `Reopen: ${c.text}` : `Done: ${c.text}`}
          onChange={() => void patch({ status: c.status === 'done' ? 'open' : 'done' }, c.status === 'done' ? 'Reopened' : 'Done')}
        />
      ) : (
        <Icon name="check" className="muted" />
      )}
      <div className="grow">
        {editing ? (
          <form
            className="row-gap"
            onSubmit={(e) => {
              e.preventDefault();
              // Only what was changed: a field left alone keeps whatever it is now.
              const body: Record<string, unknown> = {};
              if (text.trim() !== base.text) body.text = text.trim();
              if (due !== base.due) body.due_date = due || null;
              if (Object.keys(body).length) void patch(body, 'Saved');
              else setEditing(false);
            }}
          >
            <input className="grow" value={text} onChange={(e) => setText(e.target.value)} maxLength={300} aria-label="Text" disabled={busy} />
            {c.kind === 'commitment' ? <input type="date" value={due} min="2000-01-02" max="2099-12-31" onChange={(e) => setDue(e.target.value)} aria-label="Due date" disabled={busy} /> : null}
            <Button size="sm" type="submit" busy={busy}>
              Save
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </form>
        ) : (
          <div className="commit-text">
            {c.text}
            {c.who ? <span className="muted"> · {c.who === 'me' ? 'you' : c.who}</span> : null}
            {c.due_date ? (
              <Badge tone={overdue ? 'err' : 'neutral'} icon="clock">
                {c.due_date}
              </Badge>
            ) : null}
            {c.status === 'dropped' ? <Badge tone="neutral">dropped</Badge> : null}
            {c.held === 1 ? (
              <Badge tone="warn" icon="shield">
                held from apps
              </Badge>
            ) : null}
          </div>
        )}
        {c.why ? <div className="muted small">Why: {c.why}</div> : null}
        {!compact ? (
          <div className="muted small commit-source">
            <span className="commit-quote">“{c.quote}”</span> · <Link to={`/library?r=${encodeURIComponent(c.source_record_id)}`}>{c.source_title ?? c.source_record_id}</Link>
            {c.project ? ` · ${c.project}` : ''} · <Time value={c.created_at} />
          </div>
        ) : (
          <div className="muted small">
            <Link to={`/library?r=${encodeURIComponent(c.source_record_id)}`}>{c.source_title ?? c.source_record_id}</Link>
          </div>
        )}
      </div>
      {!compact && !editing ? (
        <div className="row-gap">
          <Button size="sm" variant="ghost" icon="edit" aria-label="Edit" onClick={openEditor} />
          {c.held === 1 ? (
            <Button
              size="sm"
              variant="ghost"
              busy={busy}
              title="A record it cites was released from a hold, so your apps don't see it. Check it, then release it."
              onClick={() => void release()}
            >
              Release to apps
            </Button>
          ) : null}
          {c.kind === 'commitment' && c.status === 'open' ? (
            <Button size="sm" variant="ghost" icon="x" busy={busy} onClick={() => void patch({ status: 'dropped' }, 'Dropped')}>
              Drop
            </Button>
          ) : c.status === 'dropped' ? (
            <Button size="sm" variant="ghost" icon="refresh" busy={busy} onClick={() => void patch({ status: 'open' }, 'Reopened')}>
              Reopen
            </Button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

export function commitmentSummary(n: CommitmentCounts): string {
  return [n.overdue ? `${n.overdue} overdue` : '', n.due_week ? `${n.due_week} due this week` : '', `${n.open} open`].filter(Boolean).join(' · ');
}
