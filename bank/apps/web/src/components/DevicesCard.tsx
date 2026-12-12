import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { plural } from '../format';
import type { Query } from '../hooks';
import { Link } from '../router';
import '../screens/devices.css';
import { Icon } from './Icon';
import { Badge, Button, Dialog, Empty, ErrorBox, Skeleton, Time, useToast } from './ui';

// Connections → Devices: collectors on the owner's own machines that send over the private
// network (Tailscale), each with its own key. Add device → choose OS and name → a single-use pairing code
// and the command to run there → the device connects → the owner sees who it is and what it may send →
// done once a first sample has arrived.

export type DeviceOs = 'windows' | 'macos' | 'linux';

export interface Device {
  id: string;
  name: string;
  os: DeviceOs;
  status: 'active' | 'paused' | 'revoked';
  collector_version: string | null;
  last_seen_at: string | null;
  last_address: string | null;
  records_sent: number;
  /** Records delivered at all (new, changed or already in the bank): the first sample counts these. */
  records_received: number;
  created_at: string;
  revoked_at: string | null;
  sources: string[];
}

export interface DevicesData {
  devices: Device[];
  /** Open codes only; the codes themselves are never shown again. */
  pairings: { name: string; os: DeviceOs; expires_at: string; created_at: string }[];
  listener: { configured: boolean; url: string | null };
  ssh_collector: { last_batch_at: string | null };
  /** The current collector release, and each collector's version as it last said (null: too old to say). */
  collectors: { current: string; statuses: { name: string; via: 'ssh' | 'device'; version: string | null; last_seen: string; outdated: boolean }[] };
  sources: string[];
}

/** Whether a collector's version is older than the current release (none reported: older). */
function outOfDate(version: string | null, current: string): boolean {
  if (!version) return true;
  const a = version.replace(/^v/, '').split('.').map(Number);
  const b = current.split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d < 0;
  }
  return false;
}

/** A collector's version, with a note when a newer release should be built on that machine. */
function CollectorVersion({ version, current }: { version: string | null; current: string }) {
  const old = outOfDate(version, current);
  return (
    <>
      {version ? `v${version.replace(/^v/, '')}` : <span className="muted">older than 1.6.25</span>}
      {old ? (
        <>
          {' '}
          <Badge tone="warn" title={`The current release is v${current}: rebuild the collector on that machine (docs/collectors.md).`}>
            update to v{current}
          </Badge>
        </>
      ) : null}
    </>
  );
}

interface Pairing {
  pairing_id: string;
  code: string;
  expires_at: string;
  command: string;
  listener_configured: boolean;
}

const POLL_MS = 3000;

// Simple glyphs rather than vendor logos: panes for Windows, the command key for macOS, a prompt for Linux.
const OS: Record<DeviceOs, { label: string; path: string; name: string }> = {
  windows: { label: 'Windows', path: 'M3 3h8v8H3zM13 3h8v8h-8zM3 13h8v8H3zM13 13h8v8h-8z', name: 'Windows PC' },
  macos: {
    label: 'macOS',
    path: 'M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3',
    name: 'MacBook',
  },
  linux: { label: 'Linux', path: 'M4 17l6-5-6-5M12 19h8', name: 'Linux machine' },
};

const SOURCE_LABEL: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex' };
const sourceLabel = (s: string) => SOURCE_LABEL[s] ?? s;

const STATUS_TONE = { active: 'ok', paused: 'warn', revoked: 'neutral' } as const;

const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));

export function OsIcon({ os, size = 18 }: { os: DeviceOs; size?: number }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d={(OS[os] ?? OS.linux).path} />
    </svg>
  );
}

/** Re-renders every `ms` while enabled and returns the current time (for countdowns). */
function useNow(ms: number, enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms, enabled]);
  return now;
}

