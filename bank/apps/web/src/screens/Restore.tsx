import { useEffect, useRef, useState, type DragEvent } from 'react';
import { api, ApiError } from '../api';
import { Icon, type IconName } from '../components/Icon';
import { Badge, Button, ErrorBox, Skeleton, Time, useToast } from '../components/ui';
import { absTime, bytes, plural } from '../format';
import { useApi } from '../hooks';
import { StepUpDialog } from './Settings';
import './restore.css';

// Operations → Restore: choose or upload a backup, enter its key, check it, then put it in place.
// Nothing changes until the last step; the server keeps the data it replaces, and the restored bank starts paused.

interface Backup {
  file: string;
  where: 'nightly' | 'uploaded';
  bytes: number;
  modified: string;
}

type Counts = { records: number; revisions: number; connections: number; originals: number };

interface Stage {
  id: string;
  file: string;
  staged_at: string;
  header: { format: number; created_at: string; app_version: string; schema_version: number; records: number; artifacts: number };
  ok: boolean;
  problems: string[];
  restored: Counts;
  live: Counts;
  lost_since_backup: number;
  deletions_to_reapply: number;
}

interface Report {
  restored_at: string;
  backup_file: string;
  backup_created_at: string;
  previous_kept_in: string;
  deletions_reapplied: number;
  records: number;
}

interface RestoreState {
  backups: Backup[];
  stage: Stage | null;
  last: Report | null;
  last_error: { at: string; error: string } | null;
  previous: { dir: string; bytes: number }[];
}

type Step = 1 | 2 | 3 | 4;

const NAME_RE = /^tensorbank-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.tbbk$/;
const KEPT_RE = /^before-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/;

/** When a backup was made, from its name (tensorbank-YYYYMMDDTHHMMSSZ.tbbk); the file time is a fallback. */
function madeAt(b: { file: string; modified?: string }): string | null {
  const m = NAME_RE.exec(b.file);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : (b.modified ?? null);
}

function keptAt(dir: string): string | null {
  const m = KEPT_RE.exec(dir);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : null;
}

const message = (e: unknown) => (e instanceof ApiError ? e.message : String(e));

const STEPS: { label: string; sub: string }[] = [
  { label: 'Choose', sub: 'a backup' },
  { label: 'Key', sub: 'to open it' },
  { label: 'Check', sub: 'what it holds' },
  { label: 'Restore', sub: 'and restart' },
];

export function Restore() {
  const q = useApi<RestoreState>('/restore');
  const [step, setStep] = useState<Step>(1);
  const [chosen, setChosen] = useState<Backup | null>(null);
  const [stage, setStage] = useState<Stage | null>(null);
  const [restarting, setRestarting] = useState(false);
  const picked = useRef(false);

  // A backup already checked (staged) earlier picks up at the check, once.
  useEffect(() => {
    if (picked.current || !q.data) return;
    picked.current = true;
    if (q.data.stage) {
      setStage(q.data.stage);
      setStep(3);
    }
  }, [q.data]);

  if (restarting) return <Restarting />;
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={8} height={22} />;
  const d = q.data;

  return (
    <div className="restore">
      <section className="card rs-hero">
        <div className="rs-hero-head">
          <span className="rs-hero-icon">
            <Icon name="history" size={20} />
          </span>
          <div>
            <h2>Restore from a backup</h2>
            <p className="muted small">
              Puts an encrypted backup back in place of the live bank. Nothing changes until the last step, and the data it replaces is kept aside on the server until you
              remove it.
            </p>
          </div>
        </div>
        <Stepper step={step} />
      </section>

      {step === 1 ? (
        <ChooseStep
          backups={d.backups}
          chosen={chosen}
          onChoose={setChosen}
          onUploaded={(file) => {
            q.reload();
            setChosen(file);
          }}
          onNext={() => setStep(2)}
        />
      ) : null}
      {step === 2 && chosen ? (
        <KeyStep
          backup={chosen}
          onBack={() => setStep(1)}
          onStaged={(s) => {
            setStage(s);
            setStep(3);
          }}
        />
      ) : null}
      {step === 3 && stage ? (
        <CheckStep
          stage={stage}
          onDiscarded={() => {
            setStage(null);
            setStep(1);
            q.reload();
          }}
          onNext={() => setStep(4)}
        />
      ) : null}
      {step === 4 && stage ? <ActivateStep stage={stage} onBack={() => setStep(3)} onRestarting={() => setRestarting(true)} /> : null}

      <div className="grid-2 rs-below">
        <LastRestore state={d} />
        <KeptAside previous={d.previous} onRemoved={q.reload} />
      </div>
      <p className="muted small rs-emergency">
        <Icon name="info" size={14} />
        <span>
          If this screen can't be reached, the runbook's server steps restore from the command line (<code>docs/runbook.md</code>, “Recovering the server”).
        </span>
      </p>
    </div>
  );
}

