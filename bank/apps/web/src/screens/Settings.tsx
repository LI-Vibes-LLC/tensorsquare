import { useEffect, useId, useState, type ReactNode } from 'react';
import { api, ApiError, getToken, setToken } from '../api';
import { Icon } from '../components/Icon';
import { BriefSettingsCard } from '../components/BriefSettingsCard';
import { ScheduleSettingsCard } from '../components/ScheduleSettingsCard';
import { Badge, Button, Dialog, ErrorBox, Skeleton, Time, useToast } from '../components/ui';
import { bytes, plural, shortId } from '../format';
import { useApi } from '../hooks';
import { Link } from '../router';
import { googleOffered, SQUARE, SquareAccountNote, SquareRestoreLink } from '../square/square'; // TensorSquare fork (docs/fork-ledger.md)
import './settings.css';

// Settings: the owner's account, the pause switches, freshness, and a look at providers, backups and deletions.
// Account changes ask for the password and an authenticator (or recovery) code again, whoever is signed in.

export interface Pause {
  collection: boolean;
  ai: boolean;
}

/** Sent on window when a pause switch changes, so the banner in App.tsx follows without refetching. */
export const PAUSE_EVENT = 'tb:pause-changed';

interface Session {
  current: boolean;
  created_at: string;
  last_seen_at: string;
  ip: string | null;
  user_agent: string | null;
}

interface Deletion {
  record_id: string;
  source: string | null;
  requested_at: string;
  status: 'pending' | 'done' | 'failed' | string;
  completed_at: string | null;
  /** Deleted, from a source, still holding its reference: Allow re-import applies. */
  reimportable: 0 | 1;
}

interface SettingsData {
  owner: { username: string | null; recovery_codes_left: number };
  sessions: Session[];
  pause: Pause;
  freshness: { transient: number; ordinary: number; defaults: { transient: number; ordinary: number }; limits: { min: number; max: number } };
  providers: {
    connections: Record<string, number | undefined>;
    openrouter: { enabled: boolean; has_key: boolean; monthly_cap_usd: number; spent_usd: number };
  };
  backups: {
    last_ok: { finished_at: string; file: string; bytes: number; pulled_at: string | null } | null;
    last_error: { finished_at: string; error: string } | null;
    last_pulled_at: string | null;
    keep: number;
  };
  deletions: { pending: number; done: number; failed: number; total: number; recent: Deletion[] };
  versions: { server: string; schema: number };
}

const message = (e: unknown) => (e instanceof ApiError ? e.message : String(e));
const usd = (n: number) => `$${n.toFixed(2)}`;

export function Settings() {
  const q = useApi<SettingsData>('/settings');
  const d = q.data;
  return (
    <div className="page settings">
      <header className="page-head">
        <div>
          <h1>Settings</h1>
          <p className="muted">Your account, pausing, how search treats older records, and a look at providers, backups and deletions.</p>
        </div>
      </header>
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!d && q.loading ? <Skeleton lines={10} /> : null}
      {d ? (
        <div className="grid-2">
          {SQUARE ? <SquareAccountNote /> : <Account data={d} onChanged={q.reload} />} {/* TensorSquare fork (docs/fork-ledger.md) */}
          <PauseCard pause={d.pause} onSaved={(pause) => q.setData({ ...d, pause })} />
          <Freshness data={d} onSaved={q.reload} />
          <ScheduleSettingsCard />
          <BriefSettingsCard />
          <Providers data={d} />
          <Backups data={d} />
          <Deletions data={d} />
          <section className="card span-2">
            <div className="st-about">
              <span>
                <Icon name="info" size={14} /> About
              </span>
              <span>
                TensorBank <strong>{d.versions.server}</strong>
              </span>
              <span>
                Database schema <strong>v{d.versions.schema}</strong>
              </span>
              {d.owner.username ? (
                <span>
                  Owner <strong>{d.owner.username}</strong>
                </span>
              ) : null}
            </div>
          </section>
        </div>
      ) : null}
    </div>
  );
}

// Account

