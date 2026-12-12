import { LessonsLane } from '../components/LessonsLane';
import { UpkeepLane } from '../components/UpkeepLane';
import { useEffect, useMemo, useState } from 'react';
import { api, ApiError } from '../api';
import { Icon } from '../components/Icon';
import { Markdown } from '../components/Markdown';
import { Badge, Button, Empty, ErrorBox, Kbd, OriginBadge, Skeleton, Tabs, Time, useToast } from '../components/ui';
import { plural, shortId } from '../format';
import { answerTo, isTyping, useApi, useHotkey, type Query } from '../hooks';
import { Link, navigate, useLocation, withQuery } from '../router';
import './suggestions.css';

// The review queue: what the owner hasn't confirmed yet, lane by lane, triaged from the keyboard.
// Confirm, dispute or reject; merge a likely duplicate into the record it repeats (it becomes
// superseded by it); open the record to edit. Contradiction reports from ChatGPT have their own lane,
// and so do metadata suggestions from apps and bots, which change nothing until accepted.

type Lane = 'bots' | 'ai' | 'sources' | 'conflicts' | 'duplicates' | 'suggestions' | 'lessons' | 'upkeep';
/** Lanes listing records (the rest have their own lists). */
type RecordLane = Exclude<Lane, 'duplicates' | 'suggestions' | 'lessons' | 'upkeep'>;
const isRecordLane = (l: Lane): l is RecordLane => l !== 'duplicates' && l !== 'suggestions' && l !== 'lessons' && l !== 'upkeep';

interface ReviewItem {
  id: string;
  revision_id: string | null;
  title: string;
  type: string;
  kind: string;
  project: string | null;
  source: string;
  origin_kind: string;
  review_state: string;
  is_fixture: number;
  created_at: string;
  preview: string;
  tags: string[];
  duplicates: { id: string; revision_id: string | null; title: string; sim: number | null; review_state: string }[];
  cites: { id: string; title: string; review_state: string }[];
}

interface ReviewData {
  lane: Lane;
  counts: Record<RecordLane, number>;
  items: ReviewItem[];
  total: number;
}

const LANES: { id: Lane; label: string; hint: string }[] = [
  { id: 'bots', label: 'Bot saves', hint: 'What your bots saved to their inboxes.' },
  { id: 'ai', label: 'AI-written', hint: 'Summaries, digests, briefs, answers and memories written by ChatGPT or other apps.' },
  { id: 'sources', label: 'Sources', hint: 'Collected and imported records not yet confirmed.' },
  { id: 'conflicts', label: 'Contradictions', hint: 'Records ChatGPT found contradicting each other. Resolve the records it names, then mark the report reviewed.' },
  { id: 'duplicates', label: 'Duplicates', hint: 'Records that say the same thing, by meaning or word for word. Merge one into the other, or say they differ.' },
  { id: 'suggestions', label: 'Suggestions', hint: 'Tags, projects, types and links that apps and bots suggested for records. Nothing changes until you accept.' },
  { id: 'lessons', label: 'Lessons', hint: 'What your corrections of AI and bots teach, proposed by ChatGPT. Adopt one (edit it first if you like) to save it as your memory; nothing is adopted until you do.' },
  { id: 'upkeep', label: 'Maintenance', hint: 'What needs attention across the bank, the most built on first: contradictions, broken links, out-of-date summaries, unanswered questions, expired and unreviewed records.' },
];

