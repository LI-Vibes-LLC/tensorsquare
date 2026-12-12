import { useState, type ReactNode } from 'react';
import { Link, navigate, useLocation, withQuery } from '@tensorsquare/shell';
import { Badge, Button, Empty, ErrorBox, Skeleton, Tabs, Time, useToast } from '@tensorsquare/ui';
import { api, qs } from '../api';
import { useAction, useApi } from '../hooks';
import { vendorName } from '../words';
import { count, dur, iso } from './seeTypes';

// TensorHall's findings (H2): what the detectors found, each in a sentence with its numbers, the rule it
// was judged by, and links to what is behind it (the conversations, the schedule, the agent on the map). The owner can
// snooze one for 30 days, dismiss it, or open it again; nothing is changed by a finding itself (suggestions come later).

export type FindingState = 'open' | 'snoozed' | 'dismissed' | 'fixed';
export interface Finding {
  id: string;
  detector: string;
  severity: 'info' | 'watch' | 'act';
  subject_kind: string;
  subject_id: string;
  evidence: Record<string, unknown>;
  first_ms: number;
  last_ms: number;
  state: FindingState;
  snooze_until_ms: number | null;
  state_ms: number;
  suggestion_id?: string | null;
}
export interface FindingsPage {
  findings: Finding[];
  counts: Record<FindingState, number>;
  open_by_severity: Record<'info' | 'watch' | 'act', number>;
  names: Record<string, string>;
  next: string | null;
  checked_at: string | null;
}

const SEVERITY: Record<Finding['severity'], { label: string; tone: 'err' | 'warn' | 'info' }> = {
  act: { label: 'Act on it', tone: 'err' },
  watch: { label: 'Watch it', tone: 'warn' },
  info: { label: 'Good to know', tone: 'info' },
};

const TITLE: Record<string, string> = {
  ping_pong: 'Ping-pong',
  self_grading: 'Marking its own work',
  same_vendor_review: 'Reviewed by the same vendor',
  debate: 'Looks like debate',
  retry_storm: 'Retry storm',
  runs_too_often: 'Runs too often',
  idle_routine: 'Idle routine',
  stale_routine: 'Stale routine',
  irreversible: 'Can act outside without you',
  anti_job_at_risk: 'Anti-job at risk',
  bottleneck: 'You are the bottleneck',
  slow_pickup: 'Slow to pick up',
  fan_out: 'Fanning out ahead of trust',
  rework: 'Rework loop',
  ready_to_graduate: 'Ready to become a script',
  unproven: 'Unproven agent',
  quiet: 'Quiet',
  drift: 'Drift from the plan',
};

