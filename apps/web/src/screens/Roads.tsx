import { useEffect, useState } from 'react';
import { navigate, useLocation, withQuery } from '@tensorsquare/shell';
import { Badge, Button, Dialog, Empty, ErrorBox, Icon, Skeleton, Time, useToast } from '@tensorsquare/ui';
import { api } from '../api';
import { useAction, useApi } from '../hooks';
import { roadGuide } from '../roadGuide';
import { useRoster } from '../roster';
import type { MediationMode } from '../types';

// Roads: your Square connected to someone else's. Both owners approve; each of you chooses, on your own
// side, which of your agents the other may see, which of theirs you accept, and how their messages are mediated. Either
// of you can pause or close it at once.

type Verb = 'message.ask' | 'message.reply';
interface Settings {
  expose: string[];
  accept: 'all' | string[];
  verbs: Verb[];
  mediation: MediationMode;
  per_min: number;
}
interface RoadView {
  id: string;
  label: string;
  peer: { origin: string; name: string; did: string; key: string };
  state: 'pending' | 'open' | 'paused' | 'held' | 'closed';
  waiting_for: 'you' | 'them' | null;
  replaces: string | null;
  peer_paused: boolean;
  settings: Settings;
  settings_rev: number;
  remote_agents: { id: string; remote_id: string; name: string; vendor: string | null; accepted: boolean }[];
  created_at: string;
}

const MODE_LABEL: Record<MediationMode, string> = { pass_through: 'Pass through', hold: 'Hold for me', owner_edits: 'I edit first', auto_redact: 'Auto-redact' };
const STATE_TONE = { pending: 'warn', open: 'ok', paused: 'warn', held: 'warn', closed: 'neutral' } as const;

