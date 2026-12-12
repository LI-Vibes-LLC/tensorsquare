import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { Icon } from '../components/Icon';
import { Markdown } from '../components/Markdown';
import { Badge, Button, Dialog, Empty, ErrorBox, Skeleton, Stat, Tabs, Time, useToast } from '../components/ui';
import { useApi } from '../hooks';
import { navigate } from '../router';
import './voice.css';

// Voice: voice profiles, learned from what bots drafted for a person and what they actually posted (bots record both;
// TensorBank never reads or posts anywhere). Metrics, the review lane (posts close to a draft, proposed guides), the
// items with their diffs, the guide in use, and settings: channels, matching, the pause switch, which bots may record
// or read.

interface Settings {
  reply_match: number;
  match: number;
  ambiguous: number;
  window_days: number;
  min_items: number;
  auto_distill: boolean;
}
interface Profile {
  id: string;
  name: string;
  description: string | null;
  channels: string[];
  paused: boolean;
  settings: Settings;
  counts: { draft: number; pair: number; original: number; rejection: number; ambiguous: number };
  writers: string[];
  readers: string[];
  guide_version: number | null;
  distilling: { work_id: string; queued_at: string } | null;
  guide_proposed: boolean;
}
interface VoiceIndex {
  profiles: Profile[];
  bots: { id: string; name: string; status: string }[];
}
interface Metrics {
  channel: string | null;
  pairs: number;
  originals: number;
  rejections: number;
  expired: number;
  ambiguous: number;
  open_drafts: number;
  median_edit_ratio: number | null;
  light_or_unchanged_share: number | null;
  rewrite_rate: number | null;
  rejection_rate: number | null;
  original_share: number | null;
}
interface MetricsData {
  overall: Metrics;
  by_channel: Metrics[];
  weekly: { week: string; pairs: number; median_edit_ratio: number | null; originals: number; rejections: number }[];
}
interface DiffPart {
  op: 'same' | 'del' | 'add';
  text: string;
}
interface Item {
  id: string;
  kind: 'draft' | 'pair' | 'original' | 'rejection';
  status: string;
  channel: string;
  pillar: string | null;
  draft_key: string | null;
  draft_text: string | null;
  final_text: string | null;
  posted_url: string | null;
  posted_at: string | null;
  match_method: string | null;
  match_confidence: number | null;
  nearest_item_id: string | null;
  nearest_similarity: number | null;
  edit_class: string | null;
  char_edit_ratio: number | null;
  note: string | null;
  learn: number;
  claims_flag: number;
  exemplar: number;
  exemplar_reason: string | null;
  created_at: string;
  diff: DiffPart[] | null;
}
interface Rule {
  id: string;
  text: string;
  kind: 'do' | 'avoid';
  status: 'confirmed' | 'tentative';
  channel?: string | null;
  evidence: string[];
}
interface Guide {
  id: string;
  version: number;
  status: string;
  guide_md: string;
  rules: Rule[];
  exemplars: { item_id: string; reason: string }[];
  changelog_md: string | null;
  items_considered: number;
  model: string | null;
  created_at: string;
  decided_at: string | null;
}

type Tab = 'overview' | 'review' | 'items' | 'guide' | 'settings';
const pct = (v: number | null) => (v === null ? '—' : `${Math.round(v * 100)}%`);
const ratio = (v: number | null) => (v === null ? '—' : v.toFixed(2));
const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));

