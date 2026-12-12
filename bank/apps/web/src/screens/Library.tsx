import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { api, ApiError, qs } from '../api';
import { BulkBar, bulkInProgress } from '../components/BulkBar';
import { dateOnly, FreshnessMeter, freshnessTip, hitFreshness, useHalfLives, type FreshFields, type HalfLives } from '../components/Freshness';
import { Icon } from '../components/Icon';
import { Badge, Button, Empty, ErrorBox, FixtureBadge, Hl, Kbd, OriginBadge, ReviewBadge, Skeleton, Time, useToast } from '../components/ui';
import { plural, shortId, showsReview, titleCase } from '../format';
import { answerTo, isTyping, useApi, useDebounced, useHotkey } from '../hooks';
import { navigate, useLocation, withQuery } from '../router';
import type { Facet, SearchHit, SearchResult } from '../types';
import { RecordPanel } from './RecordPanel';
import { PARAM_LABEL, paramsKey, SAVED_KEYS, SavedSearchList, SaveSearchDialog, type SavedFilter } from './SavedSearches';
import { splitFilters } from '../../../server/src/search/filters';
import './library-extra.css';
import { SquareHeading } from '../square/square'; // TensorSquare fork (docs/fork-ledger.md)

// prefix: the last word matches as a word beginning, as the palette's previews do (its "All records matching" link, QC417-8).
const FILTER_KEYS = ['project', 'type', 'source', 'kind', 'origin', 'review', 'tag', 'lifecycle', 'fixtures', 'stale', 'held', 'pinned', 'as_of', 'device', 'prefix'] as const;
const PAGE = 50;

const AS_OF_TIP = 'What was known on that date: records made since are left out, superseded ones included';

type Hit = SearchHit & FreshFields;

function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function chipText(k: string, v: string): string {
  if (k === 'as_of') return `As of ${dateOnly(v)}`;
  if (k === 'device') return `Device: ${shortId(v)}`;
  if (k === 'prefix') return PARAM_LABEL.prefix!;
  return `${PARAM_LABEL[k] ?? k}: ${v}`;
}

/** A starting name for a saved search, from its words and filters. */
function suggestName(params: Record<string, string>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (k === 'q') parts.push(v);
    else if (k === 'tag') parts.push(`#${v}`);
    else if (k === 'as_of') parts.push(`as of ${dateOnly(v)}`);
    else if (k === 'stale' || k === 'pinned' || k === 'held') parts.push(PARAM_LABEL[k]!);
    else if (k === 'prefix') parts.push('word beginnings');
    else if (k === 'fixtures') parts.push(v === 'exclude' ? 'no fixtures' : 'fixtures');
    else if (k === 'lifecycle') parts.push(v === 'all' ? 'incl. archived' : v);
    else if (k !== 'sort') parts.push(k === 'kind' || k === 'review' ? titleCase(v) : v);
  }
  return parts.join(' · ');
}