function Stepper({ step }: { step: Step }) {
  return (
    <ol className="rs-steps" aria-label="Restore steps">
      {STEPS.map((s, i) => {
        const n = (i + 1) as Step;
        const state = n < step ? 'done' : n === step ? 'current' : '';
        return (
          <li key={s.label} className={`${state}${n === 4 ? ' danger' : ''}`} aria-current={n === step ? 'step' : undefined}>
            <span className="rs-step-dot">{n < step ? <Icon name="check" size={14} /> : n}</span>
            <span className="rs-step-text">
              <b>{s.label}</b>
              <span>{s.sub}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

// 1 Choose

function ChooseStep({ backups, chosen, onChoose, onUploaded, onNext }: { backups: Backup[]; chosen: Backup | null; onChoose: (b: Backup) => void; onUploaded: (b: Backup) => void; onNext: () => void }) {
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string>();
  const [over, setOver] = useState(false);
  const sorted = [...backups].sort((a, b) => (madeAt(b) ?? '').localeCompare(madeAt(a) ?? ''));
  const isChosen = (b: Backup) => chosen?.file === b.file && chosen.where === b.where;

  const send = async (f: File) => {
    setError(undefined);
    if (!NAME_RE.test(f.name)) {
      setError(`“${f.name}” isn't a TensorBank backup. Backups are named like tensorbank-20261023T083012Z.tbbk.`);
      return;
    }
    setProgress(0);
    try {
      const r = await api.upload<{ ok?: boolean; file?: string; bytes?: number; message?: string }>(`/restore/upload?${new URLSearchParams({ name: f.name })}`, f, setProgress);
      if (!r.ok || !r.file) throw new ApiError(422, 'invalid', r.message ?? 'The upload was not accepted.');
      toast('ok', 'Backup uploaded');
      onUploaded({ file: r.file, where: 'uploaded', bytes: r.bytes ?? f.size, modified: new Date().toISOString() });
    } catch (e) {
      setError(message(e));
    } finally {
      setProgress(null);
    }
  };
  const drop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    const f = e.dataTransfer.files[0];
    if (f) void send(f);
  };

  return (
    <section className="card rs-pane" aria-label="Choose a backup">
      <h3 className="rs-title">Choose a backup</h3>
      <p className="muted small">Nightly backups made on the server, newest first, and any you've uploaded from your PC.</p>
      <div className="rs-split">
        {sorted.length ? (
          <ul className="rs-backups" role="radiogroup" aria-label="Backups">
            {sorted.map((b) => (
              <li key={`${b.where}/${b.file}`}>
                <button type="button" role="radio" aria-checked={isChosen(b)} className="rs-backup" onClick={() => onChoose(b)} onDoubleClick={() => (onChoose(b), onNext())}>
                  <span className="rs-radio" aria-hidden="true" />
                  <span>
                    <span className="rs-backup-when">{absTime(madeAt(b))}</span> <span className="muted small">· <Time value={madeAt(b)} /></span>
                    <span className="rs-backup-file">{b.file}</span>
                  </span>
                  <span className="muted small">{bytes(b.bytes)}</span>
                  {b.where === 'nightly' ? (
                    <Badge tone="neutral" icon="clock">
                      nightly
                    </Badge>
                  ) : (
                    <Badge tone="info" icon="upload">
                      uploaded
                    </Badge>
                  )}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <div className="rs-none">
            <span className="rs-none-icon">
              <Icon name="archive" size={20} />
            </span>
            <strong>No backups on the server yet</strong>
            <p>The nightly backup runs at 08:30 UTC and appears here once it has. You can also upload one from your PC.</p>
          </div>
        )}
        <div
          className={over ? 'rs-drop active' : 'rs-drop'}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={drop}
        >
          <Icon name="upload" size={22} />
          <strong>Upload a backup</strong>
          <span>
            A copy you kept off this server. Drop a <code>.tbbk</code> file here or choose one.
          </span>
          <Button size="sm" icon="upload" busy={progress !== null} onClick={() => input.current?.click()}>
            Choose a file
          </Button>
          <input ref={input} type="file" accept=".tbbk" hidden onChange={(e) => (e.target.files?.[0] && void send(e.target.files[0]), (e.target.value = ''))} />
          {progress !== null ? (
            <div className="progress" role="progressbar" aria-valuenow={Math.round(progress * 100)} aria-valuemin={0} aria-valuemax={100}>
              <span style={{ width: `${Math.round(progress * 100)}%` }} />
              <em>{progress < 1 ? `Uploading ${Math.round(progress * 100)}%` : 'Saving on the server…'}</em>
            </div>
          ) : null}
          {error ? <span className="err small">{error}</span> : null}
        </div>
      </div>
      <div className="rs-foot">
        <span className="muted small grow">{chosen ? <>Chosen: the backup from {absTime(madeAt(chosen))}</> : 'Choose a backup to continue.'}</span>
        <Button variant="primary" disabled={!chosen} onClick={onNext}>
          Next: enter the key
        </Button>
      </div>
    </section>
  );
}

// 2 Key

function KeyStep({ backup, onBack, onStaged }: { backup: Backup; onBack: () => void; onStaged: (s: Stage) => void }) {
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const len = key.trim().length;
  const check = async () => {
    setBusy(true);
    setError(undefined);
    // The key is sent once and not kept: the field is cleared whatever the outcome.
    const sent = key.trim();
    setKey('');
    try {
      const s = await api.post<Stage>('/restore/stage', { file: backup.file, where: backup.where, key: sent });
      onStaged(s);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card rs-pane" aria-label="Enter the backup key">
      <h3 className="rs-title">Enter the backup key</h3>
      <p className="muted small">Backups are encrypted. The key opens this one so it can be checked; it is used once and not kept.</p>
      <div className="rs-chosen">
        <Icon name="archive" size={18} />
        <span className="grow">
          <strong>{absTime(madeAt(backup))}</strong> <span className="muted small">· {backup.where === 'nightly' ? 'nightly' : 'uploaded'} · {bytes(backup.bytes)}</span>
          <span className="rs-backup-file">{backup.file}</span>
        </span>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onBack}>
          Change
        </Button>
      </div>
      {busy ? (
        <div className="rs-working" role="status">
          <span className="spinner" aria-hidden="true" />
          <div className="grow">
            <strong>Opening and checking the backup…</strong>
            <div className="muted small">This can take a few minutes for a large bank. Keep this page open.</div>
            <div className="rs-working-bar" />
          </div>
        </div>
      ) : (
        <form
          className="rs-key"
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault();
            if (len) void check();
          }}
        >
          {error ? (
            <div className="form-error" role="alert">
              {error}
            </div>
          ) : null}
          <label className="field">
            <span>Backup key</span>
            <input type="password" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" spellCheck={false} placeholder="44 characters" maxLength={200} autoFocus />
            <span className="muted small">Paste the copy you keep in your password manager.</span>
          </label>
          {len && len !== 44 ? <p className="warn-text small">A backup key is 44 characters; this is {len}.</p> : null}
        </form>
      )}
      <div className="rs-foot">
        <Button variant="ghost" icon="undo" disabled={busy} onClick={onBack}>
          Back
        </Button>
        <span className="grow" />
        <Button variant="primary" icon="shield" busy={busy} disabled={!len} onClick={() => void check()}>
          Open and check
        </Button>
      </div>
    </section>
  );
}

// 3 Check

const COUNT_LABEL: { k: keyof Counts; label: string }[] = [
  { k: 'records', label: 'Records' },
  { k: 'revisions', label: 'Revisions' },
  { k: 'connections', label: 'Connections' },
  { k: 'originals', label: 'Originals' },
];

function CheckStep({ stage, onDiscarded, onNext }: { stage: Stage; onDiscarded: () => void; onNext: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const discard = async () => {
    setBusy(true);
    try {
      await api.del('/restore/stage');
      toast('ok', 'Discarded; nothing was changed');
      onDiscarded();
    } catch (e) {
      toast('err', message(e));
    } finally {
      setBusy(false);
    }
  };
  const h = stage.header;
  const notes: { tone: 'warn' | 'ok' | 'info'; icon: IconName; text: string }[] = [
    stage.lost_since_backup
      ? { tone: 'warn', icon: 'alert', text: `${plural(stage.lost_since_backup, 'record')} made after this backup will be gone.` }
      : { tone: 'ok', icon: 'check', text: 'No records were made after this backup, so none are lost.' },
    ...(stage.deletions_to_reapply
      ? [{ tone: 'info' as const, icon: 'refresh' as IconName, text: `${plural(stage.deletions_to_reapply, 'deletion')} made since will be made again.` }]
      : []),
    { tone: 'info', icon: 'connections', text: 'Apps and bots stay connected; collection and AI work start paused.' },
    { tone: 'info', icon: 'archive', text: 'The data in place now is kept aside on the server until you remove it.' },
  ];
  return (
    <section className="card rs-pane" aria-label="Check the backup">
      <h3 className="rs-title">Check what it holds</h3>
      {stage.ok ? (
        <div className="callout tone-ok">
          <Icon name="check" />
          <div className="callout-body">
            <div className="callout-title">All checks passed</div>
            <div>The database is intact, its counts match, and sampled records and originals match their fingerprints. This TensorBank can open it.</div>
          </div>
        </div>
      ) : (
        <div className="callout tone-err" role="alert">
          <Icon name="error" />
          <div className="callout-body">
            <div className="callout-title">This backup can't be restored</div>
            <ul className="rs-problems">
              {stage.problems.map((p, i) => (
                <li key={i}>{p}</li>
              ))}
            </ul>
          </div>
        </div>
      )}
      <dl className="rs-facts">
        <div>
          <dt>Made</dt>
          <dd>
            {absTime(h.created_at)} <span className="muted small">· <Time value={h.created_at} /></span>
          </dd>
        </div>
        <div>
          <dt>By TensorBank</dt>
          <dd>{h.app_version}</dd>
        </div>
        <div>
          <dt>Database schema</dt>
          <dd>v{h.schema_version}</dd>
        </div>
        <div>
          <dt>File</dt>
          <dd className="small">{stage.file}</dd>
        </div>
      </dl>
      <h3 className="section-label">In the backup, against now</h3>
      <div className="rs-compare">
        {COUNT_LABEL.map(({ k, label }) => {
          const diff = stage.restored[k] - stage.live[k];
          return (
            <div key={k} className="rs-count">
              <div className="rs-count-label">{label}</div>
              <div className="rs-count-pair">
                <b>{stage.restored[k].toLocaleString()}</b>
                <Icon name="chevron" size={13} />
                <span title="Now">{stage.live[k].toLocaleString()} now</span>
              </div>
              <div className={diff < 0 ? 'rs-count-diff down' : 'rs-count-diff'}>{diff === 0 ? 'the same' : diff < 0 ? `${(-diff).toLocaleString()} fewer` : `${diff.toLocaleString()} more`}</div>
            </div>
          );
        })}
      </div>
      {stage.ok ? (
        <>
          <h3 className="section-label">What restoring means</h3>
          <ul className="rs-notes">
            {notes.map((n) => (
              <li key={n.text} className={n.tone}>
                <Icon name={n.icon} size={15} />
                <span>{n.text}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <div className="rs-foot">
        <Button variant="ghost" icon="x" busy={busy} onClick={() => void discard()}>
          Discard
        </Button>
        <span className="muted small grow">
          Checked <Time value={stage.staged_at} />. {stage.ok ? 'Discarding changes nothing.' : 'Discard it and choose another backup.'}
        </span>
        <Button variant="primary" disabled={!stage.ok} onClick={onNext}>
          Continue
        </Button>
      </div>
    </section>
  );
}

// 4 Activate

function ActivateStep({ stage, onBack, onRestarting }: { stage: Stage; onBack: () => void; onRestarting: () => void }) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const ready = !!password && code.trim().length >= 6 && sure;
  const activate = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await api.post<{ restarting: boolean }>('/restore/activate', { stage_id: stage.id, password, code: code.replace(/\s+/g, '') });
      setPassword('');
      setCode('');
      onRestarting();
    } catch (e) {
      setError(message(e));
      setCode('');
      setBusy(false);
    }
  };
  return (
    <section className="card rs-pane" aria-label="Restore and restart">
      <h3 className="rs-title">Restore and restart</h3>
      <div className="rs-danger">
        <div className="rs-danger-title">
          <Icon name="alert" /> This replaces the live bank
        </div>
        <p>
          TensorBank restarts and puts the backup from <strong>{absTime(stage.header.created_at)}</strong> in place ({plural(stage.restored.records, 'record')}).
          {stage.lost_since_backup ? <> {plural(stage.lost_since_backup, 'record')} made since will be gone.</> : null} The data in place now is kept aside on the server, so the
          runbook can bring it back.
        </p>
      </div>
      <form
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) void activate();
        }}
      >
        {error ? (
          <div className="form-error" role="alert">
            {error}
          </div>
        ) : null}
        <div className="rs-auth">
          <label className="field">
            <span>Your password</span>
            <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus />
          </label>
          <label className="field">
            <span>Authenticator code or recovery code</span>
            <input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} required maxLength={40} />
          </label>
        </div>
        <label className="rs-confirm">
          <input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} />
          <span>I understand the live bank will be replaced by this backup.</span>
        </label>
        <div className="rs-foot">
          <Button variant="ghost" icon="undo" disabled={busy} onClick={onBack}>
            Back
          </Button>
          <span className="grow" />
          <Button type="submit" variant="danger" icon="history" busy={busy} disabled={!ready}>
            Restore and restart
          </Button>
        </div>
      </form>
    </section>
  );
}

/** The server restarts about two seconds after it answers; wait for it to go and come back, then reload. */
function Restarting() {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const started = Date.now();
    let stopped = false;
    let sawDown = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      api
        .get('/session')
        .then(() => {
          // An answer before it went down may still be the old process.
          if (!stopped && (sawDown || Date.now() - started > 15_000)) window.location.reload();
        })
        .catch(() => {
          sawDown = true;
        })
        .finally(() => {
          if (!stopped) timer = setTimeout(tick, 2000);
        });
    };
    timer = setTimeout(tick, 2500);
    const clock = setInterval(() => setElapsed(Math.round((Date.now() - started) / 1000)), 1000);
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearInterval(clock);
    };
  }, []);
  const slow = elapsed > 120;
  return (
    <section className="card rs-restart" role="status" aria-live="polite">
      <div className="rs-ring" aria-hidden="true" />
      <h2>Restarting TensorBank…</h2>
      <p>Putting the backup in place. This page reloads by itself when TensorBank is back; collection and AI work will be paused until you resume them.</p>
      <p className="small">{elapsed}s</p>
      {slow ? (
        <>
          <p className="warn-text small">This is taking longer than expected. If it doesn't come back, check the service on the server (runbook, “Recovering the server”).</p>
          <Button icon="refresh" onClick={() => window.location.reload()}>
            Reload now
          </Button>
        </>
      ) : null}
    </section>
  );
}

