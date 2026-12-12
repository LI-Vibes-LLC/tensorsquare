import { Badge, Button, ErrorBox, Icon, Skeleton, useToast } from '@tensorsquare/ui';
import { api } from '../api';
import { useAction, useApi } from '../hooks';
import { ExportCard, EmergencyCard } from './Backup';
import { BackupsCard, RecoveryCard, SystemCard } from './Backups';
import { CustodyBadge } from './Today';
import { PasskeysCard } from './Passkeys';
import { AccountSecurity } from './Account';
import { DesktopHelperCard } from './DesktopHelper';
import { reveal } from '../destinations';
import { hallAllowedHere } from '../features';
import { HallSwitchCard } from '../hall/HallSwitch';

interface SettingsData {
  paused: boolean;
  handle: string;
  retention_days: number;
  custody: { kind: 'dev' | 'witnessed' | 'host' | 'worm'; label: string };
  public_url: string;
}

/** Settings in five named groups (six where TensorHall is allowed), each with one line: the index under the page's heading lists them, and each is a jump
 * to its group (Back to top returns to it). The names are the ones the groups' own headings carry. */
const GROUPS = [
  { id: 'stops', icon: 'pause', name: 'Pause and stop', says: 'Stop every agent, for a break or in an emergency' },
  { id: 'desktop-helper', icon: 'command', name: 'Desktop helper', says: 'Start agents on your own computer' },
  { id: 'account', icon: 'user', name: 'Account', says: 'Sign-in, passkeys, recovery codes' },
  { id: 'your-data', icon: 'database', name: 'Your data', says: 'History, backups and export' },
  { id: 'system', icon: 'operations', name: 'This Square', says: 'Its version, and how it is running' },
  { id: 'hall', icon: 'graph', name: 'TensorHall', says: 'See and test how your agents work together' },
] as const;

/** Settings: pause-all, history, and the account with its passkeys (N1). Members stay hidden until teams. */
export function Settings({ username, onPaused }: { username: string; onPaused: (p: boolean) => void }) {
  const q = useApi<SettingsData>('/settings');
  const toast = useToast();
  const { busy, run } = useAction(toast);
  if (q.error && !q.data) return <div className="page"><ErrorBox error={q.error} onRetry={q.reload} what="your settings" /></div>;
  if (!q.data) return <div className="page"><Skeleton lines={6} /></div>;
  const s = q.data;
  const toggle = () =>
    run(
      'pause',
      async () => {
        const out = await api.post<{ paused: boolean }>('/pause', { paused: !s.paused });
        q.setData({ ...s, paused: out.paused });
        onPaused(out.paused);
      },
      s.paused ? 'Resumed: your agents can send and receive again.' : 'Everything is paused: no agent can send or receive until you resume.',
    );
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Settings</h1>
          <p className="muted">
            Square <code>{s.handle}</code> at <code>{s.public_url}</code>
          </p>
        </div>
      </div>
      <nav className="settings-index" aria-label="Settings, by group">
        <ul>
          {GROUPS.filter((g) => g.id !== 'hall' || hallAllowedHere()).map((g) => (
            <li key={g.id}>
              <a
                href={`#${g.id}`}
                onClick={(e) => {
                  e.preventDefault();
                  reveal(g.id);
                }}
              >
                <Icon name={g.icon} size={15} />
                <span>
                  <strong>{g.name}</strong>
                  <span className="settings-index-says">{g.says}</span>
                </span>
              </a>
            </li>
          ))}
        </ul>
      </nav>
      {/* Each card (and each half of the first) has a stable id: the palette and server links open it with ?show=<id>
          (destinations.ts). The two ways to stop sit side by side in one card, each saying when it is the one to use. */}
      <section className="card stops" id="stops" aria-labelledby="stops-h">
        <div className="card-head">
          <h2 id="stops-h">
            <Icon name="pause" /> Pause and stop
          </h2>
          {s.paused ? <Badge tone="warn">Paused</Badge> : <Badge tone="ok">Running</Badge>}
        </div>
        <div className="stops-cols">
          <div className="stop" id="pause">
            <h3>
              <Icon name="pause" size={15} /> Pause everything
            </h3>
            <p className="stop-when">
              <strong>When you want a break</strong> or need a moment to look: you resume with one press.
            </p>
            <p className="small muted">Stops every agent at once: nothing is sent, delivered or read until you resume. It works even when history can’t reach its custodian; resuming waits until it can.</p>
            <Button variant={s.paused ? 'primary' : 'danger'} icon={s.paused ? 'play' : 'pause'} busy={busy === 'pause'} onClick={() => void toggle()}>
              {s.paused ? 'Resume' : 'Pause everything'}
            </Button>
          </div>
          <EmergencyCard
            onStopped={() => {
              q.setData({ ...s, paused: true });
              onPaused(true);
              q.reload();
            }}
          />
        </div>
      </section>
      {/* Set up once and then looked at for its runs: across the page, after the everyday card. */}
      <DesktopHelperCard />
      {/* Two columns, each card as tall as what it holds: you and this Square on one side, your data on the other. */}
      <div className="settings-cols">
        <div>
          <section className="card" id="account">
            <div className="card-head">
              <h2>
                <Icon name="user" /> Account
              </h2>
            </div>
            <div className="switch-row">
              <span>Signed in as</span>
              <span>{username}</span>
            </div>
            <p className="muted small">Sign in with a passkey, or with your password and authenticator code.</p>
            <PasskeysCard onSignedOut={() => window.location.assign('/')} />
            <AccountSecurity />
          </section>
          <SystemCard />
        </div>
        {/* Your data: one group of three cards, named above them. */}
        <div role="group" aria-labelledby="your-data-h" id="your-data">
          <div className="settings-group-head">
            <h2 id="your-data-h">Your data</h2>
            <span className="muted small">What your Square keeps, its copies, and taking it with you.</span>
          </div>
          <section className="card" id="history">
            <div className="card-head">
              <h2>
                <Icon name="history" /> History
              </h2>
            </div>
            <div className="switch-row">
              <span>Kept</span>
              <span className="muted">{s.retention_days} days, then condensed into TensorBank</span>
            </div>
            <div className="switch-row">
              <span>Custody</span>
              <span className="small" style={{ textAlign: 'right' }}>
                <CustodyBadge kind={s.custody.kind} />
              </span>
            </div>
            <p className="muted small">{s.custody.label}</p>
          </section>
          <BackupsCard />
          <RecoveryCard />
          <ExportCard />
        </div>
      </div>
      {/* TensorHall's switch (H0), where the Square's operator allows the Hall. */}
      {hallAllowedHere() ? <HallSwitchCard /> : null}
    </div>
  );
}
