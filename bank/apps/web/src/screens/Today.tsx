import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { Icon } from '../components/Icon';
import { Badge, Button, ErrorBox, ReviewBadge, Skeleton, Time, useToast } from '../components/ui';
import { plural } from '../format';
import { PHONE_QUERY, useApi, useMedia } from '../hooks';
import { Link } from '../router';
import { signpostHref, signpostParts, whereTo } from '../destinations';
import type { AttentionItem, CalendarEvent, TodayData, TodayItem } from '../types';
import { CommitmentRow, commitmentSummary } from './Commitments';
import { WatchCard } from './Watches';
import { Markdown } from '../components/Markdown';
import { SpotCheck } from './SpotCheck';
import { NextSteps } from './Setup';

const LEVEL_ICON = { error: 'error', warn: 'alert', info: 'info' } as const;
// Every signpost opens the card that answers it and says where it goes, card included (destinations.ts, signpostHref
// and whereTo).
const VISIT_GAP_MS = 30 * 60_000;

function greeting(): string {
  const h = new Date().getHours();
  return h < 5 ? 'Working late' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

/**
 * When the owner last looked: kept in this browser. A visit after a break of half an hour starts a
 * new one, so "since your last visit" doesn't reset on every reload.
 */
function lastVisit(): string {
  const now = Date.now();
  // Best effort (QC417-5): storage blocked or full counts as a first visit, and a stored time that isn't one (edited,
  // garbled, in the future) is ignored, never turned into a date that throws.
  const read = (key: string): string | null => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  };
  const write = (key: string, value: string) => {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* storage unavailable: this visit only */
    }
  };
  const valid = (ms: number) => Number.isFinite(ms) && ms > 0 && ms <= now;
  const seenMs = Number(read('tb.today.seen') ?? 0);
  const seen = valid(seenMs) ? seenMs : 0;
  const sinceMs = Date.parse(read('tb.today.since') ?? '');
  let since = valid(sinceMs) ? new Date(sinceMs).toISOString() : null;
  if (!since || !seen || now - seen > VISIT_GAP_MS) {
    since = new Date(seen || now - 86400_000).toISOString();
    write('tb.today.since', since);
  }
  write('tb.today.seen', String(now));
  return since;
}

type Window = 'visit' | 'day' | 'week';