export function Library({ onNewNote, refreshKey }: { onNewNote: () => void; refreshKey: number }) {
  const loc = useLocation();
  const q = loc.query.get('q') ?? '';
  const selected = loc.query.get('r');
  const sort = loc.query.get('sort') ?? '';
  const [text, setText] = useState(q);
  // Pages after the first, fetched by offset and appended (the API caps one request at 200).
  const [more, setMore] = useState<Hit[]>([]);
  const [moreBusy, setMoreBusy] = useState(false);
  // Records ticked for a bulk action, and the last one ticked (where a Shift-click range starts).
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [selecting, setSelecting] = useState(false);
  const anchor = useRef<string | null>(null);
  // Bumped to reload the open record after a bulk action changed it.
  const [panelNonce, setPanelNonce] = useState(0);
  const [saveOpen, setSaveOpen] = useState(false);
  const saved = useApi<{ filters: SavedFilter[] }>('/saved-filters');
  const halfLives = useHalfLives();
  const debounced = useDebounced(text, 200);
  const input = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const toast = useToast();

  // Keep the box in sync when navigation changes q (palette, back button), but not when the box itself set it: the
  // text as typed stays (a space inside an unfinished "quoted value" isn't trimmed away: QC407-2).
  const ownQ = useRef<string | null>(null);
  useEffect(() => {
    if (ownQ.current !== null && ownQ.current === q) return void (ownQ.current = null);
    ownQ.current = null;
    setText(q);
  }, [q]);
  // Filters typed into the box (`tag:x`, `project:"Big Project"`, type, source, kind) become the Library's own, read as
  // apps' search reads them (search/filters.ts, QC001 B3): while typing only finished ones, on Enter all.
  const applyText = (s: string, all: boolean) => {
    const { rest, found } = splitFilters(s, all);
    if (found) {
      setText(rest);
      ownQ.current = rest.trim();
      navigate(withQuery(loc, { q: rest.trim() || null, ...found, r: null }), { replace: true });
    } else if (s.trim() !== q) {
      ownQ.current = s.trim();
      navigate(withQuery(loc, { q: s.trim() || null }), { replace: true });
    }
  };
  useEffect(() => applyText(debounced, false), [debounced]);

  const filters: Record<string, string> = {};
  for (const k of FILTER_KEYS) {
    const v = loc.query.get(k);
    if (v) filters[k] = v;
  }
  const params = { q: q || undefined, sort: sort || undefined, ...filters };
  const key = JSON.stringify(params);
  const path = `/records${qs({ ...params, limit: PAGE })}`;
  const res = useApi<SearchResult>(path);
  // A note saved elsewhere refreshes the list: the same search asked again, so what it found still answers it meanwhile.
  const firstRefresh = useRef(refreshKey);
  useEffect(() => {
    if (refreshKey !== firstRefresh.current) res.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);
  // Records, counts, pages, ticks and bulk actions come only from the answer to the search and filters shown (QC419-2):
  // the query keeps the last search's records while the next loads, and after it fails. An error shown is this one's.
  const { data, error } = answerTo(res, path);
  // Each query (search, filters, refresh) is a generation; a page that arrives for an older one is
  // dropped, so a slow "Show more" can't spill into a different result list.
  const generation = useRef(0);
  useEffect(() => {
    generation.current++;
    setMore([]);
    setMoreBusy(false);
  }, [key, refreshKey, data]);
  // A new search starts a new selection: ticks on records no longer listed would act unseen.
  useEffect(() => {
    setPicked(new Set());
    anchor.current = null;
  }, [key]);
  const items = useMemo<Hit[]>(() => {
    if (!data) return [];
    const seen = new Set(data.items.map((h) => h.id));
    return [...(data.items as Hit[]), ...more.filter((h) => !seen.has(h.id))];
  }, [data, more]);
  const loadMore = async () => {
    const gen = generation.current;
    setMoreBusy(true);
    try {
      const page = await api.get<SearchResult>(`/records${qs({ ...params, limit: PAGE, offset: items.length })}`);
      if (gen === generation.current) setMore((m) => [...m, ...(page.items as Hit[])]);
    } catch (e) {
      if (gen === generation.current) toast('err', `Couldn't load more: ${e instanceof ApiError ? e.message : String(e)}`);
    } finally {
      if (gen === generation.current) setMoreBusy(false);
    }
  };

  // Deep links: ?r=first opens the top result, ?select=all (or a number) ticks results once they load.
  useEffect(() => {
    if (!items.length) return;
    const pre = loc.query.get('select');
    if (selected !== 'first' && !pre) return;
    if (pre) setPicked(new Set(items.slice(0, pre === 'all' ? items.length : Number(pre) || 0).map((h) => h.id)));
    navigate(withQuery(loc, { r: selected === 'first' ? items[0]!.id : selected, select: null }), { replace: true });
  }, [items]);
  const openId = selected && selected !== 'first' ? selected : null;

  const pick = (id: string, range: boolean) => {
    setPicked((prev) => {
      const next = new Set(prev);
      const from = range && anchor.current ? items.findIndex((h) => h.id === anchor.current) : -1;
      const to = items.findIndex((h) => h.id === id);
      if (from >= 0 && to >= 0) {
        // A range takes the state of where it started, as in a mail client.
        const on = prev.has(anchor.current!);
        for (const h of items.slice(Math.min(from, to), Math.max(from, to) + 1)) {
          if (on) next.add(h.id);
          else next.delete(h.id);
        }
      } else if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    anchor.current = id;
  };
  const clearPicked = () => {
    if (bulkInProgress()) return; // the selection stays until a running bulk action has finished
    setPicked(new Set());
    setSelecting(false);
    anchor.current = null;
  };
  const showChecks = selecting || picked.size > 0;
  const allShown = items.length > 0 && items.every((h) => picked.has(h.id));

  useHotkey((e) => e.key === '/' && !isTyping(e), (e) => {
    e.preventDefault();
    input.current?.focus();
  });
  // Esc clears a selection first, then closes the record.
  useHotkey(
    (e) => e.key === 'Escape' && (showChecks || !!openId) && !document.querySelector('dialog[open], .bulk-pop'),
    () => {
      if (showChecks) clearPicked();
      else navigate(withQuery(loc, { r: null }), { replace: true });
    },
  );
  // x ticks the open record, as in a mail client.
  useHotkey((e) => e.key === 'x' && !e.ctrlKey && !e.metaKey && !isTyping(e) && !!openId && !document.querySelector('dialog[open]'), () => openId && pick(openId, false));
  useHotkey(
    (e) => (e.key === 'j' || e.key === 'k' || e.key === 'ArrowDown' || e.key === 'ArrowUp') && !isTyping(e) && !document.querySelector('dialog[open], .bulk-pop'),
    (e) => {
      if (!items.length) return;
      e.preventDefault();
      const i = items.findIndex((h) => h.id === openId);
      const down = e.key === 'j' || e.key === 'ArrowDown';
      const next = items[Math.max(0, Math.min(items.length - 1, i < 0 ? 0 : i + (down ? 1 : -1)))]!;
      navigate(withQuery(loc, { r: next.id }), { replace: true });
      listRef.current?.querySelector(`[data-id="${next.id}"]`)?.scrollIntoView({ block: 'nearest' });
    },
  );

  const toggle = (k: string, v: string) => navigate(withQuery(loc, { [k]: filters[k] === v ? null : v, r: null }), { replace: true });
  const active = Object.entries(filters);

  // What a saved search holds: the words and every filter (a device too).
  const savable = Object.fromEntries(Object.entries(params).filter((e): e is [string, string] => !!e[1] && (SAVED_KEYS as readonly string[]).includes(e[0])));
  const currentKey = paramsKey(savable);
  const savedFilters = saved.data?.filters ?? [];
  const isSaved = savedFilters.some((f) => paramsKey(f.params) === currentKey);
  const applySaved = (f: SavedFilter) => {
    const reset = Object.fromEntries(SAVED_KEYS.map((k) => [k, null]));
    navigate(withQuery(loc, { ...reset, ...f.params, r: null }), { replace: true });
  };

  const pickedIds = items.filter((h) => picked.has(h.id)).map((h) => h.id);
  const afterBulk = (action: string) => {
    // The open record reloads to show the change, or closes if it was just deleted.
    if (openId && picked.has(openId)) {
      if (action === 'delete') navigate(withQuery(loc, { r: null }), { replace: true });
      else setPanelNonce((n) => n + 1);
    }
    clearPicked();
    res.reload();
  };

  return (
    <div className={openId ? 'library with-panel' : 'library'}>
      <SquareHeading>Library</SquareHeading> {/* TensorSquare fork (docs/fork-ledger.md) */}
      <aside className="facets" aria-label="Filters">
        <SavedSearchList filters={savedFilters} current={currentKey} onApply={applySaved} onDeleted={saved.reload} />
        <AsOfFilter value={filters.as_of} onChange={(v) => navigate(withQuery(loc, { as_of: v, r: null }), { replace: true })} />
        <FacetGroup title="Kind" facets={data?.facets.kind} k="kind" current={filters.kind} onToggle={toggle} />
        <FacetGroup title="Review" facets={data?.facets.review} k="review" current={filters.review} onToggle={toggle} />
        <FacetGroup title="Project" facets={data?.facets.project} k="project" current={filters.project} onToggle={toggle} />
        <FacetGroup title="Type" facets={data?.facets.type} k="type" current={filters.type} onToggle={toggle} />
        <FacetGroup title="Source" facets={data?.facets.source} k="source" current={filters.source} onToggle={toggle} />
        <FacetGroup title="Tags" facets={data?.facets.tag} k="tag" current={filters.tag} onToggle={toggle} limit={12} />
        <div className="facet">
          <div className="facet-title">Show</div>
          {[
            ['lifecycle', 'archived', 'Archived only'],
            ['lifecycle', 'all', 'Include archived'],
            ['stale', '1', 'Stale summaries'],
            ['pinned', '1', 'Pinned'],
            ['fixtures', 'exclude', 'Hide fixtures'],
          ].map(([k, v, label]) => (
            <button key={`${k}${v}`} type="button" className={filters[k!] === v ? 'facet-item on' : 'facet-item'} aria-pressed={filters[k!] === v} onClick={() => toggle(k!, v!)}>
              <span className="facet-check">{filters[k!] === v ? <Icon name="check" size={12} /> : null}</span>
              <span className="grow">{label}</span>
            </button>
          ))}
        </div>
      </aside>

      <section className="results" aria-label="Records">
        <div className="results-head">
          <div className="searchbox">
            <Icon name="search" />
            <input
              ref={input}
              type="search"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') applyText(text, true);
              }}
              placeholder="Search words, “exact phrases”, prefix*, -exclude, tag:name"
              aria-label="Search records"
            />
            {text ? (
              <button type="button" className="icon-btn" aria-label="Clear search" onClick={() => setText('')}>
                <Icon name="x" size={14} />
              </button>
            ) : (
              <Kbd>/</Kbd>
            )}
          </div>
          <select aria-label="Sort" value={sort} onChange={(e) => navigate(withQuery(loc, { sort: e.target.value || null }), { replace: true })}>
            <option value="">{q ? 'Best match' : 'Newest'}</option>
            {q ? <option value="newest">Newest</option> : null}
            <option value="oldest">Oldest</option>
            <option value="updated">Recently changed</option>
          </select>
          {openId ? null : (
            <Button variant="primary" icon="plus" onClick={onNewNote}>
              New note
            </Button>
          )}
        </div>
        <div className="results-sub">
          {showChecks && items.length ? (
            <button
              type="button"
              role="checkbox"
              aria-checked={allShown ? true : picked.size ? 'mixed' : false}
              className={`check-box${allShown ? ' on' : picked.size ? ' mixed' : ''}`}
              aria-label={allShown ? 'Clear selection' : `Select all ${items.length} shown`}
              title={allShown ? 'Clear selection' : `Select all ${items.length} shown`}
              onClick={() => (allShown ? setPicked(new Set()) : setPicked(new Set(items.map((h) => h.id))))}
            >
              {allShown ? <Icon name="check" size={11} /> : picked.size ? <span className="check-dash" /> : null}
            </button>
          ) : null}
          <span className="muted">{data ? `${plural(data.total, 'record')}${q ? ' matched' : ''}` : res.loading ? 'Searching…' : ''}</span>
          {active.map(([k, v]) => (
            <button key={k} type="button" className={k === 'as_of' ? 'chip chip-asof' : 'chip'} onClick={() => navigate(withQuery(loc, { [k]: null }), { replace: true })} aria-label={`Remove filter ${chipText(k, v)}`}>
              {k === 'as_of' ? <Icon name="history" size={12} /> : null}
              {chipText(k, v)}
              <Icon name="x" size={12} />
            </button>
          ))}
          {active.length ? (
            <button type="button" className="link-btn" onClick={() => navigate(withQuery(loc, Object.fromEntries(FILTER_KEYS.map((k) => [k, null]))), { replace: true })}>
              Clear filters
            </button>
          ) : null}
          <span className="results-tools">
            {Object.keys(savable).some((k) => k !== 'sort') && !isSaved ? (
              <Button size="sm" variant="ghost" icon="plus" onClick={() => setSaveOpen(true)}>
                Save search
              </Button>
            ) : null}
            {isSaved ? (
              <span className="saved-note">
                <Icon name="check" size={13} /> Saved
              </span>
            ) : null}
            {items.length ? (
              <Button size="sm" variant="ghost" icon={showChecks ? 'x' : 'check'} aria-pressed={showChecks} onClick={() => (showChecks ? clearPicked() : setSelecting(true))}>
                {showChecks ? 'Done' : 'Select'}
              </Button>
            ) : null}
          </span>
        </div>
        {showChecks && !picked.size && items.length ? (
          <p className="select-hint">
            Tick records to act on them together. <Kbd>Shift</Kbd> + click selects a range, <Kbd>Esc</Kbd> clears.
          </p>
        ) : null}

        {error ? <ErrorBox error={error} onRetry={res.reload} /> : null}
        {!data && !error ? (
          <div className="result-skeleton">
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} lines={2} />
            ))}
          </div>
        ) : null}
        {data && data.items.length === 0 ? (
          q || active.length ? (
            <Empty icon="search" title="Nothing matches">
              {filters.as_of ? (
                <>Nothing matching existed by {dateOnly(filters.as_of)}. Try a later date or clear it.</>
              ) : (
                <>
                  Try fewer words, a prefix like <code>launch*</code>, or clear the filters. Archived records are hidden unless you include them.
                </>
              )}
            </Empty>
          ) : (
            <Empty icon="library" title="The library is empty" action={<Button variant="primary" icon="plus" onClick={onNewNote}>Write the first note</Button>}>
              Records arrive from collectors, ChatGPT results and your own notes. For test data, run <code>tensorbank fixtures:seed</code> on the server.
            </Empty>
          )
        ) : null}
        {data && items.length > 0 ? (
          <ul className={res.loading ? 'result-list loading' : 'result-list'} ref={listRef}>
            {items.map((h) => (
              <ResultRow
                key={h.id}
                h={h}
                selected={h.id === openId}
                checked={picked.has(h.id)}
                showCheck={showChecks}
                halfLives={halfLives}
                onPick={(range) => pick(h.id, range)}
                onOpen={() => navigate(withQuery(loc, { r: h.id }), { replace: !!openId })}
              />
            ))}
          </ul>
        ) : null}
        {data && items.length < data.total ? (
          <div className="load-more">
            <Button variant="ghost" busy={moreBusy} onClick={() => void loadMore()}>
              Show more ({(data.total - items.length).toLocaleString()} left)
            </Button>
          </div>
        ) : null}
        {pickedIds.length ? (
          <BulkBar
            ids={pickedIds}
            revisions={Object.fromEntries(items.filter((h) => picked.has(h.id)).map((h) => [h.id, h.current_revision_id]))}
            archived={items.filter((h) => picked.has(h.id) && h.lifecycle_state === 'archived').length}
            shown={items.length}
            allShown={allShown}
            tags={data?.facets.tag}
            projects={data?.facets.project}
            onSelectAll={() => setPicked(new Set(items.map((h) => h.id)))}
            onClear={clearPicked}
            onDone={afterBulk}
          />
        ) : null}
      </section>

      {openId ? (
        <RecordPanel key={`${openId}:${panelNonce}`} id={openId} onClose={() => navigate(withQuery(loc, { r: null }), { replace: true })} onChanged={res.reload} />
      ) : null}
      <SaveSearchDialog open={saveOpen} params={savable} suggestion={suggestName(savable)} onClose={() => setSaveOpen(false)} onSaved={saved.reload} />
    </div>
  );
}