function Account({ data, onChanged }: { data: SettingsData; onChanged: () => void }) {
  const toast = useToast();
  const [dialog, setDialog] = useState<'codes' | 'password' | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const left = data.owner.recovery_codes_left;
  const others = data.sessions.filter((s) => !s.current).length;

  const revokeOthers = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ revoked: number }>('/settings/sessions/revoke-others', {});
      toast('ok', r.revoked ? `Signed out ${plural(r.revoked, 'other session')}` : 'No other sessions were signed in');
      onChanged();
    } catch (e) {
      toast('err', message(e));
    } finally {
      setBusy(false);
    }
  };

  const closePassword = () => {
    setDialog(null);
    setNext('');
    setAgain('');
  };
  // No maxLength on the fields: a pasted password longer than the server takes is refused here, never cut short to a
  // different one in both fields alike (QC348-2). 1024: the server's MAX_PASSWORD_LENGTH.
  const passwordProblem = !next ? '' : next.length < 12 ? 'At least 12 characters.' : next.length > 1024 ? 'At most 1,024 characters.' : again && again !== next ? "The two don't match." : '';

  return (
    <section className="card span-2">
      <div className="card-head">
        <h2>
          <Icon name="lock" /> Account
        </h2>
        {data.owner.username ? <span className="muted small">Signed in as {data.owner.username}</span> : null}
      </div>
      <div className="st-account">
        <div>
          <dl className="kv-list">
            <div className="kv">
              <dt>Recovery codes</dt>
              <dd>
                <span className="st-codes-left">
                  <span className={left <= 3 ? 'st-pips low' : 'st-pips'} aria-hidden="true">
                    {Array.from({ length: 10 }, (_, i) => (
                      <i key={i} className={i < left ? 'on' : undefined} />
                    ))}
                  </span>
                  <span className={left <= 3 ? 'warn-text' : undefined}>{left} of 10 left</span>
                </span>
              </dd>
            </div>
            <div className="kv">
              <dt>Password</dt>
              <dd className="muted">Changing it signs out every session, this one too.</dd>
            </div>
          </dl>
          <p className="muted small" style={{ marginTop: 10 }}>
            A recovery code works once in place of an authenticator code. Making new ones replaces all the old ones.
          </p>
          <div className="st-actions">
            <Button size="sm" icon="refresh" onClick={() => setDialog('codes')}>
              Make new recovery codes
            </Button>
            <Button size="sm" icon="shield" onClick={() => setDialog('password')}>
              Change password
            </Button>
          </div>
        </div>
        <div>
          <div className="row-gap" style={{ marginBottom: 4 }}>
            <h3 className="section-label grow" style={{ margin: 0 }}>
              Signed-in sessions
            </h3>
            {others ? (
              <Button size="sm" variant="ghost" icon="logout" busy={busy} onClick={() => void revokeOthers()}>
                Sign out other sessions
              </Button>
            ) : null}
          </div>
          <ul className="st-sessions">
            {data.sessions.map((s, i) => (
              <li key={i} className={s.current ? 'current' : undefined}>
                <span className="st-device">
                  <Icon name={s.current ? 'check' : 'user'} size={15} />
                </span>
                <span className="ellipsis">
                  <span className="st-session-name">{device(s.user_agent)}</span>{' '}
                  {s.current ? (
                    <Badge tone="accent" title="The session you're using now">
                      this one
                    </Badge>
                  ) : null}
                  <span className="muted small" style={{ display: 'block' }}>
                    {s.ip ?? 'unknown address'} · signed in <Time value={s.created_at} />
                  </span>
                </span>
                <span className="muted small">
                  {s.current ? 'active now' : <>seen <Time value={s.last_seen_at} /></>}
                </span>
              </li>
            ))}
          </ul>
        </div>
      </div>

      <StepUpDialog
        open={dialog === 'codes'}
        onClose={() => setDialog(null)}
        title="Make new recovery codes"
        confirmLabel="Make new codes"
        onSubmit={async (auth) => {
          const r = await api.post<{ codes: string[] }>('/settings/recovery-codes', auth);
          setDialog(null);
          setCodes(r.codes);
          onChanged();
        }}
      >
        <p className="st-stepup-intro">You get ten new codes, shown once. Every code you have now stops working.</p>
      </StepUpDialog>

      <StepUpDialog
        open={dialog === 'password'}
        onClose={closePassword}
        title="Change password"
        confirmLabel="Change password"
        canSubmit={next.length >= 12 && next.length <= 1024 && next === again}
        onSubmit={async (auth) => {
          const sentWith = getToken();
          await api.post<{ ok: boolean; signed_out: boolean }>('/settings/password', { ...auth, new_password: next });
          setNext('');
          setAgain('');
          // Every session has ended, this one too: back to sign-in. (A session started meanwhile, in another tab with
          // the new password, is newer than the change: it stays. QC347-4)
          if (getToken() === sentWith) setToken(null);
          toast('ok', 'Password changed. Sign in with the new one.');
          setTimeout(() => window.location.reload(), 900);
        }}
      >
        <p className="st-stepup-intro">Every signed-in session ends, this one too. Then sign in again with the new password.</p>
        <label className="field">
          <span>New password</span>
          <input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} minLength={12} required />
        </label>
        <label className="field">
          <span>New password again</span>
          <input type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} required />
        </label>
        {passwordProblem ? <p className="warn-text small">{passwordProblem}</p> : null}
        <hr className="st-rule" />
      </StepUpDialog>

      <CodesDialog codes={codes} onClose={() => setCodes(null)} />
    </section>
  );
}

