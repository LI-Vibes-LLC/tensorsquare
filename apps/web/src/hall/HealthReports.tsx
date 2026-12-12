import { useEffect, useState } from 'react';
import { Link } from '@tensorsquare/shell';
import { Button, Empty, ErrorBox, Skeleton, Time } from '@tensorsquare/ui';
import { api, qs } from '../api';
import { useApi } from '../hooks';
import { about, count, dur, iso, type Stat } from './seeTypes';

// TensorHall's weekly health check (H2): a report each Sunday at 18:00 in your time zone, made from the
// Square's own record with no agent asked anything. It shows here, as a line on Today until opened, and goes to
// TensorBank as a note.

interface Week {
  hops: number;
  pairs: number;
  answer: Stat | null;
  waited: { items: number; median_ms: number | null; total_ms: number };
  attention: { measured: number; total_ms: number; unseen: number };
}
interface WeeklyData {
  week: string;
  from_ms: number;
  to_ms: number;
  this_week: Week;
  last_week: Week;
  findings: { opened: { id: string; detector: string; severity: string; subject_id: string }[]; opened_n: number; closed_n: number; open_now: Record<'act' | 'watch' | 'info', number> };
  slowest: { from: string; to: string; speed: Stat }[];
  failing: { from: string; to: string; failed: number; hops: number; share: number }[];
  budget: { runs_this_week: number; per_week: number };
  suggestions_waiting: number;
  names: Record<string, string>;
}
interface ReportSummary {
  id: string;
  week: string;
  created_ms: number;
  seen: boolean;
}

const weekWords = (d: string) => new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));

export function HallReports() {
  const q = useApi<{ reports: ReportSummary[]; next: string | null }>('/hall/reports');
  return (
    <div className="page hall">
      <div className="page-head">
        <div>
          <h1>Weekly health checks</h1>
          <p className="muted">Each Sunday at 18:00 in your time zone, the Hall writes how the week went, from your Square’s own record. No agent is asked anything; a copy goes to TensorBank.</p>
        </div>
      </div>
      {q.error && !q.data ? (
        <ErrorBox error={q.error} onRetry={q.reload} what="the weekly checks" />
      ) : !q.data ? (
        <Skeleton lines={4} />
      ) : !q.data.reports.length ? (
        <Empty icon="calendar" title="No weekly check yet">
          The first comes on Sunday at 18:00, once the Hall has some of your agents’ traffic to read.
        </Empty>
      ) : (
        <>
          <ReportList reports={q.data.reports} />
          {q.data.next ? <MoreReports before={q.data.next} /> : null}
        </>
      )}
    </div>
  );
}

function compare(now: number, before: number): string {
  if (now === before) return 'the same as the week before';
  return `${now > before ? 'up' : 'down'} from ${before.toLocaleString()} the week before`;
}

export function HallReport({ id }: { id: string }) {
  const q = useApi<ReportSummary & { data: WeeklyData; body: string }>(`/hall/reports/${encodeURIComponent(id)}`);
  const seen = q.data?.seen;
  useEffect(() => {
    if (q.data && !seen) api.post(`/hall/reports/${encodeURIComponent(id)}/seen`).catch(() => undefined);
  }, [id, q.data, seen]);
  const head = (
    <div className="page-head">
      <div>
        <h1>{q.data ? `The week to ${weekWords(q.data.week)}` : 'Weekly health check'}</h1>
        <p className="muted">
          TensorHall’s weekly health check: numbers only, from your Square’s own record; times are estimates. <Link to="/hall/reports">All weekly checks</Link>
        </p>
      </div>
    </div>
  );
  if (q.error && !q.data)
    return (
      <div className="page hall">
        {head}
        <ErrorBox error={q.error} onRetry={q.reload} what="this weekly check" />
      </div>
    );
  if (!q.data)
    return (
      <div className="page hall">
        {head}
        <Skeleton lines={8} />
      </div>
    );
  const d = q.data.data;
  const t = d.this_week;
  const nm = (x: string) => d.names[x] ?? 'an agent';
  return (
    <div className="page hall">
      {head}
      <section className="card hall-sentences" aria-label="The week">
        <p>
          Your agents and you exchanged <strong>{count(t.hops, 'message')}</strong> across {count(t.pairs, 'pair')} of agents, {compare(t.hops, d.last_week.hops)}. Answers took{' '}
          <strong>{t.answer ? about(t.answer) : 'no answers yet'}</strong> (median; the week before {d.last_week.answer ? about(d.last_week.answer) : 'none'}).
        </p>
        <p>
          {t.waited.items ? (
            <>
              <strong>{count(t.waited.items, 'item')}</strong> waited for you, for a median of {dur(t.waited.median_ms ?? 0)} ({dur(t.waited.total_ms)} in all). Your attention:{' '}
              {t.attention.measured ? `about ${dur(t.attention.total_ms)} in all, measured on ${t.attention.measured}.` : 'not measured this week.'}
            </>
          ) : (
            'You decided nothing this week that had waited for you.'
          )}
        </p>
        <p>
          Findings: {count(d.findings.opened_n, 'new one')}, {d.findings.closed_n} gone. Open now: {d.findings.open_now.act} to act on, {d.findings.open_now.watch} to watch, {d.findings.open_now.info} good to know.{' '}
          <Link to="/hall/findings">See the findings</Link>
        </p>
        {d.slowest.length ? <p>Slowest to answer: {d.slowest.map((e) => `${nm(e.from)} to ${nm(e.to)} (${about(e.speed)})`).join('; ')}.</p> : null}
        {d.failing.length ? <p>Most failures: {d.failing.map((e) => `${nm(e.from)} to ${nm(e.to)} (${e.failed} of ${e.hops}, ${e.share}%)`).join('; ')}.</p> : null}
        <p>
          Test runs used this week: {d.budget.runs_this_week} of {d.budget.per_week}. Suggestions waiting for you: {d.suggestions_waiting}.
        </p>
        <p className="muted small">
          Made <Time value={iso(q.data.created_ms)} />, covering <Time value={iso(d.from_ms)} abs /> to <Time value={iso(d.to_ms)} abs />. A copy was queued for TensorBank.
        </p>
      </section>
    </div>
  );
}

function ReportList({ reports }: { reports: ReportSummary[] }) {
  return (
    <ul className="health-reports card">
      {reports.map((r) => (
        <li key={r.id}>
          <Link to={`/hall/reports/${r.id}`}>{`The week to ${weekWords(r.week)}`}</Link>
          {r.seen ? null : <span className="muted small"> (not opened yet)</span>}
        </li>
      ))}
    </ul>
  );
}

/** Older weekly checks, a page at a time (QC-h2-19). */
function MoreReports({ before }: { before: string }) {
  const [open, setOpen] = useState(false);
  const q = useApi<{ reports: ReportSummary[]; next: string | null }>(open ? `/hall/reports${qs({ before })}` : null);
  if (!open)
    return (
      <p>
        <Button size="sm" onClick={() => setOpen(true)}>
          Older weeks
        </Button>
      </p>
    );
  if (q.error && !q.data) return <ErrorBox error={q.error} onRetry={q.reload} what="older weekly checks" />;
  if (!q.data) return <Skeleton lines={2} />;
  return (
    <>
      <ReportList reports={q.data.reports} />
      {q.data.next ? <MoreReports before={q.data.next} /> : null}
    </>
  );
}