export function Voice() {
  const q = useApi<VoiceIndex>('/voice');
  const params = new URLSearchParams(window.location.search);
  const [selected, setSelected] = useState<string | null>(params.get('p'));
  const [tab, setTab] = useState<Tab>((params.get('tab') as Tab) || 'overview');
  const [creating, setCreating] = useState(false);
  const profiles = q.data?.profiles ?? [];
  // A profile just created isn't in the list until it has reloaded: nothing else is shown or selected meanwhile (a
  // fallback to the first profile would point its settings at the wrong one). Tracked until the list holds it, however
  // the reload is timed.
  const [justCreated, setJustCreated] = useState<string | null>(null);
  const waiting = !!justCreated && !profiles.some((p) => p.id === justCreated);
  useEffect(() => {
    if (justCreated && !waiting) setJustCreated(null); // the reloaded list has it
  }, [justCreated, waiting]);
  const profile = waiting ? null : (profiles.find((p) => p.id === selected) ?? profiles[0] ?? null);
  useEffect(() => {
    if (!waiting && profile && profile.id !== selected) setSelected(profile.id);
  }, [profile, selected, waiting]);
  const pick = (id: string) => {
    setSelected(id);
    navigate(`/voice?${new URLSearchParams({ p: id, tab })}`, { replace: true });
  };
  const go = (t: Tab) => {
    setTab(t);
    if (profile) navigate(`/voice?${new URLSearchParams({ p: profile.id, tab: t })}`, { replace: true });
  };

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Voice</h1>
          <p className="muted">
            A person's writing voice, learned from what your bots drafted for them and what they actually posted. Bots record both; TensorBank never reads or posts on
            any platform itself. Drafters read the confirmed guide, exemplars and past edits with <code>tensorbank_voice</code>.
          </p>
        </div>
        <Button size="sm" icon="plus" onClick={() => setCreating(true)}>
          New profile
        </Button>
      </header>
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!q.data ? (
        <Skeleton lines={4} />
      ) : profiles.length === 0 ? (
        <Empty icon="voice" title="No voice profiles yet" action={<Button onClick={() => setCreating(true)}>Create one</Button>}>
          Create a profile for the person whose voice your bots draft in, then let the writing bot record to it.
        </Empty>
      ) : (
        <>
          <div className="row-gap voice-profiles" role="tablist" aria-label="Voice profiles">
            {profiles.map((p) => (
              <button key={p.id} type="button" role="tab" aria-selected={profile?.id === p.id} className={profile?.id === p.id ? 'chip active' : 'chip'} onClick={() => pick(p.id)}>
                {p.name}
                {p.paused ? <Badge tone="warn">paused</Badge> : null}
                {p.counts.ambiguous || p.guide_proposed ? <Badge tone="accent">{p.counts.ambiguous + (p.guide_proposed ? 1 : 0)}</Badge> : null}
              </button>
            ))}
          </div>
          {profile ? (
            <>
              <Tabs
                label="Voice sections"
                value={tab}
                onChange={go}
                tabs={[
                  { id: 'overview', label: 'Overview' },
                  { id: 'review', label: 'Review', count: profile.counts.ambiguous + (profile.guide_proposed ? 1 : 0) },
                  { id: 'items', label: 'Items' },
                  { id: 'guide', label: 'Guide' },
                  { id: 'settings', label: 'Settings' },
                ]}
              />
              {tab === 'overview' ? <Overview key={profile.id} profile={profile} onChange={q.reload} /> : null}
              {tab === 'review' ? <ReviewLane key={profile.id} profile={profile} onChange={q.reload} /> : null}
              {tab === 'items' ? <Items key={profile.id} profile={profile} /> : null}
              {tab === 'guide' ? <GuideTab key={profile.id} profile={profile} /> : null}
              {tab === 'settings' ? <SettingsTab key={profile.id} profile={profile} bots={q.data.bots} onChange={q.reload} /> : null}
            </>
          ) : null}
        </>
      )}
      <NewProfile
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={(id) => {
          setCreating(false);
          setJustCreated(id);
          q.reload();
          pick(id);
        }}
      />
    </div>
  );
}