/** A short "Browser on OS" from a user agent, so sessions are recognisable at a glance. */
function device(ua: string | null): string {
  if (!ua) return 'Unknown browser';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /curl|node|undici|python/i.test(ua) ? 'A script' : 'A browser';
  const os = /Windows/.test(ua) ? 'Windows' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /Android/.test(ua) ? 'Android' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

/** The new recovery codes, shown once: never kept anywhere but on screen until closed. */
function CodesDialog({ codes, onClose }: { codes: string[] | null; onClose: () => void }) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  useEffect(() => setCopied(false), [codes]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText((codes ?? []).join('\n'));
      setCopied(true);
      toast('ok', 'Copied. Paste them into your password manager.');
    } catch {
      toast('err', "Couldn't copy. Select the codes and copy them by hand.");
    }
  };
  return (
    <Dialog
      open={!!codes}
      onClose={onClose}
      title="Your new recovery codes"
      footer={
        <>
          <Button icon={copied ? 'check' : 'copy'} onClick={() => void copy()}>
            {copied ? 'Copied' : 'Copy all'}
          </Button>
          <Button variant="primary" onClick={onClose}>
            I've saved them
          </Button>
        </>
      }
    >
      <div className="callout tone-warn">
        <Icon name="alert" />
        <div className="callout-body">
          <div className="callout-title">Save these now</div>
          <div>They won't be shown again. Keep them in your password manager, apart from your authenticator.</div>
        </div>
      </div>
      <ol className="st-codes">
        {(codes ?? []).map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ol>
      <p className="muted small">Each code works once, in place of an authenticator code. Your old codes no longer work.</p>
    </Dialog>
  );
}

/**
 * Asks for the password and an authenticator (or recovery) code again before an account change. Both fields
 * are cleared after every attempt and when the dialog closes. Extra fields go in `children`.
 */
export function StepUpDialog({
  open,
  onClose,
  title,
  confirmLabel,
  danger,
  canSubmit = true,
  onSubmit,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  confirmLabel: string;
  danger?: boolean;
  canSubmit?: boolean;
  onSubmit: (auth: { password: string; code: string }) => Promise<void>;
  children?: ReactNode;
}) {
  const formId = useId();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) return;
    setPassword('');
    setCode('');
    setError(undefined);
  }, [open]);
  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await onSubmit({ password, code: code.replace(/\s+/g, '') });
      setPassword('');
      setCode('');
    } catch (e) {
      setError(message(e));
      setCode('');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={() => !busy && onClose()}
      title={title}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" form={formId} variant={danger ? 'danger' : 'primary'} busy={busy} disabled={!canSubmit || !password || code.trim().length < 6}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSubmit && password && code.trim().length >= 6) void submit();
        }}
      >
        {children}
        {error ? (
          <div className="form-error" role="alert">
            {error}
          </div>
        ) : null}
        <label className="field">
          <span>Your password</span>
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus={!children} />
        </label>
        <label className="field">
          <span>Authenticator code or recovery code</span>
          <input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} required maxLength={40} />
        </label>
      </form>
    </Dialog>
  );
}

// Pause

