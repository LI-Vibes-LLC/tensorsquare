import { useState, type ReactNode } from 'react';
import { Link, useLocation } from '@tensorsquare/shell';
import { Button, ErrorBox, Icon, Skeleton } from '@tensorsquare/ui';
import { useApi } from '../hooks';
import { Placeholder } from '../screens/Placeholder';
import HallBench from './Bench';
import { BillingCard } from './Compare';
import ExperimentsScreens, { AnalystCard, DollarCard } from './Experiments';
import { HallSwitchCard } from './HallSwitch';
import { FindingsCard, HallFindings } from './HealthFindings';
import { HallSuggestions, NewestSuggestions } from './ImproveSuggestions';
import { HallReport, HallReports } from './HealthReports';
import { AntiJobsCard, ThresholdsCard } from './HealthSettings';
import { GlanceCard } from './SeeGlance';
import { SeeMap } from './SeeMap';
import type { HallGlance } from './seeTypes';
import { HallPlansRoute } from './Plans';
import { PacksCard } from './Packs';
import './hall.css';
import './see.css';

// TensorHall's screens (H0): their own chunk, loaded the first time the Hall is opened. H0 has
// two: Overview (what the Hall has recorded so far, what it needs, the test budget) and Settings (the switch, the budget,
// what it records and for how long). Sentences first; every number from the Hall's day rollups, and where some of it was
// rebuilt from before the Hall began, said so. Plain HTML and SVG; no chart library.

interface Budget {
  tz: string;
  window: { start: string; end: string; open: boolean; next_open: string; closes: string };
  night: string;
  week: string;
  runs: { tonight: number; per_night: number; this_week: number; per_week: number };
  vendors: { vendor: string; tonight: number; per_vendor_night: number }[];
  analyst: { tonight: number; per_night: number };
  judge: { tonight: number; per_night: number };
  dollars: { set: boolean; night_cents: number | null; month_cents: number | null };
  holds: { vendor: string; until: string; reason: string }[];
  defaults: { runMaxTurns: number; runMaxMinutes: number; perVendorNight: number; perNight: number; perWeek: number; analystNight: number; judgeNight: number; abTasks: number; abVersions: number; apiNightCents: number; apiMonthCents: number };
}

interface Overview {
  recorded: { hops: number; approx: number; agents: number; pairs: number; days: number; first_day: string | null; last_day: string | null; stops: number };
  week: { from: string; hops: number; approx: number; pairs: number; with_you: number; held: number; answered: number; stops: number };
  needs: { agents: number; agent_traffic: boolean };
  /** Messages held for you now (a4-16). */
  held_now: number;
  building: boolean;
  budget: Budget;
  /** H1: the week in sentences. */
  see?: HallGlance;
}

interface HallSettingsData {
  on: boolean;
  choice: 'on' | 'off';
  records: { hop_days: number; rollups: 'life'; history_days: number; text: false; while_off: true };
  budget: Budget;
}

const n = (v: number) => v.toLocaleString();
/** "1 message", "214 messages". */
const count = (v: number, one: string, many = `${one}s`) => `${n(v)} ${v === 1 ? one : many}`;
const day = (d: string) => new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));
const weekday = (d: string) => new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));
const when = (iso: string, tz: string) => new Intl.DateTimeFormat(undefined, { weekday: 'long', hour: '2-digit', minute: '2-digit', timeZone: tz }).format(new Date(iso));

