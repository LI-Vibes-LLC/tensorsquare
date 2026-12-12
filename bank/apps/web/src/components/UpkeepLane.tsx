import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { plural, shortDate } from '../format';
import { answerTo, useApi } from '../hooks';
import { Link } from '../router';
import { REFRESH_RESULT } from './DependentsPanel';
import { Badge, Button, Empty, ErrorBox, Skeleton, useToast } from './ui';

type Kind = 'conflict' | 'broken' | 'stale' | 'unanswered' | 'expired' | 'unreviewed';

interface UpkeepItem {
  kind: Kind;
  record_id: string | null;
  work_id: string | null;
  title: string;
  project: string | null;
  type: string | null;
  reason: string;
  since: string;
  dependents: { records: number; briefs: number; other: number };
  score: number;
  subjects?: { id: string; title: string }[];
}

interface UpkeepPage {
  items: UpkeepItem[];
  total: number;
  counts: Record<Kind, number>;
  truncated: boolean;
}

const KINDS: { id: Kind; label: string; tone: 'err' | 'warn' | 'info' | 'neutral' | 'violet' }[] = [
  { id: 'conflict', label: 'Contradictions', tone: 'err' },
  { id: 'broken', label: 'Broken links', tone: 'err' },
  { id: 'stale', label: 'Out of date', tone: 'warn' },
  { id: 'unanswered', label: 'Unanswered', tone: 'violet' },
  { id: 'expired', label: 'Expired', tone: 'warn' },
  { id: 'unreviewed', label: 'Unreviewed', tone: 'neutral' },
];
const LABEL = Object.fromEntries(KINDS.map((k) => [k.id, k])) as Record<Kind, (typeof KINDS)[number]>;

/** What a refresh did, said as it is (QC393-8): only a queued or scheduled one is "queued". */
const refreshSaid = (out: unknown): string => {
  const r = (out as { results?: { result: string }[] }).results?.[0]?.result ?? 'not_found';
  return r === 'queued' ? 'Refresh queued' : r === 'scheduled' ? 'Refresh scheduled' : `Nothing queued: ${REFRESH_RESULT[r] ?? r}`;
};

/**
 * Review → Maintenance (G, docs/upkeep.md): one list of what needs attention, the most built on first. Each item is
 * acted on where it lives: a contradiction in its lane, a record in the Library, a question in Ask; out-of-date ones
 * and unanswered questions can be refreshed or asked again from here.
 */