function PauseCard({ pause, onSaved }: { pause: Pause; onSaved: (p: Pause) => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState<keyof Pause | null>(null);
  // One change at a time (both switches wait): each answer carries both states, so two in flight could show an
  // older one last.
  const set = async (which: keyof Pause, on: boolean) => {
    if (busy) return;
    setBusy(which);
    try {
      const r = await api.put<{ pause: Pause }>('/settings', which === 'collection' ? { pause_collection: on } : { pause_ai: on });
      onSaved(r.pause);
      window.dispatchEvent(new CustomEvent<Pause>(PAUSE_EVENT, { detail: r.pause }));
      toast('ok', which === 'collection' ? (on ? 'Automatic collection paused' : 'Automatic collection resumed') : on ? 'AI work paused' : 'AI work resumed');
    } catch (e) {
      toast('err', message(e));
    } finally {
      setBusy(null);
    }
  };
  const any = pause.collection || pause.ai;
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          <Icon name="pause" /> Pause
        </h2>
        {any ? <Badge tone="warn">paused</Badge> : <Badge tone="ok">running</Badge>}
      </div>
      <Toggle
        title="Pause automatic collection"
        detail={`Collectors${googleOffered() ? ', Google' : ''} and GitHub stop. Uploads, notes and saves from your apps still work.`}
        on={pause.collection}
        busy={busy !== null}
        onChange={(on) => void set('collection', on)}
      />
      <Toggle
        title="Pause AI work"
        detail="No worker is given work and no webhook is called. Work waits in the queue until you resume."
        on={pause.ai}
        busy={busy !== null}
        onChange={(on) => void set('ai', on)}
      />
      <p className="muted small" style={{ marginTop: 12, marginBottom: 0 }}>
        A restored bank starts with both paused, so you can check it before anything new arrives.
      </p>
    </section>
  );
}

function Toggle({ title, detail, on, busy, onChange }: { title: string; detail: string; on: boolean; busy: boolean; onChange: (on: boolean) => void }) {
  const id = useId();
  return (
    <div className={on ? 'st-toggle on' : 'st-toggle'}>
      <span className="st-toggle-title" id={id}>
        {title}
      </span>
      <button type="button" role="switch" className="switch" aria-checked={on} aria-labelledby={id} disabled={busy} onClick={() => onChange(!on)} />
      <span className="st-toggle-detail">{detail}</span>
    </div>
  );
}

// Freshness