/** Derived results and memories saved by apps are both AI-written. */
function showsAi(h: SearchHit): boolean {
  return h.kind === 'derived' || h.origin_kind === 'ai' || h.origin_kind === 'agent';
}

function ResultRow({
  h,
  selected,
  checked,
  showCheck,
  halfLives,
  onPick,
  onOpen,
}: {
  h: Hit;
  selected: boolean;
  checked: boolean;
  showCheck: boolean;
  halfLives: HalfLives;
  onPick: (range: boolean) => void;
  onOpen: () => void;
}) {
  const fresh = hitFreshness(h);
  // Shift or Ctrl/Cmd on a row ticks it instead of opening it.
  const click = (e: MouseEvent) => {
    if (e.shiftKey || e.metaKey || e.ctrlKey) {
      e.preventDefault();
      onPick(e.shiftKey);
    } else onOpen();
  };
  return (
    <li data-id={h.id} className={`result-row${checked ? ' checked' : ''}${showCheck ? ' selecting' : ''}`}>
      <button
        type="button"
        role="checkbox"
        aria-checked={checked}
        aria-label={`Select ${h.title}`}
        className={checked ? 'check-box result-check on' : 'check-box result-check'}
        onMouseDown={(e) => e.shiftKey && e.preventDefault()}
        onClick={(e) => onPick(e.shiftKey)}
      >
        {checked ? <Icon name="check" size={11} /> : null}
      </button>
      <button type="button" className={selected ? 'result selected' : 'result'} onMouseDown={(e) => e.shiftKey && e.preventDefault()} onClick={click} aria-current={selected || undefined}>
        <div className="result-top">
          <Icon name={showsAi(h) ? 'sparkles' : 'file'} size={14} className={`result-kind ${showsAi(h) ? 'violet' : 'muted'}`} />
          <span className="result-title">{h.title_hl ? <Hl text={h.title_hl} /> : h.title}</span>
          {fresh ? <FreshnessMeter f={fresh} title={freshnessTip(fresh, halfLives, h.valid_until)} /> : null}
          <span className="result-time">
            <Time value={h.source_created_at ?? h.created_at} />
          </span>
        </div>
        {h.snippet ? (
          <div className="result-snippet">
            <Hl text={h.snippet} />
          </div>
        ) : null}
        <div className="result-meta">
          {h.project ? <span className="meta-pill">{h.project}</span> : null}
          <span className="meta-pill">{h.type}</span>
          <OriginBadge origin={h.origin_kind} />
          {showsReview(h) ? <ReviewBadge state={h.review_state} /> : null}
          {h.stale ? <Badge tone="warn" icon="clock">stale</Badge> : null}
          {h.pinned ? <Badge tone="accent" icon="pin">pinned</Badge> : null}
          {h.lifecycle_state !== 'active' ? <Badge tone="neutral">{h.lifecycle_state}</Badge> : null}
          {h.is_fixture ? <FixtureBadge /> : null}
          {h.matched.length ? (
            <span className="matched" title={h.similarity !== null ? `Similarity ${h.similarity.toFixed(2)}` : undefined}>
              matched {h.matched.map((m) => (m === 'meaning' ? 'by meaning' : m)).join(', ')}
            </span>
          ) : null}
        </div>
      </button>
    </li>
  );
}

