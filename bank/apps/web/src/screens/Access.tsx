import { useState } from 'react';
import { api, ApiError } from '../api';
import { Icon } from '../components/Icon';
import { Badge, Button, Dialog, ErrorBox, ReviewBadge, Skeleton, Time, useToast } from '../components/ui';
import { plural } from '../format';
import { useApi } from '../hooks';
import { Link } from '../router';

interface AccessConnection {
  id: string;
  name: string;
  kind: string;
  status: string;
  /** A sub-bot: the primary bot it works under (shown under it). */
  parent_id: string | null;
  platform: string | null;
  searches: number;
  reads: number;
  denied: number;
  saves: number;
  distinct_records: number;
  via_connection: number;
  last_at: string | null;
  sensitive_reads: number;
  daily: { day: string; reads: number; searches: number }[];
  top_records: { id: string; title: string | null; n: number; last_at: string }[];
  recent_queries: { query: string | null; results: number | null; at: string }[];
}

interface AccessData {
  since: string;
  days: number;
  connections: AccessConnection[];
  alerts: { level: 'warn' | 'info'; connection: string; title: string; detail: string }[];
}

/** Each primary bot followed by its sub-bots (as Agents shows them); a sub-bot whose primary isn't listed stays where it is. */
function orderedConnections(list: AccessConnection[]): AccessConnection[] {
  const ids = new Set(list.map((c) => c.id));
  const out: AccessConnection[] = [];
  for (const c of list) {
    if (c.parent_id && ids.has(c.parent_id)) continue;
    out.push(c, ...list.filter((s) => s.parent_id === c.id));
  }
  return out;
}