function Freshness({ data, onSaved }: { data: SettingsData; onSaved: () => void }) {
  const f = data.freshness;
  const toast = useToast();
  const [transient, setTransient] = useState(String(f.transient));
  const [ordinary, setOrdinary] = useState(String(f.ordinary));
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setTransient(String(f.transient));
    setOrdinary(String(f.ordinary));
  }, [f.transient, f.ordinary]);
  const valid = (s: string) => /^\d+$/.test(s) && Number(s) >= f.limits.min && Number(s) <= f.limits.max;
  const changed = Number(transient) !== f.transient || Number(ordinary) !== f.ordinary;
  const isDefault = f.transient === f.defaults.transient && f.ordinary === f.defaults.ordinary;
  const save = async (t: number, o: number) => {
    setBusy(true);
    try {
      await api.put('/settings', { halflife_transient: t, halflife_ordinary: o });
      toast('ok', 'Freshness saved');
      onSaved();
    } catch (e) {
      toast('err', message(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          <Icon name="hourglass" /> Freshness
        </h2>
      </div>
      <p className="muted small">
        Of two equally relevant records, search ranks the fresher one higher. A record's own time is when it last changed at its source. Each setting is how many days it
        takes a record to lose half its freshness.
      </p>
      <div className="st-fades">
        <div className="st-fade">
          <label htmlFor="st-transient">Fades fast</label>
          <div className="st-fade-input">
            <input id="st-transient" type="number" min={f.limits.min} max={f.limits.max} value={transient} onChange={(e) => setTransient(e.target.value)} aria-invalid={!valid(transient)} />
            <span className="muted small">days</span>
          </div>
          <div className="st-fade-hint">Default {f.defaults.transient}</div>
        </div>
        <div className="st-fade">
          <label htmlFor="st-ordinary">Ordinary</label>
          <div className="st-fade-input">
            <input id="st-ordinary" type="number" min={f.limits.min} max={f.limits.max} value={ordinary} onChange={(e) => setOrdinary(e.target.value)} aria-invalid={!valid(ordinary)} />
            <span className="muted small">days</span>
          </div>
          <div className="st-fade-hint">Default {f.defaults.ordinary}</div>
        </div>
        <div className="st-fade">
          <label>Durable</label>
          <div className="st-fade-value">Never fades</div>
          <div className="st-fade-hint">Records marked durable</div>
        </div>
      </div>
      {!valid(transient) || !valid(ordinary) ? (
        <p className="warn-text small">
          Use whole days from {f.limits.min} to {f.limits.max.toLocaleString()}.
        </p>
      ) : null}
      <div className="card-foot">
        {!isDefault ? (
          <Button size="sm" variant="ghost" icon="undo" disabled={busy} onClick={() => void save(f.defaults.transient, f.defaults.ordinary)}>
            Back to defaults
          </Button>
        ) : null}
        <span className="grow" />
        {changed ? (
          <Button size="sm" variant="primary" busy={busy} disabled={!valid(transient) || !valid(ordinary)} onClick={() => void save(Number(transient), Number(ordinary))}>
            Save
          </Button>
        ) : null}
      </div>
    </section>
  );
}

// Providers and usage

function Providers({ data }: { data: SettingsData }) {
  const c = data.providers.connections;
  const o = data.providers.openrouter;
  const pct = o.monthly_cap_usd > 0 ? Math.min(100, (o.spent_usd / o.monthly_cap_usd) * 100) : 0;
  const kinds: { n: number; label: string; to: string }[] = [
    { n: c.chatgpt ?? 0, label: 'ChatGPT', to: '/connections' },
    { n: c.assistant ?? 0, label: 'assistant', to: '/connections' },
    { n: c.agent ?? 0, label: 'bot', to: '/agents' },
  ];
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          <Icon name="card" /> Providers and usage
        </h2>
      </div>
      <div className="st-kinds">
        {kinds.map((k) => (
          <Link key={k.label} to={k.to} className="st-kind">
            <span className="st-kind-n">{k.n}</span>
            <span className="st-kind-label">
              {k.label} {k.n === 1 ? 'connection' : 'connections'}
            </span>
          </Link>
        ))}
      </div>
      <div className="st-spend">
        <div className="row-gap small">
          <strong>OpenRouter</strong>
          {o.enabled ? <Badge tone="ok">on</Badge> : <Badge tone="neutral">off</Badge>}
          {!o.has_key ? <span className="muted">no key saved</span> : null}
          <span className="grow" />
          <span>
            <strong>{usd(o.spent_usd)}</strong> <span className="muted">of {usd(o.monthly_cap_usd)} this month</span>
          </span>
        </div>
        <div className="meter" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)} aria-label="Spent of the monthly cap">
          <span style={{ width: `${pct}%` }} className={pct >= 90 ? 'meter-warn' : undefined} />
        </div>
      </div>
      <div className="card-foot">
        <span className="muted small grow">It never spends past the cap.</span>
        <Link to="/operations?tab=workers" className="small">
          Workers and OpenRouter ›
        </Link>
      </div>
    </section>
  );
}

// Backups

function Backups({ data }: { data: SettingsData }) {
  const b = data.backups;
  const failedLast = b.last_error && (!b.last_ok || b.last_error.finished_at > b.last_ok.finished_at);
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          <Icon name="drive" /> Backups
        </h2>
        {failedLast ? <Badge tone="err">last run failed</Badge> : b.last_ok ? <Badge tone="ok">encrypted</Badge> : <Badge tone="warn">none yet</Badge>}
      </div>
      <dl className="kv-list">
        <div className="kv">
          <dt>Last backup</dt>
          <dd>
            {b.last_ok ? (
              <>
                <Time value={b.last_ok.finished_at} /> <span className="muted">· {bytes(b.last_ok.bytes)}</span>
              </>
            ) : (
              <span className="muted">none yet</span>
            )}
          </dd>
        </div>
        <div className="kv">
          <dt>Copy off this server</dt>
          <dd>{b.last_pulled_at ? <Time value={b.last_pulled_at} /> : <Badge tone="warn">none reported</Badge>}</dd>
        </div>
        <div className="kv">
          <dt>Kept on the server</dt>
          <dd>the newest {b.keep}</dd>
        </div>
        {failedLast && b.last_error ? (
          <div className="kv">
            <dt>Last failure</dt>
            <dd className="err">
              <Time value={b.last_error.finished_at} /> · {b.last_error.error}
            </dd>
          </div>
        ) : null}
      </dl>
      <div className="card-foot">
        <Link to="/operations?tab=restore&show=Backups" className="small grow">
          Backup history
        </Link>
        {SQUARE ? <SquareRestoreLink /> : <Link to="/operations?tab=restore" className="small">Restore from a backup ›</Link>} {/* TensorSquare fork (docs/fork-ledger.md) */}
      </div>
    </section>
  );
}

