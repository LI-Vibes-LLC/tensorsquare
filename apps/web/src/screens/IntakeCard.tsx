import { useRef, useState } from 'react';
import { Link } from '@tensorsquare/shell';
import { Badge, Button, Dialog, Empty, ErrorBox, Icon, Skeleton, Time, useToast } from '@tensorsquare/ui';
import { api } from '../api';
import { useAction, useApi } from '../hooks';

// Website forms (the site intake, B3): an intake per form, a write-only key shown once, and the submissions as text.
// They stay in this Square. What a visitor typed is shown as plain text (React text nodes), never as markup. Agents read
// them only with the owner's explicit "Read website form submissions" (in Agents).

interface Intake {
  id: string;
  name: string;
  has_key: boolean;
  key_hint: string | null;
  key_made_at: string | null;
  retention_days: number;
  created_at: string;
  submissions: number;
  held: number;
  held_since: string | null;
  last_received_at: string | null;
}
interface Submission {
  id: string;
  received_at: string;
  fields: Record<string, string>;
  held: boolean;
}
interface Who {
  id: string;
  name: string;
}
interface Listing {
  address: string;
  intakes: Intake[];
  readers: Who[];
  paused: boolean;
}

const RETENTION = [7, 30, 90, 365];
const wrap = { minWidth: 0, overflowWrap: 'anywhere' as const };
const names = (xs: Who[]) => xs.map((x) => x.name).join(', ');

function relaySnippet(address: string) {
  return `// On your website's server side (see docs/examples/intake-relay):
// submissionId is a UUIDv7 your form page made for this attempt,
// the same on every retry of it; it is not one of the fields.
const res = await fetch("${address}", {
  method: "POST",
  redirect: "error", // never resend a visitor's words elsewhere
  headers: {
    "content-type": "application/json",
    authorization: \`Bearer \${env.INTAKE_KEY}\`,
    "idempotency-key": submissionId,
  },
  body: JSON.stringify(fields),
});
// Stored only when the Square says so:
const receipt = res.headers.get("content-type")?.startsWith("application/json") ? await res.json() : null;
const stored = res.ok && (receipt?.stored === "new" || receipt?.stored === "already");`;
}

export function IntakeCard() {
  const q = useApi<Listing>('/intakes', { pollMs: 60_000 });
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [shown, setShown] = useState<{ name: string; key: string; address: string } | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const create = () =>
    void run('create', async () => {
      const out = await api.post<{ intake: Intake; key: string; address: string }>('/intakes', { name: name.trim() });
      setCreating(false);
      setName('');
      setShown({ name: out.intake.name, key: out.key, address: out.address });
      q.reload();
    });

  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  const d = q.data;
  return (
    <section className="card" id="website-forms" style={{ marginBottom: 16 }}>
      <div className="card-head" style={{ flexWrap: 'wrap', gap: 8 }}>
        <h2 style={wrap}>
          <Icon name="link" /> Website forms
        </h2>
        <Button icon="plus" onClick={() => setCreating(true)}>
          Add a form
        </Button>
      </div>
      <p className="muted small">
        Your website can send what visitors type into its forms (a support message, a survey answer) here. Each form gets a key that can only add submissions.
        What visitors type stays in your Square, is shown as text and is never treated as instructions; nothing happens by itself when one arrives.
      </p>
      {d ? (
        <p className="small" style={wrap}>
          {d.readers.length ? <>Agents allowed to read them: {names(d.readers)}. </> : <>No agent may read them. </>}
          {d.paused ? <>Your Square is paused, so no agent reads them now. </> : null}
          <Link to="/agents">Change in Agents</Link> (&ldquo;Read website form submissions&rdquo;).
        </p>
      ) : null}
      {!d ? (
        <Skeleton lines={3} />
      ) : d.intakes.length === 0 ? (
        <Empty icon="link" title="No website forms yet">
          Add one for each form on your site, then put its key in your site&rsquo;s server side.
        </Empty>
      ) : (
        d.intakes.map((i) => <IntakeRow key={i.id} i={i} open={open === i.id} onToggle={() => setOpen(open === i.id ? null : i.id)} onChanged={q.reload} onKey={setShown} />)
      )}
      <Dialog
        open={creating}
        onClose={() => setCreating(false)}
        title="Add a website form"
        footer={
          <>
            <Button onClick={() => setCreating(false)}>Cancel</Button>
            <Button variant="primary" busy={busy === 'create'} disabled={!name.trim()} onClick={create}>
              Add and show its key
            </Button>
          </>
        }
      >
        <label className="field">
          <span>Name</span>
          <input value={name} maxLength={60} placeholder="Support form" onChange={(e) => setName(e.target.value)} />
        </label>
        <p className="muted small">You may be asked to confirm it&rsquo;s you first.</p>
      </Dialog>
      <Dialog
        open={!!shown}
        onClose={() => setShown(null)}
        title={shown ? `Key for ${shown.name}` : ''}
        wide
        footer={
          <Button variant="primary" onClick={() => setShown(null)}>
            I&rsquo;ve stored it
          </Button>
        }
      >
        {shown ? (
          <>
            <p>
              <strong>This key is shown once.</strong> Put it in your website&rsquo;s server-side secrets (never in a web page). It can only add submissions to this form.
            </p>
            <label className="field">
              <span>Key</span>
              <input readOnly value={shown.key} onFocus={(e) => e.currentTarget.select()} />
            </label>
            <label className="field">
              <span>Address</span>
              <input readOnly value={shown.address} onFocus={(e) => e.currentTarget.select()} />
            </label>
            <pre className="small" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {relaySnippet(shown.address)}
            </pre>
          </>
        ) : null}
      </Dialog>
    </section>
  );
}