export function Today({ refreshKey }: { refreshKey: number }) {
  const [win, setWin] = useState<Window>('visit');
  const visit = useMemo(lastVisit, []);
  // Fixed when the window is chosen (not on every render: the query would never settle).
  const since = useMemo(() => (win === 'visit' ? visit : new Date(Date.now() - (win === 'day' ? 1 : 7) * 86400_000).toISOString()), [win, visit]);
  const q = useApi<TodayData>(`/today?since=${encodeURIComponent(since)}${refreshKey ? `&_=${refreshKey}` : ''}`);
  const d = q.data;
  // Work waiting for an AI worker leads Needs you, so it is seen before the long lists below.
  const needs: AttentionItem[] = d
    ? [
        ...(d.work.pending
          ? [
              {
                level: 'info' as const,
                title: `${plural(d.work.pending, 'AI work item')} waiting`,
                detail: 'Your workers pick them up on their next run, or when a trigger wakes them.',
                href: '/operations?tab=queue',
              },
            ]
          : []),
        ...d.attention,
      ]
    : [];
  // In order of weight: failures, AI work waiting, risks (no backup yet, a check that hasn't run), then what waits on the
  // owner (review, held updates, rejected work). On wide screens all of them show at full weight, and only notices that
  // ask nothing of the owner (test fixtures loaded) fold under a quiet "N more notices", which names them. On a phone,
  // where each item takes a screenful's worth of height, the first four show, and the rest fold the same way, saying what
  // they are ("4 more: 3 rejected submissions this week, …"). The count beside the heading is all of them.
  const phone = useMedia(PHONE_QUERY);
  const main = rankNeeds(needs.filter((a) => !notice(a)));
  const room = phone ? PHONE_NEEDS : main.length;
  const shown = main.length ? main.slice(0, room) : needs;
  const quiet = main.length ? [...main.slice(room), ...needs.filter(notice)] : [];
  const allNotices = quiet.every(notice);
  const [moreOpen, setMoreOpen] = useState(false);
  const toast = useToast();
  const [exporting, setExporting] = useState(false);
  const [briefOpen, setBriefOpen] = useState(false);
  // The shortcut's jump: down to the briefing, with focus on it (so the next Tab is inside it).
  const toBriefing = (e: React.MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    const el = document.getElementById('today-briefing');
    el?.scrollIntoView({ block: 'start' });
    el?.focus({ preventScroll: true });
  };
  const exportAll = async () => {
    setExporting(true);
    try {
      await api.download('/export', 'tensorbank-export.zip');
      toast('ok', 'Export downloaded: every record as Markdown and JSON, with links and revisions.');
    } catch (e) {
      toast('err', e instanceof Error ? e.message : String(e));
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="page today">
      <header className="page-head">
        <div>
          <h1>
            {greeting()}
            {d?.owner.username ? `, ${d.owner.username}` : ''}
          </h1>
          <p className="muted">
            What changed since <Time value={since} /> and what is waiting for you.
          </p>
        </div>
        <div className="row-gap">
          <div className="seg" role="group" aria-label="Since">
            {(
              [
                ['visit', 'Last visit'],
                ['day', '24 hours'],
                ['week', '7 days'],
              ] as const
            ).map(([k, label]) => (
              <button key={k} type="button" className={win === k ? 'on' : undefined} aria-pressed={win === k} onClick={() => setWin(k)}>
                {label}
              </button>
            ))}
          </div>
          <Button size="sm" variant="ghost" icon="download" busy={exporting} onClick={() => void exportAll()}>
            Export everything
          </Button>
        </div>
      </header>
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!d && q.loading ? <Skeleton lines={8} /> : null}
      {d ? (
        <>
          {/* One quiet line above the cards: the briefing (a jump down to it) and when it runs, then Setup, so neither
              waits below Needs you, and Setup stays here once Next steps is hidden or done. */}
          <div className="today-shortcuts small">
            {d.briefings.morning ? (
              <a href="#today-briefing" className="signpost small" onClick={toBriefing}>
                <Icon name="sun" size={14} /> Morning briefing
                <span className="signpost-where">
                  <Time value={d.briefings.morning.created_at} />
                </span>
              </a>
            ) : d.briefings.pending ? (
              <span className="today-shortcut-note">
                <Icon name="sun" size={14} /> Morning briefing queued
              </span>
            ) : null}
            {d.briefings.morning || d.briefings.pending ? (
              <Link to="/operations?tab=schedules" className="signpost small">
                <Icon name="calendar" size={14} /> Change when it runs
                <span className="signpost-where">{whereTo('/operations?tab=schedules')}</span>
              </Link>
            ) : null}
            <span className="grow" />
            <Link to="/setup" className="signpost small">
              <Icon name="list-checks" size={14} /> Setup
              <span className="signpost-where">Apps, sources, workers: what’s left</span>
            </Link>
          </div>
          <NextSteps />
          {needs.length ? (
            <section className="card">
              <div className="card-head">
                <h2>Needs you</h2>
                <span className="muted small">{needs.length}</span>
              </div>
              <ul className="attention">{shown.map((a) => attentionRow(a))}</ul>
              {quiet.length ? (
                <>
                  <button type="button" className="attn-more" aria-expanded={moreOpen} aria-controls="attn-quiet" onClick={() => setMoreOpen(!moreOpen)}>
                    <Icon name="chevron" size={13} className={moreOpen ? 'nav-caret open' : 'nav-caret'} />
                    <span className="attn-more-n">
                      {quiet.length} more{allNotices ? (quiet.length === 1 ? ' notice' : ' notices') : ''}
                    </span>
                    {moreOpen ? null : phone ? (
                      <FitWords words={quiet.map((a) => a.title)} />
                    ) : (
                      <span className="attn-more-what">: {quiet.map((a) => a.title).join('; ')}</span>
                    )}
                  </button>
                  <ul className="attention attention-quiet" id="attn-quiet" hidden={!moreOpen}>
                    {quiet.map((a) => attentionRow(a))}
                  </ul>
                </>
              ) : null}
            </section>
          ) : null}
          {d.briefings.morning ? (
            <section className="card briefing" id="today-briefing" tabIndex={-1} aria-labelledby="today-briefing-title">
              <div className="card-head">
                <h2 id="today-briefing-title">
                  <Icon name="sun" /> {d.briefings.morning.title}
                </h2>
                <span className="muted small">
                  {d.briefings.weekly ? (
                    <>
                      <Link to={`/library?r=${encodeURIComponent(d.briefings.weekly.id)}`}>{d.briefings.weekly.title}</Link> ·{' '}
                    </>
                  ) : null}
                  <Time value={d.briefings.morning.created_at} />
                </span>
              </div>
              <div className={briefOpen ? 'briefing-body' : 'briefing-body clipped'}>
                <Markdown text={d.briefings.morning.body_md} />
              </div>
              {/* When it runs is changed from the line at the top of Today, beside the jump down to it. */}
              <div className="briefing-foot">
                <button type="button" className="link-btn small" onClick={() => setBriefOpen(!briefOpen)}>
                  {briefOpen ? 'Show less' : 'Read it all'}
                </button>
              </div>
            </section>
          ) : d.briefings.pending ? (
            <p className="muted small">Your briefing is queued; a worker writes it on its next run.</p>
          ) : null}
          {d.events.length ? (
            <section className="card">
              <div className="card-head">
                <h2>
                  <Icon name="clock" /> Coming up
                </h2>
                <span className="muted small">from Google Calendar</span>
              </div>
              <ul className="today-list">
                {d.events.map((e) => (
                  <li key={e.record_id}>
                    <Link to={`/library?r=${encodeURIComponent(e.record_id)}`} className="today-item">
                      <span className="muted small today-meta event-time">{eventTime(e)}</span>
                      <span className="grow ellipsis">{e.title}</span>
                      <span className="muted small today-meta">{e.calendar}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          <SpotCheck />

          {d.commitments.due.length || d.commitments.decisions.length ? (
            <div className="grid-2">
              <section className="card">
                <div className="card-head">
                  <h2>Due soon</h2>
                  <Link to="/commitments" className="link-btn small">
                    {commitmentSummary(d.commitments.counts)}
                  </Link>
                </div>
                {d.commitments.due.length ? (
                  <ul className="commit-list">
                    {d.commitments.due.map((c) => (
                      <CommitmentRow key={c.id} c={c} onChanged={q.reload} compact />
                    ))}
                  </ul>
                ) : (
                  <p className="muted">Nothing due in the next week.</p>
                )}
              </section>
              <section className="card">
                <div className="card-head">
                  <h2>Decided</h2>
                  <Link to="/commitments?tab=decisions" className="link-btn small">
                    Decision log
                  </Link>
                </div>
                {d.commitments.decisions.length ? (
                  <ul className="commit-list">
                    {d.commitments.decisions.map((c) => (
                      <CommitmentRow key={c.id} c={c} onChanged={q.reload} compact />
                    ))}
                  </ul>
                ) : (
                  <p className="muted">No new decisions.</p>
                )}
              </section>
            </div>
          ) : null}
          {d.watches.some((w) => w.unseen) ? (
            <>
              {d.watches
                .filter((w) => w.unseen)
                .map((w) => (
                  <WatchCard key={w.id} w={w} compact />
                ))}
            </>
          ) : null}

          <div className="grid-2">
            <section className="card">
              <div className="card-head">
                <h2>New and changed</h2>
                <Link to="/library?sort=updated" className="link-btn small">
                  {plural(d.new.total, 'record')}
                </Link>
              </div>
              {d.new.by_source.length ? (
                <div className="chips today-sources">
                  {d.new.by_source.map((s) => (
                    <Link key={s.source} to={`/library?source=${encodeURIComponent(s.source)}&sort=updated`} className="chip">
                      {s.source} <span className="muted">{s.n}</span>
                    </Link>
                  ))}
                </div>
              ) : null}
              <ItemList items={d.new.items} empty="Nothing new from your sources." />
            </section>

            <section className="card">
              <div className="card-head">
                <h2>To review</h2>
                <Link to="/review" className="link-btn small">
                  {plural(d.review.total, 'item')}
                </Link>
              </div>
              <ItemList items={d.review.items} empty="Nothing waiting for review." showReview />
              {d.results.total ? (
                <>
                  <h3 className="section-label">New AI results</h3>
                  <ItemList items={d.results.items} empty="" showReview />
                </>
              ) : null}
            </section>
          </div>

          <div className="grid-2">
            <section className="card">
              <div className="card-head">
                <h2>Bots</h2>
                <Link to="/agents" className="link-btn small">
                  Agents
                </Link>
              </div>
              {d.bots.length === 0 ? (
                <p className="muted">No bots yet.</p>
              ) : (
                <ul className="activity">
                  {d.bots.map((b) => (
                    <li key={b.id}>
                      <span className={`dot tone-${b.last_at ? 'ok' : 'neutral'}`} />
                      <span className="grow">
                        <strong>{b.name}</strong>{' '}
                        {b.last_at ? (
                          <span className="muted">
                            {plural(b.searches, 'search', 'searches')} · {plural(b.reads, 'read')} · {plural(b.saves, 'save')}
                          </span>
                        ) : (
                          <span className="muted">no calls</span>
                        )}
                      </span>
                      <span className="muted small">{b.last_at ? <Time value={b.last_at} /> : null}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="card">
              <div className="card-head">
                <h2>Pinned</h2>
                {d.stale.total ? (
                  <Link to="/library?stale=1" className="link-btn small">
                    {d.stale.total} stale
                  </Link>
                ) : null}
              </div>
              <ItemList items={d.pinned} empty="Pin records you come back to (the pin in a record's panel)." />
            </section>
          </div>
        </>
      ) : null}
    </div>
  );
}

/** Needs-you items that only tell the owner something: nothing waits on them, and nothing is at risk (test fixtures
 * loaded). Every other item, whatever its level, is shown at full weight. */
const NOTICES = ['/library?fixtures'];

/** A notice: an information-level item that asks nothing of the owner. */
const notice = (a: AttentionItem) => a.level === 'info' && NOTICES.some((p) => a.href.startsWith(p));

/** How many Needs-you items a phone shows at full weight; the rest fold under "N more". */
const PHONE_NEEDS = 4;

/** Where risks are dealt with: backups and the checks (Operations › Data care, Health) and the account (recovery codes). */
const RISKS = ['/operations?tab=restore', '/operations?tab=system', '/settings'];

/** Needs-you items by weight, keeping their order within each: failures, AI work waiting, risks (no backup yet among
 * them, whatever its level), records to review, then the rest. */
function rankNeeds(items: AttentionItem[]): AttentionItem[] {
  const weight = (a: AttentionItem) =>
    a.level === 'error' ? 0 : a.href.startsWith('/operations?tab=queue') ? 1 : RISKS.some((p) => a.href.startsWith(p)) ? 2 : a.href.startsWith('/review') ? 3 : 4;
  return items.map((a, i) => ({ a, i, w: weight(a) })).sort((x, y) => x.w - y.w || x.i - y.i).map((x) => x.a);
}

/** On a phone, what "N more" folds away, on its one line: each item whole ("3 rejected submissions this week"), as many
 * as fit, then "…" when some are left out; heard in full. Measured again when the card's width changes. */
function FitWords({ words }: { words: string[] }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState(0);
  const key = `${width}\n${words.join('\n')}`;
  const [fit, setFit] = useState({ key, n: words.length });
  const n = fit.key === key ? fit.n : words.length;
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && n > 0 && el.scrollWidth > el.clientWidth + 1) setFit({ key, n: n - 1 });
  });
  useEffect(() => {
    const card = ref.current?.closest('section');
    if (!card) return;
    const watch = new ResizeObserver(() => setWidth(card.clientWidth));
    watch.observe(card);
    return () => watch.disconnect();
  }, []);
  return (
    <>
      <span className="attn-more-places" ref={ref} aria-hidden="true">
        : {words.slice(0, n).join(', ')}
        {n < words.length ? (n ? ', …' : '…') : ''}
      </span>
      <span className="sr-only">: {words.join('; ')}</span>
    </>
  );
}

/** A Needs-you item: what, why, and the signpost to where it is dealt with. */
function attentionRow(a: AttentionItem) {
  const href = signpostHref(a);
  const parts = signpostParts(href);
  return (
    <li key={a.title}>
      <Link to={href} className={`attn tone-${a.level === 'error' ? 'err' : a.level}`}>
        <Icon name={LEVEL_ICON[a.level]} />
        <div className="grow">
          <div className="attn-title">{a.title}</div>
          <div className="attn-detail">{a.detail}</div>
        </div>
        {parts ? <GoTo {...parts} /> : null}
      </Link>
    </li>
  );
}

/** A signpost's end, read as a path the way the top bar and the palette write one, outermost first, with "›" only
 * between places: where the place is, quieter ("Operations › Health ›"; on wide screens over the place, on a phone
 * before it, shortened at its end when there is no room), then the place it opens, named as its heading names it
 * ("System", "AI-written"). The card or view it shows there is said in its tooltip and heard, not drawn: "Opens
 * Operations › Health › System, at Service". */
function GoTo({ place, part, at }: { place: string; part: string | null; at: string[] }) {
  const said = `Opens ${[...at, place].join(' › ')}${part ? `, at ${part}` : ''}`;
  return (
    <span className="attn-where attn-go" title={said}>
      <span className="sr-only">Opens </span>
      {at.length ? <span className="attn-go-at">{at.join(' › ')} ›</span> : null}
      <span className="attn-go-what">
        {at.length ? <span className="sr-only"> </span> : null}
        {place}
        {part ? <span className="sr-only">, at {part}</span> : null}
      </span>
      <Icon name="chevron" size={13} />
    </span>
  );
}

function ItemList({ items, empty, showReview }: { items: TodayItem[]; empty: string; showReview?: boolean }) {
  if (!items.length) return empty ? <p className="muted">{empty}</p> : null;
  return (
    <ul className="today-list">
      {items.map((i) => (
        <li key={i.id}>
          <Link to={`/library?r=${encodeURIComponent(i.id)}`} className="today-item">
            <span className="grow ellipsis">{i.title}</span>
            {showReview ? <ReviewBadge state={i.review_state} /> : i.change === 'new' ? <Badge tone="accent">new</Badge> : null}
            <span className="muted small today-meta">
              {i.project ?? i.source} · <Time value={i.at} />
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** When an event is, briefly: today/tomorrow/weekday and the local time, or all day. */
function eventTime(e: CalendarEvent): string {
  const day = (d: Date) => {
    const today = new Date();
    const tomorrow = new Date(today.getTime() + 86400_000);
    if (d.toDateString() === today.toDateString()) return 'Today';
    if (d.toDateString() === tomorrow.toDateString()) return 'Tomorrow';
    return d.toLocaleDateString(undefined, { weekday: 'short' });
  };
  if (e.all_day) return `${day(new Date(`${e.start_at}T12:00:00`))}, all day`;
  const s = new Date(e.start_at);
  return `${day(s)} ${s.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
}