// Below the wizard

function LastRestore({ state }: { state: RestoreState }) {
  const { last, last_error: err } = state;
  const errNewer = err && (!last || err.at > last.restored_at);
  return (
    <section className="card">
      <div className="card-head">
        <h2>Last restore</h2>
        {last && !errNewer ? <Badge tone="ok">done</Badge> : null}
      </div>
      {errNewer && err ? (
        <div className="callout tone-err">
          <Icon name="error" />
          <div className="callout-body">
            <div className="callout-title">The last restore didn't go through</div>
            <div>
              {err.error} <span className="muted">(<Time value={err.at} />)</span>
            </div>
          </div>
        </div>
      ) : null}
      {last ? (
        <dl className="kv-list">
          <div className="kv">
            <dt>Restored</dt>
            <dd>
              <Time value={last.restored_at} />
            </dd>
          </div>
          <div className="kv">
            <dt>From the backup of</dt>
            <dd>{absTime(last.backup_created_at)}</dd>
          </div>
          <div className="kv">
            <dt>Records</dt>
            <dd>{last.records.toLocaleString()}</dd>
          </div>
          <div className="kv">
            <dt>Deletions made again</dt>
            <dd>{last.deletions_reapplied.toLocaleString()}</dd>
          </div>
          <div className="kv">
            <dt>Earlier data kept in</dt>
            <dd>
              <code className="small">{last.previous_kept_in.split('/').pop()}</code>
            </dd>
          </div>
        </dl>
      ) : !errNewer ? (
        <p className="muted small">No restores yet. Each restore leaves a short report here.</p>
      ) : null}
    </section>
  );
}