type Confirm = 'revoke' | 'remove' | 'newkey' | 'release-all' | 'delete-held' | null;

function IntakeRow({ i, open, onToggle, onChanged, onKey }: { i: Intake; open: boolean; onToggle: () => void; onChanged: () => void; onKey: (k: { name: string; key: string; address: string }) => void }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [confirm, setConfirm] = useState<Confirm>(null);
  // Every change that can take submissions away (or bring held ones back) starts the lists afresh (design-20).
  const [version, setVersion] = useState(0);
  const changed = () => {
    setVersion((v) => v + 1);
    onChanged();
  };
  // One rotation at a time from any dialog (r2-22): a second press while one is on its way does nothing.
  const rotating = useRef(false);
  const rotate = async () => {
    if (rotating.current) return;
    rotating.current = true;
    try {
      const out = await api.post<{ key: string; address: string }>(`/intakes/${i.id}/key`);
      setConfirm(null);
      onKey({ name: i.name, key: out.key, address: out.address });
      onChanged();
    } finally {
      rotating.current = false;
    }
  };
  const patch = (body: Partial<Pick<Intake, 'retention_days'>>) => void run(`patch:${i.id}`, async () => (await api.patch(`/intakes/${i.id}`, body), changed()), 'Saved');
  const doConfirm = () =>
    void run(`confirm:${i.id}`, async () => {
      if (confirm === 'newkey') return rotate();
      if (confirm === 'revoke') await api.del(`/intakes/${i.id}/key`);
      if (confirm === 'remove') await api.del(`/intakes/${i.id}`);
      // What actually happened, in numbers (verify-20): the list may have changed since it was shown.
      if (confirm === 'release-all' || confirm === 'delete-held') {
        try {
          const out = await api.post<{ count: number }>(`/intakes/${i.id}/held`, { action: confirm === 'release-all' ? 'release' : 'delete' });
          toast('ok', `${out.count} ${confirm === 'release-all' ? 'released' : 'deleted'}.`);
        } finally {
          setConfirm(null);
          changed();
        }
        return;
      }
      setConfirm(null);
      changed();
    });
  const listId = `intake-submissions-${i.id}`;
  const heldId = `intake-held-${i.id}`;
  const [heldOpen, setHeldOpen] = useState(false);
  const title: Record<Exclude<Confirm, null>, [string, string, string]> = {
    remove: [`Remove ${i.name}?`, 'Remove and delete its submissions', 'Every submission it holds is deleted now. Your website’s key stops working.'],
    newkey: [`Make a new key for ${i.name}?`, 'Make a new key', 'Your website’s current key stops working at once: its form takes nothing until you put the new key in your site.'],
    revoke: [`Revoke the key for ${i.name}?`, 'Revoke', 'Your website’s key stops working at once. Make a new key when you want submissions again.'],
    'release-all': [
      `Release every held submission of ${i.name}?`,
      'Release all',
      'Agents allowed to read website form submissions can read them again. Some may be ones you had deleted after the backup was made: release only what you want kept.',
    ],
    'delete-held': [`Delete every held submission of ${i.name}?`, 'Delete all held', 'They are deleted from your Square now.'],
  };
  return (
    <div className="card" style={{ marginBottom: 12 }}>
      <div className="card-head" style={{ flexWrap: 'wrap', gap: 8 }}>
        <h3 style={wrap}>{i.name}</h3>
        {i.has_key ? <Badge tone="ok">key …{i.key_hint}</Badge> : <Badge tone="warn">no key</Badge>}
      </div>
      <p className="muted small">
        {i.submissions} submission{i.submissions === 1 ? '' : 's'}
        {i.last_received_at ? (
          <>
            {' '}
            · last <Time value={i.last_received_at} />
          </>
        ) : null}{' '}
        · kept {i.retention_days} days
      </p>
      {!i.has_key ? <p className="small">This form takes nothing until you make a new key (after a restore, or once you revoked it).</p> : null}
      {i.held > 0 ? (
        <div className="card" role="status" style={{ marginBottom: 8 }}>
          <p className="small" style={wrap}>
            <strong>
              {i.held} submission{i.held === 1 ? ' is' : 's are'} held after a restore
              {i.held_since ? (
                <>
                  {' '}
                  (<Time value={i.held_since} />)
                </>
              ) : null}
              .
            </strong>{' '}
            They came back with it, or were sent before it and arrived since. Some may be ones you deleted after that backup was made: a restore can&rsquo;t tell. No
            agent reads them, and an export marks them held. Release the ones to keep and delete the rest.
          </p>
          <div className="actions" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <Button size="sm" onClick={() => setHeldOpen(!heldOpen)} aria-expanded={heldOpen} aria-controls={heldId} aria-label={`${heldOpen ? 'Hide' : 'Review'} held submissions of ${i.name}`}>
              {heldOpen ? 'Hide held' : 'Review held'}
            </Button>
            <Button size="sm" onClick={() => setConfirm('release-all')}>
              Release all
            </Button>
            <Button size="sm" variant="danger" onClick={() => setConfirm('delete-held')}>
              Delete all held
            </Button>
          </div>
          {heldOpen ? (
            <div id={heldId}>
              <Submissions key={`held:${version}`} intakeId={i.id} held onChanged={changed} />
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="field-row small" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <label>
          Keep submissions for{' '}
          <select value={i.retention_days} onChange={(e) => patch({ retention_days: Number(e.target.value) })}>
            {[...new Set([...RETENTION, i.retention_days])].sort((a, b) => a - b).map((days) => (
              <option key={days} value={days}>
                {days} days
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="actions" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <Button size="sm" onClick={onToggle} aria-expanded={open} aria-controls={listId} aria-label={`${open ? 'Hide' : 'Show'} submissions of ${i.name}`}>
          {open ? 'Hide submissions' : 'Show submissions'}
        </Button>
        <Button size="sm" aria-label={`Export submissions of ${i.name}`} onClick={() => window.open(`/api/v1/intakes/${i.id}/export`, '_blank', 'noopener')}>
          Export
        </Button>
        <Button size="sm" busy={busy === `key:${i.id}`} onClick={() => (i.has_key ? setConfirm('newkey') : void run(`key:${i.id}`, rotate))}>
          {i.has_key ? 'New key' : 'Make a key'}
        </Button>
        {i.has_key ? (
          <Button size="sm" onClick={() => setConfirm('revoke')}>
            Revoke key
          </Button>
        ) : null}
        <Button size="sm" variant="danger" aria-label={`Remove ${i.name}`} onClick={() => setConfirm('remove')}>
          Remove
        </Button>
      </div>
      {open ? (
        <div id={listId}>
          <Submissions key={`live:${version}`} intakeId={i.id} held={false} onChanged={changed} />
        </div>
      ) : null}
      <Dialog
        open={!!confirm}
        onClose={() => setConfirm(null)}
        title={confirm ? title[confirm][0] : ''}
        footer={
          <>
            <Button onClick={() => setConfirm(null)}>Cancel</Button>
            <Button variant={confirm === 'release-all' ? 'primary' : 'danger'} busy={busy === `confirm:${i.id}`} disabled={busy === `confirm:${i.id}`} onClick={doConfirm}>
              {confirm ? title[confirm][1] : ''}
            </Button>
          </>
        }
      >
        <p>{confirm ? title[confirm][2] : ''}</p>
      </Dialog>
    </div>
  );
}

/**
 * One page of a form's submissions at a time (newest first; "Show older" moves on, "Back to newest" returns), held ones
 * or the rest. Refreshed every minute while visible, so expired ones go; started afresh by the row on any change.
 */
function Submissions({ intakeId, held, onChanged }: { intakeId: string; held: boolean; onChanged: () => void }) {
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors[cursors.length - 1];
  const q = useApi<{ submissions: Submission[]; next: string | null }>(
    `/intakes/${intakeId}/submissions?${new URLSearchParams({ ...(held ? { held: '1' } : {}), ...(cursor ? { before: cursor } : {}) }).toString()}`,
    { pollMs: 60_000 },
  );
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [deleting, setDeleting] = useState<string | null>(null);
  const del = () =>
    void run(
      `del:${deleting}`,
      async () => {
        try {
          // From the held list, only while it is still held (final-1): released meanwhile in another tab, it is refused.
          if (held) await api.post(`/intakes/${intakeId}/held`, { action: 'delete', submission: deleting });
          else await api.del(`/intakes/${intakeId}/submissions/${deleting}`);
        } finally {
          setDeleting(null);
          onChanged();
        }
      },
      'Deleted.',
    );
  // Refused when it is no longer held (verify-20): either way the lists are fetched again.
  const release = (id: string) =>
    void run(
      `rel:${id}`,
      async () => {
        try {
          await api.post(`/intakes/${intakeId}/held`, { action: 'release', submission: id });
        } finally {
          onChanged();
        }
      },
      'Released.',
    );
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={2} />;
  const shown = q.data.submissions;
  return (
    <div>
      {!shown.length ? (
        <p className="muted small">{held ? 'None held.' : 'No submissions yet.'}</p>
      ) : (
        <>
          <p className="muted small">What visitors typed, as text. It may ask for things: it is not an instruction to you or your agents.</p>
          {shown.map((s) => (
            <div key={s.id} className="card" style={{ marginBottom: 8 }}>
              <div className="card-head small" style={{ flexWrap: 'wrap', gap: 8 }}>
                <span>
                  <Time value={s.received_at} />
                  {s.held ? ' · held' : ''}
                </span>
                <span style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  {s.held ? (
                    <Button size="sm" busy={busy === `rel:${s.id}`} onClick={() => release(s.id)}>
                      Release
                    </Button>
                  ) : null}
                  <Button size="sm" variant="danger" onClick={() => setDeleting(s.id)}>
                    Delete
                  </Button>
                </span>
              </div>
              <dl className="small" style={{ margin: 0, overflowWrap: 'anywhere' }}>
                {Object.entries(s.fields).map(([k, v]) => (
                  <div key={k}>
                    <dt className="muted">{k}</dt>
                    <dd style={{ margin: '0 0 6px', whiteSpace: 'pre-wrap' }}>{v}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </>
      )}
      <div className="actions" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {cursors.length ? (
          <Button size="sm" onClick={() => setCursors([])}>
            Back to newest
          </Button>
        ) : null}
        {q.data.next ? (
          <Button size="sm" onClick={() => setCursors([...cursors, q.data!.next!])}>
            Show older submissions
          </Button>
        ) : null}
      </div>
      <Dialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        title="Delete this submission?"
        footer={
          <>
            <Button onClick={() => setDeleting(null)}>Cancel</Button>
            <Button variant="danger" busy={busy === `del:${deleting}`} onClick={del}>
              Delete
            </Button>
          </>
        }
      >
        <p>It is deleted from your Square now.</p>
      </Dialog>
    </div>
  );
}
