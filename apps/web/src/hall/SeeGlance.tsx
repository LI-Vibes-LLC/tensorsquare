import { Link } from '@tensorsquare/shell';
import { Icon } from '@tensorsquare/ui';
import { about, count, dur, type HallGlance } from './seeTypes';

// The Overview's week (H1): sentences first, as the spec's example reads. What was exchanged and how fast
// answers came; what waited for the owner and for how long, and whether that wait is most of the time; human review time
// in its two parts, waiting and attention (the owner's "key number"); and what the map shows that is worth a look (loops,
// the slowest line, the busiest pair), each a link to its place on the map. Findings ("things that need you") are H2's.

interface Week {
  from: string;
  hops: number;
  approx: number;
  pairs: number;
  with_you: number;
  held: number;
  answered: number;
  stops: number;
}

const n = (v: number) => v.toLocaleString();

export function GlanceCard({ week, g, days, heldNow = 0 }: { week: Week; g: HallGlance; days: number; heldNow?: number }) {
  const name = (id: string) => g.names[id] ?? 'Unknown';
  const w = g.waited;
  const by = [w.by.held_message ? count(w.by.held_message, 'message') : null, w.by.effect ? count(w.by.effect, 'action', 'actions') : null, w.by.change_card ? count(w.by.change_card, 'drafted change') : null].filter(Boolean);
  const edge = (from: string, to: string) => `/hall/map?edge=${encodeURIComponent(`${from}>${to}`)}`;
  const looks: { key: string; to: string; text: string }[] = [];
  if (g.loops.top) {
    const l = g.loops.top;
    looks.push({ key: 'loop', to: edge(l.a, l.b), text: `${name(l.a)} and ${name(l.b)} went back and forth ${count(l.times, 'time')} in one conversation or another, ${l.rounds_avg} rounds each on average.` });
  }
  if (g.slowest) looks.push({ key: 'slow', to: edge(g.slowest.from, g.slowest.to), text: `${name(g.slowest.from)}’s messages to ${name(g.slowest.to)} took the longest to answer: ${about(g.slowest.speed)} (median).` });
  if (g.busiest) looks.push({ key: 'busy', to: edge(g.busiest.from, g.busiest.to), text: `The busiest line between agents: ${name(g.busiest.from)} to ${name(g.busiest.to)}, ${count(g.busiest.hops, 'message')}.` });
  return (
    <section className="card hall-sentences" aria-labelledby="hall-week-h">
      <h2 id="hall-week-h">This week in your Hall</h2>
      {week.hops === 0 ? (
        <p>No messages in the last seven days. The Hall’s record goes back {count(days, 'day')}: see below.</p>
      ) : (
        <p>
          Your agents and you exchanged <strong>{count(week.hops, 'message')}</strong>
          {week.pairs ? (
            <>
              {' '}
              across <strong>{count(week.pairs, 'pair')}</strong> of agents
            </>
          ) : null}
          .{' '}
          {g.answer ? (
            <>
              Answers took a median of <strong>{about(g.answer)}</strong>.
            </>
          ) : (
            'Nothing was answered yet.'
          )}
        </p>
      )}
      {/* What waited for you, whether or not messages went this week (actions and drafted changes wait too: QC-h1-14). */}
      {w.items ? (
        <p>
          <strong>{count(w.items, 'item')}</strong> waited for you{by.length > 1 ? ` (${by.join(', ')})` : ''}, for a median of <strong>{dur(w.wait_median_ms ?? 0)}</strong>
          {g.wait_share !== null && g.wait_share >= 0.5 ? ': that wait is most of the time those messages took, from sending to answer.' : '.'}
          {heldNow ? <> {count(heldNow, 'message')} {heldNow === 1 ? 'is' : 'are'} held for you now: <Link to="/">Today</Link> has {heldNow === 1 ? 'it' : 'them'}.</> : null}
        </p>
      ) : heldNow ? (
        // a4-16: what waits now, before any decision is counted (the first hand-off is usually held for you).
        <p>
          <strong>{count(heldNow, 'message')}</strong> {heldNow === 1 ? 'is' : 'are'} held for you now, not decided yet: <Link to="/">Today</Link> has {heldNow === 1 ? 'it' : 'them'}.
        </p>
      ) : (
        <p>You decided nothing this week that had waited for you.</p>
      )}
      {w.items ? (
        <p>
          <strong>Human review time.</strong> Waiting: {dur(w.wait_total_ms)} in all. Your attention:{' '}
          {w.attention.measured
            ? `about ${dur(w.attention.total_ms)} in all, a median of ${dur(w.attention.median_ms ?? 0)} each, measured on ${n(w.attention.measured)} of ${n(w.items)} (from when you first had one at least half on screen to your decision, at most 10 minutes each).`
            : 'not measured yet (it counts from when an item is on your screen in this app).'}
        </p>
      ) : null}
      {week.stops ? (
        <p>
          Your Square’s own limits stopped <Link to={`/hall/stops?since=${week.from}`}>{count(week.stops, 'send')}</Link> (the same message again, too many in a minute, or too long a chain between agents).
        </p>
      ) : null}
      {week.approx ? <p className="muted small">{`${n(week.approx)} of these ${week.approx === 1 ? 'is' : 'are'}`} rebuilt from before the Hall began: their counts are exact, their times <strong>approximate</strong>.</p> : null}
      {looks.length ? (
        <>
          <h3 className="see-sub">Worth a look on the map</h3>
          <ul className="see-looks">
            {looks.map((x) => (
              <li key={x.key}>
                <Link to={x.to}>{x.text}</Link>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <p className="hall-actions">
        <Link to="/hall/map" className="btn btn-secondary btn-md">
          <Icon name="graph" /> Open the map
        </Link>
      </p>
    </section>
  );
}