const num = (v: unknown) => (typeof v === 'number' ? v : 0);
const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** A finding in a sentence, from its evidence and the names of what it names. */
export function findingWords(f: Finding, names: Record<string, string>): string {
  const e = f.evidence;
  const nm = (k: string) => names[str(e[k])] ?? 'an agent';
  switch (f.detector) {
    case 'ping_pong':
      return e.hop_limit_stops !== undefined
        ? `${nm('agent')} hit your Square’s hop limit ${count(num(e.hop_limit_stops), 'time')} this week: a chain between agents ran too long.`
        : `${nm('a')} and ${nm('b')} went back and forth ${count(num(e.turns), 'time')} in one conversation${num(e.loops) > 1 ? `, and like that in ${count(num(e.loops) - 1, 'more conversation', 'more conversations')} this week` : ''}, with nothing new coming in (no hand-off, work result or save). The rule: ${num(e.threshold)} turns.`;
    case 'self_grading':
      return `${nm('agent')} reviews its own work: a reviewer should be someone other than the writer.`;
    case 'same_vendor_review':
      return `${nm('writer')}’s work is reviewed by ${nm('reviewer')}, also on ${vendorName(str(e.vendor))}. A reviewer from another vendor catches more.`;
    case 'debate':
      return `${nm('a')} and ${nm('b')}: this looks like debate. ${count(num(e.exchanges), 'exchange')} this week, ${count(num(e.rounds), 'round')} in all, none ending in an answer or bringing anything new.`;
    case 'retry_storm':
      return e.loop_stops !== undefined
        ? `${nm('agent')} was stopped ${count(num(e.loop_stops), 'time')} on ${str(e.day)} for sending the same thing again (the rule: ${num(e.threshold)} in a day).`
        : `${count(num(e.failures), 'failed delivery or wake-up', 'failed deliveries or wake-ups')} to ${nm('agent')} within ${num(e.within_min)} minutes (the rule: ${num(e.threshold)}).`;
    case 'runs_too_often':
      return `${nm('schedule')} (${nm('agent')}) runs about ${num(e.per_day)} times a day; the most in one day this week was ${num(e.most_in_a_day)}. The warning level is ${num(e.threshold)}.`;
    case 'idle_routine':
      return e.unread_runs !== undefined ? `Nobody looked at the last ${count(num(e.unread_runs), 'run')} of ${nm('schedule')} (${nm('agent')}).` : `The last ${count(num(e.read_no_action_runs), 'run')} of ${nm('schedule')} were read, and nothing followed any of them.`;
    case 'stale_routine':
      return `${nm('schedule')} still runs for ${nm('agent')}, which ${e.why === 'removed' ? 'was removed' : e.why === 'disabled' ? 'is disabled' : `hasn’t been seen for ${count(num(e.days_unseen), 'day')}`}.`;
    case 'irreversible':
      return `${nm('agent')} may do this without you deciding first, and it leaves your Square: ${(Array.isArray(e.titles) ? e.titles : []).map(String).join('; ').toLowerCase()}.`;
    case 'anti_job_at_risk':
      {
        const who = (Array.isArray(e.agents) ? e.agents : []).map((a) => names[String(a)] ?? 'an agent');
        const one = who.length === 1;
        return `An anti-job that is only advice applies to ${who.join(', ')}, which ${num(e.scheduled) ? (one ? 'runs on a schedule' : 'run on a schedule') : one ? 'goes back and forth with other agents' : 'go back and forth with other agents'}. Nothing stops it from happening.`;
      }
    case 'bottleneck':
      return `On ${nm('from')} to ${nm('to')}, ${count(num(e.items), 'message')} waited for you. Your wait is ${num(e.wait_share)}% of the time they took, and ${num(e.unchanged)} went through unchanged.`;
    case 'slow_pickup':
      return `${nm('agent')} only checks its inbox, and picks messages up in about ${dur(num(e.median_ms))} (median of ${num(e.messages)}; the rule: ${num(e.threshold_min)} minutes).`;
    case 'fan_out':
      return e.open !== undefined ? `${nm('agent')} has ${count(num(e.open), 'question')} open at once (more than ${num(e.threshold)}) with no plan that allows it.` : `A plan’s fan-out was refused ${count(num(e.refusals), 'time')} at its rung.`;
    case 'rework':
      return `A work item of ${nm('agent')}’s was sent back for changes ${count(num(e.sent_back), 'time')}.`;
    case 'ready_to_graduate':
      return `${nm('schedule')} ran ${count(num(e.runs), 'time')}, ${num(e.ran_share)}% of them as planned, unchanged for ${count(num(e.days_unchanged), 'day')}. It may be ready to become a plain script.`;
    case 'unproven':
      return `${nm('agent')} ${e.test === 'never' ? 'has never passed its Test' : e.test === 'failed' ? 'failed its last Test' : 'passed its Test'}${e.wake_failing ? `, and its wake-ups keep failing (${num(e.wake_failures)} this week)` : ''}.`;
    case 'quiet':
      return f.subject_kind === 'plan' ? `${nm('from')} to ${nm('to')} is in your plan, and nothing went that way for ${num(e.days)} days.` : `${nm('agent')} has sent and received nothing for ${num(e.days)} days.`;
    case 'drift':
      return e.why === 'mode' ? `${nm('from')} to ${nm('to')} is mediated differently from its contract.` : `${nm('from')} sent ${nm('to')} ${count(num(e.hops), 'message')}, a line your plan doesn’t have.`;
    default:
      return 'The Hall found something here.';
  }
}

/** Where a finding's evidence can be opened (H-15). */
function evidenceLinks(f: Finding, names: Record<string, string>): { to: string; label: string }[] {
  const out = evidenceLinksFrom(f.evidence, names, f.detector === 'irreversible');
  // H3's plans (integration 1): a finding about a plan's connection or loop opens that plan; drift and rung refusals, the
  // plans. (Integration 4: here, where the finding is known, since lane A's links read the evidence alone.)
  if (f.subject_kind === 'plan' || f.detector === 'drift') {
    const plan = /^(hpl_[0-9a-z]+):/.exec(f.subject_id)?.[1];
    out.push(plan ? { to: `/hall/plans/${encodeURIComponent(plan)}`, label: 'The plan' } : { to: '/hall/plans', label: 'Your plans' });
  }
  if (f.suggestion_id) out.push({ to: `/hall/suggestions#${f.suggestion_id}`, label: 'What the Hall suggests' });
  return out;
}

