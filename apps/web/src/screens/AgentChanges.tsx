import { useEffect, useMemo, useState } from 'react';
import { Badge, Button, Empty, ErrorBox, Icon, Skeleton, Time, useToast } from '@tensorsquare/ui';
import { Link } from '@tensorsquare/shell';
import { api } from '../api';
import { focusResult, focusWhenDrawn } from '../destinations';
import { useAction, useApi } from '../hooks';
import { ACTIVITY_VIEWS, Views } from '../components/Wayfinding';
import { forgetWaiting, readSwitchOffs, SWITCHED_OFF, type SwitchOff } from '../waiting';
import { threadTitle, vendorWords } from '../words';

// Changes by agents (S7, server: agentchanges.ts): what your agents changed, from history (the Square's) and TensorBank's
// own log, each with the way to undo it where there is one. What can still be undone comes first, in each section, and is
// counted at the top (the count Today gives); what can't be (mostly messages already delivered) is folded under it, each
// row still saying why. Undoing means something different for each kind of change, so each row's button is named for
// what pressing it does ("Cancel the work item", "Decline the card", "Archive the record"); what undoing is in general
// is said once per section. It is your own call and a new history entry; nothing is erased. A change just undone stays
// where it was, saying what happened and how to put it back; one that takes something out of a public feed asks first.

interface Row {
  key: string;
  at: string;
  agent: { id: string; name: string };
  says: string;
  target: string | null;
  target_label: string | null;
  link: string | null;
  undo: 'possible' | 'done' | null;
  undoes: string | null;
  /** What Undo does, as the Square's operation ('bank_archive': archived; 'bank_revert': the earlier version put back). */
  undo_op?: string | null;
  note: string | null;
  /** The public feeds serving the record now (TensorBank rows). */
  published_in?: { id: string; slug: string }[];
  switch_off?: SwitchOff | null;
}
interface Section {
  changes: Row[];
  next: number | null;
  error?: string;
}
type Page = { square: Section; bank: Section };

