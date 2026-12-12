import { useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { Badge, Button, Dialog, ErrorBox, Skeleton, Time, useToast } from '../components/ui';
import { plural } from '../format';
import { useApi } from '../hooks';
import { Link } from '../router';

interface Handoff {
  id: string;
  from: string;
  to: string | null;
  goal: string;
  questions: string[];
  project: string | null;
  records: number;
  status: 'open' | 'taken' | 'closed';
  created_at: string;
  taken_at: string | null;
  closed_at: string | null;
}

interface Pack {
  from: string;
  goal: string;
  questions: string[];
  pinned: { record_id: string; title: string; type: string; review_state: string; changed_since: boolean; truncated: boolean }[];
  withheld: number;
  over_budget: number;
  /** The connection a ChatGPT dot was read through (its limits apply too), or null. */
  through: { id: string; name: string } | null;
  supporting: { record_id: string; title: string; type: string; review_state: string }[];
}

const TONE = { open: 'info', taken: 'accent', closed: 'neutral' } as const;

/** Operations → Handoffs: work handed between the owner's connections and bots, and handing work to one. */
export function Handoffs() {
  // Outstanding work first (open or taken); closed ones on request (QC388-10).
  const [all, setAll] = useState(false);
  const q = useApi<{ handoffs: Handoff[]; next_before: string | null }>(all ? '/handoffs' : '/handoffs?open=1');
  const who = useApi<{ connections: { id: string; name: string; status: string }[] }>('/access?days=7');
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const [to, setTo] = useState('');
  const [goal, setGoal] = useState('');
  const [records, setRecords] = useState('');
  const [questions, setQuestions] = useState('');
  const [busy, setBusy] = useState('');
  const [preview, setPreview] = useState<Handoff | null>(null);
  // Further pages (QC389-4), by the cursor of the last one; a new list (the filter, a reload) starts again, and a page
  // that arrives for an older list is dropped.
  const [more, setMore] = useState<Handoff[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [moreBusy, setMoreBusy] = useState(false);
  const generation = useRef(0);
  useEffect(() => {
    generation.current++;
    setMore([]);
    setNext(q.data?.next_before ?? null);
    setMoreBusy(false);
  }, [q.data]);
  const rows = useMemo(() => {
    const first = q.data?.handoffs ?? [];
    const seen = new Set(first.map((h) => h.id));
    return [...first, ...more.filter((h) => !seen.has(h.id))];
  }, [q.data, more]);
  const loadMore = async () => {
    if (!next) return;
    const gen = generation.current;
    setMoreBusy(true);
    try {
      const page = await api.get<{ handoffs: Handoff[]; next_before: string | null }>(`/handoffs?${all ? '' : 'open=1&'}before=${encodeURIComponent(next)}`);
      if (gen === generation.current) {
        setMore((m) => [...m, ...page.handoffs]);
        setNext(page.next_before);
      }
    } catch (e) {
      if (gen === generation.current) toast('err', `Couldn't load more: ${e instanceof ApiError ? e.message : String(e)}`);
    } finally {
      if (gen === generation.current) setMoreBusy(false);
    }
  };
  const add = async () => {
    setBusy('add');
    try {
      await api.post('/handoffs', {
        to,
        goal: goal.trim(),
        record_ids: records.split(/[\s,]+/).filter(Boolean),
        questions: questions.split('\n').map((x) => x.trim()).filter(Boolean),
      });
      toast('ok', `Handed to ${to}`);
      setAdding(false);
      setGoal('');
      setRecords('');
      setQuestions('');
      q.reload();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };
  const close = async (h: Handoff) => {
    setBusy(h.id);
    try {
      await api.post(`/handoffs/${h.id}/close`, {});
      q.reload();
    } catch (e) {
      toast('err', e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy('');
    }
  };
  return (
    <div className="grid-2">
      <section className="card span-2">
        <div className="card-head">
          <h2>Handoffs</h2>
          <label className="row-gap small">
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
            closed ones too
          </label>
          <Button size="sm" icon="send" onClick={() => setAdding(true)}>
            Hand work to an agent
          </Button>
        </div>
        <p className="muted small">
          Work handed from one agent (or you) to another: the goal, open questions and the records it rests on. The receiver reads it with its own access: a record it may not read is
          left out (only the count is said), and supporting records come from what it may read. An agent hands work over with tensorbank_handoff and reads it with
          tensorbank_handoffs; one subscribed to handoff.ready is woken.
        </p>
        {adding ? (
          <div className="form-grid">
            <label className="small">
              <span className="muted">To</span>
              <select value={to} onChange={(e) => setTo(e.target.value)}>
                <option value="">Choose…</option>
                {(who.data?.connections ?? [])
                  .filter((c) => c.status === 'active')
                  .map((c) => (
                    <option key={c.id} value={c.name}>
                      {c.name}
                    </option>
                  ))}
              </select>
            </label>
            <label className="small span-all">
              <span className="muted">Goal</span>
              <textarea rows={3} maxLength={1000} value={goal} onChange={(e) => setGoal(e.target.value)} />
            </label>
            <label className="small span-all">
              <span className="muted">Records it rests on (ids, separated by spaces or commas)</span>
              <input value={records} onChange={(e) => setRecords(e.target.value)} placeholder="rec_…" />
            </label>
            <label className="small span-all">
              <span className="muted">Open questions (one a line)</span>
              <textarea rows={3} value={questions} onChange={(e) => setQuestions(e.target.value)} />
            </label>
            <div className="row-gap span-all">
              <Button size="sm" variant="primary" disabled={!to || !goal.trim()} busy={busy === 'add'} onClick={() => void add()}>
                Hand over
              </Button>
              <Button size="sm" onClick={() => setAdding(false)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : null}
        {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
        {!q.data && q.loading ? <Skeleton lines={3} /> : null}
        {q.data && !rows.length ? <p className="muted small">No handoffs yet.</p> : null}
        {rows.length ? (
          <table className="table small">
            <thead>
              <tr>
                <th>When</th>
                <th>From → to</th>
                <th>Goal</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((h) => (
                <tr key={h.id}>
                  <td>
                    <Time value={h.created_at} />
                  </td>
                  <td>
                    {h.from} → {h.to ?? 'a removed connection'}
                  </td>
                  <td>
                    {h.goal}
                    <div className="muted">
                      {plural(h.records, 'record')}
                      {h.questions.length ? ` · ${plural(h.questions.length, 'open question')}` : ''}
                      {h.project ? ` · ${h.project}` : ''}
                    </div>
                  </td>
                  <td>
                    <Badge tone={TONE[h.status]}>{h.status}</Badge>
                  </td>
                  <td className="row-gap">
                    <Button size="sm" variant="ghost" onClick={() => setPreview(h)}>
                      As {h.to ?? 'it'} sees it
                    </Button>
                    {h.status !== 'closed' ? (
                      <Button size="sm" variant="ghost" icon="x" busy={busy === h.id} onClick={() => void close(h)}>
                        Close
                      </Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
        {next ? (
          <Button size="sm" variant="ghost" busy={moreBusy} onClick={() => void loadMore()}>
            Show more
          </Button>
        ) : null}
      </section>
      {preview ? <PackPreview h={preview} onClose={() => setPreview(null)} /> : null}
    </div>
  );
}

function PackPreview({ h, onClose }: { h: Handoff; onClose: () => void }) {
  const q = useApi<Pack>(`/handoffs/${h.id}/preview`);
  return (
    <Dialog open wide onClose={onClose} title={`The handoff as ${h.to ?? 'its receiver'} gets it`}>
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : null}
      {!q.data && q.loading ? <Skeleton lines={4} /> : null}
      {q.data ? (
        <div className="small">
          <p>
            <strong>Goal:</strong> {q.data.goal}
          </p>
          {q.data.questions.length ? (
            <ul>
              {q.data.questions.map((x, i) => (
                <li key={i}>{x}</li>
              ))}
            </ul>
          ) : null}
          <h3 className="section-label">Records handed over</h3>
          <ul className="plain-list">
            {q.data.pinned.map((p) => (
              <li key={p.record_id}>
                <Link to={`/library?r=${encodeURIComponent(p.record_id)}`}>{p.title}</Link> <span className="muted">{p.type}</span> {p.changed_since ? <Badge tone="warn">changed since</Badge> : null}
              </li>
            ))}
          </ul>
          {q.data.withheld ? <p className="warn-text">{plural(q.data.withheld, 'named record')} left out: it may not read them.</p> : null}
          {q.data.over_budget ? <p className="muted">{plural(q.data.over_budget, 'more named record')} didn’t fit its size budget.</p> : null}
          {q.data.through ? <p className="muted">Read through {q.data.through.name}, whose limits apply too.</p> : null}
          <h3 className="section-label">Supporting records</h3>
          <ul className="plain-list">
            {q.data.supporting.map((s) => (
              <li key={s.record_id}>
                <Link to={`/library?r=${encodeURIComponent(s.record_id)}`}>{s.title}</Link> <span className="muted">{s.type}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </Dialog>
  );
}
