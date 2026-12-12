import { useState } from 'react';
import { api, ApiError } from '../api';
import { OpenRouterCard } from '../components/OpenRouterCard';
import { TriggersCard } from '../components/TriggersCard';
import { SQUARE, SquareTriggersNote } from '../square/square'; // TensorSquare fork (docs/fork-ledger.md)
import { Badge, Button, ErrorBox, Skeleton, Time, useToast } from '../components/ui';
import { plural } from '../format';
import { useApi } from '../hooks';

interface Route {
  task: string;
  workers: string[];
  fallback_minutes: number;
}

interface Task {
  task: string;
  title: string;
  pending: number;
  oldest: string | null;
  route: Route;
  /** The connections that may be given this work at all. */
  eligible: string[];
}

interface Worker {
  id: string;
  name: string;
  kind: string;
  done_week: number;
  last_at: string | null;
}

/** Operations → Workers: the triggers that wake workers (what people come here to add), then which connection does each
 * kind of AI work, in what order. */
export function Workers() {
  const q = useApi<{ tasks: Task[]; workers: Worker[] }>('/workers');
  const d = q.data;
  return (
    <div className="grid-2">
      {d ? (SQUARE ? <SquareTriggersNote /> : <TriggersCard workers={d.workers} />) : null} {/* TensorSquare fork (docs/fork-ledger.md) */}
      <section className="card span-2">
        <div className="card-head">
          <h2>Who does the work</h2>
        </div>
        <p className="muted small">
          For each kind of work, the workers that do it, first choice first. A new item is the first worker's; if it is still waiting after the fallback time, the next worker
          may take it too, and so on. With no workers chosen, any of your connections can do it (as before). Bots never do AI work.
        </p>
        {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
        {!d && q.loading ? <Skeleton lines={6} /> : null}
        {d ? (
          <ul className="plain-list workers-list">
            {d.tasks.map((t) => (
              <TaskRoute key={t.task} task={t} workers={d.workers} onSaved={q.reload} />
            ))}
          </ul>
        ) : null}
      </section>
      <OpenRouterCard onChanged={q.reload} />
      {d ? (
        <section className="card span-2">
          <div className="card-head">
            <h2>Connected workers</h2>
          </div>
          <ul className="plain-list">
            {d.workers.map((w) => (
              <li key={w.id} className="row-gap small">
                <strong className="grow">{w.name}</strong>
                <Badge tone="neutral">{w.kind === 'chatgpt' ? 'ChatGPT' : 'assistant'}</Badge>
                <span className="muted">
                  {plural(w.done_week, 'result')} this week
                  {w.last_at ? (
                    <>
                      {' '}
                      · last <Time value={w.last_at} />
                    </>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function TaskRoute({ task, workers, onSaved }: { task: Task; workers: Worker[]; onSaved: () => void }) {
  const toast = useToast();
  const [list, setList] = useState<string[]>(task.route.workers);
  const [fallback, setFallback] = useState(String(task.route.fallback_minutes));
  const [busy, setBusy] = useState(false);
  const name = (id: string) => workers.find((w) => w.id === id)?.name ?? 'a removed connection';
  const changed = JSON.stringify(list) !== JSON.stringify(task.route.workers) || Number(fallback) !== task.route.fallback_minutes;
  const move = (i: number, by: number) => setList((l) => {
    const n = [...l];
    const [x] = n.splice(i, 1);
    n.splice(i + by, 0, x!);
    return n;
  });
  const save = async () => {
    setBusy(true);
    try {
      await api.put(`/workers/${encodeURIComponent(task.task)}`, { workers: list, fallback_minutes: Number(fallback) });
      toast('ok', 'Saved');
      onSaved();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const unused = workers.filter((w) => !list.includes(w.id) && task.eligible.includes(w.id));
  return (
    <li className="worker-route">
      <div className="row-gap">
        <strong className="grow">
          {task.title} <code className="muted small">{task.task}</code>
        </strong>
        {task.pending ? (
          <span className="muted small">
            {plural(task.pending, 'item')} waiting{task.oldest ? <>, oldest <Time value={task.oldest} /></> : null}
          </span>
        ) : null}
      </div>
      <div className="row-gap route-chips">
        {list.length === 0 ? <span className="muted small">Any connection</span> : null}
        {list.map((id, i) => (
          <span key={id} className="chip">
            {i + 1}. {name(id)}
            {i > 0 ? (
              <button type="button" className="link-btn small" aria-label={`Move ${name(id)} earlier`} onClick={() => move(i, -1)}>
                ↑
              </button>
            ) : null}
            {i < list.length - 1 ? (
              <button type="button" className="link-btn small" aria-label={`Move ${name(id)} later`} onClick={() => move(i, 1)}>
                ↓
              </button>
            ) : null}
            <button type="button" className="link-btn small" aria-label={`Remove ${name(id)}`} onClick={() => setList((l) => l.filter((x) => x !== id))}>
              ✕
            </button>
          </span>
        ))}
        {unused.length ? (
          <select aria-label="Add a worker" value="" onChange={(e) => e.target.value && setList((l) => [...l, e.target.value])}>
            <option value="">Add a worker…</option>
            {unused.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        ) : null}
        {list.length > 1 ? (
          <label className="row-gap small">
            next after
            <input type="number" min={1} max={10080} value={fallback} onChange={(e) => setFallback(e.target.value)} style={{ width: '5.5em' }} />
            minutes
          </label>
        ) : null}
        {changed ? (
          <Button size="sm" variant="primary" busy={busy} onClick={() => void save()}>
            Save
          </Button>
        ) : null}
      </div>
    </li>
  );
}
