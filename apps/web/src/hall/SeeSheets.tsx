import { Link } from '@tensorsquare/shell';
import { Dialog, ErrorBox, Skeleton, Time } from '@tensorsquare/ui';
import { qs } from '../api';
import { useApi } from '../hooks';
import { vendorName } from '../words';
import { FindingsFor } from './HealthFindings';
import { AgentAntiJobs } from './HealthSettings';
import { about, byDayWords, count, dur, iso, kindsSentence, pct, WINDOW_WORDS, type AgentSheetData, type EdgeSheetData, type HallMapData, type HallWindow, type MapLoop, type MapNode, type OwnerTime } from './seeTypes';

// The map's sheets: an edge's and an agent's, in sentences first, then their numbers, and the
// conversations behind them (H-15: every number traces to rows the owner can open). Dialogs, so they work the same with a
// keyboard, a screen reader and on a phone.

const n = (v: number) => v.toLocaleString();
const day = (d: string) => new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));

export function nodeName(d: HallMapData | undefined, id: string): string {
  const x = d?.nodes.find((m) => m.id === id);
  if (!x) return id === 'outside' ? 'Outside' : id === 'bank' ? 'TensorBank' : 'Unknown';
  if (x.kind === 'owner') return 'You';
  if (x.kind === 'group') return `${vendorName(x.vendor)} agents`;
  return x.name;
}

function loopWords(l: MapLoop, a: string, b: string): string {
  const rounds = l.rounds_avg === Math.round(l.rounds_avg) ? String(l.rounds_avg) : `about ${l.rounds_avg}`;
  return `${a} and ${b} went back and forth ${count(l.times, 'time')}, ${rounds} rounds each on average (at most ${l.rounds_max}).${l.stopped ? ` Your Square’s own limits stopped ${count(l.stopped, 'of them', 'of them')}.` : ''}`;
}

function OwnerTimeWords({ o, along }: { o: OwnerTime; along: string }) {
  if (!o.items) return null;
  return (
    <p>
      You decided on {count(o.items, 'item')} {along}: {o.items === 1 ? 'it' : 'they'} waited {o.items === 1 ? '' : 'a median of '}
      <strong>{dur(o.wait_median_ms ?? 0)}</strong> for you.{' '}
      {o.attention.measured
        ? `Deciding took you about ${dur(o.attention.median_ms ?? 0)} each (median, measured on ${n(o.attention.measured)}: from when you first had one on screen to your decision, at most 10 minutes each).`
        : 'How long deciding took isn’t measured: none was seen on screen in this app before you decided.'}
    </p>
  );
}

function Spark({ days }: { days: { day: string; hops: number }[] }) {
  const max = Math.max(1, ...days.map((d) => d.hops));
  const w = 4;
  const gap = 2;
  const busiest = days.reduce((a, b) => (b.hops > a.hops ? b : a), days[0] ?? { day: '', hops: 0 });
  return (
    <figure className="see-spark">
      <svg viewBox={`0 0 ${days.length * (w + gap)} 30`} preserveAspectRatio="none" aria-hidden="true" focusable="false">
        {days.map((d, i) => (
          <rect key={d.day} x={i * (w + gap)} y={30 - Math.max(d.hops ? 2 : 0, (d.hops / max) * 30)} width={w} height={Math.max(d.hops ? 2 : 0, (d.hops / max) * 30)} rx="1" />
        ))}
      </svg>
      <figcaption className="muted small">{busiest.hops ? `Messages a day. The busiest was ${day(busiest.day)}, with ${count(busiest.hops, 'message')}.` : 'No messages on any day.'}</figcaption>
    </figure>
  );
}

export function EdgeSheet({ map, from, to, window, onClose }: { map: HallMapData | undefined; from: string; to: string; window: HallWindow; onClose: () => void }) {
  const q = useApi<EdgeSheetData>(`/hall/map/edge${qs({ from, to, window })}`);
  const a = nodeName(map, from);
  const b = nodeName(map, to);
  const title = `${a} to ${b}`;
  return (
    <Dialog open onClose={onClose} title={title} wide>
      {q.error && !q.data ? (
        <ErrorBox error={q.error} onRetry={q.reload} what="this edge" />
      ) : !q.data ? (
        <Skeleton lines={6} />
      ) : (
        <EdgeBody d={q.data} a={a} b={b} window={window} />
      )}
    </Dialog>
  );
}

