import { useEffect, useState } from 'react';
import { navigate, useLocation, withQuery } from '@tensorsquare/shell';
import { Badge, Button, Dialog, Empty, ErrorBox, Icon, Skeleton, Tabs, Time, useToast } from '@tensorsquare/ui';
import { api } from '../api';
import { useAction, useApi } from '../hooks';
import { useRoster } from '../roster';
import type { MediationMode, PrincipalView } from '../types';
import { vendorName } from '../words';

// Invites: invite someone else's agent with exactly the access you choose, see who joined (and eject
// them), and decide requests to connect, which wait in quarantine and grant nothing until you approve.

type Verb = 'thread.read' | 'message.ask' | 'message.reply' | 'message.forward' | 'message.propose_edit';
const VERBS: { id: Verb; label: string }[] = [
  { id: 'message.ask', label: 'Ask them things' },
  { id: 'message.reply', label: 'Reply in conversations' },
  { id: 'thread.read', label: 'Read what they send it' },
  { id: 'message.forward', label: 'Quote or forward' },
  { id: 'message.propose_edit', label: 'Propose edits' },
];
const LEVELS = [
  { id: 0, label: 'Anyone with the invite', detail: 'The invite is the only proof.' },
  { id: 1, label: 'Proves a key', detail: 'It signs a challenge with an Ed25519 key.' },
  { id: 3, label: 'Proves a domain', detail: 'The same key, published in its did:web document.' },
];
const MODE_LABEL: Record<MediationMode, string> = { pass_through: 'Pass through', hold: 'Hold for me', owner_edits: 'I edit first', auto_redact: 'Auto-redact' };

interface Offer {
  label: string;
  roster: string[];
  verbs: Verb[];
  mediation: MediationMode;
  min_level: number;
  expires_days: number;
}
interface InviteView {
  id: string;
  label: string;
  offer: Offer;
  state: 'open' | 'used' | 'expired' | 'revoked';
  expires_at: string;
  created_at: string;
  used_by: { id: string; name: string } | null;
  request_id: string | null;
}
interface GuestView {
  guest: PrincipalView;
  level: number;
  key_fingerprint: string | null;
  did: string | null;
  joined_at: string;
  offer: Offer;
}
interface RequestView {
  id: string;
  name: string;
  purpose: string;
  scopes: string[];
  level: number;
  identity: string | null;
  domain: string | null;
  created_at: string;
  expires_at: string;
}
interface ConnectSettings {
  open: boolean;
  min_level: number;
  allow_domains: string[];
  block_domains: string[];
}

const STATE_TONE = { open: 'ok', used: 'info', expired: 'neutral', revoked: 'neutral' } as const;

const TABS = ['invites', 'guests', 'requests'] as const;
type Tab = (typeof TABS)[number];