export function UpkeepLane({ onOpenLane }: { onOpenLane: (lane: 'conflicts') => void }) {
  const [kind, setKind] = useState<Kind | null>(null);
  const path = `/upkeep${kind ? `?kind=${kind}` : ''}`;
  const q = useApi<UpkeepPage>(path);
  // Listed, paged and acted on only from the answer to the filter shown (QC420-2, as Review's lanes: QC418-3): the query
  // keeps the last filter's items while the next loads, and after it fails. An error shown is the shown filter's own too.
  const { data, error } = answerTo(q, path);
  const toast = useToast();
  const [more, setMore] = useState<UpkeepItem[]>([]);
  const [busy, setBusy] = useState('');
  // Pages from "Show more" belong to one answer: a new answer, or another filter, drops them, and a page asked for
  // before then is not added when it arrives.
  const generation = useRef(0);
  // The page on its way, one at a time for an answer (QC421-1): asked again before it arrives, the same offset would be
  // added twice and the next skipped. Its own guard, not a row action's busy (which ends whenever that action does), and
  // let go only by the request that holds it, or by a new answer (whose pages start again from its own items; Show more
  // shows only with an answer, so another filter's is never held up by a page of the last).
  const paging = useRef<{ gen: number } | null>(null);
  const [pagingShown, setPagingShown] = useState(false);
  useEffect(() => {
    generation.current++;
    paging.current = null;
    setPagingShown(false);
    setMore([]);
  }, [data]);
  const choose = (k: Kind | null) => {
    if (k === kind) return;
    generation.current++;
    setMore([]);
    setKind(k);
  };
  const items = data ? [...data.items, ...more] : [];
  const loadMore = async () => {
    const gen = generation.current;
    if (paging.current?.gen === gen) return;
    const mine = { gen };
    paging.current = mine;
    setPagingShown(true);
    try {
      const page = await api.get<UpkeepPage>(`/upkeep?${kind ? `kind=${kind}&` : ''}offset=${items.length}`);
      if (gen === generation.current) setMore((m) => [...m, ...page.items]);
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      if (paging.current === mine) {
        paging.current = null;
        setPagingShown(false);
      }
    }
  };
  const act = async (key: string, run: () => Promise<unknown>, done: string | ((out: unknown) => string)) => {
    setBusy(key);
    try {
      const out = await run();
      toast('ok', typeof done === 'string' ? done : done(out));
      q.reload();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      // Only this action's own: another started since is still busy.
      setBusy((b) => (b === key ? '' : b));
    }
  };
  // The counts are of every kind whichever is chosen: the last answer's label the chips while the next loads.
  const counts = q.data?.counts;
  return (
    <div className="upkeep">
      <div className="chip-row">
        <button type="button" className={`chip${kind === null ? ' active' : ''}`} onClick={() => choose(null)}>
          All {counts ? Object.values(counts).reduce((a, n) => a + n, 0) : ''}
        </button>
        {KINDS.map((k) => (
          <button key={k.id} type="button" className={`chip${kind === k.id ? ' active' : ''}`} onClick={() => choose(k.id)}>
            {k.label} {counts ? counts[k.id] : ''}
          </button>
        ))}
      </div>
      {error ? <ErrorBox error={error} onRetry={q.reload} /> : null}
      {!data && !error ? <Skeleton lines={6} height={40} /> : null}
      {data && !items.length ? (
        <Empty icon="check" title="Nothing needs attention">
          Contradictions, out-of-date summaries, broken links, unanswered questions and expired records appear here.
        </Empty>
      ) : null}
      {items.length ? (
        <ul className="upkeep-list">
          {items.map((it) => {
            const key = it.record_id ?? it.work_id ?? it.title;
            const used = it.dependents.records + it.dependents.other;
            return (
              <li key={`${it.kind}:${key}`} className="upkeep-item">
                <div className="row-gap">
                  <Badge tone={LABEL[it.kind].tone}>{LABEL[it.kind].label}</Badge>
                  {it.record_id ? <Link to={`/library?r=${encodeURIComponent(it.record_id)}`}>{it.title}</Link> : <strong>{it.title}</strong>}
                  <span className="grow" />
                  {used ? (
                    <span className="muted small" title="What is built on it: records deriving from or citing it, and other uses (a bot’s index, open handoffs)">
                      used by {plural(used, 'thing')}
                      {it.dependents.briefs ? `, ${plural(it.dependents.briefs, 'brief')}` : ''}
                    </span>
                  ) : null}
                </div>
                <div className="muted small row-gap">
                  <span>{it.reason}</span>
                  {it.project ? <span>· {it.project}</span> : null}
                  <span>· since {shortDate(it.since)}</span>
                  {it.subjects?.length ? (
                    <span>
                      · names{' '}
                      {it.subjects.slice(0, 3).map((s, i) => (
                        <span key={s.id}>
                          {i ? ', ' : ''}
                          <Link to={`/library?r=${encodeURIComponent(s.id)}`}>{s.title}</Link>
                        </span>
                      ))}
                    </span>
                  ) : null}
                  <span className="grow" />
                  {it.kind === 'stale' && it.record_id ? (
                    <Button size="sm" variant="ghost" icon="refresh" busy={busy === key} onClick={() => void act(key, () => api.post(`/records/${it.record_id}/dependents/refresh`, { self: true }), refreshSaid)}>
                      Refresh
                    </Button>
                  ) : null}
                  {it.kind === 'unanswered' && it.work_id ? (
                    <Button size="sm" variant="ghost" icon="refresh" busy={busy === key} onClick={() => void act(key, () => api.post('/upkeep/ask-again', { work_id: it.work_id }), 'Asked again')}>
                      Ask again
                    </Button>
                  ) : null}
                  {it.kind === 'conflict' ? (
                    <button type="button" className="link-btn small" onClick={() => onOpenLane('conflicts')}>
                      Resolve in Contradictions
                    </button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
      {data?.truncated ? <p className="muted small">There are more than the queue ranks at once: deal with these first, and the rest come into the list.</p> : null}
      {data && items.length < data.total ? (
        <Button size="sm" variant="ghost" busy={pagingShown} onClick={() => void loadMore()}>
          Show more
        </Button>
      ) : null}
    </div>
  );
}
