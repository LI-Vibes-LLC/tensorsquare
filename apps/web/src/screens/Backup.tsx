import { useState } from 'react';
import { Badge, Button, Dialog, Icon, Time, useToast } from '@tensorsquare/ui';
import { api } from '../api';
import { useAction, useApi } from '../hooks';

// Settings → Export and Emergency stop (B8). An export is a readable bundle of the Square with no credentials in it;
// restoring is done on the server into a fresh Square, which comes back paused, keyless and with no credentials.

interface Manifest {
  id: string;
  created_at: string;
  tables: Record<string, number>;
  artifacts: number;
  artifacts_omitted: { credential: number; unscreened: number; unavailable: number };
  history: { events: number; verified: boolean };
  redactions: number;
  excluded: string[];
}

export function ExportCard() {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const q = useApi<{ exports: { id: string; size: number; created_at: string }[] }>('/exports');
  const [made, setMade] = useState<Manifest | null>(null);
  const [unscreened, setUnscreened] = useState(false);
  return (
    <section className="card" id="export">
      <div className="card-head">
        <h2>
          <Icon name="download" /> Export
        </h2>
      </div>
      <p className="small">
        A readable copy of your Square: conversations, agents, connections, presence, work and its files, and your history with its verification. It never contains a credential: no keys,
        passwords, sessions or the vault. TensorBank has its own export.
      </p>
      <label className="small" style={{ display: 'block', marginBottom: 8 }}>
        <input type="checkbox" checked={unscreened} onChange={(e) => setUnscreened(e.target.checked)} /> Include files that can’t be checked for credentials (images, PDFs, Office documents)
      </label>
      <Button icon="download" busy={busy === 'make'} onClick={() => void run('make', async () => (setMade((await api.post<{ manifest: Manifest }>('/exports', { include_unscreened: unscreened })).manifest), q.reload()), 'Export ready.')}>
        Make an export
      </Button>
      {made ? (
        <p className="small" style={{ marginTop: 8 }}>
          {Object.values(made.tables).reduce((a, b) => a + b, 0).toLocaleString()} rows, {made.artifacts} files, {made.history.events.toLocaleString()} history events{' '}
          <Badge tone={made.history.verified ? 'ok' : 'err'}>{made.history.verified ? 'history verified' : 'history did not verify'}</Badge>
          {made.redactions ? <Badge tone="warn">{made.redactions} credentials redacted</Badge> : null}
          {made.artifacts_omitted.credential ? <Badge tone="warn">{made.artifacts_omitted.credential} files left out: they contain a credential</Badge> : null}
          {made.artifacts_omitted.unscreened ? <Badge>{made.artifacts_omitted.unscreened} files left out: they can’t be checked</Badge> : null}
          {made.artifacts_omitted.unavailable ? <Badge tone="err">{made.artifacts_omitted.unavailable} files missing or damaged here: left out</Badge> : null}
        </p>
      ) : null}
      <ul className="plain-list small">
        {(q.data?.exports ?? []).map((e) => (
          <li key={e.id}>
            <a
              href={`/api/v1/exports/${e.id}/download`}
              onClick={(ev) => {
                // A recent proof first (N1 item 8): the confirmation dialog, then the download (QC3-3).
                ev.preventDefault();
                void api
                  .post('/session/fresh')
                  .then(() => window.location.assign(`/api/v1/exports/${e.id}/download`))
                  .catch(() => undefined);
              }}
            >
              <Icon name="download" size={12} /> {Math.ceil(e.size / 1024).toLocaleString()} KB
            </a>{' '}
            · <Time value={e.created_at} />
          </li>
        ))}
      </ul>
      <p className="muted small">Exports are kept for a day. To restore one: on the server, into a fresh Square, `tensorsquare &lt;handle&gt; restore &lt;file&gt;`. It comes back paused, with no agent keys and no credentials: you give each back.</p>
    </section>
  );
}

/** onStopped: Settings shows the Square paused at once (QC22-16). */
export function EmergencyCard({ onStopped }: { onStopped: () => void }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [open, setOpen] = useState(false);
  const [keys, setKeys] = useState(false);
  return (
    // The second half of Settings' "Pause and stop" card, beside Pause everything: when to use it, then what it does.
    <div className="stop" id="emergency">
      <h3>
        <Icon name="alert" size={15} /> Emergency stop
      </h3>
      <p className="stop-when">
        <strong>When something has gone wrong</strong> and you don’t trust an agent or a key any more.
      </p>
      <p className="small muted">Pauses the Square, disables every agent and guest, pauses every Road and cancels every change waiting for you, even if history can’t be written. Nothing resumes on its own: you enable each again.</p>
      <Button variant="danger" onClick={() => setOpen(true)}>
        Emergency stop…
      </Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Stop everything?"
        footer={
          <Button variant="danger" busy={busy === 'stop'} onClick={() => void run('stop', async () => (await api.post('/emergency', { keys }), setOpen(false), onStopped()), 'Everything is stopped.')}>
            Stop everything
          </Button>
        }
      >
        <p>Pause, disable every agent and guest, pause every Road, cancel every waiting change.</p>
        <label className="small">
          <input type="checkbox" checked={keys} onChange={(e) => setKeys(e.target.checked)} /> Also revoke every agent key (each needs a new one to come back)
        </label>
      </Dialog>
    </div>
  );
}
