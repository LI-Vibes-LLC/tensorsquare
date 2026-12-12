import { AddToBench } from '../hall/AddToBench';
import { useEffect, useState } from 'react';
import { Badge, Button, Empty, ErrorBox, Icon, Skeleton, Time, useToast } from '@tensorsquare/ui';
import { Link, useLocation } from '@tensorsquare/shell';
import { api } from '../api';
import { useAction, useApi } from '../hooks';
import { HeldCard } from '../components/HeldCard';
import { Crumbs, Views, WORK_VIEWS } from '../components/Wayfinding';
import { focusResult, focusWhenDrawn } from '../destinations';
import type { TodayData } from '../types';
import { eventWords, saysWords } from '../words';

// Hand-offs (S6, server: handoffs.ts): one page per hand-off, with what was handed over, every message about it, the
// holder's status, the result and its history; and the list, with "waiting on <agent> for <time>". Nothing is
// reassigned automatically; a reply here goes to the agent holding it (and wakes it), mediated as any message.

interface Item {
  message_id: string;
  goal: string;
  from: { id: string; name: string };
  to: { id: string; name: string } | null;
  state: 'open' | 'returned';
  sent_at: string;
  returned_at: string | null;
  /** Its delivery to the receiver: held for you, rejected, or on its way and with them. */
  delivery: string | null;
}

interface Detail extends Item {
  questions: string[];
  record_ids: string[];
  /** The project it names, as written. */
  project: string | null;
  /** The hand-off as written and as its receiver got it, whichever page of the conversation is read (QC5-3); `complete`:
   * goal, questions, project and records are the whole of it as written (QC5-4). */
  handed: { original: string; delivered: string | null; edited: boolean; complete: boolean };
  thread_id: string | null;
  messages: { id: string; sender_id: string; created_at: string; versions: { id: string; kind: string; body: string }[]; deliveries?: { recipient_id: string; version_id: string | null }[] }[];
  earlier: string | null;
  names: Record<string, string | null>;
  result: string | null;
  history: { type: string; actor: string; at: string }[];
}

/** A hand-off's history in its own words where the event means something particular here (words.ts for the rest). */
const HISTORY_WORDS: Record<string, string> = {
  'message.submitted': 'Handed over',
  'handoff.opened': 'Opened by the agent it was handed to',
  'handoff.returned': 'Handed back',
};

export function Handoffs() {
  const loc = useLocation();
  const id = loc.path.startsWith('/handoffs/') ? loc.path.slice('/handoffs/'.length) : null;
  return id ? <HandoffPage id={id} /> : <HandoffList />;
}

function Waiting({ h }: { h: Item }) {
  // Handed back is where it stands, not how it went (the agent may hand back work it couldn't finish): a plain badge.
  if (h.state === 'returned') return <Badge tone="neutral">Handed back {h.returned_at ? <Time value={h.returned_at} /> : null}</Badge>;
  if (h.delivery === 'held') return <Badge tone="warn">Held for you: not with {h.to?.name ?? 'the agent'} yet</Badge>;
  if (h.delivery === 'rejected') return <Badge tone="neutral">Rejected: it never reached {h.to?.name ?? 'the agent'}</Badge>;
  return (
    <Badge tone="info">
      Waiting on {h.to?.name ?? 'an agent'} · sent <Time value={h.sent_at} />
    </Badge>
  );
}

/** Where a hand-off stands, as the list groups them: what waits for the owner first; last, those that ended without a
 * result (rejected by the owner, or never delivered), so every hand-off has a group to be found in. */
const GROUPS: { id: 'held' | 'open' | 'returned' | 'ended'; title: string; short: string; tone: 'warn' | 'info' | 'ok' | 'neutral'; says: string }[] = [
  { id: 'held', title: 'Held for you', short: 'held for you', tone: 'warn', says: 'Waiting for your approval: the agent doesn’t have it yet. Its page is where you decide.' },
  { id: 'returned', title: 'Handed back', short: 'handed back', tone: 'neutral', says: 'What came back is on each one’s page.' },
  { id: 'open', title: 'With an agent', short: 'with an agent', tone: 'info', says: 'Handed over: the agent has it, or will when it next checks in.' },
  { id: 'ended', title: 'Ended without a result', short: 'ended', tone: 'neutral', says: 'Rejected by you, or never delivered: nothing came of these. The agent that sent one can hand it over again.' },
];
/** A delivery that will never arrive: the owner rejected it, or it failed. */
const ENDED = new Set(['rejected', 'failed']);
const groupOf = (h: Item): (typeof GROUPS)[number]['id'] => (h.state === 'returned' ? 'returned' : h.delivery === 'held' ? 'held' : h.delivery && ENDED.has(h.delivery) ? 'ended' : 'open');
/** As many rows of "With an agent" as the list opens with (the group can run to a page's hundred). */
const OPEN_ROWS = 6;

