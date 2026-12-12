import { useState } from 'react';
import { api } from '../api';
import { Icon } from '../components/Icon';
import { Badge, Button, useToast } from '../components/ui';
import { useApi } from '../hooks';
import { Link } from '../router';

// Today → Spot check: up to five AI results a day to judge (right confirms, wrong disputes, skip leaves it), so the
// yield report can say how often each kind of work is right (Operations → Yield).

interface SpotItem {
  id: string;
  revision_id: string | null;
  shown: string;
  title: string;
  type: string;
  task: string | null;
  by: string | null;
  created_at: string;
  excerpt: string;
  archived: boolean;
}

interface SpotData {
  items: SpotItem[];
  done_today: number;
}

export function SpotCheck() {
  const q = useApi<SpotData>('/review/spot-check');
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [data, setData] = useState<SpotData | null>(null);
  const d = data ?? q.data;
  if (!d || !d.items.length) return null;
  const judge = async (s: SpotItem, verdict: 'right' | 'wrong' | 'skip') => {
    setBusy(`${s.id}:${verdict}`);
    try {
      // For the text shown: changed since, it is refused and the list is fetched again.
      setData(await api.post<SpotData & { ok: true }>(`/review/spot-check/${encodeURIComponent(s.id)}`, { verdict, expected_revision_id: s.revision_id, shown: s.shown }));
      if (verdict === 'wrong') toast('ok', 'Marked disputed: what was built on it will be redone.');
    } catch (e) {
      toast('err', e instanceof Error ? e.message : String(e));
      setData(null);
      q.reload();
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="card">
      <div className="card-head">
        <h2>
          <Icon name="check" /> Spot check
        </h2>
        <span className="muted small">
          {d.items.length} left today{d.done_today ? `, ${d.done_today} done` : ''}
        </span>
      </div>
      <p className="muted small">
        Is this AI result right? Your answers show how reliable each kind of work is, in <Link to="/operations?tab=yield">Operations › Yield</Link>.
      </p>
      <ul className="plain-list">
        {d.items.map((s) => (
          <li key={s.id} className="spot-item">
            <div className="row-gap">
              <Link to={`/library?r=${encodeURIComponent(s.id)}`} className="grow ellipsis">
                {s.title}
              </Link>
              <Badge tone="neutral">{s.task ?? s.type}</Badge>
              {s.by ? <span className="muted small">{s.by}</span> : null}
            </div>
            <div className="small muted spot-excerpt">{s.excerpt}</div>
            {s.archived ? <p className="muted small">A commitments reading: kept archived on purpose, since the items it found are what is used. Judge the items.</p> : null}
            <div className="row-gap">
              <Button size="sm" icon="check" busy={busy === `${s.id}:right`} disabled={!!busy} onClick={() => void judge(s, 'right')}>
                Right
              </Button>
              <Button size="sm" variant="ghost" icon="alert" busy={busy === `${s.id}:wrong`} disabled={!!busy} onClick={() => void judge(s, 'wrong')}>
                Wrong
              </Button>
              <Button size="sm" variant="ghost" busy={busy === `${s.id}:skip`} disabled={!!busy} onClick={() => void judge(s, 'skip')}>
                Skip
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