/** Links to what a finding's (or a suggestion's) evidence names: conversations, a schedule, work, a line or agent on the map. */
export function evidenceLinksFrom(e: Record<string, unknown>, names: Record<string, string>, irreversible = false): { to: string; label: string }[] {
  const out: { to: string; label: string }[] = [];
  const threads = Array.isArray(e.threads) ? e.threads.map(String) : [];
  threads.forEach((t, i) => out.push({ to: `/conversations?t=${encodeURIComponent(t)}`, label: threads.length > 1 ? `Conversation ${i + 1}` : 'The conversation' }));
  if (str(e.schedule)) out.push({ to: '/schedules', label: `${names[str(e.schedule)] ?? 'The schedule'} in Schedules` });
  if (str(e.work)) out.push({ to: `/work/${encodeURIComponent(str(e.work))}`, label: 'The work item' });
  if (str(e.from) && str(e.to)) out.push({ to: `/hall/map?edge=${encodeURIComponent(`${str(e.from)}>${str(e.to)}`)}`, label: 'The line on the map' });
  else if (str(e.a) && str(e.b)) out.push({ to: `/hall/map?edge=${encodeURIComponent(`${str(e.a)}>${str(e.b)}`)}`, label: 'The pair on the map' });
  else if (str(e.agent)) out.push({ to: `/hall/map?node=${encodeURIComponent(str(e.agent))}`, label: `${names[str(e.agent)] ?? 'The agent'} on the map` });
  if (irreversible && str(e.agent)) out.push({ to: `/agents/${encodeURIComponent(str(e.agent))}`, label: 'Its page and permissions' });
  if (str(e.anti_job)) out.push({ to: '/hall/settings#anti-jobs', label: 'The anti-job' });
  return out;
}

export function FindingItem({ f, names, onChanged }: { f: Finding; names: Record<string, string>; onChanged: () => void }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const act = (a: 'snooze' | 'dismiss' | 'reopen', done: string) => void run(a, async () => (await api.post(`/hall/findings/${f.id}`, { act: a }), onChanged()), done);
  const s = SEVERITY[f.severity];
  return (
    <li className="health-item" data-finding={f.detector}>
      <div className="health-head">
        <Badge tone={s.tone}>{s.label}</Badge>
        <span className="health-title">{TITLE[f.detector] ?? 'Finding'}</span>
        <span className="muted small">
          since <Time value={iso(f.first_ms)} />
        </span>
      </div>
      <p>{findingWords(f, names)}</p>
      {evidenceLinks(f, names).length ? (
        <p className="health-links small">
          {evidenceLinks(f, names).map((l, i) => (
            <span key={l.to + i}>
              {i ? ' · ' : ''}
              <Link to={l.to}>{l.label}</Link>
            </span>
          ))}
        </p>
      ) : null}
      {f.state === 'fixed' ? (
        <p className="muted small">
          Gone since <Time value={iso(f.state_ms)} />.
        </p>
      ) : (
        <div className="health-actions">
          {f.state === 'open' ? (
            <>
              <Button size="sm" busy={busy === 'snooze'} onClick={() => act('snooze', 'Snoozed for 30 days: it comes back then if it’s still there.')}>
                Snooze 30 days
              </Button>
              <Button size="sm" variant="ghost" busy={busy === 'dismiss'} onClick={() => act('dismiss', 'Dismissed: the Hall won’t raise it again while it lasts.')}>
                Dismiss
              </Button>
            </>
          ) : (
            <>
              <span className="muted small">{f.state === 'snoozed' && f.snooze_until_ms ? <>Snoozed until <Time value={iso(f.snooze_until_ms)} abs />.</> : 'Dismissed.'}</span>
              <Button size="sm" busy={busy === 'reopen'} onClick={() => act('reopen', 'Open again.')}>
                Open again
              </Button>
            </>
          )}
        </div>
      )}
    </li>
  );
}

/** The Overview's "Things that need you" (open findings, the ones to act on first). */
export function FindingsCard({ hideWhenNone = false }: { hideWhenNone?: boolean } = {}) {
  const q = useApi<FindingsPage>(`/hall/findings${qs({ state: 'open', limit: 6 })}`, { pollMs: 120_000 });
  const head = <h2 id="hall-findings-h">Things that need you</h2>;
  if (q.error && !q.data)
    return (
      <section className="card hall-sentences" aria-labelledby="hall-findings-h">
        {head}
        <ErrorBox error={q.error} onRetry={q.reload} what="what the Hall found" />
      </section>
    );
  if (!q.data)
    return (
      <section className="card hall-sentences" aria-labelledby="hall-findings-h">
        {head}
        <Skeleton lines={3} />
      </section>
    );
  const d = q.data;
  const open = d.counts.open;
  // H8: on an Overview still waiting for two agents to talk, "nothing found" is no news; the card shows once there is some.
  if (hideWhenNone && !open) return null;
  return (
    <section className="card hall-sentences" aria-labelledby="hall-findings-h">
      {head}
      {open ? (
        <p>
          The Hall found <strong>{count(open, 'thing')}</strong> worth your attention: {[d.open_by_severity.act ? `${d.open_by_severity.act} to act on` : '', d.open_by_severity.watch ? `${d.open_by_severity.watch} to watch` : '', d.open_by_severity.info ? `${d.open_by_severity.info} good to know` : ''].filter(Boolean).join(', ')}.
        </p>
      ) : (
        <p>Nothing needs you: none of the Hall’s checks found anything{d.checked_at ? <> (last checked <Time value={d.checked_at} />)</> : null}.</p>
      )}
      {d.findings.length ? (
        <ul className="health-list">
          {d.findings.map((f) => (
            <FindingItem key={f.id} f={f} names={d.names} onChanged={q.reload} />
          ))}
        </ul>
      ) : null}
      <p className="small">
        <Link to="/hall/findings">{open > d.findings.length ? `All ${count(open, 'open finding')}, and those snoozed, dismissed or gone` : 'All findings, with those snoozed, dismissed or gone'}</Link>
      </p>
    </section>
  );
}

