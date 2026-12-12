import { useState } from 'react';
import { api, ApiError } from '../api';
import { Icon } from '../components/Icon';
import { Badge, Button, Empty, ErrorBox, Skeleton, Time, useToast } from '../components/ui';
import { useApi } from '../hooks';
import { Link } from '../router';
import type { Watch } from '../types';

export function Watches() {
  const q = useApi<{ watches: Watch[] }>('/watches');
  const toast = useToast();
  const [question, setQuestion] = useState('');
  const [project, setProject] = useState('');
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
  const watches = q.data?.watches ?? [];
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Watching</h1>
          <p className="muted">
            Questions you keep an eye on. Every hour TensorBank looks for new and changed records that match each one; when something turns up, ChatGPT writes a short answer from it
            on its next run.
          </p>
        </div>
        <Button size="sm" variant="ghost" icon="refresh" busy={busy === 'check'} onClick={() => void act('check', () => api.post('/watches/check', {}), 'Looked again')}>
          Look now
        </Button>
      </header>
      <section className="card">
        <form
          className="row-gap watch-form"
          onSubmit={(e) => {
            e.preventDefault();
            void act('add', () => api.post('/watches', { question: question.trim(), project: project.trim() || null }), 'Watching').then((ok) => {
              if (!ok) return;
              setQuestion('');
              setProject('');
            });
          }}
        >
          <input className="grow" value={question} onChange={(e) => setQuestion(e.target.value)} maxLength={300} placeholder="e.g. Anything new about the Acme renewal?" aria-label="Question" />
          <input value={project} onChange={(e) => setProject(e.target.value)} maxLength={80} placeholder="Project (optional)" aria-label="Project" />
          <Button type="submit" icon="eye" busy={busy === 'add'} disabled={question.trim().length < 3}>
            Watch
          </Button>
        </form>
      </section>
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!q.data && q.loading ? <Skeleton lines={5} /> : null}
      {q.data && watches.length === 0 ? (
        <Empty icon="eye" title="Not watching anything yet">
          Add a question above. Only records added or changed from now on count; for what is already there, use Ask.
        </Empty>
      ) : null}
      {watches.map((w) => (
        <WatchCard key={w.id} w={w} busy={busy} onSeen={() => void act(`seen:${w.id}`, () => api.post(`/watches/${w.id}/seen`, { seqs: w.hits.map((h) => h.seq) }), 'Marked as seen')} onRemove={() => void act(`rm:${w.id}`, () => api.del(`/watches/${w.id}`), 'Stopped watching')} />
      ))}
    </div>
  );
}

export function WatchCard({ w, busy, onSeen, onRemove, compact }: { w: Watch; busy?: string | null; onSeen?: () => void; onRemove?: () => void; compact?: boolean }) {
  return (
    <section className="card watch-card">
      <div className="card-head">
        <h2>
          <Icon name="eye" /> {w.question}
          {w.project ? <Badge tone="info">{w.project}</Badge> : null}
          {w.unseen ? <Badge tone="accent">{w.unseen} new</Badge> : null}
        </h2>
        {!compact ? (
          <div className="row-gap">
            {w.unseen && onSeen ? (
              <Button size="sm" variant="ghost" icon="check" busy={busy === `seen:${w.id}`} onClick={onSeen}>
                Seen
              </Button>
            ) : null}
            {onRemove ? (
              <Button size="sm" variant="ghost" icon="x" busy={busy === `rm:${w.id}`} onClick={onRemove}>
                Stop
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {w.answer ? (
        <p className="small">
          Latest answer: <Link to={`/library?r=${encodeURIComponent(w.answer.id)}`}>{w.answer.title}</Link> · <Time value={w.answer.created_at} />
        </p>
      ) : w.pending_answer ? (
        <p className="muted small">An answer is queued for ChatGPT's next run.</p>
      ) : null}
      {w.hits.length ? (
        <ul className="today-list">
          {w.hits.map((h) => (
            <li key={h.record_id}>
              <Link to={`/library?r=${encodeURIComponent(h.record_id)}`} className="today-item">
                <span className="grow ellipsis">{h.title}</span>
                {!h.seen ? <Badge tone="accent">new</Badge> : null}
                <span className="muted small today-meta">
                  {h.project ?? h.type} · <Time value={h.found_at} />
                </span>
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small">Nothing has turned up yet. Last looked <Time value={w.checked_at} />.</p>
      )}
    </section>
  );
}