function KeptAside({ previous, onRemoved }: { previous: { dir: string; bytes: number }[]; onRemoved: () => void }) {
  const toast = useToast();
  const [removing, setRemoving] = useState<{ dir: string; bytes: number } | null>(null);
  return (
    <section className="card">
      <div className="card-head">
        <h2>Earlier data kept aside</h2>
        {previous.length ? <span className="muted small">{bytes(previous.reduce((n, p) => n + p.bytes, 0))} in all</span> : null}
      </div>
      {previous.length ? (
        <>
          <p className="muted small">What was live before each restore. Remove it once you've checked the restored bank.</p>
          <ul className="rs-kept">
            {previous.map((p) => (
              <li key={p.dir}>
                <Icon name="archive" size={15} />
                <span className="grow">
                  Before the restore of {keptAt(p.dir) ? absTime(keptAt(p.dir)) : p.dir} <span className="muted small">· {bytes(p.bytes)}</span>
                </span>
                <Button size="sm" variant="ghost" icon="x" onClick={() => setRemoving(p)}>
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="muted small">Nothing kept aside. After a restore, the data it replaced waits here until you remove it.</p>
      )}
      <StepUpDialog
        open={!!removing}
        onClose={() => setRemoving(null)}
        title="Remove earlier data"
        confirmLabel="Remove for good"
        danger
        onSubmit={async (auth) => {
          if (!removing) return;
          await api.post('/restore/previous/remove', { dir: removing.dir, ...auth });
          setRemoving(null);
          toast('ok', 'Earlier data removed');
          onRemoved();
        }}
      >
        <p className="st-stepup-intro">
          This permanently deletes what was live before the restore of {removing && keptAt(removing.dir) ? absTime(keptAt(removing.dir)) : 'that day'}
          {removing ? ` (${bytes(removing.bytes)})` : ''}. It can't be brought back afterwards.
        </p>
      </StepUpDialog>
    </section>
  );
}