export function Roads() {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const q = useApi<{ roads: RoadView[]; identity: { did: string; key: string } }>('/roads');
  const [code, setCode] = useState<string | null>(null);
  // Connecting with a code is in the address (?connect=1): the palette opens it (B24).
  const loc = useLocation();
  const connecting = loc.query.get('connect') === '1';
  const setConnecting = (on: boolean) => navigate(withQuery(loc, { connect: on ? '1' : null }), { replace: !on });
  const [entered, setEntered] = useState('');
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  return (
    <div className="page">
      {/* On a phone the actions go under the title rather than squeezing it (QC-a3-rc-31); here, not in the shared style. */}
      <div className="page-head" style={{ flexWrap: 'wrap' }}>
        <div style={{ flex: '1 1 300px', minWidth: 0 }}>
          <h1>Roads</h1>
          <p className="muted">Connect your Square to someone else's. Both of you approve, and each of you decides what crosses on your own side.</p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <Button icon="link" onClick={() => setConnecting(true)}>
            Connect with a code
          </Button>
          <Button variant="primary" icon="plus" busy={busy === 'invite'} onClick={() => void run('invite', async () => setCode((await api.post<{ code: string }>('/roads/invites', { label: 'Road invite' })).code))}>
            Invite a Square
          </Button>
        </div>
      </div>
      {q.data ? (
        <p className="muted small">
          This Square is <code>{q.data.identity.did}</code>, key <code>{q.data.identity.key.slice(0, 20)}…</code>
        </p>
      ) : null}
      <FindSquare />
      {!q.data ? (
        <Skeleton lines={4} />
      ) : q.data.roads.length === 0 ? (
        <Empty icon="road" title="No Roads yet">
          Invite another owner's Square (they connect with your code and you approve), or connect with the code someone gave you.
        </Empty>
      ) : (
        q.data.roads.map((r) => <RoadCard key={r.id} road={r} onChanged={q.reload} />)
      )}
      <Dialog open={!!code} onClose={() => setCode(null)} title="Your Road invite" footer={<Button onClick={() => setCode(null)}>Done</Button>}>
        <p>Give this to the other Square's owner. It works once, for 7 days. When they connect with it, you approve the Road here.</p>
        <div className="secret-once">
          <span className="small">Road invite</span>
          <code style={{ wordBreak: 'break-all' }}>{code}</code>
        </div>
      </Dialog>
      <Dialog
        open={connecting}
        onClose={() => setConnecting(false)}
        title="Connect with a Road invite"
        footer={
          <>
            <Button variant="ghost" onClick={() => setConnecting(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={!entered.trim()}
              busy={busy === 'connect'}
              onClick={() => void run('connect', async () => (await api.post('/roads/connect', { code: entered.trim() }), setConnecting(false), setEntered(''), q.reload()), 'Connected: it opens when the other owner approves.')}
            >
              Connect
            </Button>
          </>
        }
      >
        <label className="field">
          <span>The code the other owner gave you</span>
          <textarea rows={4} value={entered} onChange={(e) => setEntered(e.target.value)} placeholder="tsri_…" />
        </label>
        <p className="muted small">Connecting is your approval. No agents can be asked over it until the other owner approves too, and until each of you picks which agents the other may see.</p>
      </Dialog>
    </div>
  );
}

function RoadCard({ road, onChanged }: { road: RoadView; onChanged: () => void }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const { list } = useRoster();
  const [s, setS] = useState<Settings>(road.settings);
  // The settings this draft started from: when they change elsewhere, a clean draft follows them, and a changed one is
  // dropped (it was made on top of what no longer holds), with a word; a save names the revision it was made from, so a
  // stale one is refused (QC11-13).
  const [base, setBase] = useState(road.settings_rev);
  useEffect(() => {
    if (road.settings_rev === base) return;
    if (JSON.stringify(s) !== JSON.stringify(road.settings)) toast('info', 'This Road’s settings changed elsewhere; showing them as they are now.');
    setS(road.settings);
    setBase(road.settings_rev);
  }, [road.settings_rev, road.settings, base, s, toast]);
  const [intro, setIntro] = useState<{ name: string; purpose: string } | null>(null);
  const agents = list.filter((p) => p.kind === 'agent' && p.status !== 'removed');
  const toggle = <T,>(xs: T[], x: T) => (xs.includes(x) ? xs.filter((y) => y !== x) : [...xs, x]);
  const act = (key: string, path: string, done: string) => void run(key, async () => (await api.post(`/roads/${road.id}/${path}`), onChanged()), done);
  const dirty = JSON.stringify(s) !== JSON.stringify(road.settings);
  // From the saved settings: what the other side can see now, not this draft (B4).
  // Paused by them counts as paused: nothing to advise that the Road would refuse (QC-b4-5).
  // A Road held after a restore gets A3's note, never this guidance: nothing crosses it until it is closed and paired
  // again (J1 merge).
  const guide = road.state === 'held' ? null : roadGuide({ state: road.peer_paused ? 'paused' : road.state, waiting_for: road.waiting_for, peer: road.peer.name, expose: road.settings.expose, accept: road.settings.accept, remote: road.remote_agents.length });
  return (
    <section className="card" style={{ marginBottom: 16 }}>
      <div className="card-head">
        <h2>
          <Icon name="road" /> {road.label} <span className="muted small">{road.peer.origin}</span>
        </h2>
        <Badge tone={STATE_TONE[road.state]}>{road.state === 'pending' ? (road.waiting_for === 'you' ? 'waiting for you' : 'waiting for them') : road.state === 'held' ? 'held after a restore' : road.state === 'closed' ? 'closed' : road.peer_paused ? 'paused by them' : road.state}</Badge>
      </div>
      <p className="muted small">
        {road.peer.name} · <code>{road.peer.key.slice(0, 24)}…</code> · since <Time value={road.created_at} />
      </p>
      {road.state === 'held' ? (
        <p className="small">This Road came back with a restore, so nothing crosses it either way. Close it, then pair with that Square again: both owners approve afresh.</p>
      ) : null}
      {road.replaces ? (
        <p className="small">This Square paired again with one of your invitations, so it replaces your earlier Road with it (“{road.replaces}”), now closed.</p>
      ) : null}
      {guide ? (
        <p className="small" role="note">
          <Badge tone="info">Next</Badge> {guide}
        </p>
      ) : null}
      {road.state === 'closed' ? null : (
        <>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
            {road.waiting_for === 'you' ? (
              <Button variant="primary" busy={busy === 'approve'} onClick={() => act('approve', 'approve', 'Approved: the Road is open.')}>
                Approve this Road
              </Button>
            ) : null}
            {road.state === 'open' ? (
              <>
                <Button size="sm" icon="refresh" busy={busy === 'refresh'} onClick={() => act('refresh', 'refresh', 'Their agents refreshed.')}>
                  Refresh their agents
                </Button>
                <Button size="sm" icon="pause" busy={busy === 'pause'} onClick={() => act('pause', 'pause', 'Paused.')}>
                  Pause
                </Button>
                <Button size="sm" icon="user" onClick={() => setIntro({ name: '', purpose: '' })}>
                  Introduce someone
                </Button>
              </>
            ) : null}
            {road.state === 'paused' ? (
              <Button size="sm" icon="play" busy={busy === 'resume'} onClick={() => act('resume', 'resume', 'Resumed.')}>
                Resume
              </Button>
            ) : null}
            <Button size="sm" variant="danger" icon="x" busy={busy === 'close'} onClick={() => act('close', 'close', 'Closed.')}>
              Close Road
            </Button>
          </div>
          {road.state === 'held' ? null : (
          <>
          <div className="grid-2">
            <div>
              <div className="field">
                <span>Your agents they may see and ask</span>
                <div className="checks" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
                  {agents.map((p) => (
                    <label key={p.id}>
                      <input type="checkbox" checked={s.expose.includes(p.id)} onChange={() => setS({ ...s, expose: toggle(s.expose, p.id) })} /> {p.name}
                    </label>
                  ))}
                </div>
              </div>
              <label className="field">
                <span>Their messages</span>
                <select value={s.mediation} onChange={(e) => setS({ ...s, mediation: e.target.value as MediationMode })}>
                  {(Object.keys(MODE_LABEL) as MediationMode[]).map((m) => (
                    <option key={m} value={m}>
                      {MODE_LABEL[m]}
                    </option>
                  ))}
                </select>
              </label>
              <div className="checks">
                <label>
                  <input type="checkbox" checked={s.verbs.includes('message.ask')} onChange={() => setS({ ...s, verbs: toggle(s.verbs, 'message.ask') })} /> Asking
                </label>
                <label>
                  <input type="checkbox" checked={s.verbs.includes('message.reply')} onChange={() => setS({ ...s, verbs: toggle(s.verbs, 'message.reply') })} /> Replying
                </label>
              </div>
            </div>
            <div>
              <div className="field">
                <span>Their agents you accept</span>
                <div className="checks" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
                  <label>
                    <input type="checkbox" checked={s.accept === 'all'} onChange={(e) => setS({ ...s, accept: e.target.checked ? 'all' : road.remote_agents.filter((a) => a.accepted).map((a) => a.remote_id) })} /> All they show you
                  </label>
                  {s.accept !== 'all'
                    ? road.remote_agents.map((a) => (
                        <label key={a.id}>
                          <input type="checkbox" checked={(s.accept as string[]).includes(a.remote_id)} onChange={() => setS({ ...s, accept: toggle(s.accept as string[], a.remote_id) })} /> {a.name}
                        </label>
                      ))
                    : null}
                </div>
                {road.remote_agents.length === 0 ? <p className="muted small">They show you no agents yet.</p> : <p className="muted small">They show you: {road.remote_agents.map((a) => a.name).join(', ')}</p>}
              </div>
              <label className="field">
                <span>At most, messages a minute from them</span>
                <input type="number" min={1} max={600} value={s.per_min} onChange={(e) => setS({ ...s, per_min: Math.max(1, Math.min(600, Number(e.target.value) || 30)) })} />
              </label>
              <p className="muted small">They never get TensorBank access over a Road.</p>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button variant="primary" disabled={!dirty} busy={busy === 'save'} onClick={() => void run('save', async () => (await api.put(`/roads/${road.id}/settings`, { ...s, expected_rev: road.settings_rev }), onChanged()), 'Saved.')}>
              Save what crosses
            </Button>
            {dirty ? (
              <Button variant="ghost" onClick={() => setS(road.settings)}>
                Undo
              </Button>
            ) : null}
          </div>
          </>
          )}
        </>
      )}
      <Dialog
        open={!!intro}
        onClose={() => setIntro(null)}
        title={`Introduce someone to ${road.peer.name}`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setIntro(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={!intro?.name.trim() || !intro?.purpose.trim()}
              busy={busy === 'intro'}
              onClick={() => void run('intro', async () => (await api.post(`/roads/${road.id}/introduce`, intro), setIntro(null)), 'Sent: it waits in their requests.')}
            >
              Introduce
            </Button>
          </>
        }
      >
        {intro ? (
          <>
            <label className="field">
              <span>Who</span>
              <input value={intro.name} maxLength={60} onChange={(e) => setIntro({ ...intro, name: e.target.value })} />
            </label>
            <label className="field">
              <span>Why they should connect</span>
              <textarea rows={3} maxLength={500} value={intro.purpose} onChange={(e) => setIntro({ ...intro, purpose: e.target.value })} />
            </label>
            <p className="muted small">It lands in their requests, granting nothing until they approve.</p>
          </>
        ) : null}
      </Dialog>
    </section>
  );
}

/** Finding another Square in the TensorSquare directory by its handle (server: presence/commons.ts, B13). */
function FindSquare() {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [handle, setHandle] = useState('');
  const [found, setFound] = useState<{ handle: string; url: string; did: string; key: string; name: string } | null>(null);
  return (
    <section className="card" id="find-square" aria-labelledby="find-square-h" style={{ marginBottom: 16 }}>
      <div className="card-head">
        <h2 id="find-square-h">Find a Square</h2>
      </div>
      <form
        style={{ display: 'flex', gap: 8, alignItems: 'end' }}
        onSubmit={(e) => {
          e.preventDefault();
          setFound(null);
          void run('find', async () => setFound(await api.get(`/commons/lookup?handle=${encodeURIComponent(handle.trim().toLowerCase())}`)));
        }}
      >
        <label className="field" style={{ flex: 1, marginBottom: 0 }}>
          <span>Its handle in the TensorSquare directory</span>
          <input value={handle} onChange={(e) => setHandle(e.target.value)} placeholder="its handle" maxLength={31} />
        </label>
        <Button type="submit" icon="search" busy={busy === 'find'} disabled={!handle.trim()}>
          Look up
        </Button>
      </form>
      {found ? (
        <p className="small" style={{ marginTop: 8 }}>
          <strong>{found.name}</strong> at <code>{found.url}</code> · <code>{found.did}</code>, key <code>{found.key.slice(0, 20)}…</code>
          <br />
          <span className="muted">To connect, ask its owner for a Road invite code (it shows the same key when you connect).</span>
        </p>
      ) : null}
    </section>
  );
}