const CARD = /^\/cards\/([^/?#]+)$/;
/** A row's conversation, as the server links it (`?thread=`). */
const THREAD = /^\/conversations\?thread=([^&#]+)$/;
/** Where a row's link opens: a conversation by the key Conversations selects one with (`?t=`), so it opens that
 * conversation and not only the list. */
const opens = (link: string) => link.replace(THREAD, '/conversations?t=$1');
const MESSAGE = 'sent a message';
/** No rows yet (one list, so a hook that watches its rows isn't run again by an empty one). */
const NONE: Row[] = [];

/** What a link on a row opens, in words. */
const linkWords = (link: string) =>
  link.startsWith('/cards/') ? 'Open the card' : link.startsWith('/conversations') ? 'Open the conversation' : link.startsWith('/work/') ? 'Open the work item' : link.startsWith('/bank/') ? 'Open it in TensorBank' : 'Open';

/** What undoing each kind of change does, as the name of the button that does it. */
const UNDO_DOES: Record<string, string> = {
  'sent a message': 'Reject what is still held',
  'made a work item': 'Cancel the work item',
  'proposed an edit': 'Reject the edit',
  'opened a Workbench session': 'Close the session',
  'set a wake address': 'End the wake address',
  'renewed a wake address': 'End the wake address',
  'asked to make a change through a connection': 'Reject the change',
  'asked you for a credential': 'Cancel the request',
  'drafted changes for you': 'Decline the card',
  'saved a memory in TensorBank': 'Archive the record',
  'changed a memory in TensorBank': 'Put back the earlier version',
  [SWITCHED_OFF]: 'Switch it back on',
};

/** What an undo did, said on the row once it is done (the Square's own words for each kind, agentchanges.ts UNDOES), with
 * the way to put it back where there is one. */
const UNDONE: Record<string, string> = {
  'sent a message': 'Its deliveries still held were rejected.',
  'made a work item': 'The work item is cancelled: reopen it on its page to put it back.',
  'proposed an edit': 'The proposed edit is rejected.',
  'opened a Workbench session': 'The Workbench session is closed.',
  'set a wake address': 'The wake address is ended.',
  'renewed a wake address': 'The wake address is ended.',
  'asked to make a change through a connection': 'The held change is rejected: it was not made.',
  'asked you for a credential': 'The request is cancelled.',
  'drafted changes for you': 'The card is declined: nothing on it was made.',
  'saved a memory in TensorBank': 'Archived in TensorBank, with its history: open it there to bring it back.',
  'changed a memory in TensorBank': 'The version before the agent’s is back in TensorBank.',
  [SWITCHED_OFF]: 'It is switched back on.',
};

/**
 * What the rows that name no target were done to, read from the lists that hold it (no new API): a card's changes (its
 * own lines) and the conversation a message was in.
 */
function useTargets(rows: Row[]): Map<string, string> {
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const cards = rows.filter((r) => r.link && CARD.test(r.link)).slice(0, 8);
  const talks = rows.filter((r) => r.link && THREAD.test(r.link));
  const key = [...cards, ...talks].map((r) => r.key).join(',');
  useEffect(() => {
    if (!key) return;
    let live = true;
    void (async () => {
      const out = new Map<string, string>();
      await Promise.all([
        // The conversation a message or a hand-off was in, by its title (the recent ones: one request).
        (async () => {
          if (!talks.length) return;
          const list = await api.get<{ threads: { id: string; title: string }[] }>('/threads').catch(() => null);
          const titles = new Map((list?.threads ?? []).map((t) => [t.id, t.title]));
          for (const r of talks) {
            const title = titles.get(decodeURIComponent(THREAD.exec(r.link!)![1]!));
            if (title) out.set(r.key, threadTitle(title));
          }
        })(),
        ...cards.map(async (r) => {
          const c = await api.get<{ changes: { summary: string }[] }>(`/cards/${encodeURIComponent(CARD.exec(r.link!)![1]!)}`).catch(() => null);
          if (c?.changes.length) out.set(r.key, vendorWords(c.changes.length === 1 ? c.changes[0]!.summary : `${c.changes[0]!.summary}, and ${c.changes.length - 1} more`));
        }),
      ]);
      if (live) setNames(out);
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return names;
}

/** What an assistant switched off among these rows (waiting.ts readSwitchOffs): the exact change each was recorded as,
 * what it was, and whether it can still be switched back on, as the Square sent them with the rows (after one was
 * switched back on, the page reloads them). */
function useSwitchOffs(rows: Row[]): Map<string, SwitchOff> {
  return useMemo(() => readSwitchOffs(rows), [rows]);
}

/** What was done, with what it was done to: "drafted a change for you: Add a bot, Release Watcher (xai)"; "switched
 * off the schedule Nightly tests". */
function What({ r, name }: { r: Row; name: string | undefined }) {
  if (r.says === SWITCHED_OFF && name) return <>{/^Switch off /.test(name) ? `switched off ${name.replace(/^Switch off /, '')}` : `switched something off: ${name}`}</>;
  if (r.link && CARD.test(r.link) && name) return <>drafted for you to confirm: {name}</>;
  if (r.link && THREAD.test(r.link) && name)
    return (
      <>
        {r.says} in <span className="untrusted">“{name}”</span>
      </>
    );
  return (
    <>
      {r.says}
      {r.target_label ? (
        <>
          {' '}
          <span className="untrusted">{r.target_label}</span>
        </>
      ) : null}
    </>
  );
}

/** A change in a few words, for a button's name and a message: "Cursor set a wake address". */
const told = (r: Row, name: string | undefined) => `${r.agent.name} ${r.says === SWITCHED_OFF && name ? name.replace(/^Switch off /, 'switched off ') : r.says}${r.target_label ? ` ${r.target_label}` : name && r.says !== SWITCHED_OFF ? `: ${name}` : ''}`;

function Rows({
  rows,
  names,
  offs,
  undone,
  onUndo,
  busy,
}: {
  rows: Row[];
  names: Map<string, string>;
  offs: Map<string, SwitchOff>;
  /** Undone since the page opened: kept where they were, saying what happened. */
  undone: Set<string>;
  onUndo: (r: Row) => void;
  busy: string | null;
}) {
  // A change whose undo takes something out of a public feed asks first, on its own row.
  const [asking, setAsking] = useState<string | null>(null);
  return (
    <ul className="plain-list small change-rows">
      {rows.map((r) => {
        const off = r.says === SWITCHED_OFF ? offs.get(r.key) : undefined;
        const name = off?.summary ?? names.get(r.key);
        const done = r.undo === 'done' || undone.has(r.key) || !!off?.undone;
        const can = (r.undo === 'possible' || !!off?.undoable) && !done;
        const isPublic = (r.published_in?.length ?? 0) > 0 || (!!r.note && /public feed/.test(r.note));
        // Undoing a save archives the record, and that takes it out of the feed; undoing a change puts the earlier
        // version back in TensorBank and leaves what was published in the feed (round-1 QC1-2): each is said as it is.
        const unpublishes = isPublic && r.undo_op === 'bank_archive';
        const keepsPublished = isPublic && r.undo_op === 'bank_revert';
        const feeds = r.published_in ?? [];
        const does = unpublishes ? 'Archive and unpublish' : (UNDO_DOES[r.says] ?? 'Undo');
        // What only this row has to say: that it was undone (and how to put it back), or why it can't be.
        const particular = done ? (
          undone.has(r.key) ? (
            `You undid this just now. ${UNDONE[r.says] ?? 'It is recorded in Activity.'}${keepsPublished ? ' What was published stays in your public feed until you publish the earlier version or unpublish it there.' : ''}`
          ) : (
            'You undid this.'
          )
        ) : r.says === SWITCHED_OFF ? (
          can ? null : (
            <>
              It can be switched back on under <Link to={`/agents/${r.agent.id}?show=help-with-settings`}>Changed with {r.agent.name}</Link>, on {r.agent.name}’s page.
            </>
          )
        ) : isPublic && can ? null : (
          r.note
        );
        return (
          // What was done, to what; under it, quieter, its link, when, and only what is particular to this one. What
          // undoing does is the button's own name.
          <li key={r.key} id={`change-${r.key.replace(':', '-')}`} className={done ? 'switch-row change-row change-undone' : 'switch-row change-row'}>
            <span className="change-text">
              <span className="change-what">
                <Link to={`/agents/${r.agent.id}`}>{r.agent.name}</Link> <What r={r} name={name} />
                {done ? (
                  <>
                    {' '}
                    <Badge tone="neutral" icon="undo">
                      Undone
                    </Badge>
                  </>
                ) : isPublic && can ? (
                  <>
                    {' '}
                    <Badge tone="warn">In your public feed</Badge>
                  </>
                ) : null}
              </span>
              {/* Every row has the same second line (c5): its link first, where there is one, always in the same place;
                  then when; then only what is particular to this one (it was undone; why it can't be). */}
              <span className="change-note">
                {r.link ? (
                  <>
                    <Link to={opens(r.link)}>{linkWords(r.link)}</Link>
                    <span className="change-dot"> · </span>
                  </>
                ) : null}
                <Time value={r.at} />
                {particular ? (
                  <>
                    <span className="change-dot"> · </span>
                    {particular}
                  </>
                ) : null}
              </span>
              {asking === r.key && !done ? (
                <span className="change-ask" role="group" aria-label="Undo a change that was published">
                  {unpublishes ? (
                    <span>
                      <strong>This also takes it out of your public feed.</strong> Someone may already have read it there. The record itself is archived in TensorBank, where you can bring it back.
                    </span>
                  ) : (
                    <span>
                      <strong>This doesn’t take it out of your public feed.</strong> The earlier version goes back in TensorBank; what was published stays public until you publish the earlier version or unpublish it in the feed. Someone may already have read it.
                      {feeds.length ? (
                        <>
                          {' '}
                          {feeds.map((f, i) => (
                            <span key={f.id}>
                              {i ? ', ' : ''}
                              <Link to={`/publish/${f.id}`}>Unpublish it in {f.slug}</Link>
                            </span>
                          ))}
                          .
                        </>
                      ) : null}
                    </span>
                  )}
                  <span className="composer-row">
                    <Button size="sm" variant="danger" icon="undo" busy={busy === r.key} onClick={() => onUndo(r)}>
                      {does}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => (setAsking(null), focusResult(`change-${r.key.replace(':', '-')}`))}>
                      Keep it
                    </Button>
                  </span>
                </span>
              ) : null}
            </span>
            {can && asking !== r.key ? (
              // Named for what it does; heard as the undo it is, of which change ("Undo: end the wake address. Cursor
              // set a wake address").
              <Button size="sm" icon="undo" busy={busy === r.key} aria-label={`Undo: ${does.charAt(0).toLowerCase()}${does.slice(1)}. ${told(r, name)}`} onClick={() => (isPublic ? setAsking(r.key) : onUndo(r))}>
                {does}
              </Button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/** One section: its first page is the one the whole screen read; older pages are its own (QC1-13 of S7: paging one never
 * restarts the other). */
function ChangesSection({ title, which, first, reloadFirst, only }: { title: string; which: 'square' | 'bank'; first: Section | undefined; reloadFirst: () => void; only: { id: string; name: string } | null }) {
  const toast = useToast();
  const { busy, run } = useAction(toast);
  const [cursors, setCursors] = useState<number[]>([]);
  const before = cursors.at(-1);
  const older = useApi<Page>(before ? `/agent-changes?${which === 'square' ? 'before' : 'bank_before'}=${before}` : null);
  const s = before ? older.data?.[which] : first;
  const [undone, setUndone] = useState<Set<string>>(new Set());
  const names = useTargets(s?.changes ?? NONE);
  const offs = useSwitchOffs(s?.changes ?? NONE);
  const undo = (r: Row) => {
    const off = offs.get(r.key);
    const name = off?.summary ?? names.get(r.key);
    void run(
      r.key,
      async () => {
        // What an assistant switched off is switched back on where its own list undoes it; everything else here.
        if (off) await api.post(`/assistant-changes/${off.id}/undo`);
        else await api.post('/agent-changes/undo', { key: r.key });
        setUndone((u) => new Set(u).add(r.key));
        forgetWaiting();
        if (before) older.reload();
        reloadFirst();
        // The row stays where it was and now says what happened: focus goes to it.
        focusWhenDrawn(`change-${r.key.replace(':', '-')}`);
      },
      `Undone: ${told(r, name)}.`,
    );
  };
  const canUndo = (r: Row) => r.undo === 'possible' || (r.says === SWITCHED_OFF && !!offs.get(r.key)?.undoable);
  // One agent's alone, when the page's filter asks.
  const all = s ? s.changes.filter((r) => !only || r.agent.id === only.id) : [];
  const top = all.filter((r) => canUndo(r) || undone.has(r.key));
  const can = top.filter((r) => !undone.has(r.key)).length;
  // What can't be undone, folded: the few that aren't messages first, then the messages already delivered.
  const rest = all.filter((r) => !canUndo(r) && !undone.has(r.key));
  const messages = rest.filter((r) => r.says === MESSAGE).length;
  const others = rest.length - messages;
  return (
    <section className="card" aria-labelledby={`changes-${which}`}>
      <div className="card-head changes-head">
        <h2 id={`changes-${which}`}>{title}</h2>
        {s && all.length ? <Badge tone={can ? 'accent' : 'neutral'}>{can ? `${can} can be undone` : 'Nothing to undo'}</Badge> : null}
      </div>
      {/* What undoing is here, once for the section: each button then says what it does to its own row. */}
      {top.length ? (
        <p className="small muted changes-how">
          {which === 'square'
            ? 'Each button says what undoing does to that change. It is recorded in Activity; nothing is erased.'
            : 'Archiving keeps the record and its history in TensorBank, where you can bring it back; one in a public feed asks first: archiving takes it out of the feed, putting back an earlier version doesn’t.'}
        </p>
      ) : null}
      {before && older.error ? <ErrorBox error={older.error} onRetry={older.reload} what="the older changes" /> : null}
      {!s ? (
        before && older.error ? null : <Skeleton lines={3} />
      ) : (
        <>
          {s.error ? <p className="small muted">TensorBank couldn’t be read: {s.error}</p> : null}
          {top.length ? (
            <Rows rows={top} names={names} offs={offs} undone={undone} onUndo={undo} busy={busy} />
          ) : only && !all.length && s.changes.length ? (
            <p className="muted small changes-none">None of {only.name}’s changes are here on this page.</p>
          ) : s.changes.length ? (
            <p className="muted small changes-none">Nothing on this page can still be undone{s.next ? ': Older may hold more' : ''}.</p>
          ) : (
            <Empty icon="history" title={which === 'square' ? 'No changes by agents yet' : 'No saves by agents yet'}>
              {which === 'square' ? 'What your agents change in your Square is listed here, each with the way to undo it where there is one.' : 'What your agents save or change in TensorBank is listed here, each with the way to undo it where there is one.'}
            </Empty>
          )}
          {rest.length ? (
            <details className="changes-rest">
              <summary>
                <Icon name="chevron" size={13} className="nav-caret" />
                <span>
                  {rest.length} that can’t be undone
                  <span className="muted">
                    {' '}
                    · {[messages ? `${messages} message${messages === 1 ? '' : 's'} already delivered` : '', others ? `${others} dealt with already or undone elsewhere` : ''].filter(Boolean).join(', ')}
                  </span>
                </span>
              </summary>
              <Rows rows={[...rest.filter((r) => r.says !== MESSAGE), ...rest.filter((r) => r.says === MESSAGE)]} names={names} offs={offs} undone={undone} onUndo={undo} busy={busy} />
            </details>
          ) : null}
          {cursors.length || s.next ? (
            <div className="composer-row changes-pages">
              {cursors.length ? (
                <Button size="sm" onClick={() => setCursors((c) => c.slice(0, -1))}>
                  Newer
                </Button>
              ) : null}
              {s.next ? (
                <Button size="sm" onClick={() => setCursors((c) => [...c, s.next!])}>
                  Older
                </Button>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

export function AgentChanges() {
  // Both sections' first page, read once: what the count at the top (and Today's) is made from.
  const q = useApi<Page>('/agent-changes');
  const d = q.data;
  const offs = useSwitchOffs(d?.square.changes ?? NONE);
  const count = (s: Section | undefined) => (s ? s.changes.filter((r) => r.undo === 'possible' || (r.says === SWITCHED_OFF && !!offs.get(r.key)?.undoable)).length : 0);
  const [sq, bank] = [count(d?.square), count(d?.bank)];
  // One agent's changes alone, chosen from the agents on this page (as Hand-offs filters its list).
  const [whoId, setWhoId] = useState('');
  const agents = [...new Map([...(d?.square.changes ?? []), ...(d?.bank.changes ?? [])].map((r) => [r.agent.id, r.agent.name])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const picked = agents.find(([id]) => id === whoId);
  const only = picked ? { id: picked[0], name: picked[1] } : null;
  // The counts are jumps to their sections.
  const jump = (which: 'square' | 'bank', n: number, words: string) => (
    <a
      href={`#changes-${which}`}
      onClick={(e) => {
        e.preventDefault();
        focusResult(`changes-${which}`);
      }}
    >
      {n} {words}
    </a>
  );
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Changes by agents</h1>
          <p className="muted">What your agents changed, each with the way to undo it where there is one. Undoing is yours, and is recorded too; nothing is erased.</p>
        </div>
      </div>
      <Views label="Activity" views={ACTIVITY_VIEWS} current="/changes" />
      {q.error && !d ? <ErrorBox error={q.error} onRetry={q.reload} what="the changes your agents made" /> : null}
      <div className="changes-top">
      {d && d.square.changes.length + d.bank.changes.length > 0 ? (
        <p className="changes-sum">
          {sq + bank ? (
            <>
              <strong>
                {sq + bank} recent change{sq + bank === 1 ? '' : 's'} can still be undone
              </strong>
              <span className="muted">
                {' '}
                · {jump('square', sq, 'in your Square')}, {jump('bank', bank, 'in TensorBank')}. They come first; what can’t be undone is folded under them.
              </span>
            </>
          ) : (
            <>
              <strong>Nothing recent can still be undone.</strong> <span className="muted">Each change below says why.</span>
            </>
          )}
        </p>
      ) : null}
      {agents.length > 1 ? (
        <label className="handoff-who small changes-who">
          <span>Show</span>
          <select value={only ? whoId : ''} onChange={(e) => setWhoId(e.target.value)} aria-label="Whose changes to show">
            <option value="">every agent’s</option>
            {agents.map(([id, name]) => (
              <option key={id} value={id}>
                {name}’s
              </option>
            ))}
          </select>
        </label>
      ) : null}
      </div>
      {q.error && !d ? null : (
        <>
          <ChangesSection title="In your Square" which="square" first={d?.square} reloadFirst={q.reload} only={only} />
          <ChangesSection title="In TensorBank" which="bank" first={d?.bank} reloadFirst={q.reload} only={only} />
        </>
      )}
    </div>
  );
}