function NewProfile({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (id: string) => void }) {
  const [name, setName] = useState('');
  const [channels, setChannels] = useState('x-reply, x-post, x-thread, reddit-comment');
  const [err, setErr] = useState<string>();
  const [busy, setBusy] = useState(false);
  const create = async () => {
    setBusy(true);
    setErr(undefined);
    try {
      const p = await api.post<{ id: string }>('/voice', { name, channels: channels.split(',').map((c) => c.trim()).filter(Boolean) });
      setName('');
      onCreated(p.id);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New voice profile"
      footer={
        <Button variant="primary" busy={busy} disabled={!name.trim()} onClick={() => void create()}>
          Create
        </Button>
      }
    >
      <label className="field">
        Whose voice
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Tom" maxLength={60} autoFocus />
      </label>
      <label className="field">
        Channels <span className="muted small">(comma-separated; bots must use these)</span>
        <input value={channels} onChange={(e) => setChannels(e.target.value)} />
      </label>
      {err ? <p className="err small">{err}</p> : null}
    </Dialog>
  );
}

function Overview({ profile, onChange }: { profile: Profile; onChange: () => void }) {
  const m = useApi<MetricsData>(`/voice/${profile.id}/metrics?weeks=8`);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const distill = async () => {
    setBusy(true);
    try {
      await api.post(`/voice/${profile.id}/distill`, {});
      toast('ok', 'Distillation queued for your AI worker');
      onChange();
    } catch (e) {
      toast('err', errText(e));
    } finally {
      setBusy(false);
    }
  };
  if (m.error) return <ErrorBox error={m.error} onRetry={m.reload} />;
  if (!m.data) return <Skeleton lines={4} />;
  const o = m.data.overall;
  const maxPairs = Math.max(1, ...m.data.weekly.map((w) => w.pairs + w.originals));
  return (
    <div className="grid-2">
      <section className="card span-2">
        <div className="card-head">
          <h2>Last 8 weeks</h2>
          <div className="row-gap">
            {profile.distilling ? (
              <Badge tone="info" icon="clock">
                distilling since <Time value={profile.distilling.queued_at} />
              </Badge>
            ) : null}
            {profile.guide_proposed ? <Badge tone="accent">guide to review</Badge> : null}
            <Button size="sm" icon="sparkles" busy={busy} disabled={profile.paused || !!profile.distilling} onClick={() => void distill()}>
              Distil now
            </Button>
          </div>
        </div>
        <div className="stats">
          <Stat label="Median edit" icon="edit" value={ratio(o.median_edit_ratio)} sub="lower is closer to their voice" />
          <Stat label="Light or unchanged" icon="check" value={pct(o.light_or_unchanged_share)} sub={`${o.pairs} posted drafts`} tone="ok" />
          <Stat label="Not used" icon="x" value={pct(o.rejection_rate)} sub={`${o.rejections} turned down, ${o.expired} expired`} tone="warn" />
          <Stat label="Rewrites" icon="refresh" value={pct(o.rewrite_rate)} sub="edited more than 60%" />
          <Stat label="Own posts" icon="user" value={pct(o.original_share)} sub={`${o.originals} written without a draft`} />
          <Stat label="Waiting" icon="clock" value={o.open_drafts} sub={`${o.ambiguous} to settle`} />
        </div>
      </section>
      <section className="card">
        <div className="card-head">
          <h2>By channel</h2>
        </div>
        {m.data.by_channel.length === 0 ? (
          <p className="muted small">Nothing recorded yet.</p>
        ) : (
          <table className="table small">
            <thead>
              <tr>
                <th>Channel</th>
                <th>Posted</th>
                <th>Median edit</th>
                <th>Light</th>
                <th>Not used</th>
              </tr>
            </thead>
            <tbody>
              {m.data.by_channel.map((c) => (
                <tr key={c.channel}>
                  <td>
                    <code>{c.channel}</code>
                  </td>
                  <td>{c.pairs + c.originals}</td>
                  <td>{ratio(c.median_edit_ratio)}</td>
                  <td>{pct(c.light_or_unchanged_share)}</td>
                  <td>{pct(c.rejection_rate)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <section className="card">
        <div className="card-head">
          <h2>Week by week</h2>
        </div>
        {m.data.weekly.length === 0 ? (
          <p className="muted small">Nothing posted yet.</p>
        ) : (
          <ul className="voice-weeks small">
            {m.data.weekly.map((w) => (
              <li key={w.week}>
                <span className="muted">{w.week}</span>
                <span className="voice-bar" style={{ width: `${((w.pairs + w.originals) / maxPairs) * 100}%` }} title={`${w.pairs} pairs, ${w.originals} own posts`} />
                <span>edit {ratio(w.median_edit_ratio)}</span>
              </li>
            ))}
          </ul>
        )}
        <p className="muted small">A falling edit ratio means drafts need less change. Check now and then that the drafts still sound like them.</p>
      </section>
    </div>
  );
}

function DiffView({ parts }: { parts: DiffPart[] }) {
  return (
    <p className="voice-diff">
      {parts.map((p, i) => (p.op === 'same' ? <span key={i}>{p.text}</span> : p.op === 'del' ? <del key={i}>{p.text}</del> : <ins key={i}>{p.text}</ins>))}
    </p>
  );
}

function ReviewLane({ profile, onChange }: { profile: Profile; onChange: () => void }) {
  const amb = useApi<{ items: Item[] }>(`/voice/${profile.id}/items?status=ambiguous&limit=50`);
  const guides = useApi<{ current: Guide | null; guides: Guide[] }>(`/voice/${profile.id}/guides`);
  const proposed = guides.data?.guides.find((g) => g.status === 'proposed') ?? null;
  const reload = () => {
    amb.reload();
    guides.reload();
    onChange();
  };
  return (
    <div className="voice-body">
      {proposed ? <ProposedGuide key={proposed.id} guide={proposed} current={guides.data?.current ?? null} onDone={reload} /> : null}
      <section className="card">
        <div className="card-head">
          <h2>Close to a draft</h2>
        </div>
        <p className="muted small">Posts close to a team draft but not close enough to be sure. Say whether each was that draft, edited, or written on their own.</p>
        {amb.error ? <ErrorBox error={amb.error} onRetry={amb.reload} /> : null}
        {!amb.data ? <Skeleton /> : amb.data.items.length === 0 ? <p className="muted small">Nothing to settle.</p> : amb.data.items.map((it) => <Ambiguous key={it.id} item={it} onDone={reload} />)}
      </section>
      {!proposed && guides.data ? <p className="muted small">No guide waiting. Distil one from Overview once new items have come in.</p> : null}
    </div>
  );
}

function Ambiguous({ item, onDone }: { item: Item; onDone: () => void }) {
  const near = useApi<{ item: Item; nearest: Item | null }>(`/voice/items/${item.id}`);
  const toast = useToast();
  const decide = async (draftId: string | null) => {
    try {
      await api.post(`/voice/items/${item.id}/resolve`, { draft_item_id: draftId });
      toast('ok', draftId ? 'Matched to the draft' : 'Kept as their own post');
      onDone();
    } catch (e) {
      toast('err', errText(e));
    }
  };
  const d = near.data?.nearest;
  return (
    <div className="voice-item">
      <div className="row-gap small">
        <code>{item.channel}</code>
        <Time value={item.posted_at ?? item.created_at} />
        {item.nearest_similarity !== null ? <Badge tone="info">{Math.round(item.nearest_similarity * 100)}% alike</Badge> : null}
      </div>
      <div className="grid-2">
        <div>
          <h3 className="section-label">Posted</h3>
          <p className="voice-text">{item.final_text}</p>
        </div>
        <div>
          <h3 className="section-label">Closest draft {d?.draft_key ? <code>{d.draft_key}</code> : null}</h3>
          <p className="voice-text muted">{d?.draft_text ?? '…'}</p>
        </div>
      </div>
      <div className="row-gap end">
        <Button size="sm" variant="ghost" onClick={() => void decide(null)}>
          Their own post
        </Button>
        <Button size="sm" variant="primary" disabled={!d || d.status === 'used'} onClick={() => d && void decide(d.id)}>
          It was this draft
        </Button>
      </div>
    </div>
  );
}

function ProposedGuide({ guide, current, onDone }: { guide: Guide; current: Guide | null; onDone: () => void }) {
  const toast = useToast();
  const [rules, setRules] = useState<Rule[]>(guide.rules);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(guide.guide_md);
  const [busy, setBusy] = useState<string | null>(null);
  // One decision at a time; the rules and guide can't change while one is sent (they would be lost: QC367-3).
  const act = async (action: 'confirm' | 'reject') => {
    if (busy) return;
    setBusy(action);
    try {
      await api.post(`/voice/guides/${guide.id}`, action === 'confirm' ? { action, rules, ...(text !== guide.guide_md ? { guide_md: text } : {}) } : { action });
      toast('ok', action === 'confirm' ? `Guide v${guide.version} is now in use` : `Guide v${guide.version} rejected; drafters keep the previous one`);
      onDone();
    } catch (e) {
      toast('err', errText(e));
    } finally {
      setBusy(null);
    }
  };
  const toggle = (id: string) => setRules(rules.map((r) => (r.id === id ? { ...r, status: r.status === 'confirmed' ? 'tentative' : 'confirmed' } : r)));
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          Guide v{guide.version} to review {current ? <span className="muted small">(in use: v{current.version})</span> : null}
        </h2>
        <span className="muted small">
          from {guide.items_considered} items · {guide.model ?? 'AI'} · <Time value={guide.created_at} />
        </span>
      </div>
      {guide.changelog_md ? (
        <div className="callout tone-info">
          <Markdown text={guide.changelog_md} />
        </div>
      ) : null}
      <h3 className="section-label">Rules</h3>
      <p className="muted small">Confirm the rules that really are theirs: confirmed rules outrank learned ones, and only you can confirm.</p>
      <ul className="voice-rules">
        {rules.map((r) => (
          <li key={r.id}>
            <label className="row-gap">
              <input type="checkbox" checked={r.status === 'confirmed'} onChange={() => toggle(r.id)} disabled={busy !== null} />
              <code>{r.id}</code>
              <Badge tone={r.kind === 'avoid' ? 'err' : 'ok'}>{r.kind}</Badge>
              <span>{r.text}</span>
              {r.channel ? <code className="muted">{r.channel}</code> : null}
              <span className="muted small">{r.evidence.length} items</span>
            </label>
          </li>
        ))}
      </ul>
      <div className="row-gap">
        <h3 className="section-label grow">Guide</h3>
        <Button size="sm" variant="ghost" icon="edit" disabled={busy !== null} onClick={() => setEditing(!editing)}>
          {editing ? 'Preview' : 'Edit'}
        </Button>
      </div>
      {editing ? <textarea className="voice-edit" value={text} onChange={(e) => setText(e.target.value)} rows={18} disabled={busy !== null} /> : <Markdown text={text} />}
      <div className="row-gap end">
        <Button variant="ghost" busy={busy === 'reject'} disabled={busy === 'confirm'} onClick={() => void act('reject')}>
          Reject
        </Button>
        <Button variant="primary" icon="check" busy={busy === 'confirm'} disabled={busy === 'reject'} onClick={() => void act('confirm')}>
          Confirm and use
        </Button>
      </div>
    </section>
  );
}

function Items({ profile }: { profile: Profile }) {
  const [kind, setKindState] = useState<'pair' | 'original' | 'rejection' | 'draft'>('pair');
  // Pages by cursor (the last item's time and id): the cursors of the pages before this one, to go back.
  const [cursors, setCursors] = useState<string[]>([]);
  const before = cursors.at(-1);
  const q = useApi<{ items: Item[]; next: string | null }>(`/voice/${profile.id}/items?kind=${kind}&limit=100${before ? `&before=${encodeURIComponent(before)}` : ''}`);
  const setKind = (k: typeof kind) => {
    setKindState(k);
    setCursors([]);
  };
  const toast = useToast();
  const patch = async (it: Item, body: Record<string, unknown>) => {
    try {
      await api.patch(`/voice/items/${it.id}`, body);
      q.reload();
    } catch (e) {
      toast('err', errText(e));
    }
  };
  const remove = async (it: Item) => {
    try {
      await api.del(`/voice/items/${it.id}`);
      q.reload();
    } catch (e) {
      toast('err', errText(e));
    }
  };
  return (
    <section className="card">
      <div className="card-head">
        <Tabs
          label="Kinds"
          value={kind}
          onChange={setKind}
          tabs={[
            { id: 'pair', label: 'Edited drafts' },
            { id: 'original', label: 'Own posts' },
            { id: 'rejection', label: 'Turned down' },
            { id: 'draft', label: 'Drafts' },
          ]}
        />
      </div>
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!q.data ? (
        <Skeleton />
      ) : q.data.items.length === 0 ? (
        <p className="muted small">None yet.</p>
      ) : (
        q.data.items.map((it) => (
          <div key={it.id} className={it.learn ? 'voice-item' : 'voice-item voice-off'}>
            <div className="row-gap small">
              <code>{it.channel}</code>
              {it.pillar ? <code className="muted">{it.pillar}</code> : null}
              {it.draft_key ? <code className="muted">{it.draft_key}</code> : null}
              {it.edit_class ? <Badge tone={it.edit_class === 'rewrite' || it.edit_class === 'rejected' ? 'warn' : 'neutral'}>{it.edit_class}</Badge> : null}
              {it.char_edit_ratio !== null ? <span className="muted">edit {it.char_edit_ratio.toFixed(2)}</span> : null}
              {it.match_method ? <span className="muted">matched by {it.match_method}</span> : null}
              {it.exemplar ? <Badge tone="accent" icon="sparkles">exemplar</Badge> : null}
              {it.claims_flag ? <Badge tone="err">claims</Badge> : null}
              {!it.learn ? <Badge tone="warn">not learned from</Badge> : null}
              <span className="grow" />
              <Time value={it.posted_at ?? it.created_at} />
              {it.posted_url ? (
                <a href={it.posted_url} target="_blank" rel="noopener noreferrer" className="muted">
                  <Icon name="external" size={13} />
                </a>
              ) : null}
            </div>
            {it.diff ? <DiffView parts={it.diff} /> : <p className="voice-text">{it.final_text ?? it.draft_text}</p>}
            {it.note ? <p className="small">“{it.note}”</p> : null}
            {it.kind !== 'draft' ? (
              <div className="row-gap end small">
                <label className="row-gap">
                  <input type="checkbox" checked={!!it.learn} onChange={(e) => void patch(it, { learn: e.target.checked })} /> learn from it
                </label>
                {it.kind === 'pair' || it.kind === 'original' ? (
                  <label className="row-gap">
                    <input type="checkbox" checked={!!it.exemplar} disabled={!it.learn || !!it.claims_flag} onChange={(e) => void patch(it, { exemplar: e.target.checked })} /> exemplar
                  </label>
                ) : null}
                <label className="row-gap">
                  <input type="checkbox" checked={!!it.claims_flag} onChange={(e) => void patch(it, { claims_flag: e.target.checked })} /> claims issue
                </label>
                <Button size="sm" variant="ghost" onClick={() => void remove(it)}>
                  Delete
                </Button>
              </div>
            ) : null}
          </div>
        ))
      )}
      {q.data && (cursors.length || q.data.next) ? (
        <div className="row-gap end">
          <Button size="sm" variant="ghost" disabled={!cursors.length} onClick={() => setCursors(cursors.slice(0, -1))}>
            Newer
          </Button>
          <Button size="sm" variant="ghost" disabled={!q.data.next} onClick={() => q.data?.next && setCursors([...cursors, q.data.next])}>
            Older
          </Button>
        </div>
      ) : null}
    </section>
  );
}

function GuideTab({ profile }: { profile: Profile }) {
  const q = useApi<{ current: Guide | null; guides: Guide[] }>(`/voice/${profile.id}/guides`);
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={6} />;
  const g = q.data.current;
  return (
    <div className="grid-2">
      <section className="card span-2">
        <div className="card-head">
          <h2>{g ? `Guide v${g.version} (in use)` : 'No confirmed guide yet'}</h2>
          {g ? (
            <span className="muted small">
              confirmed <Time value={g.decided_at} />
            </span>
          ) : null}
        </div>
        {g ? (
          <>
            <ul className="voice-rules">
              {g.rules.map((r) => (
                <li key={r.id} className="row-gap">
                  <code>{r.id}</code>
                  <Badge tone={r.status === 'confirmed' ? 'ok' : 'neutral'}>{r.status}</Badge>
                  <Badge tone={r.kind === 'avoid' ? 'err' : 'ok'}>{r.kind}</Badge>
                  <span>{r.text}</span>
                </li>
              ))}
            </ul>
            <Markdown text={g.guide_md} />
          </>
        ) : (
          <p className="muted small">Drafters get exemplars and past edits until a guide is confirmed.</p>
        )}
      </section>
      <section className="card span-2">
        <div className="card-head">
          <h2>History</h2>
        </div>
        <table className="table small">
          <tbody>
            {q.data.guides.map((x) => (
              <tr key={x.id}>
                <td>v{x.version}</td>
                <td>
                  <Badge tone={x.status === 'confirmed' ? 'ok' : x.status === 'proposed' ? 'accent' : 'neutral'}>{x.status}</Badge>
                </td>
                <td>{x.rules.length} rules</td>
                <td>{x.items_considered} items</td>
                <td>
                  <Time value={x.created_at} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}

function SettingsTab({ profile, bots, onChange }: { profile: Profile; bots: VoiceIndex['bots']; onChange: () => void }) {
  const toast = useToast();
  const [name, setName] = useState(profile.name);
  const [description, setDescription] = useState(profile.description ?? '');
  const [channels, setChannels] = useState(profile.channels.join(', '));
  const [s, setS] = useState<Settings>(profile.settings);
  const [access, setAccessState] = useState<Record<string, 'writer' | 'reader' | ''>>(() =>
    Object.fromEntries(bots.map((b) => [b.id, profile.writers.includes(b.id) ? 'writer' : profile.readers.includes(b.id) ? 'reader' : ''])),
  );
  // The grants the access draft started from, kept with it: a refresh of the profile (after saving the description, say)
  // doesn't advance it, so a revocation made in another tab since still refuses this draft's save (QC345-1). Only this
  // draft's own successful save advances it.
  const [accessBase, setAccessBase] = useState(() => [
    ...profile.writers.map((principal_id) => ({ principal_id, role: 'writer' as const })),
    ...profile.readers.map((principal_id) => ({ principal_id, role: 'reader' as const })),
  ]);
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (label: string, f: () => Promise<unknown>, ok: string) => {
    setBusy(label);
    try {
      await f();
      toast('ok', ok);
      onChange();
    } catch (e) {
      toast('err', errText(e));
    } finally {
      setBusy(null);
    }
  };
  const save = () =>
    void run(
      'save',
      () => api.patch(`/voice/${profile.id}`, { name, description: description || null, channels: channels.split(',').map((c) => c.trim()).filter(Boolean), settings: s }),
      'Saved',
    );
  const saveAccess = () =>
    void run(
      'access',
      async () => {
        const sent = Object.entries(access)
          .filter((e): e is [string, 'writer' | 'reader'] => !!e[1])
          .map(([principal_id, role]) => ({ principal_id, role }));
        // As this draft started: a change since (another tab) refuses the save rather than undo it.
        await api.put(`/voice/${profile.id}/access`, { access: sent, expected: accessBase });
        setAccessBase(sent);
      },
      'Access saved',
    );
  const num = (k: keyof Settings, v: string) => setS({ ...s, [k]: Number(v) });
  return (
    <div className="grid-2">
      <section className="card">
        <div className="card-head">
          <h2>Profile</h2>
        </div>
        <label className="field">
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
        </label>
        <label className="field">
          Description
          <input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} placeholder="Founder of …; posts on X and Reddit" />
        </label>
        <label className="field">
          Channels
          <input value={channels} onChange={(e) => setChannels(e.target.value)} />
        </label>
        <h3 className="section-label">Matching posts to drafts</h3>
        <div className="voice-settings">
          <label className="field">
            Same reply target
            <input type="number" min={0} max={1} step={0.05} value={s.reply_match} onChange={(e) => num('reply_match', e.target.value)} />
          </label>
          <label className="field">
            Text alone
            <input type="number" min={0} max={1} step={0.05} value={s.match} onChange={(e) => num('match', e.target.value)} />
          </label>
          <label className="field">
            Ask me from
            <input type="number" min={0} max={1} step={0.05} value={s.ambiguous} onChange={(e) => num('ambiguous', e.target.value)} />
          </label>
          <label className="field">
            Days a draft waits
            <input type="number" min={1} max={60} value={s.window_days} onChange={(e) => num('window_days', e.target.value)} />
          </label>
          <label className="field">
            Items before a weekly guide
            <input type="number" min={1} max={500} value={s.min_items} onChange={(e) => num('min_items', e.target.value)} />
          </label>
        </div>
        <label className="row-gap small">
          <input type="checkbox" checked={s.auto_distill} onChange={(e) => setS({ ...s, auto_distill: e.target.checked })} /> Distil a new guide every Sunday when enough has come in
        </label>
        <div className="row-gap end">
          <Button variant="primary" busy={busy === 'save'} onClick={save}>
            Save
          </Button>
        </div>
      </section>
      <section className="card">
        <div className="card-head">
          <h2>Bots</h2>
        </div>
        <p className="muted small">
          A <strong>writer</strong> records drafts and what was posted (one writer keeps the record consistent); a <strong>reader</strong> only reads the voice to draft with it. Your own
          apps may always do both.
        </p>
        {bots.length === 0 ? (
          <p className="muted small">No bots connected yet (Agents).</p>
        ) : (
          <ul className="voice-access">
            {bots.map((b) => (
              <li key={b.id} className="row-gap">
                <span className="grow">{b.name}</span>
                <select value={access[b.id] ?? ''} onChange={(e) => setAccessState({ ...access, [b.id]: e.target.value as 'writer' | 'reader' | '' })} aria-label={`${b.name}'s access`}>
                  <option value="">no access</option>
                  <option value="reader">reader</option>
                  <option value="writer">writer</option>
                </select>
              </li>
            ))}
          </ul>
        )}
        <div className="row-gap end">
          <Button busy={busy === 'access'} onClick={saveAccess} disabled={!bots.length}>
            Save access
          </Button>
        </div>
      </section>
      <section className="card span-2">
        <div className="card-head">
          <h2>Pause or remove</h2>
        </div>
        <p className="muted small">Paused: nothing is recorded and no guide is distilled; drafters keep the last confirmed guide.</p>
        <div className="row-gap">
          <Button busy={busy === 'pause'} onClick={() => void run('pause', () => api.patch(`/voice/${profile.id}`, { paused: !profile.paused }), profile.paused ? 'Voice learning resumed' : 'Voice learning paused')}>
            {profile.paused ? 'Resume voice learning' : 'Pause voice learning'}
          </Button>
          <span className="grow" />
          <Button
            variant="ghost"
            busy={busy === 'delete'}
            onClick={() => {
              if (window.confirm(`Delete ${profile.name}'s voice profile, its items and guides? This can't be undone.`)) void run('delete', () => api.del(`/voice/${profile.id}`), 'Profile deleted');
            }}
          >
            Delete profile
          </Button>
        </div>
      </section>
    </div>
  );
}