export default function HallScreens({ path }: { path: string }) {
  if (path === '/hall' || path === '/hall/') return <HallOverview />;
  if (path === '/hall/map' || path === '/hall/map/') return <SeeMap />; // H1
  if (path === '/hall/settings' || path === '/hall/settings/') return <HallSettings />;
  if (path === '/hall/stops' || path === '/hall/stops/') return <HallStops />;
  // H2 Health: the findings, the weekly checks.
  if (path === '/hall/findings' || path === '/hall/findings/') return <HallFindings />;
  if (path === '/hall/suggestions' || path === '/hall/suggestions/') return <HallSuggestions />; // H6
  if (path === '/hall/reports' || path === '/hall/reports/') return <HallReports />;
  const report = /^\/hall\/reports\/(hrp_[0-9a-z]+)\/?$/.exec(path);
  if (report) return <HallReport id={report[1]!} />;
  if (path === '/hall/plans' || path.startsWith('/hall/plans/')) return <HallPlansRoute path={path} />;
  if (path === '/hall/bench' || path.startsWith('/hall/bench/')) return <HallBench path={path} />; // H4: the test bench (Bench.tsx)
  if (path === '/hall/experiments' || path.startsWith('/hall/experiments/')) return <ExperimentsScreens path={path} />; // H7 (Experiments.tsx)
  return <Placeholder title="Not found" icon="info" text="There is nothing at this address in TensorHall." />;
}

function PageHead({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        <p className="muted">{children}</p>
      </div>
    </div>
  );
}

// ---- Overview ---------------------------------------------------------------------------------------------------------

function HallOverview() {
  const q = useApi<Overview>('/hall/overview', { pollMs: 60_000 });
  const head = <PageHead title="Overview">How your agents work together, from your Square’s own record of their traffic: numbers only, never what anyone says. Bench is different: an enabled Bench judge receives the task, its rubric and the answer it grades.</PageHead>;
  if (q.error && !q.data)
    return (
      <div className="page hall">
        {head}
        <ErrorBox error={q.error} onRetry={q.reload} what="the Hall’s overview" />
      </div>
    );
  if (!q.data)
    return (
      <div className="page hall">
        {head}
        <Skeleton lines={6} />
      </div>
    );
  const o = q.data;
  const empty = o.needs.agents < 2 || !o.needs.agent_traffic;
  return (
    <div className="page hall">
      {head}
      {o.building ? (
        <div className="callout tone-info" role="status">
          <Icon name="clock" />
          <div className="callout-body">
            <div className="callout-title">Still reading your Square’s earlier traffic</div>
            <div>The numbers below grow over the next few minutes, as the Hall works through it.</div>
          </div>
        </div>
      ) : null}
      {/* Only the traffic needs two agents talking; findings, suggestions and your review time stand on their own (QC-h2-13). */}
      {empty ? <NeedsCard o={o} /> : null}
      {o.see && (!empty || o.see.waited.items > 0) ? <GlanceCard week={o.week} g={o.see} days={o.recorded.days} heldNow={o.held_now} /> : null}
      <FindingsCard hideWhenNone={empty} />
      <NewestSuggestions />
      {o.recorded.hops > 0 ? <RecordedCard o={o} /> : null}
      {/* Only once a test has run this week (a4-20): no budget of zeros here; it is always in Settings. */}
      {o.budget.runs.this_week > 0 || o.budget.runs.tonight > 0 ? <BudgetCard b={o.budget} /> : null}
    </div>
  );
}

/**
 * The Hall's empty state (A4, honest): nothing to show yet, why, and what starts it. It needs two agents and
 * traffic between them; your own questions to an agent aren't that, so there is no "ask" button here. One action: add
 * an agent while there are fewer than two; then an example of what to ask one of them.
 */