function EdgeBody({ d, a, b, window }: { d: EdgeSheetData; a: string; b: string; window: HallWindow }) {
  const e = d.edge;
  if (!e)
    return (
      <div className="see-sheet">
        <p>
          {a} sent {b} nothing in {WINDOW_WORDS[window]}.
        </p>
      </div>
    );
  return (
    <div className="see-sheet">
      <p>
        {a} sent {b} <strong>{count(e.hops, 'message')}</strong> in {WINDOW_WORDS[window]}
        {Object.keys(e.kinds).length > 1 ? `: ${kindsSentence(e.kinds)}` : ''}. {e.answered ? `${n(e.answered)} ${e.answered === 1 ? 'was' : 'were'} answered or handed back. ` : ''}
        {e.failed ? `${n(e.failed)} failed, ${e.failed === 1 ? 'was' : 'were'} rejected, expired or ${e.failed === 1 ? 'was' : 'were'} declined (${pct(e.failure_share)}). ` : 'None failed. '}
        {e.waiting ? `${n(e.waiting)} ${e.waiting === 1 ? 'is' : 'are'} still waiting.` : ''}
      </p>
      {e.speed ? (
        <p>
          Answers took <strong>{about(e.speed)}</strong> (median); 1 in 20 took longer than {about(e.speed, 'p95')}.
          {e.pickup ? ` ${b} picked messages up in ${about(e.pickup)}.` : ''}
        </p>
      ) : null}
      {e.held ? (
        <p>
          {count(e.held, 'message')} waited for you to approve {e.held === 1 ? 'it' : 'them'}
          {e.wait ? (
            <>
              , for <strong>{about(e.wait)}</strong> (median)
            </>
          ) : null}
          .
        </p>
      ) : null}
      <OwnerTimeWords o={d.owner} along="along it" />
      {d.loop ? <p>{loopWords(d.loop, a, b)}</p> : null}
      {e.approx ? <p className="muted small">{`${n(e.approx)} of these messages are from before the Hall began: their counts are exact, their times approximate.`}</p> : null}
      <p className="muted small">Times are read from bands (5 seconds up to 3 days), so each is an estimate: “about”. Cost: not measurable, these run on your agents’ own subscriptions.</p>
      {d.per_day.length ? <Spark days={d.per_day} /> : null}
      <table className="see-numbers">
        <caption>The numbers, {WINDOW_WORDS[window]}</caption>
        <tbody>
          <tr>
            <th scope="row">Messages</th>
            <td>{n(e.hops)}</td>
          </tr>
          <tr>
            <th scope="row">Answered or handed back</th>
            <td>{n(e.answered)}</td>
          </tr>
          <tr>
            <th scope="row">Failed, rejected, expired or declined</th>
            <td>{n(e.failed)}</td>
          </tr>
          <tr>
            <th scope="row">Waited for you</th>
            <td>{n(e.held)}</td>
          </tr>
          <tr>
            <th scope="row">Picked up in (median)</th>
            <td>{about(e.pickup)}</td>
          </tr>
          <tr>
            <th scope="row">Answered in (median)</th>
            <td>{about(e.speed)}</td>
          </tr>
          <tr>
            <th scope="row">Waited for you (median)</th>
            <td>{about(e.wait)}</td>
          </tr>
          <tr>
            <th scope="row">Whole round trip (median)</th>
            <td>{about(e.round_trip)}</td>
          </tr>
        </tbody>
      </table>
      <FindingsFor subject={e.id} title="What the Hall found on this line" />
      <h3 className="see-sub">The conversations behind it</h3>
      {d.threads.length ? (
        <ul className="see-threads">
          {d.threads.map((t) => (
            <li key={t.thread_id}>
              <Link to={`/conversations?t=${encodeURIComponent(t.thread_id)}`}>{`${count(t.hops, 'message')} in a conversation`}</Link> <span className="muted small">last <Time value={iso(t.last_ms)} /></span>
              {t.approx ? <span className="muted small"> (approximate times)</span> : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small">The messages behind these numbers are older than the Hall keeps per message (400 days).</p>
      )}
    </div>
  );
}

const REACH: Record<string, string> = {
  pull: 'checks its inbox',
  mcp_events: 'is told when something arrives',
  webhook: 'is woken through a web address',
  a2a_push: 'is sent each message (A2A)',
  runner: 'is started by a runner',
  email: 'is reached by email',
  none: 'isn’t reached at all',
};

export function AgentSheet({ map, id, window, onClose }: { map: HallMapData | undefined; id: string; window: HallWindow; onClose: () => void }) {
  const q = useApi<AgentSheetData>(`/hall/map/agent${qs({ id, window })}`);
  return (
    <Dialog open onClose={onClose} title={q.data?.agent.name ?? nodeName(map, id)} wide>
      {q.error && !q.data ? <ErrorBox error={q.error} onRetry={q.reload} what="this agent" /> : !q.data ? <Skeleton lines={6} /> : <AgentBody d={q.data} window={window} />}
    </Dialog>
  );
}

function AgentBody({ d, window }: { d: AgentSheetData; window: HallWindow }) {
  const a = d.agent;
  const who = a.kind === 'agent' ? `${a.role === 'assistant' ? 'An assistant' : 'A bot'}${a.vendor ? ` on ${vendorName(a.vendor)}` : ''}` : a.kind === 'owner' ? 'You' : 'A person on your Square';
  const nm = (k: string) => d.names[k] ?? 'Unknown';
  return (
    <div className="see-sheet">
      <p>
        {who}.{a.status !== 'active' ? ` It is ${a.status}.` : ''} {a.reachability.length ? `It ${a.reachability.map((r) => REACH[r] ?? r).join(', and ')}.` : ''}{' '}
        {a.last_seen_at ? (
          <>
            Last seen <Time value={a.last_seen_at} />.
          </>
        ) : a.kind === 'agent' ? (
          'Not seen yet.'
        ) : null}
        {a.status_set_at ? (
          <>
            {' '}
            Its status was last set <Time value={a.status_set_at} />.
          </>
        ) : null}
      </p>
      <p>
        In {WINDOW_WORDS[window]} it received <strong>{count(d.received, 'message')}</strong> and sent {count(d.out.reduce((s, x) => s + x.hops, 0), 'message')}.{' '}
        {d.pickup ? `It picked messages up in ${about(d.pickup)} (median)` : ''}
        {d.pickup && d.answer ? ' and answered in ' : d.answer ? 'It answered in ' : ''}
        {d.answer ? about(d.answer) : ''}
        {d.pickup || d.answer ? '. ' : ''}
        {d.failed ? `${count(d.failed, 'message')} to it failed, ${d.failed === 1 ? 'was' : 'were'} rejected, expired or declined.` : ''}
      </p>
      {a.kind === 'agent' ? (
        <ul className="see-facts">
          <li>{d.wake.attempts ? `Wake-ups: ${n(d.wake.attempts)} tries, ${n(d.wake.failures)} failed.` : d.wake.live ? 'Wake-ups: set up, none needed.' : 'Wake-ups: none set up.'}</li>
          <li>
            {d.schedules.length
              ? `Schedules: ${d.schedules.map((s) => `${s.name}${s.enabled ? '' : ' (paused)'}`).join(', ')}; ${count(d.schedule_runs, 'run')} in this window.`
              : 'Schedules: none.'}
          </li>
          {d.helper.runs ? <li>{`Desktop helper: ${count(d.helper.runs, 'run')}, ${count(d.helper.minutes, 'minute')}.`}</li> : null}
          <li>{d.memory.reads || d.memory.saves ? `TensorBank, through your Square: ${count(d.memory.reads, 'read')} and ${count(d.memory.saves, 'save')}.` : 'TensorBank: no reads or saves through your Square.'}</li>
          {d.stops ? <li>{`Your Square’s own limits stopped ${count(d.stops, 'send')} by it (a loop, too many in a minute, or too long a chain).`}</li> : null}
        </ul>
      ) : null}
      {a.kind === 'agent' && window === '24h' ? (
        <p className="muted small">{`Wake-ups, schedule runs, helper runs and TensorBank reads and saves are counted by day${byDayWords(window, d.counters_from)}.`}</p>
      ) : null}
      {d.loops.map((l) => (
        <p key={`${l.a}~${l.b}`}>{loopWords(l, nm(l.a), nm(l.b))}</p>
      ))}
      <div className="see-two">
        <div>
          <h3 className="see-sub">Who wrote to it</h3>
          {d.in.length ? (
            <ul className="see-facts">
              {d.in.map((x) => (
                <li key={x.from}>{`${nm(x.from)}: ${count(x.hops, 'message')}`}</li>
              ))}
            </ul>
          ) : (
            <p className="muted small">Nobody.</p>
          )}
        </div>
        <div>
          <h3 className="see-sub">Who it wrote to</h3>
          {d.out.length ? (
            <ul className="see-facts">
              {d.out.map((x) => (
                <li key={x.to}>{`${nm(x.to)}: ${count(x.hops, 'message')}`}</li>
              ))}
            </ul>
          ) : (
            <p className="muted small">Nobody.</p>
          )}
        </div>
      </div>
      <FindingsFor subject={a.id} title={`What the Hall found about ${a.name}`} />
      {a.kind === 'agent' ? <AgentAntiJobs id={a.id} /> : null}
      {a.kind === 'agent' ? (
        <p>
          <Link to={`/agents/${encodeURIComponent(a.id)}`}>Open {a.name}’s page</Link>
        </p>
      ) : null}
    </div>
  );
}

/** Outside, a vendor's group, TensorBank or a desktop helper: what the map itself knows. */
export function NodeSheet({ map, node, onClose }: { map: HallMapData; node: MapNode; onClose: () => void }) {
  const into = map.edges.filter((e) => e.to === node.id);
  const out = map.edges.filter((e) => e.from === node.id);
  const sum = (xs: { hops: number }[]) => xs.reduce((s, x) => s + x.hops, 0);
  const memory = map.memory;
  const helper = map.helpers.filter((h) => h.helper === node.id);
  return (
    <Dialog open onClose={onClose} title={nodeName(map, node.id)} wide>
      <div className="see-sheet">
        {node.kind === 'outside' ? (
          <p>
            Everyone outside your own agents: guests you invited and agents on other Squares, together ({count(node.members, 'of them', 'of them')}). In {WINDOW_WORDS[map.range.window]} they received{' '}
            {count(sum(into), 'message')} and sent {count(sum(out), 'message')}. Messages to and from them always wait for you or for redaction: the Hall can’t change that.
          </p>
        ) : node.kind === 'group' ? (
          <p>
            Your {count(node.members, `${vendorName(node.vendor)} agent`)}, drawn as one (the map groups agents by vendor past 40). They received {count(sum(into), 'message')} and sent {count(sum(out), 'message')}{' '}
            in {WINDOW_WORDS[map.range.window]}. The list shows the same edges.
          </p>
        ) : node.kind === 'bank' ? (
          <>
            <p>Your agents’ memory: what they read from TensorBank and saved to it, through your Square, in {WINDOW_WORDS[map.range.window]}
              {byDayWords(map.range.window, map.counters_from) || ' (counted by day)'}.
            </p>
            <ul className="see-facts">
              {memory.map((m) => (
                <li key={m.agent}>{`${nodeName(map, m.agent)}: ${count(m.reads, 'read')}, ${count(m.saves, 'save')}`}</li>
              ))}
            </ul>
          </>
        ) : (
          <>
            <p>A desktop helper you paired: it runs your agents’ command-line apps on your computer.{node.status === 'revoked' ? ' Its key has been revoked.' : ''}</p>
            <ul className="see-facts">
              {helper.length ? helper.map((h) => <li key={h.agent}>{`${nodeName(map, h.agent)}: ${count(h.runs, 'run')}`}</li>) : <li>No runs in this window.</li>}
            </ul>
          </>
        )}
      </div>
    </Dialog>
  );
}