/** What every app and bot searched for and read, and anything unusual. */
export function Access() {
  const [days, setDays] = useState(7);
  const q = useApi<AccessData>(`/access?days=${days}`);
  const d = q.data;
  const toast = useToast();
  const [removing, setRemoving] = useState<AccessConnection | null>(null);
  const [renaming, setRenaming] = useState<AccessConnection | null>(null);
  const [providedFor, setProvidedFor] = useState<AccessConnection | null>(null);
  const [newName, setNewName] = useState('');
  const rename = async (c: AccessConnection) => {
    setBusy(true);
    try {
      const out = await api.put<{ name: string }>(`/connections/${encodeURIComponent(c.id)}/name`, { name: newName.trim() });
      toast('ok', `Renamed to ${out.name}.`);
      setRenaming(null);
      q.reload();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const [busy, setBusy] = useState(false);
  const remove = async (c: AccessConnection) => {
    setBusy(true);
    try {
      const out = await api.del<{ removed: boolean; saves_kept: number }>(`/connections/${encodeURIComponent(c.id)}`);
      toast('ok', out.saves_kept ? `Removed ${c.name}. The ${plural(out.saves_kept, 'record')} it saved stay.` : `Removed ${c.name}.`);
      setRemoving(null);
      q.reload();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Access</h1>
          <p className="muted">What each app and bot searched for and read, the records it read most, and anything unusual. From the audit log.</p>
        </div>
        <div className="seg" role="group" aria-label="Period">
          {[7, 30, 90].map((n) => (
            <button key={n} type="button" className={days === n ? 'on' : undefined} aria-pressed={days === n} onClick={() => setDays(n)}>
              {n} days
            </button>
          ))}
        </div>
      </header>
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!d && q.loading ? <Skeleton lines={8} /> : null}
      {d ? (
        <>
          {d.alerts.length ? (
            <section className="card">
              <div className="card-head">
                <h2>Worth a look</h2>
              </div>
              <ul className="attention">
                {d.alerts.map((a) => (
                  <li key={a.title}>
                    <div className={`attn tone-${a.level}`}>
                      <Icon name={a.level === 'warn' ? 'alert' : 'info'} />
                      <div className="grow">
                        <div className="attn-title">{a.title}</div>
                        <div className="attn-detail">{a.detail}</div>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {orderedConnections(d.connections).map((c) => {
            const max = Math.max(1, ...c.daily.map((x) => x.reads + x.searches));
            return (
              <section key={c.id} className={c.parent_id ? 'card access-card access-sub' : 'card access-card'}>
                <div className="card-head">
                  <h2>
                    <Icon name={c.kind === 'agent' ? 'bot' : 'sparkles'} /> {c.name} <Badge tone="violet">{c.platform === 'chatgpt-dot' ? 'ChatGPT dot' : c.kind}</Badge>
                    {c.parent_id ? <Badge tone="accent" icon="link">sub-bot of {d.connections.find((p) => p.id === c.parent_id)?.name ?? 'a bot'}</Badge> : null}
                    {c.status !== 'active' ? <Badge tone="neutral">{c.status}</Badge> : null}
                  </h2>
                  <span className="row-gap">
                    <span className="muted small">{c.last_at ? <>last <Time value={c.last_at} /></> : 'no calls'}</span>
                    <Button size="sm" variant="ghost" icon="history" onClick={() => setProvidedFor(c)} title={`The records ${c.name} was given, call by call`}>
                      What was provided
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="edit"
                      onClick={() => {
                        setNewName(c.name);
                        setRenaming(c);
                      }}
                      title={`Rename ${c.name}`}
                    >
                      Rename
                    </Button>
                    <Button size="sm" variant="ghost" icon="x" onClick={() => setRemoving(c)} title={`Remove ${c.name}: revoke its access and take it off this list`}>
                      Remove
                    </Button>
                  </span>
                </div>
                <div className="access-stats">
                  <span>{plural(c.searches, 'search', 'searches')}</span>
                  <span>
                    {plural(c.reads, 'read')} ({plural(c.distinct_records, 'record')})
                  </span>
                  <span>{plural(c.saves, 'save')}</span>
                  {c.denied ? <Badge tone="warn">{c.denied} refused</Badge> : null}
                  {c.sensitive_reads ? <Badge tone="info">{c.sensitive_reads} sensitive</Badge> : null}
                  {c.via_connection ? <span className="muted small">{c.via_connection} calls through your ChatGPT connection</span> : null}
                </div>
                {c.daily.length ? (
                  <div className="access-bars" aria-label="Calls per day">
                    {c.daily.map((x) => (
                      <span key={x.day} className="access-bar" style={{ height: `${Math.max(6, ((x.reads + x.searches) / max) * 100)}%` }} title={`${x.day}: ${x.reads} reads, ${x.searches} searches`} />
                    ))}
                  </div>
                ) : null}
                {c.top_records.length || c.recent_queries.length ? (
                  <div className="grid-2 access-detail">
                    <div>
                      <h3 className="section-label">Read most</h3>
                      <ul className="today-list">
                        {c.top_records.map((r) => (
                          <li key={r.id}>
                            <Link to={`/library?r=${encodeURIComponent(r.id)}`} className="today-item">
                              <span className="grow ellipsis">{r.title ?? r.id}</span>
                              <span className="muted small today-meta">{plural(r.n, 'time')}</span>
                            </Link>
                          </li>
                        ))}
                      </ul>
                    </div>
                    <div>
                      <h3 className="section-label">Searched for</h3>
                      <ul className="plain-list access-queries">
                        {c.recent_queries.map((s, i) => (
                          <li key={i} className="small">
                            <code>{s.query ?? '—'}</code> <span className="muted">· {plural(s.results ?? 0, 'result')} · <Time value={s.at} /></span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                ) : null}
              </section>
            );
          })}
        </>
      ) : null}
      {providedFor ? <ProvidedDialog connection={providedFor} onClose={() => setProvidedFor(null)} /> : null}
      <Dialog
        open={!!renaming}
        onClose={() => setRenaming(null)}
        title={renaming ? `Rename ${renaming.name}` : 'Rename'}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRenaming(null)}>
              Cancel
            </Button>
            <Button variant="primary" busy={busy} disabled={!newName.trim() || newName.trim() === renaming?.name} onClick={() => renaming && void rename(renaming)}>
              Rename
            </Button>
          </>
        }
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (renaming && newName.trim() && newName.trim() !== renaming.name) void rename(renaming);
          }}
        >
          <label className="field">
            <span>Name</span>
            <input value={newName} onChange={(e) => setNewName(e.target.value)} maxLength={60} autoFocus required />
          </label>
        </form>
        <p className="muted small">
          Only the name changes: its sign-ins, what it saved (still filed under the same source) and its history stay.
          {renaming?.platform === 'chatgpt-dot' ? ' This is a ChatGPT dot, which is called by name: update its instructions in ChatGPT to use the new name.' : ''}
        </p>
      </Dialog>
      <Dialog
        open={!!removing}
        onClose={() => setRemoving(null)}
        title={removing ? `Remove ${removing.name}?` : 'Remove'}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRemoving(null)}>
              Cancel
            </Button>
            <Button variant="danger" icon="x" busy={busy} onClick={() => removing && void remove(removing)}>
              Remove
            </Button>
          </>
        }
      >
        <p>
          Its access ends now: every sign-in it holds is revoked, and it no longer appears here or in Connections
          {removing?.kind === 'agent' ? ' or Agents (its profile and index are deleted)' : ''}.
        </p>
        <p className="muted">
          Records it saved stay, and so does the history of what it read. To use it again, connect it again: it signs in as a new connection.
          {removing && removing.kind !== 'agent' ? ' Bots that act through this app (ChatGPT dots) stop working until it is connected again.' : ''}
        </p>
      </Dialog>
    </div>
  );
}

interface ProvidedRecord {
  id: string;
  rank: number;
  title: string | null;
  type: string | null;
  source: string | null;
  project: string | null;
  review_state: string | null;
  lifecycle_state: string | null;
  origin_kind: string | null;
  readable_now: boolean;
}

interface ProvidedCall {
  id: string;
  at: string;
  via: string | null;
  via_name: string | null;
  tool: 'search' | 'fetch' | 'context' | 'work';
  ask: string | null;
  items: number;
  records: ProvidedRecord[];
}

const TOOL_LABEL: Record<string, string> = { search: 'Search', fetch: 'Fetch', context: 'Context pack', work: 'AI work' };

/**
 * Access → What was provided: the records one app or bot was given, call by call. It says what was provided, not what
 * an answer used: TensorBank can't see what the model did with what it read.
 */
function ProvidedDialog({ connection, onClose }: { connection: AccessConnection; onClose: () => void }) {
  const [before, setBefore] = useState('');
  const q = useApi<{ calls: ProvidedCall[]; next_before: string | null }>(`/access/provided?principal=${encodeURIComponent(connection.id)}&limit=30${before ? `&before=${encodeURIComponent(before)}` : ''}`);
  const toast = useToast();
  const [busy, setBusy] = useState('');
  const bot = connection.kind === 'agent';
  const stop = async (recordId: string) => {
    setBusy(recordId);
    try {
      await api.post('/access/stop-sharing', { principal_id: connection.id, record_id: recordId });
      toast('ok', `${connection.name} can no longer read it`);
      q.reload();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };
  return (
    <Dialog open wide onClose={onClose} title={`What ${connection.name} was provided`}>
      <p className="muted small">
        Every search, fetch and context pack {connection.name} made in the last 90 days, with the records each returned. This is what it was given, not what it used: TensorBank can't
        see what the model did with what it read. <strong>Stop sharing</strong> adds a rule so it can't read that record (or anything built on it) again;{' '}
        {bot ? <Link to="/agents">its rules are under Agents</Link> : <Link to="/connections">its limits are under Connections</Link>}.
      </p>
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!q.data && q.loading ? <Skeleton lines={5} /> : null}
      {q.data && !q.data.calls.length ? <p className="muted small">Nothing recorded yet.</p> : null}
      {q.data?.calls.map((c) => (
        <section key={c.id} className="provided-call">
          <div className="row-gap small">
            <Badge tone="neutral">{TOOL_LABEL[c.tool] ?? c.tool}</Badge>
            <Time value={c.at} />
            {c.via_name ? <span className="muted">through {c.via_name}</span> : null}
            {c.ask ? <code className="grow ellipsis">{c.ask}</code> : <span className="grow" />}
            <span className="muted">{plural(c.items, 'record')}</span>
          </div>
          <ul className="plain-list">
            {c.records.map((r) => (
              <li key={r.id} className="row-gap small">
                <span className="muted">{r.rank}.</span>
                {r.title !== null ? (
                  <Link to={`/library?r=${encodeURIComponent(r.id)}`} className="grow ellipsis" title="Open it to correct it">
                    {r.title}
                  </Link>
                ) : (
                  <span className="grow muted">a record deleted since</span>
                )}
                {r.source ? <span className="muted">{r.source}</span> : null}
                {r.review_state ? <ReviewBadge state={r.review_state} /> : null}
                {r.title !== null && !r.readable_now ? <Badge tone="neutral">no longer readable</Badge> : null}
                {r.title !== null && r.readable_now ? (
                  <Button size="sm" variant="ghost" icon="x" busy={busy === r.id} onClick={() => void stop(r.id)} title={`${connection.name} can't read this record again`}>
                    Stop sharing
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ))}
      {q.data?.next_before ? (
        <Button size="sm" variant="ghost" onClick={() => setBefore(q.data!.next_before!)}>
          Earlier
        </Button>
      ) : null}
    </Dialog>
  );
}