function NeedsCard({ o }: { o: Overview }) {
  const agents = o.needs.agents;
  return (
    <section className="card hall-needs" aria-labelledby="hall-needs-h">
      <img className="hall-needs-mark" src="/brand/tensorhall-mark-textured-192.png" width={96} height={96} alt="" />
      <div className="hall-needs-body">
        <h2 id="hall-needs-h">Nothing to show yet</h2>
        <p>
          The Hall shows how your agents work together, from the messages they send each other through your Square: who asks whom, how long answers take, what waits
          for you. These views use numbers only, never what anyone says. Bench is different: an enabled Bench judge receives the task, its rubric and the
          answer it grades.
        </p>
        <p>
          {agents < 2
            ? `It needs two agents, and you have ${agents === 0 ? 'none' : 'one'} so far.`
            : `You have ${count(agents, 'agent')}, and none has asked another or handed it work yet.`}
        </p>
        {agents < 2 ? (
          <div className="hall-actions">
            <Link to="/agents?add=1" className="btn btn-primary btn-md">
              <Icon name="plus" /> Add an agent
            </Link>
          </div>
        ) : (
          <p>
            To start, ask one of them to hand something to another, in its own chat. For example: <q>Hand this decision to Claude through my Square.</q>
          </p>
        )}
        <p className="muted small">The first exchange between two of your agents shows here within a minute or two, and Today links here once.</p>
      </div>
    </section>
  );
}

function RecordedCard({ o }: { o: Overview }) {
  const r = o.recorded;
  return (
    <section className="card hall-sentences" aria-labelledby="hall-recorded-h">
      <h2 id="hall-recorded-h">What the Hall has recorded</h2>
      <p>
        <strong>{count(r.hops, 'message')}</strong> between {count(r.agents, 'agent')} and you, on {count(r.days, 'day')}
        {r.first_day ? <> since {day(r.first_day)}</> : null}.
        {r.stops ? (
          <>
            {' '}
            <Link to="/hall/stops">{count(r.stops, 'send')}</Link> stopped by your Square’s own limits.
          </>
        ) : null}
      </p>
      {r.approx ? (
        <p className="muted small">
          {n(r.approx)} of them {r.approx === 1 ? 'is' : 'are'} from before the Hall began, rebuilt from your Square’s rows as they stood: <strong>approximate times</strong>. Everything since is recorded as it
          happens.
        </p>
      ) : null}
      <p className="muted small">
        Each one is a message to one recipient, counted from your Square’s own rows: you can open every conversation behind them in <Link to="/conversations">Conversations</Link>.
      </p>
    </section>
  );
}

// ---- The test budget ---------------------------------------------------------------------------------------------------

/** A plain bar: used out of allowed. Its numbers are in the sentence beside it. */
function Meter({ used, of }: { used: number; of: number }) {
  const share = of > 0 ? Math.min(1, used / of) : 0;
  return (
    <svg className="hall-meter" viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true" focusable="false">
      <rect className="hall-meter-track" x="0" y="0" width="100" height="6" rx="3" />
      {used > 0 ? <rect className={share >= 1 ? 'hall-meter-fill full' : 'hall-meter-fill'} x="0" y="0" width={Math.max(2, share * 100)} height="6" rx="3" /> : null}
    </svg>
  );
}

