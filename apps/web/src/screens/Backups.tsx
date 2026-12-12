import { useState, type ReactNode } from 'react';
import { Badge, Button, ErrorBox, Icon, Time, useToast } from '@tensorsquare/ui';
import { api } from '../api';
import { useAction, useApi } from '../hooks';
import { hasMore, pointsCadence, shortList } from '../recoveryPoints';

// Settings → Backups (B10, server: backup/backups.ts): a whole copy of the Square on the server, every day.

interface BackupView {
  id: string;
  created_at: string;
  size: number;
  files: number;
  /** Its last check, kept with it (M2-24): null when never checked. */
  verified: boolean | null;
}

export function BackupsCard() {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const q = useApi<{ backups: BackupView[] }>('/backups');
  const [checked, setChecked] = useState<Record<string, { ok: boolean; problems: string[] }>>({});
  return (
    <section className="card" id="backups">
      <div className="card-head">
        <h2>
          <Icon name="database" /> Backups
        </h2>
      </div>
      <p className="small">
        A whole copy of your Square, made every day and kept for a week, on the server beside it: it puts the Square back after a mistake or a damaged file. It holds the Square’s keys, so it
        stays on the server. For a copy off this server, use Recovery points (below): sealed, and their key kept apart. TensorBank has its own backups.
      </p>
      <Button
        icon="database"
        busy={busy === 'make'}
        onClick={() =>
          void run('make', async () => {
            // Checked as it is made, its history too (M1-5): the result shown beside it.
            const r = await api.post<{ backup: BackupView; verified: boolean; problems: string[] }>('/backups');
            setChecked((c) => ({ ...c, [r.backup.id]: { ok: r.verified, problems: r.problems } }));
            q.reload();
          }, 'Backed up.')
        }
      >
        Back up now
      </Button>
      <ul className="plain-list small" style={{ marginTop: 8 }}>
        {(q.data?.backups ?? []).map((b) => (
          <li key={b.id}>
            <Time value={b.created_at} /> · {Math.ceil(b.size / 1024).toLocaleString()} KB · {b.files} files{' '}
            {checked[b.id] ? (
              <Badge tone={checked[b.id]!.ok ? 'ok' : 'err'}>{checked[b.id]!.ok ? 'intact' : `${checked[b.id]!.problems.length} problems`}</Badge>
            ) : (
              <>
                {b.verified === false ? <Badge tone="err">failed its check</Badge> : b.verified ? <Badge tone="ok">intact</Badge> : null}{' '}
              <Button size="sm" busy={busy === b.id} onClick={() =>
                  void run(b.id, async () => {
                    const r = await api.post<{ ok: boolean; problems: string[] }>(`/backups/${b.id}/verify`);
                    setChecked((c) => ({ ...c, [b.id]: r }));
                  })
                }
              >
                Check
              </Button>
              </>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

interface RecoveryView {
  enabled: boolean;
  every_minutes: number;
  keep: number;
  points: { name: string; made_at: string; bytes: number; pinned: boolean }[];
  key: { state: 'available' | 'downloaded' | 'host_only'; downloaded_at: string | null };
}

const size = (bytes: number) => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.ceil(bytes / 1024)).toLocaleString()} KB`);

/**
 * Settings → Recovery points (A3, server: backup/recovery.ts): in a container, the sealed points it makes every half
 * hour, to download and keep off the host, and the recovery key that opens them, downloaded once. Both leave the Square
 * only after a recent proof (the confirmation dialog), as an export does.
 */
export function RecoveryCard() {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const q = useApi<RecoveryView>('/recovery', { pollMs: 5 * 60_000 }); // new points appear without a reload (a4-rc3-20)
  // The newest eight, and every point kept on request (QC-a3-29): each one the server keeps can be downloaded here.
  const [all, setAll] = useState(false);
  const v = q.data;
  // A fault reading the points folder is said, never shown as nothing (rc-32).
  if (!v && q.error) return <ErrorBox error={q.error} onRetry={q.reload} what="the recovery points" />;
  if (!v) return null;
  if (!v.enabled) {
    return (
      <section className="card" id="recovery">
        <div className="card-head">
          <h2>
            <Icon name="shield" /> Recovery points
          </h2>
        </div>
        <p className="small muted">
          This Square doesn’t make recovery points itself, so none are shown here. On a systemd install, the server’s operator can set them up there (deploy/recovery.sh);
          copying them off the server is also up to the operator, and this repository has no off-host copier yet.
        </p>
      </section>
    );
  }
  const saveKey = () =>
    void run(
      'key',
      async () => {
        const r = await api.post<{ key: string; file: string }>('/recovery/key');
        const url = URL.createObjectURL(new Blob([`${r.key}\n`], { type: 'text/plain' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = r.file;
        a.click();
        URL.revokeObjectURL(url);
        q.reload();
      },
      'Recovery key saved. Put it in a password manager, then delete the downloaded key file.',
    );
  return (
    <section className="card" id="recovery">
      <div className="card-head">
        <h2>
          <Icon name="shield" /> Recovery points
        </h2>
      </div>
      <p className="small">
        A sealed copy of this Square and its TensorBank, made every {pointsCadence(v.every_minutes)}; the newest {v.keep} are kept here. They sit on the same server, so they help after a mistake, not after losing it: now and
        then, download one and keep it somewhere else; keep the recovery key apart from it, in a password manager, then delete the downloaded key file. Without the key a point can’t be opened.
      </p>
      <div className="switch-row">
        <span>
          <Icon name="key" size={14} /> Recovery key
        </span>
        <span className="small" style={{ textAlign: 'right' }}>
          {v.key.state === 'available' ? (
            <Button size="sm" icon="download" busy={busy === 'key'} onClick={saveKey}>
              Download, once
            </Button>
          ) : v.key.state === 'downloaded' ? (
            <>
              <Badge tone="ok">downloaded</Badge> <Time value={v.key.downloaded_at!} />
            </>
          ) : (
            <span className="muted">with your server’s operator</span>
          )}
        </span>
      </div>
      <p className="muted small">
        {v.key.state === 'available'
          ? 'It can be downloaded here once; then this Square no longer holds it (the server keeps its own copy for its operator).'
          : v.key.state === 'downloaded'
            ? 'Keep it in a password manager, then delete the downloaded key file from this computer. If you lose it, the server’s operator can read the server’s copy (/data/keys/recovery.key).'
            : 'If you lose it, the server’s operator can read the server’s copy (/data/keys/recovery.key).'}
      </p>
      {v.points.length === 0 ? (
        <p className="muted small">No recovery point yet: the first is made a few minutes after the Square starts.</p>
      ) : (
        <ul className="plain-list small">
          {shortList(v.points, all).map((p) => (
            <li key={p.name}>
              <a
                href={`/api/v1/recovery/points/${p.name}`}
                onClick={(ev) => {
                  // A recent proof first, as for an export: the confirmation dialog, then the download.
                  ev.preventDefault();
                  void api
                    .post('/session/fresh')
                    .then(() => window.location.assign(`/api/v1/recovery/points/${p.name}`))
                    .catch(() => undefined);
                }}
              >
                <Icon name="download" size={12} /> {size(p.bytes)}
              </a>{' '}
              · <Time value={p.made_at} />
              {p.pinned ? (
                <>
                  {' '}
                  <Badge tone="info">kept before an upgrade</Badge>
                </>
              ) : null}
            </li>
          ))}
          {hasMore(v.points) && !all ? (
            <li>
              <Button size="sm" onClick={() => setAll(true)}>
                Show all {v.points.length}
              </Button>
            </li>
          ) : null}
        </ul>
      )}
      {q.error ? <p className="small" role="status">This list couldn’t be refreshed just now: it may be out of date. It tries again in a few minutes.</p> : null}
      <p className="muted small">To restore one onto a new volume, see the container guide (Backups and restore): the Square comes back paused and signed out, and the operator gives you a reset link.</p>
    </section>
  );
}

interface SystemMetrics {
  version: string;
  uptime_s: number;
  process: { rss_mb: number; heap_mb: number };
  databases_mb: { square: number; history: number };
  http_last_hour: { requests: number; server_errors: number; p50_ms: number | null; p95_ms: number | null };
  worker: { state: string };
  queues: { deliveries_waiting: number; held_for_you: number; requests_open: number; wakes_pending: number; road_outbox: number; history_unshipped: number | null };
  backups: { newest_at: string | null };
}

/** Settings → This Square (server: ops/metrics.ts): how it is doing. Counts and times only. */
export function SystemCard() {
  const q = useApi<SystemMetrics>('/system', { pollMs: 30_000 });
  const m = q.data;
  const row = (label: string, value: ReactNode) => (
    <div className="switch-row">
      <span>{label}</span>
      <span className="muted">{value}</span>
    </div>
  );
  return (
    <section className="card" id="system">
      <div className="card-head">
        <h2>
          <Icon name="operations" /> This Square
        </h2>
      </div>
      {!m ? (
        <p className="muted small">Loading…</p>
      ) : (
        <>
          {row('Version', `${m.version}, up ${m.uptime_s < 3600 ? `${Math.round(m.uptime_s / 60)} min` : `${Math.round(m.uptime_s / 3600)} h`}`)}
          {row('Last hour', `${m.http_last_hour.requests.toLocaleString()} requests, ${m.http_last_hour.server_errors} server errors${m.http_last_hour.p95_ms === null ? '' : `, 95% within ${m.http_last_hour.p95_ms} ms`}`)}
          {row('Background work', m.worker.state.replace('_', ' '))}
          {row('Waiting', `${m.queues.deliveries_waiting} for agents · ${m.queues.held_for_you} for you · ${m.queues.requests_open} open requests · ${m.queues.road_outbox} to other Squares`)}
          {row('Memory', `${m.process.rss_mb} MB`)}
          {row('Databases', `${m.databases_mb.square} MB, history ${m.databases_mb.history} MB`)}
          {row('Newest backup', m.backups.newest_at ? <Time value={m.backups.newest_at} /> : 'none yet')}
        </>
      )}
    </section>
  );
}
