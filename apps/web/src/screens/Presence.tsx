import { useEffect, useState } from 'react';
import { Badge, Button, ErrorBox, Skeleton, Tabs, useToast } from '@tensorsquare/ui';
import { api, ApiError } from '../api';
import { answerTo, useAction, useApi } from '../hooks';
import { Link, navigate, useLocation, withQuery } from '@tensorsquare/shell';

// Presence: who can find your Square and what each audience sees. One mode at the top, each with its
// consequence in a line; then who is let in, what each profile field shows and to whom, and a live preview of exactly
// what is served.

type Mode = 'stealth' | 'unlisted' | 'discoverable';
type Chip = 'public' | 'roads' | 'connections' | 'only_me';
type FieldKey = 'name' | 'who' | 'why' | 'not_interested' | 'how_to_reach' | 'limitations';
interface Settings {
  mode: Mode;
  until: string | null;
  audiences: { people: boolean; agents: boolean; engines: Record<string, boolean>; other_engines: boolean; directory: boolean; external: string[] };
  profile: Record<FieldKey, { value: string; chip: Chip }> & {
    looking_for: { value: { tags: string[]; text: string }; chip: Chip };
    links: { value: { label: string; url: string }[]; chip: Chip };
    agents: { id: string; good_at: string; chip: Chip }[];
  };
}
interface PresenceData {
  settings: Settings;
  /** The revision these settings were read at: sent back with a save (QC79-1). */
  rev: string;
  effective_mode: Mode;
  engines: Record<string, { label: string }>;
  agents: { id: string; name: string }[];
  stats: { day: string; doc: string; audience: string; served: boolean; n: number }[];
  impressions: { day: string; kind: 'directory' | 'lookup'; n: number }[];
  connect: { open: boolean; min_level: number };
  origin: string;
}

const MODES: { id: Mode; label: string; line: string }[] = [
  { id: 'stealth', label: 'Stealth', line: 'Nobody can find this Square. Only people you invite or connect a Road with can reach it.' },
  { id: 'unlisted', label: 'Unlisted', line: 'Anyone with your link can see what you’ve made public. You’re not in any directory and answer engines are asked not to index you.' },
  { id: 'discoverable', label: 'Discoverable', line: 'You’re listed in the places you pick, and the answer engines you allow may describe you.' },
];
const CHIPS: { id: Chip; label: string }[] = [
  { id: 'public', label: 'Public' },
  { id: 'roads', label: 'Roads' },
  { id: 'connections', label: 'Connections' },
  { id: 'only_me', label: 'Only me' },
];
const FIELDS: { key: FieldKey; label: string; long?: boolean }[] = [
  { key: 'name', label: 'Name' },
  { key: 'who', label: 'Who I am', long: true },
  { key: 'why', label: 'Why I’m here', long: true },
  { key: 'not_interested', label: 'Not interested in', long: true },
  { key: 'how_to_reach', label: 'How to reach me', long: true },
  { key: 'limitations', label: 'Limitations', long: true },
];
const DOCS = [
  { id: 'html', label: 'Profile page' },
  { id: 'card', label: 'Agent Card' },
  { id: 'jsonld', label: 'JSON-LD' },
  { id: 'llms', label: 'llms.txt' },
  { id: 'did', label: 'DID document' },
];

function ChipSelect({ value, onChange, of }: { value: Chip; onChange: (c: Chip) => void; of?: string }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value as Chip)} aria-label={of ? `Who sees: ${of}` : 'Who sees this'}>
      {CHIPS.map((c) => (
        <option key={c.id} value={c.id}>
          {c.label}
        </option>
      ))}
    </select>
  );
}