function countdown(msLeft: number): string {
  const s = Math.max(0, Math.ceil(msLeft / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** The Devices tab of Connections. The query is owned by the screen so its tab can show a count. */
export function DevicesSection({ q }: { q: Query<DevicesData> }) {
  // ?add=1 opens the wizard directly (a link from elsewhere, e.g. a setup checklist).
  const [adding, setAdding] = useState(() => new URLSearchParams(window.location.search).get('add') === '1');
  const [renaming, setRenaming] = useState<Device | null>(null);
  const [revoking, setRevoking] = useState<Device | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useToast();
  const d = q.data;
  const live = d?.devices.filter((x) => x.status !== 'revoked') ?? [];
  const revoked = d?.devices.filter((x) => x.status === 'revoked') ?? [];

  // Open codes count down; refresh once the first of them lapses so it drops off the list.
  const nextExpiry = d?.pairings.length ? Math.min(...d.pairings.map((p) => Date.parse(p.expires_at))) : null;
  useEffect(() => {
    if (nextExpiry === null) return;
    const t = setTimeout(q.reload, Math.max(1000, nextExpiry - Date.now() + 500));
    return () => clearTimeout(t);
  }, [nextExpiry, q.reload]);

  // Merged into the latest state (two devices saved at once each keep their change).
  const patchDevice = (id: string, change: Partial<Device>) => {
    q.setData((cur) => (cur ? { ...cur, devices: cur.devices.map((x) => (x.id === id ? { ...x, ...change } : x)) } : cur));
  };

  const setStatus = async (dev: Device, status: Device['status']) => {
    setBusy(`${dev.id}:status`);
    try {
      await api.post(`/devices/${dev.id}/status`, { status });
      toast(
        'ok',
        status === 'paused' ? `${dev.name} paused. What it collects waits on the device.` : status === 'active' ? `${dev.name} resumed` : `${dev.name} revoked. It must pair again to send.`,
      );
      setRevoking(null);
      q.reload();
    } catch (e) {
      toast('err', errText(e));
    } finally {
      setBusy(null);
    }
  };

  if (q.error && !d) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!d) return <Skeleton lines={4} height={40} />;

  return (
    <div className="devices">
      <div className="dev-intro">
        {d.listener.configured ? (
          <span className="dev-net">
            <span className="dot tone-ok" aria-hidden="true" />
            Private network ready
            <span className="muted">
              · devices send to <code>{d.listener.url}</code>
            </span>
          </span>
        ) : (
          <span className="dev-net">
            <span className="dot tone-warn" aria-hidden="true" />
            Private network not set up yet
          </span>
        )}
        <span className="grow" />
        <Button variant="primary" icon="plus" onClick={() => setAdding(true)}>
          Add device
        </Button>
      </div>

      {d.listener.configured ? null : <SetupNetwork />}

      {d.pairings.length ? <OpenCodes pairings={d.pairings} /> : null}

      {live.length === 0 ? (
        <Empty
          icon="connections"
          title="No devices yet"
          action={
            <Button icon="plus" onClick={() => setAdding(true)}>
              Add device
            </Button>
          }
        >
          Add a computer to collect its Claude Code and Codex sessions. You'll get a one-time code to enter on it.
        </Empty>
      ) : (
        <div className="dev-list">
          {live.map((dev) => (
            <DeviceCard
              key={dev.id}
              dev={dev}
              sources={d.sources}
              current={d.collectors.current}
              busy={busy === `${dev.id}:status`}
              onPause={() => void setStatus(dev, 'paused')}
              onResume={() => void setStatus(dev, 'active')}
              onRename={() => setRenaming(dev)}
              onRevoke={() => setRevoking(dev)}
              onSources={(sources) => patchDevice(dev.id, { sources })}
            />
          ))}
        </div>
      )}

      <SshCollector
        lastBatch={d.ssh_collector.last_batch_at}
        listenerReady={d.listener.configured}
        current={d.collectors.current}
        versions={d.collectors.statuses.filter((c) => c.via === 'ssh')}
      />

      {revoked.length ? (
        <details className="dev-revoked">
          <summary className="muted small">Revoked devices ({revoked.length})</summary>
          <ul className="plain-list">
            {revoked.map((dev) => (
              <li key={dev.id} className="dev-revoked-row">
                <OsIcon os={dev.os} size={14} />
                <span className="grow ellipsis">{dev.name}</span>
                <span className="muted small">
                  {plural(dev.records_sent, 'record')} · revoked <Time value={dev.revoked_at} />
                </span>
                {dev.records_sent ? (
                  <Link to={`/library?device=${encodeURIComponent(dev.id)}`} className="small">
                    Records
                  </Link>
                ) : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      <AddDeviceDialog open={adding} data={d} onClose={() => setAdding(false)} onChanged={q.reload} />
      <RenameDialog
        dev={renaming}
        onClose={() => setRenaming(null)}
        onSaved={(dev, name) => {
          patchDevice(dev.id, { name });
          setRenaming(null);
        }}
      />
      <Dialog
        open={revoking !== null}
        onClose={() => setRevoking(null)}
        title={`Revoke ${revoking?.name ?? ''}?`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRevoking(null)}>
              Cancel
            </Button>
            <Button variant="danger" icon="shield" busy={busy === `${revoking?.id ?? ''}:status`} onClick={() => revoking && void setStatus(revoking, 'revoked')}>
              Revoke device
            </Button>
          </>
        }
      >
        <p>Its key stops working at once, whatever the network says. This can't be undone: to send from it again, add it again with a new code.</p>
        <p className="muted">Records it already sent are kept. To stop it for a while instead, pause it.</p>
      </Dialog>
    </div>
  );
}

/** Shown until TensorBank's private-network listener has an address (TB_DEVICE_HOST on the server). */
function SetupNetwork() {
  return (
    <section className="card dev-setup">
      <div className="dev-setup-icon" aria-hidden="true">
        <Icon name="shield" size={20} />
      </div>
      <div className="grow">
        <h2>Set up the private network first</h2>
        <p className="muted">
          Devices talk to TensorBank over Tailscale, a private network between your own machines. Nothing is opened to the internet. It takes two steps, once:
        </p>
        <ol className="connect-steps">
          <li>
            Create a Tailscale account, then install Tailscale on the server and on this PC and sign both in.
          </li>
          <li>
            On the server, put the server's Tailscale address in TensorBank's settings (<code>TB_DEVICE_HOST</code> in <code>tensorbank.env</code>) and restart TensorBank.
          </li>
        </ol>
        <p className="muted small dev-setup-foot">
          Then Add device works end to end. You can make a code now; its command has a placeholder for the server's address. Meanwhile this PC keeps sending over SSH.
        </p>
      </div>
    </section>
  );
}

function OpenCodes({ pairings }: { pairings: DevicesData['pairings'] }) {
  return (
    <div className="dev-pairings" role="status">
      <Icon name="clock" size={15} />
      <span className="grow">
        <strong>{plural(pairings.length, 'pairing code')} waiting to be used:</strong>{' '}
        {pairings.map((p, i) => (
          <span key={p.created_at + p.name}>
            {i ? ', ' : ''}
            {p.name} ({OS[p.os]?.label ?? p.os}, expires <Time value={p.expires_at} />)
          </span>
        ))}
      </span>
      <span className="muted small">Codes are shown only once; make a new one if you lost it.</span>
    </div>
  );
}

function DeviceCard({
  dev,
  sources,
  current,
  busy,
  onPause,
  onResume,
  onRename,
  onRevoke,
  onSources,
}: {
  dev: Device;
  sources: string[];
  current: string;
  busy: boolean;
  onPause: () => void;
  onResume: () => void;
  onRename: () => void;
  onRevoke: () => void;
  onSources: (sources: string[]) => void;
}) {
  const paused = dev.status === 'paused';
  return (
    <section className={paused ? 'card dev paused' : 'card dev'}>
      <div className="dev-head">
        <span className={`dev-os os-${dev.os}`}>
          <OsIcon os={dev.os} />
        </span>
        <div className="grow">
          <div className="dev-name">
            <span className="ellipsis">{dev.name}</span>
            <Badge tone={STATUS_TONE[dev.status]}>{dev.status}</Badge>
          </div>
          <div className="muted small">
            {OS[dev.os]?.label ?? dev.os} · added <Time value={dev.created_at} />
          </div>
        </div>
        <div className="dev-actions">
          {paused ? (
            <Button size="sm" icon="refresh" busy={busy} onClick={onResume}>
              Resume
            </Button>
          ) : (
            <Button size="sm" icon="clock" busy={busy} onClick={onPause}>
              Pause
            </Button>
          )}
          <Button size="sm" variant="ghost" icon="edit" onClick={onRename}>
            Rename
          </Button>
          <Button size="sm" variant="ghost" icon="x" className="dev-revoke" onClick={onRevoke}>
            Revoke
          </Button>
        </div>
      </div>
      {paused ? <p className="dev-note small">Paused: what it collects waits on the device and is sent once you resume.</p> : null}
      <dl className="conn-grid">
        <div>
          <dt>Last seen</dt>
          <dd>
            <Time value={dev.last_seen_at} />
          </dd>
        </div>
        <div>
          <dt>Records sent</dt>
          <dd>{dev.records_sent.toLocaleString()}</dd>
        </div>
        <div>
          <dt>Collector</dt>
          <dd>
            <CollectorVersion version={dev.collector_version} current={current} />
          </dd>
        </div>
        <div>
          <dt>Address</dt>
          <dd className="mono dev-addr">{dev.last_address ?? <span className="muted">—</span>}</dd>
        </div>
      </dl>
      <div className="dev-foot">
        <span className="dev-foot-label">May send</span>
        <SourceSwitches dev={dev} sources={sources} onChanged={onSources} />
        <span className="grow" />
        <Link to={`/library?device=${encodeURIComponent(dev.id)}`} className="dev-records">
          See its records <Icon name="chevron" size={14} />
        </Link>
      </div>
    </section>
  );
}

/** One switch per source the device may send; saved as soon as it changes. */
function SourceSwitches({ dev, sources, onChanged }: { dev: Device; sources: string[]; onChanged: (sources: string[]) => void }) {
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const toggle = async (s: string, on: boolean) => {
    setBusy(true);
    try {
      // Just this source, on or off: the server applies it to the list as it is now (another source is never switched
      // back by a stale list here, e.g. from a poll that arrived late).
      const r = await api.put<{ sources: string[] }>(`/devices/${dev.id}`, { source: s, enabled: on });
      onChanged(r.sources);
      toast('ok', `${dev.name} ${on ? 'now sends' : 'no longer sends'} ${sourceLabel(s)}`);
    } catch (e) {
      toast('err', errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="dev-sources" role="group" aria-label={`What ${dev.name} may send`}>
      {sources.map((s) => (
        <label key={s} className="dev-switch">
          <input type="checkbox" role="switch" checked={dev.sources.includes(s)} disabled={busy} onChange={(e) => void toggle(s, e.target.checked)} />
          <span className="dev-switch-track" aria-hidden="true" />
          {sourceLabel(s)}
        </label>
      ))}
      {dev.sources.length === 0 ? <span className="warn small">Sends nothing until you turn a source on.</span> : null}
    </div>
  );
}

/** The collector that sent over SSH before devices existed: seen only through its batches. */
function SshCollector({
  lastBatch,
  listenerReady,
  current,
  versions,
}: {
  lastBatch: string | null;
  listenerReady: boolean;
  current: string;
  versions: DevicesData['collectors']['statuses'];
}) {
  return (
    <section className="card dev dev-ssh">
      <div className="dev-head">
        <span className="dev-os os-ssh">
          <OsIcon os="windows" />
        </span>
        <div className="grow">
          <div className="dev-name">
            This PC (SSH) <Badge tone="info">SSH tunnel</Badge>
          </div>
          <div className="muted small">
            The collector on this PC, sending over SSH.{' '}
            {listenerReady ? 'Add this PC as a device to move it to the private network.' : 'It moves to the private network once you add this PC as a device.'}
          </div>
          {versions.map((v) => (
            <div key={v.name} className="small">
              {SOURCE_LABEL[v.name] ?? v.name} collector: <CollectorVersion version={v.version} current={current} />
            </div>
          ))}
        </div>
        <div className="dev-ssh-last">
          <span className="muted small">Last batch</span>
          <strong>{lastBatch ? <Time value={lastBatch} /> : <span className="muted">none yet</span>}</strong>
        </div>
      </div>
    </section>
  );
}

function RenameDialog({ dev, onClose, onSaved }: { dev: Device | null; onClose: () => void; onSaved: (dev: Device, name: string) => void }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (dev) {
      setName(dev.name);
      setError(undefined);
    }
  }, [dev]);
  const save = async () => {
    if (!dev) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.put(`/devices/${dev.id}`, { name: name.trim() });
      onSaved(dev, name.trim());
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={dev !== null}
      onClose={onClose}
      title="Rename device"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" busy={busy} disabled={!name.trim() || name.trim() === dev?.name} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim() && name.trim() !== dev?.name) void save();
        }}
      >
        <label className="field">
          <span>Name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} autoFocus />
          <span className="muted small">Shown here and on the records it sends.</span>
        </label>
        {error ? (
          <div className="form-error" role="alert">
            {error}
          </div>
        ) : null}
      </form>
    </Dialog>
  );
}

const STEPS = ['Device', 'Pair', 'First sample', 'Done'];

/**
 * The Add device wizard. Polls every few seconds: first for the device its own code paired (by the pairing's id),
 * then for that device's first records.
 */
function AddDeviceDialog({ open, data, onClose, onChanged }: { open: boolean; data: DevicesData; onClose: () => void; onChanged: () => void }) {
  const [step, setStep] = useState(0);
  const [os, setOs] = useState<DeviceOs | null>(null);
  const [name, setName] = useState('');
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [device, setDevice] = useState<Device | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const toast = useToast();
  const now = useNow(1000, open && step === 1);

  // A fresh start each time the wizard opens.
  useEffect(() => {
    if (!open) return;
    setStep(0);
    setOs(null);
    setName('');
    setPairing(null);
    setDevice(null);
    setError(undefined);
  }, [open]);

  const pair = async () => {
    if (!os || !name.trim()) return;
    setBusy(true);
    setError(undefined);
    try {
      setPairing(await api.post<Pairing>('/devices/pair', { name: name.trim(), os }));
      setStep(1);
      onChanged();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const deviceId = device?.id ?? null;
  useEffect(() => {
    if (!open || (step !== 1 && step !== 2)) return;
    let stopped = false;
    const tick = async () => {
      try {
        if (step === 1) {
          // Only the device this wizard's own code paired (another wizard's device is not this one).
          if (!pairing) return;
          const s = await api.get<{ status: string; device_id: string | null }>(`/devices/pairings/${pairing.pairing_id}`);
          if (stopped || !s.device_id) return;
          const d = await api.get<DevicesData>('/devices');
          if (stopped) return;
          const mine = d.devices.find((x) => x.id === s.device_id && x.status !== 'revoked');
          if (mine) {
            setDevice(mine);
            setStep(mine.records_received > 0 ? 3 : 2);
            onChanged();
          }
        } else if (deviceId) {
          const d = await api.get<DevicesData>('/devices');
          if (stopped) return;
          const cur = d.devices.find((x) => x.id === deviceId);
          if (cur) {
            setDevice(cur);
            if (cur.records_received > 0) {
              setStep(3);
              onChanged();
            }
          }
        }
      } catch {
        /* a dropped poll is retried on the next tick */
      }
    };
    void tick();
    const t = setInterval(() => void tick(), POLL_MS);
    return () => {
      stopped = true;
      clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, step, deviceId, pairing]);

  const left = pairing ? Date.parse(pairing.expires_at) - now : 0;
  const expired = step === 1 && pairing !== null && left <= 0;
  const close = () => {
    onClose();
    onChanged();
  };

  const copy = (text: string, label: string) =>
    navigator.clipboard.writeText(text).then(
      () => toast('ok', `${label} copied`),
      () => toast('err', 'Copy failed. Select the text and copy it manually.'),
    );

  const footer =
    step === 0 ? (
      <div className="row-gap wizard-foot">
        <Button variant="ghost" onClick={close}>
          Cancel
        </Button>
        <span className="grow" />
        <Button variant="primary" icon="chevron" busy={busy} disabled={!os || !name.trim()} onClick={() => void pair()}>
          Get pairing code
        </Button>
      </div>
    ) : step === 3 ? (
      <div className="row-gap end wizard-foot">
        {device ? (
          <Link to={`/library?device=${encodeURIComponent(device.id)}`} onClick={close} className="btn btn-secondary btn-md">
            <Icon name="library" size={15} /> See its records
          </Link>
        ) : null}
        <Button variant="primary" icon="check" onClick={close}>
          Done
        </Button>
      </div>
    ) : (
      <div className="row-gap wizard-foot">
        <span className="muted small">{step === 1 ? 'You can close this; the code works until it expires.' : `You can close this; ${device?.name ?? 'the device'} stays added.`}</span>
        <span className="grow" />
        {expired ? (
          <Button variant="primary" icon="refresh" busy={busy} onClick={() => void pair()}>
            Get a new code
          </Button>
        ) : null}
        <Button variant="ghost" onClick={close}>
          Close
        </Button>
      </div>
    );

  return (
    <Dialog open={open} onClose={close} title={device ? `Add ${device.name}` : name.trim() && step > 0 ? `Add ${name.trim()}` : 'Add a device'} wide footer={footer}>
      <ol className="wizard-steps" aria-label="Steps">
        {STEPS.map((s, i) => (
          <li key={s} className={i === step ? (i === 3 ? 'done current' : 'current') : i < step ? 'done' : ''} aria-current={i === step ? 'step' : undefined}>
            <span className="wizard-dot">{i < step || step === 3 ? <Icon name="check" size={12} /> : i + 1}</span>
            {s}
          </li>
        ))}
      </ol>
      {error ? (
        <div className="form-error" role="alert">
          {error}
        </div>
      ) : null}

      {step === 0 ? (
        <div className="wizard-pane">
          <h3 className="dev-step-label">Which computer?</h3>
          <div className="choice-grid three">
            {(Object.keys(OS) as DeviceOs[]).map((o) => (
              <button
                key={o}
                type="button"
                className={os === o ? 'choice selected' : 'choice'}
                aria-pressed={os === o}
                onClick={() => {
                  // Suggest a name until the owner types their own.
                  if (!name.trim() || Object.values(OS).some((x) => x.name === name.trim())) setName(OS[o].name);
                  setOs(o);
                }}
              >
                <span className="choice-icon">
                  <OsIcon os={o} />
                </span>
                <span className="choice-title">{OS[o].label}</span>
                <span className="choice-detail">{o === 'windows' ? 'Windows 10 or 11' : o === 'macos' ? 'Apple silicon or Intel' : 'Most distributions'}</span>
              </button>
            ))}
          </div>
          <label className="field dev-name-field">
            <span>Name</span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={60}
              placeholder="e.g. Work laptop"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && os && name.trim()) void pair();
              }}
            />
            <span className="muted small">How you'll recognise it here and on the records it sends.</span>
          </label>
          {!data.listener.configured ? (
            <div className="callout tone-warn">
              <Icon name="alert" />
              <div className="callout-body">
                The private network isn't set up yet, so the command will have a placeholder for the server's address. The device can pair once the setup steps are done.
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {step === 1 && pairing ? (
        <div className="wizard-pane">
          <div className={expired ? 'dev-code expired' : 'dev-code'}>
            <div className="dev-code-main">
              <span className="dev-code-label">Pairing code</span>
              <span className="dev-code-text" aria-label={`Pairing code ${pairing.code.split('').join(' ')}`}>
                {pairing.code}
              </span>
            </div>
            <div className="dev-code-side">
              <span className={left < 120_000 ? 'dev-countdown warn' : 'dev-countdown'} role="timer" aria-live="off">
                <Icon name="clock" size={14} />
                {expired ? 'Expired' : `${countdown(left)} left`}
              </span>
              <Button size="sm" icon="copy" disabled={expired} onClick={() => void copy(pairing.code, 'Code')}>
                Copy code
              </Button>
            </div>
          </div>
          {expired ? (
            <div className="callout tone-warn" role="alert">
              <Icon name="alert" />
              <div className="callout-body">This code expired before {name.trim()} used it. Get a new code and run the new command.</div>
            </div>
          ) : (
            <p className="muted small dev-code-note">Works once, for 15 minutes. It isn't shown again after you close this.</p>
          )}
          <h3 className="dev-step-label">On {name.trim()}</h3>
          <ol className="connect-steps">
            {os === 'windows' ? (
              <li>
                Make sure the TensorBank collector is installed there (<code>%LOCALAPPDATA%\TensorBank\bin\tb-collector-claudecode.exe</code>).
              </li>
            ) : (
              <li>
                Make sure the TensorBank collector is installed there (<code>~/.local/share/tensorbank/tb-collector-claudecode</code>).
              </li>
            )}
            <li>
              Open {os === 'windows' ? 'PowerShell' : 'a terminal'} and run:
              <div className="copy-row dev-command">
                <code>{pairing.command}</code>
                <Button size="sm" icon="copy" aria-label="Copy command" onClick={() => void copy(pairing.command, 'Command')}>
                  Copy
                </Button>
              </div>
              {!pairing.listener_configured ? (
                <span className="warn small">Replace the placeholder with the server's Tailscale address, or finish setting up the private network first.</span>
              ) : null}
            </li>
          </ol>
          {!expired ? (
            <div className="connect-status" role="status">
              <span className="pulse" aria-hidden="true" />
              <span>
                <strong>Waiting for {name.trim()} to connect…</strong> This updates by itself as soon as the command has run.
              </span>
            </div>
          ) : null}
        </div>
      ) : null}

      {(step === 2 || step === 3) && device ? (
        <div className="wizard-pane">
          <div className={step === 3 ? 'connect-status ok' : 'connect-status'} role="status">
            <span className="pulse" aria-hidden="true" />
            {step === 3 ? (
              <span>
                <strong>{device.name} is sending.</strong> {plural(device.records_received, 'record')} arrived and can be searched.
              </span>
            ) : (
              <span>
                <strong>{device.name} connected. Waiting for a first sample…</strong> It arrives on the collector's next run, once a Claude Code or Codex session has finished.
              </span>
            )}
          </div>
          <h3 className="dev-step-label">The device that connected</h3>
          <div className="dev-identity">
            <span className={`dev-os os-${device.os}`}>
              <OsIcon os={device.os} />
            </span>
            <dl className="kv-grid">
              <div>
                <dt>Name</dt>
                <dd>{device.name}</dd>
              </div>
              <div>
                <dt>System</dt>
                <dd>{OS[device.os]?.label ?? device.os}</dd>
              </div>
              <div>
                <dt>Address</dt>
                <dd className="mono">{device.last_address ?? '—'}</dd>
              </div>
              <div>
                <dt>Collector</dt>
                <dd>
                  <CollectorVersion version={device.collector_version} current={data.collectors.current} />
                </dd>
              </div>
            </dl>
          </div>
          <p className="muted small">Not a machine you recognise? Close this and revoke it from the list.</p>
          <h3 className="dev-step-label">What it may send</h3>
          <SourceSwitches dev={device} sources={data.sources} onChanged={(sources) => setDevice({ ...device, sources })} />
        </div>
      ) : null}
    </Dialog>
  );
}
