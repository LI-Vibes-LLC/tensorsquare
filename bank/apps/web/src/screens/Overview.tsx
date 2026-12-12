import { Icon } from '../components/Icon';
import { ErrorBox, Skeleton, Stat, Time } from '../components/ui';
import { bytes, plural } from '../format';
import { useApi } from '../hooks';
import { Link } from '../router';
import { signpostHref } from '../destinations';
import type { AuditEvent, Overview as OverviewData } from '../types';

const LEVEL_ICON = { error: 'error', warn: 'alert', info: 'info' } as const;

function greeting(): string {
  const h = new Date().getHours();
  return h < 5 ? 'Working late' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

export function describeEvent(e: AuditEvent): string {
  const map: Record<string, string> = {
    'admin.login': 'signed in to the GUI',
    'admin.logout': 'signed out of the GUI',
    'record.create': 'created a record',
    'record.edit': 'edited a record',
    'record.review': 'reviewed a record',
    'record.lifecycle': 'changed a record’s lifecycle',
    'record.pin': 'pinned or unpinned a record',
    'record.original': 'downloaded an original',
    'work.next': 'fetched AI work',
    'work.submit': 'submitted an AI result',
    'memory.save': 'saved a memory',
    'memory.search': 'searched records',
    'memory.fetch': 'read a record',
    'oauth.consent': 'answered a connection request',
    'oauth.register': 'registered an OAuth client',
    'oauth.cimd_fetch': 'fetched client metadata',
    'oauth.token': 'exchanged an OAuth token',
    'oauth.token.authorization_code': 'received access after approval',
    'oauth.token.refresh_token': 'refreshed its access',
    'owner.login': 'signed in on the consent page',
    'owner.reset': 'reset the owner account',
    'connection.disable': 'disabled a connection',
    'connection.enable': 'enabled a connection',
  };
  return map[e.action] ?? e.action;
}

export function Overview({ refreshKey }: { refreshKey: number }) {
  const q = useApi<OverviewData>(`/overview${refreshKey ? `?_=${refreshKey}` : ''}`);
  const d = q.data;
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>
            {greeting()}
            {d?.owner.username ? `, ${d.owner.username}` : ''}
          </h1>
          <p className="muted">What TensorBank holds, what it’s waiting on, and what needs you.</p>
        </div>
      </header>
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!d && q.loading ? (
        <div className="stats">
          {Array.from({ length: 5 }, (_, i) => (
            <div key={i} className="stat">
              <Skeleton lines={3} />
            </div>
          ))}
        </div>
      ) : null}
      {d ? (
        <>
          <div className="stats">
            <Link to="/library" className="stat">
              <Stat label="Records" icon="library" value={d.records.total.toLocaleString()} sub={`${d.records.source.toLocaleString()} source · ${d.records.derived.toLocaleString()} derived`} />
            </Link>
            <Link to="/library?origin=ai&review=unreviewed" className="stat">
              <Stat label="To review" icon="sparkles" tone={d.records.needs_review ? 'warn' : 'ok'} value={d.records.needs_review.toLocaleString()} sub={d.records.stale ? `${d.records.stale} stale` : 'AI summaries and memories'} />
            </Link>
            <Link to="/operations?tab=queue" className="stat">
              <Stat
                label="AI work queue"
                icon="queue"
                tone={d.work.overdue ? 'err' : 'accent'}
                value={d.work.pending.toLocaleString()}
                sub={d.work.overdue ? `${d.work.overdue} overdue` : d.work.oldest_pending_at ? <>oldest <Time value={d.work.oldest_pending_at} /></> : `${d.work.done.toLocaleString()} done`}
              />
            </Link>
            <Link to="/connections" className="stat">
              <Stat label="Connections" icon="connections" tone={d.connections.active ? 'ok' : 'neutral'} value={d.connections.active.toLocaleString()} sub={d.connections.last_used_at ? <>used <Time value={d.connections.last_used_at} /></> : 'never used'} />
            </Link>
            <Link to="/operations?tab=system" className="stat">
              <Stat label="Storage" icon="database" value={bytes(d.storage.db_bytes + d.storage.artifact_bytes)} sub={`${plural(d.storage.artifacts, 'original')} · backups off`} />
            </Link>
          </div>

          <div className="grid-2">
            <section className="card">
              <div className="card-head">
                <h2>Needs attention</h2>
                <span className="muted small">{d.attention.length}</span>
              </div>
              {d.attention.length === 0 ? (
                <p className="muted">Nothing needs you right now.</p>
              ) : (
                <ul className="attention">
                  {d.attention.map((a) => (
                    <li key={a.title}>
                      <Link to={signpostHref(a)} className={`attn tone-${a.level === 'error' ? 'err' : a.level}`}>
                        <Icon name={LEVEL_ICON[a.level]} />
                        <div className="grow">
                          <div className="attn-title">{a.title}</div>
                          <div className="attn-detail">{a.detail}</div>
                        </div>
                        <Icon name="chevron" className="muted" />
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="card">
              <div className="card-head">
                <h2>Recent activity</h2>
                <Link to="/operations?tab=activity" className="link-btn small">
                  All activity
                </Link>
              </div>
              {d.recent.length === 0 ? (
                <p className="muted">No activity yet.</p>
              ) : (
                <ul className="activity">
                  {d.recent.map((e) => (
                    <li key={e.id}>
                      <span className={`dot tone-${e.outcome === 'ok' ? 'ok' : e.outcome === 'denied' || e.outcome === 'error' ? 'err' : 'warn'}`} />
                      <span className="grow">
                        <strong>{e.actor_name === 'owner' ? 'You' : e.actor_name}</strong> {describeEvent(e)}
                        {e.outcome !== 'ok' ? <span className="muted"> · {e.outcome}</span> : null}
                      </span>
                      <span className="muted small">
                        <Time value={e.at} />
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>

          <section className="card">
            <div className="card-head">
              <h2>Sources</h2>
              <span className="muted small">Collectors arrive in a later milestone</span>
            </div>
            {d.by_source.length === 0 ? (
              <p className="muted">No records yet.</p>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>Source</th>
                    <th className="num">Records</th>
                    <th>Last ingested</th>
                    <th>Last observed</th>
                  </tr>
                </thead>
                <tbody>
                  {d.by_source.map((s) => (
                    <tr key={s.source}>
                      <td>
                        <Link to={`/library?source=${encodeURIComponent(s.source)}`}>{s.source}</Link>
                      </td>
                      <td className="num">{s.count.toLocaleString()}</td>
                      <td>
                        <Time value={s.last_ingested_at} />
                      </td>
                      <td>
                        <Time value={s.last_observed_at} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