/** The Library as it stood on a past date (as_of): what existed then, superseded records included. */
function AsOfFilter({ value, onChange }: { value: string | undefined; onChange: (v: string | null) => void }) {
  // Edited locally: a date being typed passes through empty and odd values (year 0002) that shouldn't search.
  const [draft, setDraft] = useState(value ?? '');
  useEffect(() => setDraft(value ?? ''), [value]);
  return (
    <div className="facet">
      <div className="facet-title asof-title">
        As of
        <span className="info-tip" title={AS_OF_TIP} aria-label={AS_OF_TIP} role="img">
          <Icon name="info" size={12} />
        </span>
      </div>
      <div className={value ? 'asof on' : 'asof'}>
        <Icon name="history" size={14} />
        <input
          type="date"
          value={draft}
          max={todayIso()}
          aria-label="As of date"
          title={AS_OF_TIP}
          onChange={(e) => {
            const v = e.target.value;
            setDraft(v);
            if (/^(19|20)\d{2}-\d{2}-\d{2}$/.test(v) && v !== value) onChange(v);
          }}
          onBlur={() => {
            if (!draft && value) onChange(null);
          }}
        />
        {value ? (
          <button type="button" className="icon-btn asof-clear" aria-label="Clear the as-of date" title="Back to now" onClick={() => onChange(null)}>
            <Icon name="x" size={13} />
          </button>
        ) : null}
      </div>
      <p className="asof-note">{value ? 'Showing what was known then. Freshness is reckoned from that day.' : 'See the library as it stood on a past date.'}</p>
    </div>
  );
}