export function Review() {
  // The lane and the bot filter are the address's (QC417-7): the palette, a link or Back shows what it names, and choosing
  // a tab or clearing the filter changes the address.
  const loc = useLocation();
  const l = loc.query.get('lane');
  const lane: Lane = LANES.some((x) => x.id === l) ? (l as Lane) : 'bots';
  // ?by=<connection id>: only what one bot saved (from its card).
  const by = loc.query.get('by') || null;
  const setLane = (next: Lane) => navigate(withQuery(loc, { lane: next }), { replace: true });
  const clearBy = () => navigate(withQuery(loc, { by: null }), { replace: true });
  const recordLane = isRecordLane(lane);
  // On the other lanes, still fetch one record lane: its counts label the record lanes' tabs.
  const reviewPath = recordLane ? `/review?lane=${lane}${by ? `&by=${encodeURIComponent(by)}` : ''}` : '/review?lane=bots';
  const q = useApi<ReviewData>(reviewPath);
  // Records are listed, and acted on, only from the answer to the lane and filter shown (QC418-3): the query keeps the last
  // lane's records while the next loads, and after it fails. An error shown is the shown lane's own too.
  const answer = answerTo(q, reviewPath);
  const fresh = answer.data !== undefined;
  const failed = answer.error;
  const dupCount = useApi<{ count: number }>('/review/duplicates');
  const suggestions = useApi<{ proposals: Proposal[] }>('/proposals');
  const [done, setDone] = useState<Set<string>>(new Set());
  const [focus, setFocus] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useToast();
  // The last record lane's data stays in the query while another kind of lane is open; don't show it there.
  // Reviewed versions stay out of the list until the refresh; a record back with new text (a new version) shows again.
  const items = useMemo(() => (recordLane && fresh ? (q.data?.items ?? []).filter((i) => !done.has(`${i.id}:${i.revision_id ?? ''}`)) : []), [recordLane, fresh, q.data, done]);
  const current = items[Math.min(focus, items.length - 1)];

  useEffect(() => {
    setDone(new Set());
    setFocus(0);
  }, [lane, by]);

  const act = async (item: ReviewItem, label: string, run: () => Promise<unknown>) => {
    setBusy(item.id);
    try {
      await run();
      setDone((d) => new Set(d).add(`${item.id}:${item.revision_id ?? ''}`));
      toast('ok', `${label}: ${item.title}`);
      // Refetch: the next records move up into the page, counts and duplicate suggestions refresh.
      q.reload();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const review = (item: ReviewItem, state: 'confirmed' | 'disputed' | 'rejected') =>
    void act(item, state === 'confirmed' ? 'Confirmed' : state === 'disputed' ? 'Disputed' : 'Rejected', () => api.post(`/records/${item.id}/review`, { state, expected_revision_id: item.revision_id ?? undefined }));
  // With the versions shown of both: refused if either has new text since.
  const merge = (item: ReviewItem, into: ReviewItem['duplicates'][number]) =>
    void act(item, 'Merged', () => api.post(`/records/${item.id}/merge`, { into: into.id, expected_revision_id: item.revision_id ?? undefined, expected_into_revision_id: into.revision_id ?? undefined }));

  // The review list's keys, never from inside a dialog or over one (QC418-1: the shared Dialog also suspends them).
  const inDialog = (e: KeyboardEvent) => (e.target instanceof Element && !!e.target.closest('dialog, [role=dialog]')) || !!document.querySelector('dialog[open]');
  useHotkey(
    (e) => !isTyping(e) && !e.ctrlKey && !e.metaKey && !e.altKey && ['j', 'k', 'ArrowDown', 'ArrowUp', 'c', 'd', 'x', 'm', 'o', 's'].includes(e.key) && !inDialog(e),
    (e) => {
      if (!current) return;
      e.preventDefault();
      if (e.key === 'j' || e.key === 'ArrowDown' || e.key === 's') setFocus((f) => Math.min(f + 1, items.length - 1));
      else if (e.key === 'k' || e.key === 'ArrowUp') setFocus((f) => Math.max(f - 1, 0));
      else if (busy) return;
      else if (e.key === 'c') review(current, 'confirmed');
      else if (e.key === 'd') review(current, 'disputed');
      else if (e.key === 'x') review(current, 'rejected');
      else if (e.key === 'm' && current.duplicates[0]) merge(current, current.duplicates[0]);
      else if (e.key === 'o') window.open(`/library?r=${current.id}`, '_self');
    },
  );

  const counts = q.data?.counts;
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Review</h1>
          <p className="muted">Everything you haven't confirmed yet. Bots and AI never treat it as settled until you do.</p>
        </div>
      </header>
      <Tabs
        label="Lanes"
        value={lane}
        onChange={setLane}
        tabs={LANES.map((l) => {
          const count = l.id === 'duplicates' ? dupCount.data?.count : l.id === 'suggestions' ? suggestions.data?.proposals.length : counts?.[l.id as RecordLane];
          return { id: l.id, label: l.label, ...(count !== undefined ? { count } : {}) };
        })}
      />
      <div className="review-bar">
        <span className="muted small">{LANES.find((l) => l.id === lane)!.hint}</span>
        {by && recordLane ? (
          <button type="button" className="chip" onClick={clearBy} aria-label="Show every connection's records">
            One bot only <Icon name="x" size={11} />
          </button>
        ) : null}
        <span className="grow" />
        {recordLane ? (
          <span className="muted small review-keys">
            <Kbd>j</Kbd>/<Kbd>k</Kbd> move · <Kbd>c</Kbd> confirm · <Kbd>d</Kbd> dispute · <Kbd>x</Kbd> reject · <Kbd>m</Kbd> merge into duplicate · <Kbd>o</Kbd> open
          </span>
        ) : null}
      </div>
      {lane === 'duplicates' ? <DuplicatesLane onChanged={dupCount.reload} /> : null}
      {lane === 'suggestions' ? <SuggestionsLane q={suggestions} /> : null}
      {lane === 'lessons' ? <LessonsLane /> : null}
      {lane === 'upkeep' ? <UpkeepLane onOpenLane={setLane} /> : null}
      {recordLane && failed ? <ErrorBox error={failed} onRetry={q.reload} /> : null}
      {recordLane && !fresh && !failed ? <Skeleton lines={6} height={40} /> : null}
      {recordLane && fresh && items.length === 0 && !q.loading ? (
        <Empty icon="check" title="Nothing to review here">
          {done.size ? `${plural(done.size, 'record')} reviewed. ` : ''}New items appear as bots, apps and collectors save them.
        </Empty>
      ) : null}
      <div className="review-list">
        {items.map((item, i) => (
          <section
            key={item.id}
            className={item === current ? 'card review-item focused' : 'card review-item'}
            onClick={() => setFocus(i)}
            aria-current={item === current ? 'true' : undefined}
          >
            <div className="review-head">
              <Link to={`/library?r=${item.id}`} className="review-title">
                {item.title}
              </Link>
              <OriginBadge origin={item.origin_kind} />
              <Badge tone="neutral">{item.type}</Badge>
              {item.project ? <Badge tone="info">{item.project}</Badge> : null}
              {item.is_fixture ? <Badge tone="info">fixture</Badge> : null}
              <span className="grow" />
              <span className="muted small">
                {item.source} · <Time value={item.created_at} />
              </span>
            </div>
            <div className="review-preview">
              <Markdown text={item.preview} />
            </div>
            {item.cites.length ? (
              <div className="review-related">
                <span className="section-label">Records it names</span>
                {item.cites.map((c) => (
                  <Link key={c.id} to={`/library?r=${c.id}`} className="meta-pill">
                    {c.title}
                  </Link>
                ))}
              </div>
            ) : null}
            {item.duplicates.length ? (
              <div className="review-related">
                <span className="section-label">Likely duplicates</span>
                {item.duplicates.map((d) => (
                  <span key={d.id} className="review-dup">
                    <Link to={`/library?r=${d.id}`} className="ellipsis">
                      {d.title}
                    </Link>
                    <span className="muted small">{d.sim !== null ? `${Math.round(d.sim * 100)}% similar` : 'same title'}</span>
                    <Button size="sm" variant="ghost" icon="link" busy={busy === item.id} onClick={() => merge(item, d)}>
                      Merge into this
                    </Button>
                  </span>
                ))}
              </div>
            ) : null}
            <div className="row-gap review-actions">
              <Button size="sm" variant="primary" icon="check" busy={busy === item.id} onClick={() => review(item, 'confirmed')}>
                {item.type === 'conflict-report' ? 'Mark reviewed' : 'Confirm'}
              </Button>
              <Button size="sm" variant="ghost" icon="alert" onClick={() => review(item, 'disputed')}>
                Dispute
              </Button>
              <Button size="sm" variant="ghost" icon="x" onClick={() => review(item, 'rejected')}>
                Reject
              </Button>
              <Link to={`/library?r=${item.id}`} className="btn btn-ghost btn-sm">
                <Icon name="edit" size={14} /> Open to edit
              </Link>
            </div>
          </section>
        ))}
      </div>
      {recordLane && fresh && q.data && q.data.total > q.data.items.length ? <p className="muted small">Showing the newest {q.data.items.length} of {q.data.total}.</p> : null}
    </div>
  );
}

interface DupSide {
  id: string;
  revision_id: string | null;
  title: string;
  type: string;
  project: string | null;
  source: string;
  review_state: string;
  created_at: string;
  preview: string;
}

/** Pairs that say the same thing: merge one into the other, or mark them as different. */
function DuplicatesLane({ onChanged }: { onChanged: () => void }) {
  const q = useApi<{ pairs: { a: DupSide; b: DupSide; sim: number; same_text: boolean }[] }>('/review/duplicates');
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useToast();
  const act = async (key: string, run: () => Promise<unknown>, done: string) => {
    setBusy(key);
    try {
      await run();
      toast('ok', done);
      q.reload();
      onChanged();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const side = (s: DupSide) => (
    <div className="dup-side">
      <Link to={`/library?r=${encodeURIComponent(s.id)}`} className="review-title">
        {s.title}
      </Link>
      <div className="muted small">
        {s.type} · {s.project ?? 'no project'} · {s.source} · <Time value={s.created_at} />
      </div>
      <p className="small dup-preview">{s.preview}</p>
    </div>
  );
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={6} height={40} />;
  if (!q.data.pairs.length) return <Empty icon="check" title="No duplicates found">Records that say the same thing (by meaning or word for word) show here.</Empty>;
  return (
    <div className="review-list">
      {q.data.pairs.map((p) => {
        const key = `${p.a.id}:${p.b.id}`;
        return (
          <section key={key} className="card review-item">
            <div className="review-head">
              <Badge tone={p.same_text ? 'warn' : 'info'}>{p.same_text ? 'same text' : `${Math.round(p.sim * 100)}% alike`}</Badge>
            </div>
            <div className="dup-pair">
              {side(p.a)}
              {side(p.b)}
            </div>
            <div className="row-gap">
              <Button size="sm" busy={busy === `${key}:a`} onClick={() => void act(`${key}:a`, () => api.post(`/records/${p.b.id}/merge`, { into: p.a.id, expected_revision_id: p.b.revision_id ?? undefined, expected_into_revision_id: p.a.revision_id ?? undefined }), `Kept "${p.a.title}"`)}>
                Keep left
              </Button>
              <Button size="sm" busy={busy === `${key}:b`} onClick={() => void act(`${key}:b`, () => api.post(`/records/${p.a.id}/merge`, { into: p.b.id, expected_revision_id: p.a.revision_id ?? undefined, expected_into_revision_id: p.b.revision_id ?? undefined }), `Kept "${p.b.title}"`)}>
                Keep right
              </Button>
              <span className="grow" />
              <Button size="sm" variant="ghost" busy={busy === `${key}:x`} onClick={() => void act(`${key}:x`, () => api.post('/review/duplicates/dismiss', { a: p.a.id, b: p.b.id }), 'Marked as different')}>
                Not duplicates
              </Button>
            </div>
          </section>
        );
      })}
    </div>
  );
}

interface Proposal {
  id: string;
  record_id: string;
  title: string;
  proposed_by: string | null;
  created_at: string;
  payload: {
    tags?: string[];
    project?: string | null;
    type?: string | null;
    related?: { record_id: string; relation: 'relates_to' | 'supersedes' | 'contradicts'; title?: string | null }[];
    note?: string | null;
  };
}

const RELATION: Record<string, { label: string; tone: 'neutral' | 'warn' | 'err' }> = {
  relates_to: { label: 'related to', tone: 'neutral' },
  supersedes: { label: 'replaces', tone: 'warn' },
  contradicts: { label: 'contradicts', tone: 'err' },
};

/** Metadata that apps and bots suggested for records: applied only when the owner accepts. */
function SuggestionsLane({ q }: { q: Query<{ proposals: Proposal[] }> }) {
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useToast();
  const decide = async (p: Proposal, accept: boolean) => {
    setBusy(`${p.id}:${accept ? 'a' : 'r'}`);
    try {
      await api.post(`/proposals/${p.id}`, { accept });
      // Drop it at once; the refetch catches anything else that changed.
      if (q.data) q.setData({ proposals: q.data.proposals.filter((x) => x.id !== p.id) });
      toast('ok', accept ? `Applied to "${p.title}"` : 'Suggestion rejected');
      q.reload();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={6} height={40} />;
  if (!q.data.proposals.length) {
    return (
      <Empty icon="sparkles" title="No suggestions waiting">
        When ChatGPT, Claude or a bot suggests tags, a project, a type or related records for a record, it waits here for you. Nothing changes until you accept.
      </Empty>
    );
  }
  return (
    <div className="review-list">
      {q.data.proposals.map((p) => {
        const { tags = [], project, type, related = [], note } = p.payload;
        return (
          <section key={p.id} className="card review-item sugg">
            <div className="review-head">
              <Link to={`/library?r=${encodeURIComponent(p.record_id)}`} className="review-title">
                {p.title}
              </Link>
              <span className="grow" />
              <span className="sugg-by small">
                <Badge tone="info" icon="bot">
                  {p.proposed_by ?? 'An app'}
                </Badge>
                <span className="muted">
                  suggested <Time value={p.created_at} />
                </span>
              </span>
            </div>
            <dl className="sugg-changes">
              {tags.length ? (
                <div>
                  <dt>Add tags</dt>
                  <dd>
                    {tags.map((t) => (
                      <span key={t} className="tag">
                        + {t}
                      </span>
                    ))}
                  </dd>
                </div>
              ) : null}
              {project ? (
                <div>
                  <dt>Set project</dt>
                  <dd>
                    <span className="meta-pill">{project}</span>
                  </dd>
                </div>
              ) : null}
              {type ? (
                <div>
                  <dt>Set type</dt>
                  <dd>
                    <span className="meta-pill">{type}</span>
                  </dd>
                </div>
              ) : null}
              {related.length ? (
                <div>
                  <dt>Link</dt>
                  <dd>
                    {related.map((r) => (
                      <span key={`${r.relation}:${r.record_id}`} className="sugg-rel">
                        <Badge tone={RELATION[r.relation]?.tone ?? 'neutral'}>{RELATION[r.relation]?.label ?? r.relation}</Badge>
                        <Link to={`/library?r=${encodeURIComponent(r.record_id)}`} title={r.record_id}>
                          {r.title ? r.title : <code>{shortId(r.record_id)}</code>}
                        </Link>
                      </span>
                    ))}
                  </dd>
                </div>
              ) : null}
            </dl>
            {note ? (
              <blockquote className="sugg-note">
                <span className="sugg-note-label">Their note</span>
                {note}
              </blockquote>
            ) : null}
            <div className="row-gap review-actions">
              <Button size="sm" variant="primary" icon="check" busy={busy === `${p.id}:a`} disabled={busy !== null} onClick={() => void decide(p, true)}>
                Accept
              </Button>
              <Button size="sm" variant="ghost" icon="x" busy={busy === `${p.id}:r`} disabled={busy !== null} onClick={() => void decide(p, false)}>
                Reject
              </Button>
              <span className="grow" />
              <Link to={`/library?r=${encodeURIComponent(p.record_id)}`} className="btn btn-ghost btn-sm">
                <Icon name="external" size={14} /> Open record
              </Link>
            </div>
          </section>
        );
      })}
    </div>
  );
}