function BudgetCard({ b, full = false }: { b: Budget; full?: boolean }) {
  const d = b.defaults;
  return (
    <section className="card hall-budget" id="budget" aria-labelledby="hall-budget-h">
      <h2 id="hall-budget-h">
        <Icon name="flask" /> Test budget
      </h2>
      <p className="hall-meter-line">
        Test runs used this week: <strong>{`${n(b.runs.this_week)} of ${n(b.runs.per_week)}`}</strong>
        <span className="muted small"> (the week from {weekday(b.week)})</span>
      </p>
      <Meter used={b.runs.this_week} of={b.runs.per_week} />
      <ul className="hall-facts">
        <li>
          Tonight: {`${n(b.runs.tonight)} of ${n(b.runs.per_night)}`} runs, at most {d.perVendorNight} for any one vendor’s agents
          {b.vendors.length ? ` (${b.vendors.map((v) => `${v.vendor} ${v.tonight}`).join(', ')})` : ''}.
        </li>
        <li>
          Tests run overnight only, {b.window.start} to {b.window.end} in your time zone ({b.tz}).{' '}
          {b.window.open ? `The window is open now, until ${b.window.end}.` : `The next window opens ${when(b.window.next_open, b.tz)}.`}
        </li>
        <li>
          A test run takes at most {d.runMaxTurns} agent turns and {d.runMaxMinutes} minutes. Tests use your agents’ own subscriptions, so they are counted in runs and
          time.
        </li>
        <li>
          The Hall’s own AI work tonight: {`${b.analyst.tonight} of ${b.analyst.per_night}`} analyst jobs and {`${b.judge.tonight} of ${b.judge.per_night}`} judge calls.
        </li>
        <li>{b.dollars.set ? `Dollars: at most $${((b.dollars.night_cents ?? 0) / 100).toFixed(2)} a night and $${((b.dollars.month_cents ?? 0) / 100).toFixed(2)} a month, for API routes only.` : 'Dollars: off. Nothing that costs dollars runs until you set a dollar budget.'}</li>
        {b.holds.map((h) => (
          <li key={h.vendor}>
            {h.vendor}’s tests are paused until {when(h.until, b.tz)}: it said it was at a {h.reason === 'rate_limit' ? 'rate' : 'usage'} limit.
          </li>
        ))}
      </ul>
      {full ? (
        <table className="hall-limits">
          <caption>The limits, as set (the defaults)</caption>
          <thead>
            <tr>
              <th scope="col">What</th>
              <th scope="col">Limit</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Test runs a week</th>
              <td>{d.perWeek}</td>
            </tr>
            <tr>
              <th scope="row">Test runs a night</th>
              <td>{d.perNight}</td>
            </tr>
            <tr>
              <th scope="row">Test runs a night, one vendor</th>
              <td>{d.perVendorNight}</td>
            </tr>
            <tr>
              <th scope="row">One test run</th>
              <td>
                {d.runMaxTurns} turns, {d.runMaxMinutes} minutes
              </td>
            </tr>
            <tr>
              <th scope="row">One comparison</th>
              <td>
                {d.abTasks} tasks, {d.abVersions} versions, 1 run each
              </td>
            </tr>
            <tr>
              <th scope="row">Analyst jobs a night</th>
              <td>{d.analystNight}</td>
            </tr>
            <tr>
              <th scope="row">Judge calls a night</th>
              <td>{d.judgeNight}</td>
            </tr>
            <tr>
              <th scope="row">Dollars (API routes)</th>
              <td>{b.dollars.set ? 'Set by you' : 'Off until you set a budget'}</td>
            </tr>
          </tbody>
        </table>
      ) : null}
    </section>
  );
}

// ---- Stopped sends (QC-h0-11: the rows behind the stop counts) -----------------------------------------------------------

interface HallStop {
  id: number;
  at: string;
  sender_id: string;
  sender: string | null;
  reason: 'hop_limit' | 'loop' | 'rate';
  thread_id: string | null;
  thread_title: string | null;
}
const STOP_WHY: Record<HallStop['reason'], string> = {
  loop: 'The same message again',
  rate: 'Too many in a minute',
  hop_limit: 'Too long a chain between agents',
};
const at = (iso: string) => new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));