export function Presence() {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const q = useApi<PresenceData>('/presence');
  const [s, setS] = useState<Settings | null>(null);
  // The tab is in the address (?tab=), so the palette and Back and Forward show the same view (B24).
  const loc = useLocation();
  const asked = loc.query.get('tab');
  const tab = (['profile', 'preview', 'stats'] as const).find((t) => t === asked) ?? 'profile';
  const setTab = (t: 'profile' | 'preview' | 'stats') => navigate(withQuery(loc, { tab: t === 'profile' ? null : t }));
  useEffect(() => {
    if (q.data) setS(q.data.settings);
  }, [q.data]);
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data || !s) return <div className="page"><Skeleton lines={6} /></div>;
  const d = q.data;
  const dirty = JSON.stringify(s) !== JSON.stringify(d.settings);
  const setField = (k: FieldKey, patch: Partial<{ value: string; chip: Chip }>) => setS({ ...s, profile: { ...s.profile, [k]: { ...s.profile[k], ...patch } } });
  // Saved with the revision it was edited from: if Presence changed since (another tab), a save that would show more is
  // refused and the current settings load here instead (QC79-1).
  const save = () =>
    void run(
      'save',
      async () => {
        try {
          await api.put('/presence', { ...s, expected_rev: d.rev });
        } catch (e) {
          if (e instanceof ApiError && e.status === 409) q.reload();
          throw e;
        }
        q.reload();
      },
      'Saved.',
    );
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Presence</h1>
          <p className="muted">Who can find your Square, and what each of them sees. Nothing is shown to anyone you haven’t chosen.</p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {d.effective_mode !== s.mode ? <Badge tone="warn">now {d.effective_mode}</Badge> : null}
          <Button variant="primary" disabled={!dirty} busy={busy === 'save'} onClick={save}>
            Save
          </Button>
        </div>
      </div>
      <section className="card" id="presence-mode" aria-labelledby="presence-mode-h">
        <div className="card-head">
          <h2 id="presence-mode-h">Who can find you</h2>
        </div>
        <div className="choice-grid three">
          {MODES.map((m) => (
            <button key={m.id} type="button" className={s.mode === m.id ? 'choice selected' : 'choice'} aria-pressed={s.mode === m.id} onClick={() => setS({ ...s, mode: m.id })}>
              <span className="choice-title">{m.label}</span>
              <span className="choice-detail muted small">{m.line}</span>
            </button>
          ))}
        </div>
        {s.mode !== 'stealth' ? (
          <label className="field" style={{ marginTop: 12 }}>
            <span>Back to Stealth on its own (optional)</span>
            <input type="date" value={s.until ? s.until.slice(0, 10) : ''} onChange={(e) => setS({ ...s, until: e.target.value ? new Date(`${e.target.value}T23:59:59Z`).toISOString() : null })} />
          </label>
        ) : null}
      </section>
      <div className="gap" />
      <Tabs
        label="Presence"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'profile', label: 'Audiences and profile' },
          { id: 'preview', label: 'Preview as' },
          { id: 'stats', label: 'Analytics' },
        ]}
      />
      <div className="gap" />
      {tab === 'profile' ? (
        <div className="grid-2">
          <section className="card" id="audiences">
            <div className="card-head">
              <h2>Who is let in</h2>
            </div>
            {s.mode === 'stealth' ? <p className="muted small">In Stealth nobody outside your Roads and guests is let in, whatever is ticked here.</p> : null}
            <div className="checks" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
              <label>
                <input type="checkbox" checked={s.audiences.people} onChange={(e) => setS({ ...s, audiences: { ...s.audiences, people: e.target.checked } })} /> People (your profile page)
              </label>
              <label>
                <input type="checkbox" checked={s.audiences.agents} onChange={(e) => setS({ ...s, audiences: { ...s.audiences, agents: e.target.checked } })} /> Agents (your public Agent Card)
              </label>
              <strong className="small" style={{ marginTop: 8 }}>
                Answer engines
              </strong>
              {Object.entries(d.engines).map(([id, e]) => (
                <label key={id}>
                  <input type="checkbox" checked={!!s.audiences.engines[id]} onChange={(ev) => setS({ ...s, audiences: { ...s.audiences, engines: { ...s.audiences.engines, [id]: ev.target.checked } } })} /> {e.label}
                </label>
              ))}
              <label>
                <input type="checkbox" checked={s.audiences.other_engines} onChange={(e) => setS({ ...s, audiences: { ...s.audiences, other_engines: e.target.checked } })} /> Other crawlers
              </label>
              <label>
                <input type="checkbox" checked={s.audiences.directory} onChange={(e) => setS({ ...s, audiences: { ...s.audiences, directory: e.target.checked } })} /> The TensorSquare directory <DirectoryStatus />
              </label>
            </div>
            <p className="muted small">
              Who may ask to connect: {d.connect.open ? `anyone proving level ${d.connect.min_level} or more` : 'nobody (requests are off)'}. <Link to="/invites?tab=requests&show=who-may-ask">Change it in Invites › Requests to connect</Link>
            </p>
          </section>
          <section className="card" id="profile">
            <div className="card-head">
              <h2>Your profile</h2>
            </div>
            {FIELDS.map((f) => (
              <div key={f.key} className="field">
                <span style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                  <span id={`profile-${f.key}`}>{f.label}</span> <ChipSelect value={s.profile[f.key].chip} onChange={(chip) => setField(f.key, { chip })} of={f.label} />
                </span>
                {f.long ? (
                  <textarea rows={2} maxLength={1000} aria-labelledby={`profile-${f.key}`} value={s.profile[f.key].value} onChange={(e) => setField(f.key, { value: e.target.value })} />
                ) : (
                  <input maxLength={80} aria-labelledby={`profile-${f.key}`} value={s.profile[f.key].value} onChange={(e) => setField(f.key, { value: e.target.value })} />
                )}
              </div>
            ))}
            <div className="field">
              <span style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                Looking to connect with <ChipSelect value={s.profile.looking_for.chip} onChange={(chip) => setS({ ...s, profile: { ...s.profile, looking_for: { ...s.profile.looking_for, chip } } })} of="Looking to connect with" />
              </span>
              <input
                placeholder="Tags, comma-separated"
                aria-label="Looking to connect with: tags, comma-separated"
                value={s.profile.looking_for.value.tags.join(', ')}
                onChange={(e) => setS({ ...s, profile: { ...s.profile, looking_for: { ...s.profile.looking_for, value: { ...s.profile.looking_for.value, tags: e.target.value.split(',').map((t) => t.trim()).filter(Boolean) } } } })}
              />
              <textarea rows={2} maxLength={1000} aria-label="Looking to connect with: in your words" value={s.profile.looking_for.value.text} onChange={(e) => setS({ ...s, profile: { ...s.profile, looking_for: { ...s.profile.looking_for, value: { ...s.profile.looking_for.value, text: e.target.value } } } })} />
            </div>
            <div className="field">
              <span style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                Links <ChipSelect value={s.profile.links.chip} onChange={(chip) => setS({ ...s, profile: { ...s.profile, links: { ...s.profile.links, chip } } })} of="Links" />
              </span>
              {s.profile.links.value.map((l, i) => {
                const put = (patch: Partial<typeof l>) => setS({ ...s, profile: { ...s.profile, links: { ...s.profile.links, value: s.profile.links.value.map((x, j) => (j === i ? { ...x, ...patch } : x)) } } });
                return (
                  <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}>
                    <input style={{ width: 140 }} maxLength={60} value={l.label} placeholder="Label" onChange={(e) => put({ label: e.target.value })} aria-label="Link label" />
                    <input style={{ flex: 1 }} maxLength={300} value={l.url} placeholder="https://…" onChange={(e) => put({ url: e.target.value })} aria-label="Link address" />
                    <Button size="sm" variant="ghost" icon="x" onClick={() => setS({ ...s, profile: { ...s.profile, links: { ...s.profile.links, value: s.profile.links.value.filter((_, j) => j !== i) } } })}>
                      Remove
                    </Button>
                  </div>
                );
              })}
              {s.profile.links.value.length < 10 ? (
                <Button size="sm" icon="plus" onClick={() => setS({ ...s, profile: { ...s.profile, links: { ...s.profile.links, value: [...s.profile.links.value, { label: '', url: '' }] } } })}>
                  Add a link
                </Button>
              ) : null}
            </div>
            <div className="field">
              <span>My agents and what they’re good at</span>
              {d.agents.map((a) => {
                const cur = s.profile.agents.find((x) => x.id === a.id) ?? { id: a.id, good_at: '', chip: 'only_me' as Chip };
                const put = (patch: Partial<typeof cur>) => setS({ ...s, profile: { ...s.profile, agents: [...s.profile.agents.filter((x) => x.id !== a.id), { ...cur, ...patch }] } });
                return (
                  <div key={a.id} style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}>
                    <span style={{ minWidth: 110 }}>{a.name}</span>
                    <input style={{ flex: 1 }} maxLength={300} value={cur.good_at} placeholder="Good at…" aria-label={`What ${a.name} is good at`} onChange={(e) => put({ good_at: e.target.value })} />
                    <ChipSelect value={cur.chip} onChange={(chip) => put({ chip })} />
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      ) : tab === 'preview' ? (
        <PreviewAs dirty={dirty} />
      ) : (
        <section className="card">
          <div className="card-head">
            <h2>Last 30 days</h2>
          </div>
          {d.stats.length === 0 ? (
            <p className="muted">Nobody has asked for anything yet.</p>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Day</th>
                  <th>What</th>
                  <th>Who</th>
                  <th>Shown</th>
                  <th>Times</th>
                </tr>
              </thead>
              <tbody>
                {d.stats.map((r) => (
                  <tr key={`${r.day}${r.doc}${r.audience}${r.served}`}>
                    <td>{r.day}</td>
                    <td>{DOCS.find((x) => x.id === r.doc)?.label ?? r.doc}</td>
                    <td>{r.audience}</td>
                    <td>{r.served ? 'yes' : 'no (not let in)'}</td>
                    <td>{r.n}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <DirectoryImpressions rows={d.impressions} />
        </section>
      )}
      <AnswerEngines />
    </div>
  );
}

const ROAD_DOCS = ['card', 'jsonld', 'llms'];

const AUDIENCES = ['visitor', 'engine', 'guest', 'road'] as const;
const ENGINES = ['openai', 'anthropic', 'perplexity', 'google', 'xai', 'other'] as const;
/** What a guest's or a Road's id may look like in the address. */
const SAFE_ID = /^[A-Za-z0-9._:-]{1,100}$/;

function PreviewAs({ dirty }: { dirty: boolean }) {
  // The document, the audience, the engine and the guest or Road chosen are in the address (B24, QC77-10): reloading,
  // coming back or opening the link shows the same preview. Each is read through its list of what it may be; anything
  // else is the default.
  const loc = useLocation();
  const who = AUDIENCES.find((a) => a === loc.query.get('as')) ?? 'visitor';
  const engine = ENGINES.find((e) => e === loc.query.get('engine')) ?? 'openai';
  const doc = loc.query.get('doc') ?? 'html';
  const askedId = loc.query.get('id') ?? '';
  const choose = (changes: Record<string, string | null>) => navigate(withQuery(loc, changes), { replace: true });
  // Another audience: what fitted the last one (its engine, its guest or Road, a document a Road isn't given) is cleared.
  const setWho = (next: string) => {
    const nextDocs = next === 'road' ? DOCS.filter((d) => ROAD_DOCS.includes(d.id)) : DOCS;
    choose({ as: next === 'visitor' ? null : next, engine: null, id: null, doc: nextDocs.some((d) => d.id === doc) ? (doc === 'html' ? null : doc) : null });
  };
  const setEngine = (e: string) => choose({ engine: e === 'openai' ? null : e });
  const setId = (v: string) => choose({ id: v || null });
  const setDoc = (d: string) => choose({ doc: d === 'html' ? null : d });
  const guests = useApi<{ guests: { guest: { id: string; name: string; status: string } }[] }>(who === 'guest' ? '/guests' : null);
  const roads = useApi<{ roads: { id: string; label: string; peer: { name: string }; state: string }[] }>(who === 'road' ? '/roads' : null);
  const activeGuests = (guests.data?.guests ?? []).filter((g) => g.guest.status === 'active');
  const openRoads = (roads.data?.roads ?? []).filter((r) => r.state === 'open');
  // A Road is only ever given the card, JSON-LD and llms.txt (what its signed profile request returns).
  const docs = who === 'road' ? DOCS.filter((d) => ROAD_DOCS.includes(d.id)) : DOCS;
  const shownDoc = docs.some((d) => d.id === doc) ? doc : docs[0]!.id;
  const needsId = who === 'guest' || who === 'road';
  // The guest or Road in the address, once the list shows it is one to choose (an id from elsewhere is not previewed).
  const listed = who === 'guest' ? activeGuests.map((g) => g.guest.id) : who === 'road' ? openRoads.map((r) => r.id) : [];
  const id = needsId && SAFE_ID.test(askedId) && listed.includes(askedId) ? askedId : '';
  const path = needsId && !id ? null : `/presence/preview?doc=${shownDoc}&audience=${who}${who === 'engine' ? `&engine=${engine}` : ''}${needsId ? `&id=${encodeURIComponent(id)}` : ''}`;
  const q = useApi<{ status: number; headers: Record<string, string>; body: string }>(path);
  // Only the preview asked for now, or its failure, is shown: never the one before it (TensorBank's CQ419-1).
  const shown = answerTo(q, path);
  return (
    <section className="card">
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
        <select
          value={who}
          onChange={(e) => setWho(e.target.value)}
          aria-label="As whom"
        >
          <option value="visitor">A visitor or an agent</option>
          <option value="engine">An answer engine</option>
          <option value="guest">One of your guests</option>
          <option value="road">A Square you have a Road with</option>
        </select>
        {who === 'engine' ? (
          <select value={engine} onChange={(e) => setEngine(e.target.value)} aria-label="Which engine">
            <option value="openai">OpenAI</option>
            <option value="anthropic">Anthropic</option>
            <option value="perplexity">Perplexity</option>
            <option value="google">Google</option>
            <option value="xai">Grok</option>
            <option value="other">Another crawler</option>
          </select>
        ) : null}
        {who === 'guest' ? (
          <select value={id} onChange={(e) => setId(e.target.value)} aria-label="Which guest">
            <option value="">{activeGuests.length ? 'Choose a guest…' : 'No guests yet'}</option>
            {activeGuests.map((g) => (
              <option key={g.guest.id} value={g.guest.id}>
                {g.guest.name}
              </option>
            ))}
          </select>
        ) : null}
        {who === 'road' ? (
          <select value={id} onChange={(e) => setId(e.target.value)} aria-label="Which Road">
            <option value="">{openRoads.length ? 'Choose a Road…' : 'No open Roads'}</option>
            {openRoads.map((r) => (
              <option key={r.id} value={r.id}>
                {r.peer.name || r.label}
              </option>
            ))}
          </select>
        ) : null}
        <select value={shownDoc} onChange={(e) => setDoc(e.target.value)} aria-label="Which document">
          {docs.map((x) => (
            <option key={x.id} value={x.id}>
              {x.label}
            </option>
          ))}
        </select>
        <Button size="sm" icon="refresh" onClick={q.reload} disabled={!path}>
          Refresh
        </Button>
      </div>
      {who === 'visitor' ? <p className="muted small">Someone asking for the Agent Card is treated as an agent; anything else, as a person.</p> : null}
      {dirty ? <p className="muted small">This shows what is served now; save to preview your changes.</p> : null}
      {!path ? (
        <p className="muted small">Choose whom to preview as.</p>
      ) : shown.error ? (
        <ErrorBox error={shown.error} onRetry={q.reload} />
      ) : !shown.data ? (
        <Skeleton lines={4} />
      ) : (
        <>
          <p className="small">
            <Badge tone={shown.data.status === 200 ? 'ok' : 'neutral'}>{shown.data.status === 200 ? 'shown' : 'not found (as if this Square didn’t exist)'}</Badge>
          </p>
          <pre className="preview-pre">{shown.data.body}</pre>
        </>
      )}
    </section>
  );
}

/** How often the TensorSquare directory showed this Square (server: presence/commons.ts syncImpressions, B15). */
function DirectoryImpressions({ rows }: { rows: { day: string; kind: 'directory' | 'lookup'; n: number }[] }) {
  const days = [...new Set(rows.map((r) => r.day))];
  const n = (day: string, kind: 'directory' | 'lookup') => rows.find((r) => r.day === day && r.kind === kind)?.n ?? 0;
  return (
    <>
      <h3 style={{ marginTop: 16 }}>In the TensorSquare directory</h3>
      {days.length === 0 ? (
        <p className="muted small">Nothing yet: counted only while you’re listed, and read back about once an hour.</p>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Day</th>
              <th>In search results</th>
              <th>Looked up by handle</th>
            </tr>
          </thead>
          <tbody>
            {days.map((day) => (
              <tr key={day}>
                <td>{day}</td>
                <td>{n(day, 'directory')}</td>
                <td>{n(day, 'lookup')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

/** Whether this Square is in the TensorSquare directory now (server: presence/commons.ts, B13). */
function DirectoryStatus() {
  const q = useApi<{ configured: boolean; eligible: boolean; listed: boolean; at: string | null }>('/commons', { pollMs: 30_000 });
  const c = q.data;
  if (!c) return null;
  if (!c.configured) return <Badge tone="info">not on this host yet</Badge>;
  if (c.listed) return <Badge tone="ok">listed{c.at ? ` since ${new Date(c.at).toLocaleDateString()}` : ''}</Badge>;
  return <Badge tone="info">{c.eligible ? 'listing…' : 'not listed (Discoverable and this box, then saved)'}</Badge>;
}

interface MonitorData {
  settings: { enabled: boolean; connection_id: string | null; models: string[]; questions: string[]; every: 'daily' | 'weekly' };
  /** The revision the settings were read at: sent back with a save (QC80-2). */
  rev: number;
  results: { id: string; question: string; model: string; answer: string; changed: boolean; asked_at: string }[];
  connections: { id: string; name: string; status: string; models: string[] }[];
}

/**
 * What answer engines say about you (server: presence/monitor.ts, B14): your questions, asked of the models you pick
 * through one of your model connections, on a schedule, kept and compared. Off until you turn it on; each round spends
 * from that connection's daily budget.
 */
function AnswerEngines() {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const q = useApi<MonitorData>('/presence/monitor');
  const [s, setS] = useState<MonitorData['settings'] | null>(null);
  // The revision the draft was made from: a save that would leave it on after another tab changed it is refused, and
  // the current settings replace the draft (QC80-2).
  const [rev, setRev] = useState<number | null>(null);
  useEffect(() => {
    if (q.data && !s) {
      setS(q.data.settings);
      setRev(q.data.rev);
    }
  }, [q.data, s]);
  const saveDraft = async (draft: MonitorData['settings']) => {
    try {
      const r = await api.put<{ settings: MonitorData['settings']; rev: number }>('/presence/monitor', { ...draft, ...(rev === null ? {} : { expected_rev: rev }) });
      setS(r.settings);
      setRev(r.rev);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        const fresh = await api.get<MonitorData>('/presence/monitor');
        setS(fresh.settings);
        setRev(fresh.rev);
      }
      throw e;
    }
    q.reload();
  };
  if (!q.data || !s) return null;
  const conn = q.data.connections.find((c) => c.id === s.connection_id) ?? null;
  return (
    <section className="card" id="answer-engines" style={{ marginTop: 16 }}>
      <div className="card-head">
        <h2>What answer engines say about you</h2>
        <Badge tone={s.enabled ? 'ok' : 'info'}>{s.enabled ? `on, ${s.every}` : 'off'}</Badge>
      </div>
      <p className="muted small">
        Your questions, asked of the models you choose through one of your model connections, {s.every === 'daily' ? 'every day' : 'every week'}. Each round spends from that connection's daily budget (one call per model and question). The answers are what the engines say, shown as written.
      </p>
      {q.data.connections.length === 0 ? (
        <div className="small">
          <p>Add a model connection first (Connections → Add → A model endpoint).</p>
          {q.data.settings.enabled ? (
            // On, with its connection gone (QC46-5): it can still be turned off here.
            <Button size="sm" busy={busy === 'off'} onClick={() => void run('off', () => saveDraft({ ...q.data!.settings, enabled: false }), 'Turned off.')}>
              Turn off
            </Button>
          ) : null}
        </div>
      ) : (
        <>
          <label className="field">
            <span>Connection</span>
            <select value={s.connection_id ?? ''} onChange={(e) => setS({ ...s, connection_id: e.target.value || null, models: [] })}>
              <option value="">Choose…</option>
              {q.data.connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          {conn ? (
            <div className="checks">
              {conn.models.map((m) => (
                <label key={m}>
                  <input type="checkbox" checked={s.models.includes(m)} disabled={!s.models.includes(m) && s.models.length >= 3} onChange={() => setS({ ...s, models: s.models.includes(m) ? s.models.filter((x) => x !== m) : [...s.models, m] })} /> {m}
                </label>
              ))}
            </div>
          ) : null}
          <label className="field">
            <span>Questions (one a line, up to five)</span>
            <textarea rows={3} value={s.questions.join('\n')} onChange={(e) => setS({ ...s, questions: e.target.value.split('\n').slice(0, 5) })} />
          </label>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <select value={s.every} aria-label="How often to ask" onChange={(e) => setS({ ...s, every: e.target.value as 'daily' | 'weekly' })}>
              <option value="weekly">Every week</option>
              <option value="daily">Every day</option>
            </select>
            <label>
              <input type="checkbox" checked={s.enabled} onChange={(e) => setS({ ...s, enabled: e.target.checked })} /> On
            </label>
            <Button
              size="sm"
              variant="primary"
              busy={busy === 'save'}
              onClick={() => void run('save', () => saveDraft({ ...s, questions: s.questions.map((x) => x.trim()).filter(Boolean) }), 'Saved.')}
            >
              Save
            </Button>
            <Button size="sm" busy={busy === 'now'} disabled={!q.data.settings.enabled} onClick={() => void run('now', async () => (await api.post('/presence/monitor/run'), q.reload()), 'Asked.')}>
              Ask now
            </Button>
          </div>
        </>
      )}
      {q.data.results.length ? (
        <ul className="plain-list small" style={{ marginTop: 12 }}>
          {q.data.results.slice(0, 20).map((r) => (
            <li key={r.id} style={{ marginBottom: 8 }}>
              <strong>{r.question}</strong> · {r.model} · {new Date(r.asked_at).toLocaleString()} {r.changed ? <Badge tone="warn">changed</Badge> : null}
              <div className="untrusted">{r.answer}</div>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
