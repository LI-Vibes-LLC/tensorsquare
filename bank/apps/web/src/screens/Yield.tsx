import { useState } from 'react';
import { Badge, Empty, ErrorBox, Skeleton, Time } from '../components/ui';
import { useApi } from '../hooks';

// What the AI work yields (Operations → Yield): per task and connection, the cheap screens, and recent runs.

interface TaskYield {
  task: string;
  queued: number;
  done: number;
  empty: number | null;
  judged: number;
  held: number;
  held_by: Record<string, number>;
  cancelled: number;
  cancelled_by: Record<string, number>;
  rejected: number;
  wait_hours: number | null;
  pending: number;
  spot: { right: number; wrong: number };
}

interface YieldReport {
  since: string;
  days: number;
  tasks: TaskYield[];
  connections: { principal_id: string; name: string; accepted: number; rejected: number; held: number; tasks: string[] }[];
  screens: { task: string; skipped: number; audited: number; audits_done: number; audits_found: number }[];
  runs: { principal_id: string; name: string; started_at: string; ended_at: string; accepted: number; rejected: number; held: number; tasks: string[]; notes: string[] }[];
  cancel_reasons: Record<string, string>;
}

const HOLD_LABELS: Record<string, string> = {
  too_long: 'too long',
  duplicate: 'covered already',
  status_unknown: 'status unknown',
  wrong_project: 'other project',
  unreadable: 'unreadable',
  other: 'other',
};

const pct = (n: number, of: number) => (of ? `${Math.round((100 * n) / of)}%` : '—');

function breakdown(by: Record<string, number>, label: (k: string) => string): string {
  return Object.entries(by)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${label(k)} ${n}`)
    .join(', ');
}

function hours(h: number | null): string {
  if (h === null) return '—';
  return h < 1 ? `${Math.round(h * 60)} min` : h < 48 ? `${h} h` : `${Math.round(h / 24)} d`;
}

export function Yield() {
  const [days, setDays] = useState(30);
  const q = useApi<YieldReport>(`/work/yield?days=${days}`);
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Skeleton lines={8} height={28} />;
  const d = q.data;
  return (
    <>
      <div className="row-gap">
        <p className="muted small grow">
          What the AI work did since <Time value={d.since} />: what found something, what was set aside or withdrawn and why, and how long it waited.
        </p>
        <div className="seg" role="group" aria-label="Period">
          {[7, 30, 90].map((n) => (
            <button key={n} type="button" className={days === n ? 'on' : undefined} aria-pressed={days === n} onClick={() => setDays(n)}>
              {n} days
            </button>
          ))}
        </div>
      </div>
      {!d.tasks.length ? (
        <Empty icon="queue" title="No AI work in this period">Work queued and done shows up here.</Empty>
      ) : (
        <section className="card">
          <h2>By task</h2>
          <table className="table">
            <thead>
              <tr>
                <th>Task</th>
                <th className="num">Queued</th>
                <th className="num">Done</th>
                <th className="num" title="Results that found nothing: a check with no contradictions, a reading with no commitments">Found nothing</th>
                <th className="num">Set aside</th>
                <th className="num">Withdrawn</th>
                <th className="num">Rejected</th>
                <th className="num" title="From queued to done, the middle one">Wait</th>
                <th className="num">Waiting now</th>
                <th className="num" title="Your spot checks: right / wrong">Spot checks</th>
              </tr>
            </thead>
            <tbody>
              {d.tasks.map((t) => (
                <tr key={t.task}>
                  <td>{t.task}</td>
                  <td className="num">{t.queued}</td>
                  <td className="num">{t.done}</td>
                  <td className="num" title={t.empty !== null && t.judged < t.done ? `${t.done - t.judged} older results not counted (their outcome isn't known)` : undefined}>
                    {t.empty === null ? '—' : `${t.empty} of ${t.judged} (${pct(t.empty, t.judged)})`}
                  </td>
                  <td className="num" title={breakdown(t.held_by, (k) => HOLD_LABELS[k] ?? k)}>
                    {t.held}
                  </td>
                  <td className="num" title={breakdown(t.cancelled_by, (k) => d.cancel_reasons[k] ?? k)}>
                    {t.cancelled}
                  </td>
                  <td className={t.rejected ? 'num warn' : 'num'}>{t.rejected}</td>
                  <td className="num">{hours(t.wait_hours)}</td>
                  <td className="num">{t.pending}</td>
                  <td className="num">{t.spot.right + t.spot.wrong ? `${t.spot.right} / ${t.spot.wrong}` : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small">Hover a number of set-aside or withdrawn items for the reasons.</p>
        </section>
      )}
      {d.connections.length ? (
        <section className="card">
          <h2>By connection</h2>
          <table className="table">
            <thead>
              <tr>
                <th>Connection</th>
                <th className="num">Accepted</th>
                <th className="num">Rejected</th>
                <th className="num">Set aside</th>
                <th>Tasks</th>
              </tr>
            </thead>
            <tbody>
              {d.connections.map((c) => (
                <tr key={c.principal_id}>
                  <td>{c.name}</td>
                  <td className="num">{c.accepted}</td>
                  <td className={c.rejected ? 'num warn' : 'num'}>{c.rejected}</td>
                  <td className="num">{c.held}</td>
                  <td className="small">{c.tasks.join(', ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}
      {d.screens.length ? (
        <section className="card">
          <h2>Screens</h2>
          <p className="muted small">
            Work unlikely to find anything (no facts to contradict, no commitment wording) is skipped before it is queued. One in ten is done anyway, to measure what the screen would miss.
          </p>
          <table className="table">
            <thead>
              <tr>
                <th>Task</th>
                <th className="num">Skipped</th>
                <th className="num">Checked anyway</th>
                <th className="num">Of those done, found something</th>
              </tr>
            </thead>
            <tbody>
              {d.screens.map((s) => (
                <tr key={s.task}>
                  <td>{s.task}</td>
                  <td className="num">{s.skipped}</td>
                  <td className="num">{s.audited}</td>
                  <td className={s.audits_found ? 'num warn' : 'num'}>{s.audits_done ? `${s.audits_found} of ${s.audits_done}` : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}
      {d.runs.length ? (
        <section className="card">
          <h2>Recent runs</h2>
          <ul className="plain-list">
            {d.runs.map((r) => (
              <li key={`${r.principal_id}-${r.started_at}`} className="held-row">
                <div className="row-gap">
                  <strong>{r.name}</strong>
                  <span className="muted small">
                    <Time value={r.started_at} /> – <Time value={r.ended_at} />
                  </span>
                  <span className="grow" />
                  <Badge tone="ok">{r.accepted} done</Badge>
                  {r.held ? <Badge tone="warn">{r.held} set aside</Badge> : null}
                  {r.rejected ? <Badge tone="err">{r.rejected} rejected</Badge> : null}
                </div>
                {r.tasks.length ? <div className="muted small">{r.tasks.join(', ')}</div> : null}
                {r.notes.map((n, i) => (
                  <div key={i} className="small run-note">
                    {n}
                  </div>
                ))}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}