/** A row's own words, after its group has said where it stands and the row from whom to whom: since when (and, for one
 * that ended, how). */
function RowWhen({ h }: { h: Item }) {
  if (h.state === 'returned')
    return (
      <>
        Handed back {h.returned_at ? <Time value={h.returned_at} /> : null}
      </>
    );
  return (
    <>
      {h.delivery === 'rejected' ? 'Rejected by you · sent' : h.delivery === 'failed' ? 'Couldn’t be delivered · sent' : 'Sent'} <Time value={h.sent_at} />
    </>
  );
}

function HandoffList() {
  // A page at a time, Older and Newer (final QC2-8): the cursors of the pages above this one.
  const [cursors, setCursors] = useState<string[]>([]);
  const before = cursors.at(-1);
  const q = useApi<{ handoffs: Item[]; next: string | null }>(`/handoffs${before ? `?before=${encodeURIComponent(before)}` : ''}`);
  // One agent's hand-offs alone (those it handed over and those handed to it), chosen from the agents on this page.
  const [who, setWho] = useState('');
  // "With an agent" opens with its newest few; the rest one press away.
  const [allOpen, setAllOpen] = useState(false);
  const list = q.data?.handoffs ?? [];
  const agents = [...new Map(list.flatMap((h) => (h.to ? [h.from, h.to] : [h.from])).map((a) => [a.id, a.name])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const whoName = agents.find(([id]) => id === who)?.[1];
  const shown = whoName ? list.filter((h) => h.from.id === who || h.to?.id === who) : list;
  const paged = cursors.length > 0 || !!q.data?.next;
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Hand-offs</h1>
          <p className="muted">Work one agent handed to another: who holds each, for how long, and what came of it.</p>
        </div>
      </div>
      <Views label="Work" views={WORK_VIEWS} current="/handoffs" />
      {q.error ? <ErrorBox error={q.error} onRetry={q.reload} what="the hand-offs" /> : null}
      {!q.data ? (
        q.error ? null : <Skeleton lines={4} />
      ) : q.data.handoffs.length === 0 ? (
        <Empty icon="send" title="No hand-offs yet">
          When one of your agents hands work to another, it shows here.
        </Empty>
      ) : (
        <>
          {/* The list in one line: how many stand where, each a jump to its group (so the last group is never a long
              scroll away), and whose hand-offs are shown. */}
          <div className="handoff-bar">
            {/* The counts are said once, here, each a jump to its group; a list longer than a page says which page. */}
            {paged ? <span className="small muted handoff-paged">{cursors.length ? 'An older 100:' : 'The newest 100:'}</span> : null}
            <ul className="group-jumps handoff-jumps small" aria-label="Hand-offs by where they stand">
              {GROUPS.map((g) => {
                const n = shown.filter((h) => groupOf(h) === g.id).length;
                return n === 0 ? null : (
                  <li key={g.id}>
                    <a
                      href={`#handoffs-${g.id}`}
                      onClick={(e) => {
                        e.preventDefault();
                        focusResult(`handoffs-${g.id}`);
                      }}
                    >
                      <strong>{n}</strong> {g.short}
                    </a>
                  </li>
                );
              })}
            </ul>
            <label className="handoff-who small">
              <span>Show</span>
              <select value={whoName ? who : ''} onChange={(e) => setWho(e.target.value)} aria-label="Whose hand-offs to show">
                <option value="">every agent’s</option>
                {agents.map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}’s
                  </option>
                ))}
              </select>
            </label>
          </div>
          {shown.length === 0 ? (
            <Empty
              icon="send"
              title={`None of ${whoName}’s on this page`}
              action={
                <Button size="sm" onClick={() => setWho('')}>
                  Show every agent’s
                </Button>
              }
            />
          ) : (
            // Grouped by where each stands (what waits for you first), the state said once as its group's heading; a row
            // is what was handed over (it opens its page), from whom to whom, and since when.
            <div className="card handoff-groups">
              {GROUPS.map((g) => {
                const rows = shown.filter((h) => groupOf(h) === g.id);
                const capped = g.id === 'open' && !allOpen && rows.length > OPEN_ROWS + 2;
                return rows.length === 0 ? null : (
                  <section key={g.id} className="handoff-group" aria-labelledby={`handoffs-${g.id}`}>
                    <div className="handoff-group-head">
                      <h2 id={`handoffs-${g.id}`}>{g.title}</h2>
                      <span className="muted small">{g.says}</span>
                    </div>
                    <ul className="plain-list handoff-rows" id={`handoff-rows-${g.id}`}>
                      {(capped ? rows.slice(0, OPEN_ROWS) : rows).map((h) => (
                        <li key={h.message_id} className="switch-row">
                          <span className="handoff-row-text">
                            <Link to={`/handoffs/${h.message_id}`} className="handoff-link">
                              {h.goal.split('\n')[0] || 'A hand-off'}
                            </Link>
                            <span className="muted small">
                              {h.from.name} → {h.to?.name ?? 'an agent'}
                            </span>
                          </span>
                          <span className="muted small handoff-row-when">
                            <RowWhen h={h} />
                          </span>
                        </li>
                      ))}
                    </ul>
                    {capped ? (
                      <button
                        type="button"
                        className="group-more"
                        aria-expanded={false}
                        onClick={() => {
                          setAllOpen(true);
                          focusWhenDrawn(() => document.querySelectorAll<HTMLElement>('#handoff-rows-open a.handoff-link')[OPEN_ROWS]);
                        }}
                      >
                        Show {rows.length - OPEN_ROWS} more with an agent
                        <Icon name="chevron" size={13} className="nav-caret" />
                      </button>
                    ) : null}
                  </section>
                );
              })}
            </div>
          )}
        </>
      )}
      {q.data && (cursors.length || q.data.next) ? (
        <div className="composer-row">
          {cursors.length ? (
            <Button size="sm" onClick={() => setCursors((c) => c.slice(0, -1))}>
              Newer
            </Button>
          ) : null}
          {q.data.next ? (
            <Button size="sm" onClick={() => setCursors((c) => [...c, q.data!.next!])}>
              Older
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function HandoffPage({ id }: { id: string }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [before, setBefore] = useState<string | null>(null);
  const q = useApi<Detail>(`/handoffs/${encodeURIComponent(id)}${before ? `?before=${encodeURIComponent(before)}` : ''}`);
  const status = useApi<{ statuses: { agent: { id: string }; state: string; note: string }[] }>('/agent-status');
  const [text, setText] = useState('');
  const held = useApi<TodayData>(q.data?.delivery === 'held' && q.data.state === 'open' ? '/today' : null);
  // Its result seen (only once it is handed back and the page has it).
  const returned = q.data?.state === 'returned';
  useEffect(() => {
    if (returned) void api.post(`/handoffs/${encodeURIComponent(id)}/seen`).catch(() => undefined);
  }, [id, returned]);
  if (q.error) return <div className="page"><ErrorBox error={q.error} onRetry={q.reload} what="this hand-off" /></div>;
  if (!q.data) return <div className="page"><Skeleton lines={6} /></div>;
  const h = q.data;
  // Held for the owner: the held message itself, decided here as on Today (the same card).
  const heldItem = h.delivery === 'held' ? held.data?.held_items.find((i) => i.message_id === h.message_id) : undefined;
  const holder = h.to ? status.data?.statuses.find((s) => s.agent.id === h.to!.id) : undefined;
  // The hand-off as released to its receiver, beside the original the part above is read from (QC1-8): when you edited it
  // before releasing it, the edited version is what it got, and it is shown in the conversation, said so. Both come with
  // the hand-off itself (QC5-3), so a long conversation paged past it tells the same account of it.
  const edited = h.handed.edited;
  const released = h.handed.delivered;
  // Whether the conversation shows the hand-off's own message on this page: when it doesn't, an edited version is shown
  // here, above, as the version its receiver got.
  const handedHere = h.messages.some((m) => m.id === h.message_id);
  // A reply to the agent that has it, or had it: the same message route whether it is still with the agent or handed
  // back, mediated as any message, and it wakes the agent. One box on the page: under what came back once it has, at
  // the conversation's foot until then.
  const reply =
    h.thread_id && h.to ? (
      <div className="composer-row handoff-reply">
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={h.state === 'returned' ? `Ask ${h.to.name} for more, or say what to do next: your reply wakes it` : `Reply to ${h.to.name}: your reply wakes it`}
          aria-label={`Reply to ${h.to.name}`}
        />
        <Button
          variant="primary"
          icon="send"
          disabled={!text.trim()}
          busy={busy === 'reply'}
          onClick={() => void run('reply', async () => (await api.post(`/threads/${h.thread_id}/messages`, { to: [h.to!.id], text }), setText(''), q.reload()), `Reply sent to ${h.to!.name}.`)}
        >
          Reply
        </Button>
      </div>
    ) : null;
  // What the page shows of the hand-back above the conversation: the agent's result as it wrote it, and the message the
  // Square made of it for the conversation ("Handed back: …"). Either is the same words, said once.
  const backText = h.result ? h.result.trim() : null;
  const isBack = (body: string) => backText !== null && (body.trim() === backText || body.trim() === `Handed back: ${backText}`);
  return (
    <div className="page" style={{ maxWidth: 820 }}>
      <div className="page-head">
        <div>
          <Crumbs
            trail={[
              { to: '/work', label: 'Work' },
              { to: '/handoffs', label: 'Hand-offs' },
            ]}
            here={{ to: `/handoffs/${id}`, label: 'This hand-off' }}
          />
          <h1>{h.goal.split('\n')[0] || 'A hand-off'}</h1>
          <p className="muted">
            {h.from.name} → {h.to?.name ?? 'an agent'} <Waiting h={h} /> <AddToBench kind="handoff" id={id} />
          </p>
        </div>
      </div>
      {/* First, where it stands: what came back; or that it waits for the owner (and where to decide it), never reached
          the agent, or is with the agent, with what that agent says it is doing (its own words about itself). */}
      {h.result ? (
        // Plain, never the green of success: the Square can't tell finished work from work handed back undone (these
        // are the agent's own words, and "I fixed neither" is a result too). What to do next is here, with the reply.
        <div className="callout tone-neutral handoff-now handoff-back">
          <Icon name="inbox" />
          <div className="callout-body">
            <div className="callout-title">What {h.to?.name ?? 'the agent'} handed back</div>
            <div className="untrusted">{h.result}</div>
            {/* Seen is not settled: an agent's report is never taken for a decision. */}
            <p className="handoff-next small">
              <strong>Seen, not settled:</strong> these are {h.to?.name ?? 'the agent'}’s own words, and opening this page approves nothing.
            </p>
            {reply}
            {h.thread_id ? (
              <p className="small handoff-open">
                <Link to={`/conversations?t=${h.thread_id}`}>Open the whole conversation</Link>
              </p>
            ) : null}
          </div>
        </div>
      ) : h.delivery === 'held' ? (
        <div className="callout tone-warn handoff-now">
          <Icon name="alert" />
          <div className="callout-body">
            <div className="callout-title">Held for your approval: {h.to?.name ?? 'the agent'} doesn’t have it yet</div>
            <div>
              {heldItem ? (
                'Approve it as it is, edit it first or reject it, just below: it is the same held message as on Today.'
              ) : (
                <>
                  Approve, edit or reject it under <Link to="/?show=held-messages">Today › Held messages</Link>.
                </>
              )}
            </div>
          </div>
        </div>
      ) : h.delivery === 'rejected' ? (
        <div className="callout tone-neutral handoff-now">
          <Icon name="x" />
          <div className="callout-body">
            <div className="callout-title">Rejected: it never reached {h.to?.name ?? 'the agent'}</div>
            <div>Nothing was handed over. {h.from.name} can hand it over again.</div>
          </div>
        </div>
      ) : (
        <div className="callout tone-info handoff-now">
          <Icon name="clock" />
          <div className="callout-body">
            <div className="callout-title">
              Waiting on {h.to?.name ?? 'an agent'}: handed over <Time value={h.sent_at} />
            </div>
            {holder ? (
              <div>
                {h.to?.name} {saysWords(holder.state)}
                {holder.note ? (
                  <>
                    : <span className="untrusted">“{holder.note}”</span>
                  </>
                ) : (
                  '.'
                )}
              </div>
            ) : null}
          </div>
        </div>
      )}
      {heldItem ? (
        // Held for the owner: what was handed over is the held message itself, shown once, where it is decided.
        <section className="handoff-held" aria-labelledby="handed-over-h">
          <h2 className="small" id="handed-over-h">
            What was handed over: {h.from.name}’s message, waiting for you
          </h2>
          <HeldCard
            item={heldItem}
            onDone={() => {
              q.reload();
              held.reload();
              focusResult(document.querySelector<HTMLElement>('#main h1'));
            }}
          />
          {h.record_ids.length ? <p className="small muted">{h.record_ids.length} TensorBank record{h.record_ids.length === 1 ? '' : 's'} handed over with it.</p> : null}
        </section>
      ) : (
        <section className="card">
          <h2 className="small">{edited ? `What ${h.from.name} handed over, as first written` : `What was handed over (${h.from.name}’s words)`}</h2>
          {edited ? (
            <p className="small muted">
              You edited it before it reached {h.to?.name ?? 'the agent'}: the version it got is {handedHere ? 'in the conversation below' : 'under this'}.
            </p>
          ) : null}
          <p className="untrusted">{h.goal}</p>
          {h.questions.length ? (
            <>
              <p className="small muted handoff-sub">Questions it left open</p>
              <ul className="plain-list small">
                {h.questions.map((x, i) => (
                  <li key={i} className="untrusted">
                    {x}
                  </li>
                ))}
              </ul>
            </>
          ) : null}
          {/* Its project and each record it names, by name and id (QC5-4): with the goal and questions, the whole of what
              was handed over, so the conversation can say it once. */}
          {h.project ? (
            <p className="small muted handoff-sub">
              Project: <span className="untrusted">{h.project}</span>
            </p>
          ) : null}
          {h.record_ids.length ? (
            <p className="small muted">
              {h.record_ids.length} TensorBank record{h.record_ids.length === 1 ? '' : 's'} handed over:{' '}
              {h.record_ids.map((r, i) => (
                <span key={r}>
                  {i ? ', ' : null}
                  <Link to={`/bank/library?r=${encodeURIComponent(r)}`}>
                    <code>{r}</code>
                  </Link>
                </span>
              ))}
            </p>
          ) : null}
          {edited && !handedHere && released !== null ? (
            <>
              <p className="small muted handoff-sub">The version {h.to?.name ?? 'the agent'} got, as you edited it</p>
              <div className="untrusted" style={{ whiteSpace: 'pre-wrap' }}>
                {released}
              </div>
            </>
          ) : null}
        </section>
      )}
      <section className="card">
        <h2 className="small">The conversation</h2>
        {h.earlier ? (
          <Button size="sm" onClick={() => setBefore(h.earlier)}>
            Earlier messages
          </Button>
        ) : before ? (
          <Button size="sm" onClick={() => setBefore(null)}>
            Latest messages
          </Button>
        ) : null}
        {h.messages.length === 0 ? (
          <p className="muted small">No messages you can see yet.</p>
        ) : (
          <ul className="plain-list small">
            {h.messages.map((m) => {
              // What this page already shows in full (the hand-off itself, what was handed back) is one line here,
              // saying where it is; every other message is shown whole.
              const isHanded = m.id === h.message_id;
              const body = (isHanded ? released : undefined) ?? m.versions.at(-1)?.body ?? '';
              // The hand-off is said once, above, only while what is above is what was released, and all of it (QC5-4):
              // an edited one is shown here whole, as the version its receiver got, and so is one whose words above
              // aren't the whole message.
              const above = isHanded ? (edited || !h.handed.complete ? null : 'handed this over') : isBack(body) ? 'handed it back' : null;
              return (
                <li key={m.id}>
                  <strong>{h.names[m.sender_id] ?? 'Removed'}</strong> {above ? `${above} ` : isHanded ? (edited ? 'handed this over, as you edited it ' : 'handed this over ') : null}
                  <span className="muted">
                    · <Time value={m.created_at} />
                    {above ? ' · shown above' : null}
                  </span>
                  {above ? null : (
                    <div className="untrusted" style={{ whiteSpace: 'pre-wrap' }}>
                      {body}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {h.state === 'open' ? reply : null}
      </section>
      <section className="card">
        <h2 className="small">History</h2>
        <ul className="plain-list small">
          {h.history.map((e, i) => (
            <li key={i}>
              {HISTORY_WORDS[e.type] ?? eventWords(e.type)}{' '}
              <span className="muted">
                · <Time value={e.at} />
              </span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