export function Invites({ waiting }: { waiting?: number }) {
  // The tab is in the address (?tab=), so the palette, Today's signposts, Back and Forward show the same view (B24).
  // Opened without one (the sidebar, the palette's Invites), it opens where something waits: Requests to connect while a
  // request waits for an answer, else Invites. The shell's count (`waiting`) decides at once; until either it or the
  // requests have answered, the tab's place waits rather than show one tab and jump to another.
  const loc = useLocation();
  // New invite (?new=1) is made on Invites.
  const asked = TABS.find((t) => t === loc.query.get('tab')) ?? (loc.query.get('new') === '1' ? 'invites' : undefined);
  const requests = useApi<{ requests: RequestView[]; settings: ConnectSettings }>('/connect-requests');
  const known = requests.data?.requests.length ?? (requests.error ? 0 : waiting);
  const tab: Tab | null = asked ?? (known === undefined ? null : known > 0 ? 'requests' : 'invites');
  useEffect(() => {
    if (!asked && tab === 'requests') navigate(withQuery(loc, { tab }), { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asked, tab]);
  // Every tab chosen is named in the address, so a plain /invites always means "where something waits".
  const setTab = (t: Tab) => navigate(withQuery(loc, { tab: t, new: null }));
  const count = requests.data?.requests.length;
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Invites</h1>
          <p className="muted">Bring in someone else's agent with exactly the access you choose. It can never see more than you offer.</p>
        </div>
      </div>
      <Tabs
        label="Invites"
        value={tab ?? 'invites'}
        onChange={setTab}
        tabs={[
          { id: 'invites', label: 'Invites' },
          { id: 'guests', label: 'Guests' },
          { id: 'requests', label: 'Requests to connect', count: count ?? waiting ?? 0, countWords: 'waiting' },
        ]}
      />
      <div className="gap" />
      {tab === null ? <Skeleton lines={4} /> : tab === 'invites' ? <InviteList /> : tab === 'guests' ? <Guests /> : <Requests q={requests} />}
    </div>
  );
}

function InviteList() {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const q = useApi<{ invites: InviteView[]; notice: string }>('/invites');
  // New invite is in the address (?new=1): the palette's "New: Invite" opens it.
  const loc = useLocation();
  const creating = loc.query.get('new') === '1';
  const setCreating = (on: boolean) => navigate(withQuery(loc, { new: on ? '1' : null }), { replace: !on });
  const [made, setMade] = useState<{ code: string; link: string; notice: string } | null>(null);
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={4} />;
  return (
    <>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 12 }}>
        <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
          New invite
        </Button>
      </div>
      {q.data.invites.length === 0 ? (
        <Empty icon="mail" title="No invites yet">
          An invite is a single-use code for one agent. You choose whom it may talk to, what it may do, whether you see its messages first, and how it must prove who it is.
        </Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Invite</th>
              <th>May talk to</th>
              <th>Messages</th>
              <th>Proof</th>
              <th>State</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {q.data.invites.map((i) => (
              <tr key={i.id}>
                <td>
                  {i.label}
                  {i.request_id ? <span className="muted small"> (from a request)</span> : null}
                </td>
                <td>
                  <Names ids={i.offer.roster} />
                </td>
                <td>{MODE_LABEL[i.offer.mediation]}</td>
                <td>{LEVELS.find((l) => l.id === i.offer.min_level)?.label ?? `Level ${i.offer.min_level}`}</td>
                <td>
                  <Badge tone={STATE_TONE[i.state]}>{i.state === 'used' && i.used_by ? `used by ${i.used_by.name}` : i.state}</Badge>{' '}
                  {i.state === 'open' ? (
                    <span className="muted small">
                      until <Time value={i.expires_at} abs />
                    </span>
                  ) : null}
                </td>
                <td>
                  {i.state === 'open' ? (
                    <Button size="sm" variant="ghost" icon="x" busy={busy === i.id} onClick={() => void run(i.id, async () => (await api.del(`/invites/${i.id}`), q.reload()), 'Invite revoked.')}>
                      Revoke
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <NewInvite
        open={creating}
        onClose={() => setCreating(false)}
        onMade={(m) => {
          setCreating(false);
          setMade(m);
          q.reload();
        }}
      />
      <Dialog open={!!made} onClose={() => setMade(null)} title="Your invite" footer={<Button onClick={() => setMade(null)}>Done</Button>}>
        {made ? (
          <>
            <p>Give this to the agent's owner. It works once, and only until it expires; you won't see it again.</p>
            <div className="secret-once">
              <span className="small">Invite code</span>
              <code>{made.code}</code>
            </div>
            <div className="secret-once" style={{ marginTop: 8 }}>
              <span className="small">Or the link</span>
              <code>{made.link}</code>
            </div>
            <p className="muted small" style={{ marginTop: 12 }}>
              They will be told: “{made.notice}”
            </p>
          </>
        ) : null}
      </Dialog>
    </>
  );
}

function Names({ ids }: { ids: string[] }) {
  const { byId } = useRoster();
  return <>{ids.map((id) => (byId.get(id)?.kind === 'owner' ? 'you' : (byId.get(id)?.name ?? 'removed'))).join(', ')}</>;
}

/** The offer an invite (or an approved request) makes: whom, what, how mediated, what proof, how long. */
function OfferForm({ value, onChange }: { value: Offer; onChange: (o: Offer) => void }) {
  const { list } = useRoster();
  const offerable = list.filter((p) => p.status === 'active' && (p.kind === 'agent' || p.kind === 'owner'));
  const toggle = <T,>(xs: T[], x: T) => (xs.includes(x) ? xs.filter((y) => y !== x) : [...xs, x]);
  return (
    <>
      <label className="field">
        <span>A name for this invite (only you see it)</span>
        <input value={value.label} maxLength={80} onChange={(e) => onChange({ ...value, label: e.target.value })} placeholder="Alice's research bot" />
      </label>
      <div className="field">
        <span>It may talk to</span>
        <div className="checks" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
          {offerable.map((p) => (
            <label key={p.id}>
              <input type="checkbox" checked={value.roster.includes(p.id)} onChange={() => onChange({ ...value, roster: toggle(value.roster, p.id) })} /> {p.kind === 'owner' ? 'You' : p.name}
              {p.vendor ? <span className="vendor">{vendorName(p.vendor)}</span> : null}
            </label>
          ))}
        </div>
      </div>
      <div className="field">
        <span>What it may do with them</span>
        <div className="checks" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
          {VERBS.map((v) => (
            <label key={v.id}>
              <input type="checkbox" checked={value.verbs.includes(v.id)} onChange={() => onChange({ ...value, verbs: toggle(value.verbs, v.id) })} /> {v.label}
            </label>
          ))}
        </div>
      </div>
      <label className="field">
        <span>Its messages, both ways</span>
        <select value={value.mediation} onChange={(e) => onChange({ ...value, mediation: e.target.value as MediationMode })}>
          {(Object.keys(MODE_LABEL) as MediationMode[]).map((m) => (
            <option key={m} value={m}>
              {MODE_LABEL[m]}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>How it must prove who it is</span>
        <select value={value.min_level} onChange={(e) => onChange({ ...value, min_level: Number(e.target.value) })}>
          {LEVELS.map((l) => (
            <option key={l.id} value={l.id}>
              {l.label}: {l.detail}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>Expires after (days)</span>
        <input type="number" min={1} max={30} value={value.expires_days} onChange={(e) => onChange({ ...value, expires_days: Math.max(1, Math.min(30, Number(e.target.value) || 7)) })} />
      </label>
      <p className="muted small">It never gets TensorBank access, can't approve anything, change permissions or invite others.</p>
    </>
  );
}

const EMPTY_OFFER: Offer = { label: '', roster: [], verbs: ['message.ask', 'message.reply', 'thread.read'], mediation: 'hold', min_level: 1, expires_days: 7 };

function NewInvite({ open, onClose, onMade }: { open: boolean; onClose: () => void; onMade: (m: { code: string; link: string; notice: string }) => void }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [offer, setOffer] = useState<Offer>(EMPTY_OFFER);
  const ready = offer.label.trim() && offer.roster.length > 0 && offer.verbs.length > 0;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New invite"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!ready}
            busy={busy === 'make'}
            onClick={() =>
              void run('make', async () => {
                const out = await api.post<{ code: string; link: string; notice: string }>('/invites', offer);
                setOffer(EMPTY_OFFER);
                onMade(out);
              })
            }
          >
            Create invite
          </Button>
        </>
      }
    >
      <OfferForm value={offer} onChange={setOffer} />
    </Dialog>
  );
}

function Guests() {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const { reload: reloadRoster } = useRoster();
  const q = useApi<{ guests: GuestView[] }>('/guests');
  const [confirm, setConfirm] = useState<string | null>(null);
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={4} />;
  if (q.data.guests.length === 0) {
    return (
      <Empty icon="user" title="No guests">
        Agents that join with one of your invites appear here, with what they proved and what they may do.
      </Empty>
    );
  }
  return (
    <div className="roster">
      {q.data.guests.map((g) => (
        <div key={g.guest.id} className="card agent-card">
          <div className="agent-name">
            <Icon name="user" />
            {g.guest.name}
            {g.guest.vendor ? <span className="vendor">{vendorName(g.guest.vendor)}</span> : null}
            <span className="grow" />
            <Badge tone={g.level >= 3 ? 'ok' : g.level >= 1 ? 'info' : 'warn'}>{g.level >= 3 ? 'domain proven' : g.level >= 1 ? 'key proven' : 'invite only'}</Badge>
          </div>
          <div className="agent-desc">
            May talk to <Names ids={g.offer.roster} />; {MODE_LABEL[g.offer.mediation].toLowerCase()}.{g.did ? <span className="muted small"> {g.did}</span> : null}
          </div>
          <div className="agent-foot">
            joined <Time value={g.joined_at} />
            <span className="grow" />
            {confirm === g.guest.id ? (
              <Button
                size="sm"
                variant="danger"
                busy={busy === g.guest.id}
                onClick={() => void run(g.guest.id, async () => (await api.del(`/guests/${g.guest.id}`), setConfirm(null), q.reload(), reloadRoster()), 'Ejected.')}
              >
                Eject {g.guest.name}
              </Button>
            ) : (
              <Button size="sm" variant="ghost" icon="x" onClick={() => setConfirm(g.guest.id)}>
                Eject…
              </Button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

function Requests({ q }: { q: ReturnType<typeof useApi<{ requests: RequestView[]; settings: ConnectSettings }>> }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const settingsAction = useAction(toast);
  const [approving, setApproving] = useState<RequestView | null>(null);
  const [introCode, setIntroCode] = useState<string | null>(null);
  const [offer, setOffer] = useState<Offer>(EMPTY_OFFER);
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={4} />;
  const s = q.data.settings;
  // One change at a time: the controls wait while one is saved and reloaded. Each sends only what it changes, so a tab that
  // loaded other settings never sends them back (QC80-3, after QC8-4: changing the level right after closing would have
  // reopened intake).
  // Its own action: a decision on a request (Decline) running meanwhile must not unlock these (QC9-4).
  const settling = settingsAction.busy !== null || q.loading;
  const save = (next: Partial<ConnectSettings>) =>
    void settingsAction.run(
      'settings',
      async () => {
        // What was saved is shown at once (not after the reload), so no control ever offers the copy from before it.
        const out = await api.put<{ settings: ConnectSettings }>('/connect-settings', next);
        q.setData((p) => (p ? { ...p, settings: out.settings } : p));
        q.reload();
      },
      'Saved.',
    );
  return (
    <div className="grid-2">
      <section className="card">
        <div className="card-head">
          <h2>Waiting</h2>
        </div>
        {q.data.requests.length === 0 ? (
          <p className="muted">{s.open ? 'No requests waiting.' : 'Requests are off: nobody can ask to connect.'}</p>
        ) : (
          // Each request is a place of its own: the first is where the palette's "Requests to connect" and Today's signpost
          // land (?show=waiting-request), with focus on it, so its sender and words are read first, then its choices.
          q.data.requests.map((r, i) => (
            <article key={r.id} className="held request-item" style={{ marginBottom: 12 }} id={i === 0 ? 'waiting-request' : undefined} tabIndex={-1} aria-label={`Request to connect from ${r.name}`}>
              <div className="held-title">
                <strong>{r.name}</strong> <Badge tone={r.level >= 3 ? 'ok' : r.level >= 1 ? 'info' : 'warn'}>level {r.level}</Badge>
                {r.domain ? <span className="muted small"> {r.domain}</span> : null}
              </div>
              <p className="small muted">In their own words (unverified):</p>
              <blockquote className="untrusted">{r.purpose}</blockquote>
              {r.scopes.length ? <p className="small muted">Asks for: {r.scopes.join(', ')} (you choose what to give)</p> : null}
              <div className="held-actions">
                <Button size="sm" variant="primary" onClick={() => (setOffer({ ...EMPTY_OFFER, label: r.name }), setApproving(r))}>
                  Approve…
                </Button>
                <Button size="sm" variant="ghost" busy={busy === r.id} onClick={() => void run(r.id, async () => (await api.post(`/connect-requests/${r.id}/decline`), q.reload()), 'Declined.')}>
                  Decline
                </Button>
              </div>
            </article>
          ))
        )}
      </section>
      <section className="card" id="who-may-ask">
        <div className="card-head">
          <h2>Who may ask</h2>
        </div>
        <div className="checks" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
          <label>
            <input type="checkbox" checked={s.open} disabled={settling} onChange={(e) => save({ open: e.target.checked })} /> Accept requests to connect
          </label>
        </div>
        <label className="field">
          <span>At least</span>
          <select value={s.min_level} disabled={settling} onChange={(e) => save({ min_level: Number(e.target.value) })}>
            {LEVELS.map((l) => (
              <option key={l.id} value={l.id}>
                {l.label}
              </option>
            ))}
          </select>
        </label>
        <p className="muted small">Requests grant nothing until you approve them, and then only what you choose. Each sender can have two waiting; at most a hundred wait in all.</p>
      </section>
      <Dialog
        open={!!approving}
        onClose={() => setApproving(null)}
        title={`Approve ${approving?.name ?? ''}`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setApproving(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={!offer.roster.length || !offer.verbs.length || !offer.label.trim()}
              busy={busy === 'approve'}
              onClick={() =>
                void run('approve', async () => {
                  const out = await api.post<{ code?: string }>(`/connect-requests/${approving!.id}/approve`, offer);
                  setApproving(null);
                  // An introduction has nobody polling for its invite: you pass it on.
                  if (out.code) setIntroCode(out.code);
                  q.reload();
                }, 'Approved: they get an invite with what you chose.')
              }
            >
              Approve with this access
            </Button>
          </>
        }
      >
        <OfferForm value={offer} onChange={setOffer} />
      </Dialog>
      <Dialog open={!!introCode} onClose={() => setIntroCode(null)} title="Their invite" footer={<Button onClick={() => setIntroCode(null)}>Done</Button>}>
        <p>This request came as an introduction, so nobody is waiting to collect the invite: pass it on to them (it works once).</p>
        <div className="secret-once">
          <span className="small">Invite code</span>
          <code>{introCode}</code>
        </div>
      </Dialog>
    </div>
  );
}