function HallStops() {
  const loc = useLocation();
  const since = /^\d{4}-\d{2}-\d{2}$/.test(loc.query.get('since') ?? '') ? loc.query.get('since')! : null;
  const [before, setBefore] = useState<number | null>(null);
  const path = `/hall/stops?limit=50${since ? `&since=${since}` : ''}${before ? `&before=${before}` : ''}`;
  const q = useApi<{ stops: HallStop[]; total: number; next: number | null }>(path);
  const head = (
    <PageHead title="Sends your Square stopped">
      {since ? `Since ${day(since)} (UTC). ` : 'Everything the Hall has kept. '}Your Square’s own limits refused these before they became messages, so no conversation holds
      them: each row is the Hall’s record of one.
    </PageHead>
  );
  if (q.error && !q.data)
    return (
      <div className="page hall">
        {head}
        <ErrorBox error={q.error} onRetry={q.reload} what="the stopped sends" />
      </div>
    );
  if (!q.data)
    return (
      <div className="page hall">
        {head}
        <Skeleton lines={6} />
      </div>
    );
  const d = q.data;
  return (
    <div className="page hall">
      {head}
      <section className="card hall-sentences" aria-labelledby="hall-stops-h">
        <h2 id="hall-stops-h">{d.total ? `${count(d.total, 'send')} stopped` : 'None stopped'}</h2>
        {d.stops.length ? (
          <div className="hall-table-wrap" tabIndex={0} role="region" aria-label="Stopped sends, one row each">
            <table className="hall-limits hall-stops">
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">Who sent it</th>
                  <th scope="col">Why</th>
                  <th scope="col">Conversation</th>
                </tr>
              </thead>
              <tbody>
                {d.stops.map((s) => (
                  <tr key={s.id}>
                    <td>{at(s.at)}</td>
                    <td>{s.sender ?? 'An agent no longer here'}</td>
                    <td>{STOP_WHY[s.reason]}</td>
                    <td>{s.thread_id ? <Link to={`/conversations?t=${s.thread_id}`}>{s.thread_title || 'Open it'}</Link> : <span className="muted">A new one (never started)</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p>Nothing was stopped {since ? 'in this time' : 'yet'}.</p>
        )}
        <div className="hall-actions">
          {before ? (
            <Button variant="ghost" size="sm" onClick={() => setBefore(null)}>
              Newest
            </Button>
          ) : null}
          {d.next ? (
            <Button variant="secondary" size="sm" onClick={() => setBefore(d.next)}>
              Older
            </Button>
          ) : null}
          <Link to="/hall">Back to the overview</Link>
        </div>
      </section>
    </div>
  );
}

// ---- Settings -----------------------------------------------------------------------------------------------------------

function HallSettings() {
  const q = useApi<HallSettingsData>('/hall/settings');
  const head = <PageHead title="Settings">TensorHall’s switch, its test budget, and what it records and for how long.</PageHead>;
  return (
    <div className="page hall">
      {head}
      <HallSwitchCard inHall />
      {q.error && !q.data ? (
        <ErrorBox error={q.error} onRetry={q.reload} what="the Hall’s settings" />
      ) : !q.data ? (
        <Skeleton lines={6} />
      ) : (
        <>
          <AntiJobsCard />
          <ThresholdsCard />
          <BudgetCard b={q.data.budget} full />
          <BillingCard /> {/* H5: billing type per agent (Compare.tsx) */}
          <AnalystCard /> {/* H7: the analyst (Experiments.tsx) */}
          <DollarCard /> {/* H7: the dollar budget (Experiments.tsx) */}
          <PacksCard /> {/* H8: Hall packs, export and import (Packs.tsx) */}
          <section className="card hall-sentences" id="records" aria-labelledby="hall-records-h">
            <h2 id="hall-records-h">
              <Icon name="history" /> What the Hall records
            </h2>
            <ul className="hall-facts">
              <li>
                <strong>Numbers only.</strong> For each message and each recipient: who sent it to whom, what kind it was (a question, an answer, a hand-off), how big,
                when it was sent, held, approved, delivered, read and answered, and how it ended. Never what anyone said.
              </li>
              <li>Each message’s numbers are kept {count(q.data.records.hop_days, 'day')}; the daily totals for as long as your Square exists.</li>
              <li>Sends your Square’s own limits stopped (a loop, too many in a minute, too long a chain): who, when and why, kept as long.</li>
              <li>It keeps recording while the Hall is off, so its record has no gap if you turn it on again.</li>
              <li>
                Your Square’s history is kept {count(q.data.records.history_days, 'day')}; the Hall doesn’t depend on it. Its record is in your exports and backups,
                with the rest of your Square.
              </li>
            </ul>
          </section>
        </>
      )}
    </div>
  );
}
