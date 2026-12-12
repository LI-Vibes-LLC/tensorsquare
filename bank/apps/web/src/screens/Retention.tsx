import { useState } from 'react';
import { api, ApiError } from '../api';
import { Badge, Button, Empty, ErrorBox, Skeleton, Time, useToast } from '../components/ui';
import { plural } from '../format';
import { useApi } from '../hooks';
import { Link } from '../router';

type Field = 'tag' | 'source' | 'type' | 'project';
type Action = 'archive' | 'retire';

interface Rule {
  id: string;
  field: Field;
  value: string;
  days: number;
  action: Action;
  created_at: string;
  due: number;
  applied: number;
}

interface Done {
  record_id: string;
  action: Action;
  at: string;
  title: string;
  type: string;
  project: string | null;
  field: Field;
  value: string;
  days: number;
}

const ACTION_TEXT: Record<Action, string> = {
  archive: 'archive (out of search and Today, still readable)',
  retire: 'retire (archived, and no app or bot can read it)',
};

/** Operations → Retention: rules that archive or retire old records, and undo for anything they did. */
export function Retention() {
  const q = useApi<{ rules: Rule[]; recent: Done[] }>('/retention');
  const toast = useToast();
  const [field, setField] = useState<Field>('tag');
  const [value, setValue] = useState('');
  const [days, setDays] = useState('90');
  const [action, setAction] = useState<Action>('archive');
  const [busy, setBusy] = useState<string | null>(null);
  // Whether it worked: a form is cleared only then (a refused save keeps what was typed).
  const act = async (key: string, fn: () => Promise<unknown>, done: string): Promise<boolean> => {
    setBusy(key);
    try {
      await fn();
      toast('ok', done);
      q.reload();
      return true;
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
      return false;
    } finally {
      setBusy(null);
    }
  };
  const d = q.data;
  return (
    <div className="grid-2">
      <section className="card span-2">
        <div className="card-head">
          <h2>Retention rules</h2>
          <Button size="sm" variant="ghost" icon="refresh" busy={busy === 'apply'} disabled={!d?.rules.length} onClick={() => void act('apply', () => api.post('/retention/apply', {}), 'Rules applied')}>
            Apply now
          </Button>
        </div>
        <p className="muted small">
          Every hour, records that match a rule and are older than its age (by when they were written) are archived or retired. Pinned records are never touched, nothing is deleted,
          and anything a rule did can be undone below.
        </p>
        <form
          className="row-gap retention-form"
          onSubmit={(e) => {
            e.preventDefault();
            void act('add', () => api.post('/retention/rules', { field, value: value.trim(), days: Number(days), action }), 'Rule added').then((ok) => ok && setValue(''));
          }}
        >
          <select value={field} onChange={(e) => setField(e.target.value as Field)} aria-label="Match on">
            <option value="tag">Tag</option>
            <option value="source">Source</option>
            <option value="type">Type</option>
            <option value="project">Project</option>
          </select>
          <input className="grow" value={value} onChange={(e) => setValue(e.target.value)} maxLength={100} placeholder="e.g. scratch" aria-label="Value" />
          <label className="row-gap small">
            older than
            <input type="number" min={1} max={3650} value={days} onChange={(e) => setDays(e.target.value)} aria-label="Days" style={{ width: '5.5em' }} />
            days
          </label>
          <select value={action} onChange={(e) => setAction(e.target.value as Action)} aria-label="Action">
            <option value="archive">Archive</option>
            <option value="retire">Retire</option>
          </select>
          <Button type="submit" icon="plus" busy={busy === 'add'} disabled={!value.trim() || !Number(days)}>
            Add rule
          </Button>
        </form>
        {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
        {!d && q.loading ? <Skeleton lines={3} /> : null}
        {d && !d.rules.length ? <p className="muted small">No rules yet.</p> : null}
        {d?.rules.length ? (
          <ul className="plain-list retention-rules">
            {d.rules.map((r) => (
              <li key={r.id} className="row-gap">
                <span className="grow">
                  Records with {r.field} <strong>{r.value}</strong> older than {plural(r.days, 'day')}: {ACTION_TEXT[r.action]}
                </span>
                {r.due ? <Badge tone="warn">{r.due} due</Badge> : null}
                <span className="muted small">{r.applied} so far</span>
                <Button size="sm" variant="ghost" icon="x" busy={busy === `rm:${r.id}`} onClick={() => void act(`rm:${r.id}`, () => api.del(`/retention/rules/${r.id}`), 'Rule removed')}>
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
      <section className="card span-2">
        <div className="card-head">
          <h2>What the rules did</h2>
        </div>
        {d && !d.recent.length ? (
          <Empty icon="archive" title="Nothing yet">
            Records a rule archives or retires are listed here, with a way to bring each back. A restored record is exempt from rules from then on.
          </Empty>
        ) : null}
        {d?.recent.length ? (
          <ul className="today-list">
            {d.recent.map((a) => (
              <li key={a.record_id} className="row-gap">
                <Link to={`/library?r=${encodeURIComponent(a.record_id)}`} className="today-item grow">
                  <span className="grow ellipsis">{a.title}</span>
                  <Badge tone={a.action === 'retire' ? 'warn' : 'neutral'}>{a.action === 'retire' ? 'retired' : 'archived'}</Badge>
                  <span className="muted small today-meta">
                    {a.field} {a.value} · <Time value={a.at} />
                  </span>
                </Link>
                <Button size="sm" variant="ghost" icon="undo" busy={busy === `undo:${a.record_id}`} onClick={() => void act(`undo:${a.record_id}`, () => api.post(`/retention/restore/${a.record_id}`, {}), 'Restored')}>
                  Restore
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    </div>
  );
}