// Deletions

const DELETION_TONE: Record<string, 'warn' | 'ok' | 'err' | 'neutral'> = { pending: 'warn', done: 'ok', failed: 'err' };

function Deletions({ data }: { data: SettingsData }) {
  const toast = useToast();
  const del = data.deletions;
  const [busy, setBusy] = useState<string | null>(null);
  const [allowed, setAllowed] = useState<string[]>([]);
  // The first page comes with the settings; every older deletion is reachable with Show more.
  const [more, setMore] = useState<Deletion[]>([]);
  const [loading, setLoading] = useState(false);
  const rows = [...del.recent, ...more].filter((x, i, all) => all.findIndex((y) => y.record_id === x.record_id) === i);
  const showMore = async () => {
    setLoading(true);
    try {
      const page = await api.get<{ recent: Deletion[] }>(`/deletions?offset=${rows.length}&limit=50`);
      setMore((m) => [...m, ...page.recent]);
    } catch (e) {
      toast('err', message(e));
    } finally {
      setLoading(false);
    }
  };
  const allow = async (id: string) => {
    setBusy(id);
    try {
      await api.post(`/records/${encodeURIComponent(id)}/allow-reimport`, {});
      setAllowed((a) => [...a, id]);
      toast('ok', 'Its source can send it again');
    } catch (e) {
      toast('err', message(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="card span-2">
      <div className="card-head">
        <h2>
          <Icon name="trash" /> Deletions
        </h2>
      </div>
      <div className="st-counts">
        <span className={del.pending ? 'st-count warn' : 'st-count'}>
          <strong>{del.pending}</strong> pending
        </span>
        <span className="st-count">
          <strong>{del.done}</strong> done
        </span>
        <span className={del.failed ? 'st-count err' : 'st-count'}>
          <strong>{del.failed}</strong> failed
        </span>
      </div>
      <p className="muted small">
        A deleted record is gone from the bank, search and originals, and its source isn't let back in unless you allow it. Older backups still hold it until they age out
        (the server keeps the newest {data.backups.keep}).
      </p>
      {rows.length ? (
        <table className="table compact">
          <thead>
            <tr>
              <th>Record</th>
              <th>Asked</th>
              <th>Status</th>
              <th>Finished</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((x) => (
              <tr key={`${x.record_id}-${x.requested_at}`}>
                <td>
                  <code title={x.record_id}>{shortId(x.record_id)}</code>
                  {x.source ? <span className="muted small"> · {x.source}</span> : null}
                </td>
                <td>
                  <Time value={x.requested_at} />
                </td>
                <td>
                  <Badge tone={DELETION_TONE[x.status] ?? 'neutral'}>{x.status}</Badge>
                </td>
                <td>{x.completed_at ? <Time value={x.completed_at} /> : <span className="muted">—</span>}</td>
                <td className="num">
                  {x.status === 'done' && x.reimportable ? (
                    allowed.includes(x.record_id) ? (
                      <span className="ok small">
                        <Icon name="check" size={13} /> allowed
                      </span>
                    ) : (
                      <Button size="sm" variant="ghost" icon="undo" title="Let its source send it again" busy={busy === x.record_id} onClick={() => void allow(x.record_id)}>
                        Allow re-import
                      </Button>
                    )
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="muted small">Nothing deleted yet.</p>
      )}
      {rows.length < del.total ? (
        <div className="st-more">
          <Button size="sm" variant="ghost" busy={loading} onClick={() => void showMore()}>
            Show more ({del.total - rows.length} older)
          </Button>
        </div>
      ) : null}
    </section>
  );
}