/** A sheet's findings (an edge's or an agent's). */
export function FindingsFor({ subject, title }: { subject: string; title: ReactNode }) {
  const q = useApi<FindingsPage>(`/hall/findings${qs({ state: 'open', subject, limit: 10 })}`);
  if (!q.data || !q.data.findings.length) return null;
  return (
    <>
      <h3 className="see-sub">{title}</h3>
      <ul className="health-list">
        {q.data.findings.map((f) => (
          <FindingItem key={f.id} f={f} names={q.data!.names} onChanged={q.reload} />
        ))}
      </ul>
    </>
  );
}

const TABS: { id: FindingState; label: string }[] = [
  { id: 'open', label: 'Open' },
  { id: 'snoozed', label: 'Snoozed' },
  { id: 'dismissed', label: 'Dismissed' },
  { id: 'fixed', label: 'Gone' },
];

export function HallFindings() {
  const loc = useLocation();
  const state = (TABS.map((t) => t.id) as string[]).includes(loc.query.get('state') ?? '') ? (loc.query.get('state') as FindingState) : 'open';
  const q = useApi<FindingsPage>(`/hall/findings${qs({ state, limit: 100 })}`);
  return (
    <div className="page hall">
      <div className="page-head">
        <div>
          <h1>Findings</h1>
          <p className="muted">What the Hall’s checks found in how your agents work: from numbers only, checked every 15 minutes. A finding points; it never changes anything.</p>
        </div>
      </div>
      <Tabs
        label="Which findings"
        tabs={TABS.map((t) => ({ id: t.id, label: q.data ? `${t.label} (${q.data.counts[t.id]})` : t.label }))}
        value={state}
        onChange={(v) => navigate(withQuery(loc, { state: v === 'open' ? null : v }), { replace: true })}
      />
      {q.error && !q.data ? (
        <ErrorBox error={q.error} onRetry={q.reload} what="the findings" />
      ) : !q.data ? (
        <Skeleton lines={6} />
      ) : !q.data.findings.length ? (
        <Empty icon="check" title={state === 'open' ? 'Nothing needs you' : `Nothing ${TABS.find((t) => t.id === state)!.label.toLowerCase()}`}>
          {state === 'open' ? 'None of the Hall’s checks found anything in how your agents work.' : 'Findings you snooze, dismiss or that go away by themselves show here.'}
        </Empty>
      ) : (
        <>
          <ul className="health-list card">
            {q.data.findings.map((f) => (
              <FindingItem key={f.id} f={f} names={q.data!.names} onChanged={q.reload} />
            ))}
          </ul>
          {q.data.next ? <MoreFindings state={state} before={q.data.next} /> : null}
        </>
      )}
      <p className="small muted">
        The checks and their limits are in <Link to="/hall/settings#thresholds">Settings</Link>.
      </p>
    </div>
  );
}

/** The next page of findings, when asked for (QC-h2-19), and after it the next, and so on. */
function MoreFindings({ state, before }: { state: FindingState; before: string }) {
  const [open, setOpen] = useState(false);
  const q = useApi<FindingsPage>(open ? `/hall/findings${qs({ state, limit: 100, before })}` : null);
  if (!open)
    return (
      <p>
        <Button size="sm" onClick={() => setOpen(true)}>
          Show more
        </Button>
      </p>
    );
  if (q.error && !q.data) return <ErrorBox error={q.error} onRetry={q.reload} what="more findings" />;
  if (!q.data) return <Skeleton lines={3} />;
  return (
    <>
      <ul className="health-list card">
        {q.data.findings.map((f) => (
          <FindingItem key={f.id} f={f} names={q.data!.names} onChanged={q.reload} />
        ))}
      </ul>
      {q.data.next ? <MoreFindings state={state} before={q.data.next} /> : null}
    </>
  );
}