function FacetGroup({ title, facets, k, current, onToggle, limit = 8 }: { title: string; facets: Facet[] | undefined; k: string; current: string | undefined; onToggle: (k: string, v: string) => void; limit?: number }) {
  const [more, setMore] = useState(false);
  // Tags: the list holds the 50 commonest, so any tag can also be found by name (QC001 B3).
  const [find, setFind] = useState('');
  const findQ = useDebounced(find.trim(), 200);
  const found = useApi<{ tags: Facet[] }>(k === 'tag' && findQ ? `/tags${qs({ q: findQ })}` : null);
  if (!facets || facets.length === 0) return null;
  const finding = k === 'tag' && !!find.trim();
  const list = finding ? (found.data?.tags ?? []) : facets;
  const shown = more || finding ? list : list.slice(0, limit);
  return (
    <div className="facet">
      <div className="facet-title">{title}</div>
      {k === 'tag' && (facets.length > limit || find) ? (
        <input type="search" className="facet-find" value={find} onChange={(e) => setFind(e.target.value)} placeholder="Find a tag…" aria-label="Find a tag" />
      ) : null}
      {finding && found.data && !found.data.tags.length ? <div className="muted small">No tag matches.</div> : null}
      {shown.map((f) => (
        <button key={f.value} type="button" className={current === f.value ? 'facet-item on' : 'facet-item'} aria-pressed={current === f.value} onClick={() => onToggle(k, f.value)}>
          <span className="facet-check">{current === f.value ? <Icon name="check" size={12} /> : null}</span>
          <span className="grow ellipsis">{k === 'tag' ? `#${f.value}` : k === 'kind' || k === 'review' ? titleCase(f.value) : f.value}</span>
          <span className="facet-count">{f.count}</span>
        </button>
      ))}
      {!finding && facets.length > limit ? (
        <button type="button" className="link-btn small" onClick={() => setMore(!more)}>
          {more ? 'Fewer' : `${facets.length - limit} more`}
        </button>
      ) : null}
    </div>
  );
}
